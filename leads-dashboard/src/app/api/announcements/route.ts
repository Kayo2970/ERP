import { NextResponse } from 'next/server';
import { readCollection, mutateCollection } from '@/lib/server-db';
import { dispatchAnnouncementEmails } from '@/lib/announcement-email';
import { fanOutAutoApproval } from '@/lib/approval-sync';
import { requireSession, ForbiddenError } from '@/lib/session';
import { getAccessLevelSettingsServer, canCreateAnnouncement, canApproveAnnouncement } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';

export async function GET(request: Request) {
  try {
    await requireSession(request);
    const items = await readCollection('announcements');
    return NextResponse.json(items);
  } catch (err: any) {
    return apiError(err, 'announcements-api-get', 500);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    if (!canCreateAnnouncement(actor, settings)) throw new ForbiddenError();
    const rawItem = await request.json();
    // Server always owns announcement approval status — ignore client-supplied status/approval fields.
    const serverStatus = canApproveAnnouncement(actor, settings) ? 'Approved' : 'Pending Approval';
    const item = {
      ...rawItem,
      authorId: actor.id || rawItem.authorId || '',
      authorEmail: actor.email || rawItem.authorEmail,
      authorName: rawItem.authorName || actor.name || 'A member',
      status: serverStatus,
      ...(Array.isArray(rawItem.recipientIds) ? { recipientIds: rawItem.recipientIds.filter((id: unknown) => typeof id === 'string') } : {}),
    };
    delete (item as any).approvedBy;
    delete (item as any).approvedAt;
    delete (item as any).rejectedBy;
    delete (item as any).rejectedAt;
    delete (item as any).emailSent;

    const updated = await mutateCollection('announcements', (current) => [item, ...current]);
    const created = updated.find((a: any) => a.id === item.id);

    // Dispatch emails ONLY if created directly with status 'Approved' (e.g. by Centre Head)
    if (created && created.status === 'Approved') {
      await dispatchAnnouncementEmails(created);
    }

    // An announcement created as 'Pending Approval' needs sign-off from the
    // Centre Head, Advisor, or GG Campus Events Head — fan that out to the
    // Approvals module.
    if (created && created.status === 'Pending Approval') {
      try {
        await fanOutAutoApproval({
          entityType: 'announcement',
          entityId: created.id,
          entityTitle: created.title,
          requesterId: created.authorId || '',
          requesterName: created.authorName || 'A member',
          requesterEmail: created.authorEmail,
          message: 'This announcement needs approval before it is published.',
        });
      } catch (approvalErr) {
        console.error('[announcements-api] Approval fan-out failed:', approvalErr);
      }
    }

    return NextResponse.json(created, { status: 201 });
  } catch (err: any) {
    return apiError(err, 'announcements-api-post', 400);
  }
}
