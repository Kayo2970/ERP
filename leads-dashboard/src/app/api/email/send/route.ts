import { NextResponse } from 'next/server';
import { dispatchEmail, dispatchEmailBatch, SendEmailPayload } from '@/lib/email-service';
import { readCollection } from '@/lib/server-db';
import { Member, EventPassItem } from '@/lib/local-data';
import { buildPassImageAttachment } from '@/lib/pass-email-send';
import { requireSession } from '@/lib/session';
import { getAccessLevelSettingsServer, canSendCentreMail } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';
import { gateEventPassAction } from '@/lib/approval-gate';
import { submitPassApproval } from '@/lib/event-pass-approvals';
import { cleanBackgroundChoice } from '@/lib/email-background';
import { getAppBaseUrl } from '@/lib/app-url';
import { htmlToPlainText } from '@/lib/mail-merge';

/**
 * Client-supplied attachments arrive as base64 (JSON has no Buffer type) —
 * decode here into the Buffer shape dispatchEmail/nodemailer expect. Used
 * e.g. to attach a generated .pkpass wallet file to an event pass email.
 */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENTS_BYTES = 20 * 1024 * 1024;

function decodeAttachments(
  raw: unknown
): SendEmailPayload['attachments'] {
  if (!Array.isArray(raw)) return undefined;
  let totalBytes = 0;
  const decoded: NonNullable<SendEmailPayload['attachments']> = [];
  for (const a of raw) {
    if (!a || typeof a !== 'object' || typeof a.filename !== 'string' || typeof a.contentBase64 !== 'string') continue;
    const content = Buffer.from(a.contentBase64, 'base64');
    if (content.length > MAX_ATTACHMENT_BYTES) continue;
    totalBytes += content.length;
    if (totalBytes > MAX_TOTAL_ATTACHMENTS_BYTES) break;
    const cid = typeof a.cid === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(a.cid.trim()) ? a.cid.trim() : undefined;
    decoded.push({
      filename: a.filename.slice(0, 180),
      content,
      contentType: typeof a.contentType === 'string' ? a.contentType.slice(0, 120) : undefined,
      ...(cid ? { cid } : {}),
    });
  }
  return decoded.length > 0 ? decoded : undefined;
}

// This route is used by real app features beyond the admin Email Management
// panel (e.g. member-termination notices from Directory, guest-invite
// mail-merge sends), so it is gated with requireSession only — any signed-in
// member may dispatch mail through it. The specific workflows that call it
// each already enforce their own permission check before reaching here
// (e.g. canTerminateMember, canManageGuestInvites); the admin Email
// Management page itself is a normal authenticated feature too.
export async function POST(request: Request) {
  try {
    const sessionUser = await requireSession(request);
    const body = await request.json();
    const {
      scope,
      recipientEmail,
      to,
      subject,
      bodyText,
      bodyHtml: bodyHtmlIn,
      body: rawBody,
      content,
      category,
      badgeText,
      badgeColor,
      attachments: rawAttachments,
      passSerial,
      background: rawBackground,
      bodyIsHtml,
      sendAt,
      unsubscribeFooter,
      themeId,
      themeOverrides,
      batchName,
      isGreetingCard,
      hideHeader,
      hideFooter,
    } = body;
    let bodyHtml = bodyHtmlIn;
    const background = cleanBackgroundChoice(rawBackground);
    const bodyIsHtmlFlag = bodyIsHtml === true;
    const sendAtIso = typeof sendAt === 'string' && sendAt.trim() ? sendAt.trim() : undefined;
    if (sendAtIso && Number.isNaN(Date.parse(sendAtIso))) {
      return NextResponse.json({ error: 'Invalid sendAt ISO timestamp' }, { status: 400 });
    }
    const unsubscribeFooterFlag = typeof unsubscribeFooter === 'boolean' ? unsubscribeFooter : undefined;
    const themeIdClean = typeof themeId === 'string' && themeId.trim() ? themeId.trim().slice(0, 120) : undefined;
    const themeOverridesClean = themeOverrides && typeof themeOverrides === 'object' ? themeOverrides : undefined;
    const batchNameClean = typeof batchName === 'string' && batchName.trim() ? batchName.trim().slice(0, 120) : undefined;
    const isGreetingCardFlag = isGreetingCard === true ? true : undefined;
    const hideHeaderFlag = hideHeader === true ? true : undefined;
    const hideFooterFlag = hideFooter === true ? true : undefined;

    const attachments = decodeAttachments(rawAttachments) || [];

    // Centre mailbox lock: only authorized senders may send centre mail, preserving event passes, certificates, and termination notices.
    const isEventPass = (typeof passSerial === 'string' && Boolean(passSerial)) || category === 'EVENT_PASS' || category === 'EVENT_INVITATION';
    const isCertificate = category === 'CERTIFICATE';
    const isTerminationNotice =
      body.purpose === 'termination_notice' ||
      (category === 'SYSTEM_NOTIFICATION' && typeof subject === 'string' && subject.startsWith('Notice: Termination from LEADS'));
    const mailPurpose = isEventPass
      ? 'event_pass'
      : isCertificate
        ? 'certificate'
        : isTerminationNotice
          ? 'termination_notice'
          : 'general';

    const permSettings = await getAccessLevelSettingsServer();
    if (!canSendCentreMail(sessionUser, permSettings, { purpose: mailPurpose })) {
      return NextResponse.json(
        { error: 'Only Centre Head, Advisor, Super User, or members granted Email Management access can send centre mail.' },
        { status: 403 }
      );
    }

    // 0. Batch mail-merge dispatch: stores shared attachments once & queues all recipients in one write.
    if (scope === 'BATCH' && Array.isArray(body.recipients) && body.recipients.length > 0) {
      const sharedAttachments = decodeAttachments(body.sharedAttachments) || attachments;
      const requestedGapMs = Number(body.gapMs);
      const gapMs = body.recipients.length > 1
        ? Math.max(2000, Number.isFinite(requestedGapMs) ? Math.round(requestedGapMs) : 2000)
        : 0;
      const payloads: SendEmailPayload[] = [];
      for (const r of body.recipients) {
        if (!r || typeof r !== 'object') continue;
        const rTo = typeof r.to === 'string' ? r.to.trim() : typeof r.recipientEmail === 'string' ? r.recipientEmail.trim() : '';
        const rSubject = typeof r.subject === 'string' ? r.subject : subject;
        const rBodyHtml = typeof r.bodyHtml === 'string' ? r.bodyHtml : bodyHtml;
        const rText =
          (typeof r.bodyText === 'string' && r.bodyText) ||
          (bodyIsHtmlFlag && typeof rBodyHtml === 'string' ? htmlToPlainText(rBodyHtml) : '') ||
          bodyText ||
          rawBody ||
          content ||
          '';
        if (!rTo || !rSubject || !rText) continue;
        const rSendAt = typeof r.sendAt === 'string' && !Number.isNaN(Date.parse(r.sendAt)) ? r.sendAt.trim() : sendAtIso;
        const rAttachments = decodeAttachments(r.attachments);
        payloads.push({
          to: rTo,
          subject: rSubject,
          bodyText: rText,
          ...(rBodyHtml ? { bodyHtml: rBodyHtml } : {}),
          badgeText: typeof r.badgeText === 'string' ? r.badgeText : badgeText,
          badgeColor: typeof r.badgeColor === 'string' ? r.badgeColor : badgeColor,
          category: r.category || category || 'GUEST_INVITE',
          ...(rAttachments && rAttachments.length > 0 ? { attachments: rAttachments } : {}),
          background,
          ...(bodyIsHtmlFlag ? { bodyIsHtml: true } : {}),
          ...(rSendAt ? { sendAt: rSendAt } : {}),
          ...(unsubscribeFooterFlag !== undefined ? { unsubscribeFooter: unsubscribeFooterFlag } : {}),
          ...(themeIdClean ? { themeId: themeIdClean } : {}),
          ...(themeOverridesClean ? { themeOverrides: themeOverridesClean } : {}),
          ...(batchNameClean ? { batchName: batchNameClean } : {}),
          ...(isGreetingCardFlag ? { isGreetingCard: true } : {}),
          ...(hideHeaderFlag ? { hideHeader: true } : {}),
          ...(hideFooterFlag ? { hideFooter: true } : {}),
          ...(gapMs > 0 ? { gapMs } : {}),
        });
      }
      if (payloads.length === 0) {
        return NextResponse.json({ error: 'No valid recipients provided in batch.' }, { status: 400 });
      }
      const dispatched = await dispatchEmailBatch(payloads, {
        sharedAttachments: sharedAttachments.length > 0 ? sharedAttachments : undefined,
        gapMs,
        sendAt: sendAtIso,
      });
      return NextResponse.json({ count: dispatched.length, dispatched });
    }

    // Event pass emails are an Event Passes action: policy-gated, and held for approval when the policy says so.
    if (typeof passSerial === 'string' && passSerial) {
      const gate = await gateEventPassAction(sessionUser, 'dispatch');
      if (!gate.allowed) {
        return NextResponse.json({ error: "You don't have permission to email event passes." }, { status: 403 });
      }
      if (gate.requiresApproval) {
        const target = (await readCollection<EventPassItem>('event_passes')).find((p) => p.serialNumber.toLowerCase() === passSerial.toLowerCase());
        if (!target) return NextResponse.json({ error: 'Pass not found' }, { status: 404 });
        const to0 = recipientEmail || to;
        await submitPassApproval({
          action: 'dispatch', pass: target, actor: sessionUser, gate,
          uniqueSuffix: String(to0).toLowerCase(),
          message: `${sessionUser.name} wants to email ${target.attendeeName}'s pass to ${to0}. It is sent only after you approve${gate.policyName ? ` (policy: ${gate.policyName})` : ''}.`,
          payload: { email: { to: to0, subject, bodyText: bodyText || rawBody || content, bodyHtml, passSerial, category, badgeText, badgeColor, background } },
        });
        return NextResponse.json({ count: 0, dispatched: [], approvalPending: true }, { status: 202 });
      }
    }

    // Event pass emails: render the boarding-pass image and attach it inline (cid:leads-pass-image)
    if (typeof passSerial === 'string' && passSerial) {
      try {
        const passes = await readCollection<EventPassItem>('event_passes');
        const pass = passes.find((p) => p.serialNumber.toLowerCase() === passSerial.toLowerCase());
        if (pass && pass.status !== 'Cancelled') {
          const origin = getAppBaseUrl(request);
          const built = await buildPassImageAttachment(pass, origin, bodyHtml);
          if (built.attachments) attachments.push(...built.attachments);
          bodyHtml = built.bodyHtml;
        }
      } catch (imgErr) {
        console.warn('[email-send] Boarding-pass image skipped:', imgErr);
      }
    }
    const emailTo = recipientEmail || to;
    const finalSubject = subject;
    const textContent = bodyText || rawBody || content || (bodyIsHtmlFlag && typeof bodyHtml === 'string' ? htmlToPlainText(bodyHtml) : '');

    if (!finalSubject || !textContent) {
      return NextResponse.json({ error: 'Subject and email content are required' }, { status: 400 });
    }

    // 1. Single recipient dispatch (explicit SINGLE, or to/recipientEmail passed directly)
    if (scope === 'SINGLE' || (!scope && emailTo) || (scope !== 'ALL' && scope !== 'All Members' && emailTo)) {
      if (!emailTo) {
        return NextResponse.json({ error: 'Recipient email address is required' }, { status: 400 });
      }
      const log = await dispatchEmail({
        to: emailTo,
        subject: finalSubject,
        bodyText: textContent,
        bodyHtml,
        badgeText: badgeText || (category === 'EVENT_INVITATION' || category === 'EVENT_PASS' ? 'Official Event Pass' : undefined),
        badgeColor,
        category: category || (category === 'EVENT_INVITATION' || category === 'EVENT_PASS' ? category : 'DIRECT_MESSAGE'),
        attachments: attachments.length > 0 ? attachments : undefined,
        background,
        ...(bodyIsHtmlFlag ? { bodyIsHtml: true } : {}),
        ...(sendAtIso ? { sendAt: sendAtIso } : {}),
        ...(unsubscribeFooterFlag !== undefined ? { unsubscribeFooter: unsubscribeFooterFlag } : {}),
        ...(themeIdClean ? { themeId: themeIdClean } : {}),
        ...(themeOverridesClean ? { themeOverrides: themeOverridesClean } : {}),
        ...(batchNameClean ? { batchName: batchNameClean } : {}),
        ...(isGreetingCardFlag ? { isGreetingCard: true } : {}),
        ...(hideHeaderFlag ? { hideHeader: true } : {}),
        ...(hideFooterFlag ? { hideFooter: true } : {}),
      });
      return NextResponse.json({ count: 1, dispatched: [log] });
    }

    // 2. Scope broadcast dispatch
    const members = await readCollection<Member>('members');
    let targetMembers = members || [];

    if (scope !== 'ALL' && scope !== 'All Members') {
      targetMembers = targetMembers.filter(m => m.division === scope || m.role === scope);
    }

    const recipientEmails = Array.from(new Set(targetMembers.map(m => m.email).filter(Boolean)));
    if (recipientEmails.length === 0) {
      return NextResponse.json({ error: 'No members found matching the selected target scope' }, { status: 404 });
    }

    const requestedGapMs = Number(body.gapMs);
    const gapMs = recipientEmails.length > 1
      ? Math.max(2000, Number.isFinite(requestedGapMs) ? Math.round(requestedGapMs) : 2000)
      : 0;
    const payloads: SendEmailPayload[] = recipientEmails.map((email) => ({
      to: email,
      subject: finalSubject,
      bodyText: textContent,
      bodyHtml,
      badgeText,
      badgeColor,
      category: category || 'ANNOUNCEMENT',
      background,
      ...(bodyIsHtmlFlag ? { bodyIsHtml: true } : {}),
      ...(sendAtIso ? { sendAt: sendAtIso } : {}),
      ...(unsubscribeFooterFlag !== undefined ? { unsubscribeFooter: unsubscribeFooterFlag } : {}),
      ...(themeIdClean ? { themeId: themeIdClean } : {}),
      ...(themeOverridesClean ? { themeOverrides: themeOverridesClean } : {}),
      ...(batchNameClean ? { batchName: batchNameClean } : {}),
      ...(isGreetingCardFlag ? { isGreetingCard: true } : {}),
      ...(hideHeaderFlag ? { hideHeader: true } : {}),
      ...(hideFooterFlag ? { hideFooter: true } : {}),
      ...(gapMs > 0 ? { gapMs } : {}),
    }));
    const dispatchedLogs = await dispatchEmailBatch(payloads, {
      sharedAttachments: attachments.length > 0 ? attachments : undefined,
      gapMs,
      sendAt: sendAtIso,
    });

    return NextResponse.json({ count: dispatchedLogs.length, dispatched: dispatchedLogs });
  } catch (err: any) {
    return apiError(err, 'email-send-api-post', 500);
  }
}
