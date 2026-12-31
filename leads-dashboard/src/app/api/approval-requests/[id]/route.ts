import { NextResponse } from 'next/server';
import { mutateCollection, readCollection } from '@/lib/server-db';
import { requireSession, requirePermission, ForbiddenError } from '@/lib/session';
import { getAccessLevelSettingsServer, isCentreHead, isAdvisor } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';
import { applyPassDecision } from '@/lib/event-pass-approvals';
import { getAppBaseUrl } from '@/lib/app-url';
import { isSelfApproval, canSafelyDeletePendingEntity } from '@/lib/approval-gate';
import { cascadeDeleteEvent, purgeAttachmentFiles, purgeMemberArtifacts } from '@/lib/cascade-delete';
import { deleteStoredFilesForRecord } from '@/lib/file-storage';

const PENDING_EMAIL_STATUSES = new Set(['BUFFERED', 'PENDING', 'QUEUED', 'SCHEDULED']);

async function cancelPendingEventEmails(eventId: string, eventTitle?: string) {
  const now = new Date().toISOString();
  const cancelledScheduleIds = new Set<string>();
  for (const schedCol of ['certificateSchedules', 'passEmailSchedules'] as const) {
    try {
      await mutateCollection(schedCol, (cur: any[]) =>
        (cur || []).map((s: any) => {
          if (s?.eventId === eventId && (s.status === 'Scheduled' || s.status === 'Running')) {
            if (s.id) cancelledScheduleIds.add(s.id);
            return { ...s, status: 'Cancelled', cancelledAt: now };
          }
          return s;
        })
      );
    } catch {}
  }
  const titleLower = (eventTitle || '').trim().toLowerCase();
  const matchesEvent = (r: any) => {
    if (!r || !PENDING_EMAIL_STATUSES.has(String(r.status || '').toUpperCase())) return false;
    if (r.eventId === eventId || r.meta?.eventId === eventId || r.metadata?.eventId === eventId) return true;
    if (r.scheduleId && cancelledScheduleIds.has(r.scheduleId)) return true;
    const isCertOrPass = r.category === 'CERTIFICATE' || r.category === 'EVENT_PASS';
    if (isCertOrPass && titleLower && String(r.subject || '').toLowerCase().includes(titleLower)) return true;
    return false;
  };
  for (const col of ['emails', 'emailQueue'] as const) {
    try {
      await mutateCollection(col, (cur: any[]) => {
        let changed = false;
        const next = (cur || []).map((r: any) => {
          if (!matchesEvent(r)) return r;
          changed = true;
          return { ...r, status: 'CANCELLED', cancelledAt: now, errorMessage: 'Cancelled because the pending event was deleted' };
        });
        return changed ? next : cur;
      });
    } catch {}
  }
}

async function deletePendingEntityIfSafe(existing: any): Promise<boolean> {
  if (!existing || existing.status !== 'pending' || !existing.entityType || !existing.entityId) return false;
  const { entityType, entityId } = existing;

  if (entityType === 'event') {
    const events = await readCollection<any>('events');
    const target = events.find((e: any) => e.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('events', (cur) => cur.filter((e: any) => e.id !== entityId));
    await mutateCollection('deletedEventIds', (cur: any[]) =>
      (cur || []).some((x: any) => (typeof x === 'string' ? x : x?.id) === entityId)
        ? cur
        : [{ id: entityId, deletedAt: new Date().toISOString() }, ...(cur || [])]
    );
    await cancelPendingEventEmails(entityId, target?.title);
    await cascadeDeleteEvent(entityId);
    return true;
  }

  if (entityType === 'task') {
    const tasks = await readCollection<any>('tasks');
    const target = tasks.find((t: any) => t.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('tasks', (cur) => cur.filter((t: any) => t.id !== entityId));
    await deleteStoredFilesForRecord('tasks', entityId);
    await purgeAttachmentFiles(target?.attachments);
    await mutateCollection('ratings', (cur) => cur.filter((r: any) => r.taskId !== entityId));
    return true;
  }

  if (entityType === 'member') {
    const members = await readCollection<any>('members');
    const target = members.find((m: any) => m.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('members', (cur) => cur.filter((m: any) => m.id !== entityId));
    await purgeMemberArtifacts(entityId, target?.email);
    return true;
  }

  if (entityType === 'design') {
    const designs = await readCollection<any>('designs');
    const target = designs.find((d: any) => d.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('designs', (cur) => cur.filter((d: any) => d.id !== entityId));
    await deleteStoredFilesForRecord('designs', entityId);
    return true;
  }

  if (entityType === 'event-report') {
    const reports = await readCollection<any>('eventReports');
    const target = reports.find((r: any) => r.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('eventReports', (cur) => cur.filter((r: any) => r.id !== entityId));
    await deleteStoredFilesForRecord('event-reports', entityId);
    return true;
  }

  if (entityType === 'announcement') {
    const items = await readCollection<any>('announcements');
    const target = items.find((a: any) => a.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('announcements', (cur) => cur.filter((a: any) => a.id !== entityId));
    return true;
  }

  if (entityType === 'form') {
    const forms = await readCollection<any>('forms');
    const target = forms.find((f: any) => f.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('forms', (cur) => cur.filter((f: any) => f.id !== entityId));
    await mutateCollection('submissions', (cur) =>
      cur.filter((s: any) => s.formId !== entityId && (!target.slug || s.slug !== target.slug))
    );
    return true;
  }

  if (entityType === 'committee' && existing.eventId) {
    const events = await readCollection<any>('events');
    const ev = events.find((e: any) => e.id === existing.eventId);
    const comm = (ev?.committees || []).find((c: any) => c.id === entityId);
    if (!canSafelyDeletePendingEntity(comm)) return false;
    await mutateCollection('events', (cur) =>
      cur.map((e: any) =>
        e.id === existing.eventId
          ? { ...e, committees: (e.committees || []).filter((c: any) => c.id !== entityId) }
          : e
      )
    );
    return true;
  }

  if (entityType === 'proposal') {
    const items = await readCollection<any>('proposals');
    const target = items.find((p: any) => p.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('proposals', (cur) => cur.filter((p: any) => p.id !== entityId));
    return true;
  }

  if (entityType === 'procurement') {
    const items = await readCollection<any>('procurementRequests');
    const target = items.find((p: any) => p.id === entityId);
    if (!canSafelyDeletePendingEntity(target)) return false;
    await mutateCollection('procurementRequests', (cur) => cur.filter((p: any) => p.id !== entityId));
    return true;
  }

  return false;
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireSession(request);
    const { id } = await params;
    const updates = await request.json();

    // The route previously trusted whatever the client sent with no check at
    // all that the caller was the intended approver — decideApprovalRequest()
    // in local-data.ts never even sends a "who decided this" identity field
    // in the body (there's no decidedBy on ApprovalRequest); the record's own
    // targetMemberId/targetMemberEmail is the only source of truth for who is
    // allowed to decide it, so that's what's checked here, against the
    // resolved session actor rather than anything client-supplied.
    const isDecideAction = updates.status === 'approved' || updates.status === 'rejected';
    const existing = (await readCollection<any>('approvalRequests')).find((r: any) => r.id === id);

    // Nobody except Super User may reroute an approval request to themselves or tamper with requester identity.
    if (actor.tier !== 1) {
      delete updates.targetMemberId;
      delete updates.targetMemberEmail;
      delete updates.targetMemberName;
      delete updates.requesterId;
      delete updates.requesterEmail;
      delete updates.submittedByEmail;
    }

    if (isDecideAction) {
      // Enforce self-approval check before anything else (Super User is the only exception inside isSelfApproval).
      const selfCheckTarget = existing
        ? {
            ...existing,
            submittedByEmail: existing.submittedByEmail || existing.requesterEmail,
            submittedById: existing.submittedById || existing.requesterId,
          }
        : null;
      if (selfCheckTarget && isSelfApproval(selfCheckTarget, actor)) {
        throw new ForbiddenError('You cannot approve or reject your own request.');
      }

      const settings = await getAccessLevelSettingsServer();
      const isTargetMember = !!(
        existing &&
        ((actor.id && existing.targetMemberId && actor.id === existing.targetMemberId) ||
          (actor.email &&
            existing.targetMemberEmail &&
            String(actor.email).toLowerCase() === String(existing.targetMemberEmail).toLowerCase()))
      );
      requirePermission(
        isTargetMember || isCentreHead(actor, settings) || isAdvisor(actor) || actor.tier === 1,
        'Only the member this request was sent to can approve or reject it.'
      );
    }

    const updated = await mutateCollection('approvalRequests', (current) => {
      const idx = current.findIndex((item: any) => item.id === id);
      if (idx === -1) return [...current, { id, ...updates }];
      const next = [...current];
      next[idx] = { ...next[idx], ...updates };
      return next;
    });

    const updatedRecord = updated.find((r: any) => r.id === id);

    // Event-pass requests carry a held-back action: carry it out (or discard it) now, once.
    if (isDecideAction && existing?.entityType === 'event-pass' && existing.status !== 'approved' && existing.status !== 'rejected') {
      try {
        await applyPassDecision(existing, updates.status, actor.name || 'Reviewer', getAppBaseUrl(request));
      } catch (err) {
        console.error('[approval-requests] applying event-pass decision failed:', err);
      }
    }

    if (isDecideAction && existing) {
      try {
        let requesterEmail = existing.requesterEmail || updatedRecord?.requesterEmail;
        let requesterName = existing.requesterName || updatedRecord?.requesterName || 'Member';
        if (!requesterEmail && existing.requesterId) {
          const members = await readCollection<any>('members');
          const mem = members.find((m: any) => m.id === existing.requesterId);
          if (mem) {
            requesterEmail = mem.email;
            requesterName = mem.name || requesterName;
          }
        }

        if (requesterEmail) {
          const { dispatchEmail, generateApprovalDecisionEmailTemplate } = await import('@/lib/email-service');
          const decidedByName = updates.decidedBy || actor.name || 'Reviewer';
          const comments = updates.decisionNote || updates.decisionReason || updatedRecord?.decisionNote;
          const template = generateApprovalDecisionEmailTemplate(
            requesterName,
            existing.entityTitle || 'Request',
            existing.entityType || 'request',
            updates.status === 'approved',
            decidedByName,
            comments
          );
          await dispatchEmail({
            to: requesterEmail,
            subject: template.subject,
            bodyText: template.bodyText,
            bodyHtml: template.bodyHtml,
            category: 'APPROVAL_REQUEST',
          });
        }
      } catch (emailErr) {
        console.error('[approval-requests-api] Decision email notification failed:', emailErr);
      }
    }

    return NextResponse.json(updatedRecord);
  } catch (err: any) {
    return apiError(err, 'approval-requests-id-api-patch', 400);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireSession(request);
    const { id } = await params;
    const settings = await getAccessLevelSettingsServer();
    const existing = (await readCollection<any>('approvalRequests')).find((r: any) => r.id === id);
    const isRequester = !!(
      existing &&
      ((actor.id && existing.requesterId && actor.id === existing.requesterId) ||
        (actor.email &&
          existing.requesterEmail &&
          String(actor.email).toLowerCase() === String(existing.requesterEmail).toLowerCase()))
    );
    const isAdmin = actor.tier === 1 || isCentreHead(actor, settings) || isAdvisor(actor);
    requirePermission(
      isRequester || isAdmin,
      'You do not have permission to withdraw or delete this approval request.'
    );
    if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    // Remove EVERY approver's copy of this request (match by id OR entity/group key + status).
    let found = false;
    await mutateCollection('approvalRequests', (current) => {
      const filtered = current.filter((r: any) => {
        if (r.id === id) return false;
        if (
          existing.entityType &&
          existing.entityId &&
          r.entityType === existing.entityType &&
          r.entityId === existing.entityId &&
          r.status === existing.status
        ) {
          return false;
        }
        return true;
      });
      found = filtered.length < current.length;
      return filtered;
    });
    if (!found) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    // If deleting a pending request whose underlying item was never approved (pending_create),
    // also remove that item with its normal cleanup. Approved items stay untouched!
    let deletedEntity = false;
    if (existing.status === 'pending') {
      try {
        deletedEntity = await deletePendingEntityIfSafe(existing);
      } catch (err) {
        console.error('[approval-requests-id-api-delete] Failed to delete pending entity:', err);
      }
    }

    return NextResponse.json({ success: true, deletedEntity });
  } catch (err: any) {
    return apiError(err, 'approval-requests-id-api-delete', 500);
  }
}
