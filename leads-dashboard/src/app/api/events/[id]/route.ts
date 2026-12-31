import { NextResponse } from 'next/server';
import { mutateCollection, readCollection, moveEventBudgetsToDate } from '@/lib/server-db';
import { gateEventAction, eventEditKeys, holdEditForApproval, stampPendingCreate, classifyApprovalUpdate, canDecidePending } from '@/lib/approval-gate';
import { cascadeDeleteEvent } from '@/lib/cascade-delete';
import { fanOutAutoApproval, cascadeCloseAutoApprovals, deleteLinkedApprovalRequests, resolveCustomApprovalPanel } from '@/lib/approval-sync';
import { requireSession, requirePermission, ForbiddenError } from '@/lib/session';
import { canDeleteEvent, getAccessLevelSettingsServer, isEventsHeadGgCampus } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';
import { dispatchCommitteeRosterEmails } from '@/lib/committee-roster-email';

function isDeletedEventId(deletedIds: any[], id: string): boolean {
  return (deletedIds || []).some((x: any) => (typeof x === 'string' ? x : x?.id) === id);
}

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
    } catch (err) {
      console.error(`[events-api] Failed to cancel ${schedCol}:`, err);
    }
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
          return {
            ...r,
            status: 'CANCELLED',
            cancelledAt: now,
            errorMessage: 'Cancelled because the event was deleted',
          };
        });
        return changed ? next : cur;
      });
    } catch (err) {
      console.error(`[events-api] Failed to cancel pending ${col}:`, err);
    }
  }
}

const PENDING_APPROVAL_MESSAGE: Record<string, string> = {
  pending_create: 'This event was created and needs sign-off from the Centre Head, Advisor, or GG Campus Events Head before it goes live.',
  pending_edit: 'An edit to this event needs sign-off from the Centre Head, Advisor, or GG Campus Events Head.',
  pending_delete: 'A request to delete this event needs sign-off from the Centre Head, Advisor, or GG Campus Events Head.',
};
const PENDING_STATES = new Set(['pending_create', 'pending_edit', 'pending_delete']);

// Committees are nested inside the event record and PATCHed as part of the
// whole event (see local-data.ts's submitEventCommitteeCreate/Members, which
// call serverPatch('/api/events', ...) with the full event), so a committee's
// own approvalStatus transitions have to be diffed against the previous
// record here rather than handled by a dedicated committee endpoint.
const COMMITTEE_PENDING_STATES = new Set(['pending_create', 'pending_members']);
const COMMITTEE_PENDING_MESSAGE: Record<string, string> = {
  pending_create: 'A new event committee was created and needs sign-off from the Centre Head, Advisor, or GG Campus Events Head.',
  pending_members: 'A committee roster update needs sign-off from the Centre Head, Advisor, or GG Campus Events Head.',
};

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Existing approval-routing logic (approvalStatus/approverType fan-out
    // below) already handles the "not fully trusted, route to pending" case,
    // so the gate here is just "must be a real signed-in member" — EXCEPT
    // for the specific transition that actually decides a pending item
    // (pending_* -> approved/rejected), which requires the real resolved
    // approver (see canApprovePendingEvent below) and never just any
    // signed-in member.
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    const { id } = await params;
    const updates = await request.json();

    // Chain of command. Only a record that is genuinely pending can be decided (and only by its approver); a client that
    // sends approvalStatus "approved" on a record that isn't pending is trying to skip sign-off, so that is stripped.
    const storedEvent = (await readCollection<any>('events')).find((e: any) => e.id === id);
    if (!storedEvent) {
      // Refuse tombstoned (deleted) IDs so an old open tab cannot resurrect a deleted event.
      if (isDeletedEventId(await readCollection<any>('deletedEventIds'), id)) {
        return NextResponse.json({ error: 'This event has been deleted and cannot be restored.' }, { status: 410 });
      }
      // Unknown event ID still creates it (a failed first save relies on this),
      // BUT with the same create permission and sign-off as POST.
      delete updates.approvalStatus;
      delete updates.decidedBy;
      delete updates.decidedAt;
      const createGate = await gateEventAction(actor, 'CREATE');
      if (!createGate.allowed) {
        return NextResponse.json({ error: "You don't have permission to create events." }, { status: 403 });
      }
      if (createGate.requiresApproval) {
        stampPendingCreate(updates, createGate, actor);
      }
    } else {
      const kind = classifyApprovalUpdate(storedEvent, updates);
      if (kind === 'decision') {
        if (!(await canDecidePending(storedEvent, actor, isEventsHeadGgCampus))) {
          throw new ForbiddenError('You are not authorized to decide this event — it needs sign-off from the designated approver.');
        }
      } else {
        const editKeys = eventEditKeys(updates);
        if (editKeys.length > 0) {
          const gate = await gateEventAction(actor, 'EDIT');
          if (!gate.allowed) {
            return NextResponse.json({ error: "You don't have permission to edit events." }, { status: 403 });
          }
          if (gate.requiresApproval && !PENDING_STATES.has(storedEvent.approvalStatus)) {
            holdEditForApproval(storedEvent, updates, editKeys, gate, actor);
          }
        }
      }
    }
    // Upsert: if this id isn't in the server's collection yet (e.g. client-bundled
    // sample/seed data never POSTed), create it instead of 404ing and silently
    // dropping the edit.
    let previous: any = null;
    const updated = await mutateCollection('events', (current) => {
      const idx = current.findIndex((item: any) => item.id === id);
      if (idx === -1) return [...current, { id, ...updates }];
      previous = current[idx];

      const next = [...current];
      next[idx] = { ...next[idx], ...updates };
      return next;
    });
    const result = updated.find((e: any) => e.id === id);

    if (result) {
      const wasPending = previous && PENDING_STATES.has(previous.approvalStatus);
      const isPending = PENDING_STATES.has(result.approvalStatus);

      if (isPending && (!wasPending || previous.approvalStatus !== result.approvalStatus)) {
        try {
          const customPanel = result.approverType && result.approverType !== 'CENTER_HEAD'
            ? await resolveCustomApprovalPanel(result.approverType, result.approverMemberId, result.approverPolicyTagId)
            : undefined;
          await fanOutAutoApproval({
            entityType: 'event',
            entityId: result.id,
            entityTitle: result.title,
            requesterId: result.submittedBy || '',
            requesterName: result.submittedBy || 'A member',
            requesterEmail: result.submittedByEmail,
            message: PENDING_APPROVAL_MESSAGE[result.approvalStatus],
            customPanel,
          });
        } catch (approvalErr) {
          console.error('[events-api] Approval fan-out failed:', approvalErr);
        }
      } else if (wasPending && (result.approvalStatus === 'approved' || result.approvalStatus === 'rejected')) {
        try {
          await cascadeCloseAutoApprovals('event', result.id, result.approvalStatus, result.decidedBy);
        } catch (approvalErr) {
          console.error('[events-api] Approval cascade-close failed:', approvalErr);
        }
      }

      // Move linked budget lines whenever an event's start date changes
      // (even if the person moving the event has no budget rights).
      if (
        previous &&
        result.startDate &&
        result.startDate !== previous.startDate &&
        result.approvalStatus !== 'pending_edit'
      ) {
        try {
          await moveEventBudgetsToDate(result.id, result.startDate, result.title);
        } catch (budgetErr) {
          console.error('[events-api] Failed to move event budgets:', budgetErr);
        }
      }

      // Email members newly appointed to a committee (direct assignment or an
      // approved roster update).
      try {
        await dispatchCommitteeRosterEmails(previous, result);
      } catch (emailErr) {
        console.error('[events-api] Committee roster email dispatch failed:', emailErr);
      }

      const prevCommittees: any[] = previous?.committees || [];
      const nextCommittees: any[] = result.committees || [];

      for (const comm of nextCommittees) {
        const prevComm = prevCommittees.find((c: any) => c.id === comm.id);
        const wasCommPending = !!prevComm && COMMITTEE_PENDING_STATES.has(prevComm.approvalStatus);
        const isCommPending = COMMITTEE_PENDING_STATES.has(comm.approvalStatus);

        if (isCommPending && (!wasCommPending || prevComm.approvalStatus !== comm.approvalStatus)) {
          try {
            await fanOutAutoApproval({
              entityType: 'committee',
              entityId: comm.id,
              entityTitle: comm.name,
              eventId: result.id,
              requesterId: comm.submittedBy || '',
              requesterName: comm.submittedBy || 'A member',
              requesterEmail: comm.submittedByEmail,
              message: COMMITTEE_PENDING_MESSAGE[comm.approvalStatus],
            });
          } catch (approvalErr) {
            console.error('[events-api] Committee approval fan-out failed:', approvalErr);
          }
        } else if (wasCommPending && !isCommPending) {
          try {
            await cascadeCloseAutoApprovals('committee', comm.id, comm.rejectionReason ? 'rejected' : 'approved', comm.decidedBy);
          } catch (approvalErr) {
            console.error('[events-api] Committee approval cascade-close failed:', approvalErr);
          }
        }
      }

      // Committees removed outright (deleted, or a rejected pending_create is
      // stripped from the array rather than kept as a decided record) — purge
      // any linked approval requests so they don't linger as orphans.
      for (const prevComm of prevCommittees) {
        if (!nextCommittees.some((c: any) => c.id === prevComm.id)) {
          try {
            await deleteLinkedApprovalRequests('committee', prevComm.id);
          } catch (approvalErr) {
            console.error('[events-api] Committee approval cleanup failed:', approvalErr);
          }
        }
      }
    }

    return NextResponse.json(result);
  } catch (err: any) {
    return apiError(err, 'events-id-api-patch', 400);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    requirePermission(canDeleteEvent(actor, settings), 'You do not have permission to delete events.');
    const { id } = await params;
    let found = false;
    let deletedCommitteeIds: string[] = [];
    let deletedEventTitle = '';
    await mutateCollection('events', (current) => {
      const target = current.find((e: any) => e.id === id);
      deletedEventTitle = target?.title || '';
      deletedCommitteeIds = (target?.committees || []).map((c: any) => c.id);
      const filtered = current.filter((e: any) => e.id !== id);
      found = filtered.length < current.length;
      return filtered;
    });
    if (!found) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    // Record tombstone so an old open tab cannot resurrect the deleted event.
    await mutateCollection('deletedEventIds', (cur: any[]) =>
      isDeletedEventId(cur, id)
        ? cur
        : [{ id, deletedAt: new Date().toISOString(), deletedBy: actor.name || actor.email }, ...(cur || [])]
    );
    // Cancel pending certificate and pass emails (already-issued certificates are kept).
    await cancelPendingEventEmails(id, deletedEventTitle);
    await deleteLinkedApprovalRequests('event', id);
    await cascadeDeleteEvent(id);
    for (const committeeId of deletedCommitteeIds) {
      await deleteLinkedApprovalRequests('committee', committeeId);
    }
    return NextResponse.json({ success: true });
  } catch (err: any) {
    return apiError(err, 'events-id-api-delete', 500);
  }
}
