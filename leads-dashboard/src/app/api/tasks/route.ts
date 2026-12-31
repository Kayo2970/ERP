import { NextResponse } from 'next/server';
import { readCollection, mutateCollection } from '@/lib/server-db';
import { enqueueTaskEmailNotification, resolveTaskEmailRecipients } from '@/lib/task-email-queue';
import { fanOutAutoApproval, resolveCustomApprovalPanel } from '@/lib/approval-sync';
import { requireSession } from '@/lib/session';
import { apiError } from '@/lib/api-error';
import { gateTaskAction, taskEditKeys, holdEditForApproval, stampPendingCreate, isSystemTask, isPendingState } from '@/lib/approval-gate';
import {
  getAccessLevelSettingsServer,
  canCreateTask,
  canEditTask,
  canViewAllTaskDeadlines,
  canApprovePendingTask,
  isModuleBlocked,
  isModuleViewOnly,
  moduleViewOverride,
  isCentreHead,
  isBaseLeadership,
  isAdvisor,
  isFaculty,
  isCoreCommitteeTier,
  isAdvisoryBoard,
  isPresident,
  isVicePresident,
  isChiefCoordinator,
  isHeadOfEvents,
  isEventsHeadGgCampus,
  isEventsHeadRtcCampus,
  isTaskAssignee,
  isSocialMediaPostTask,
  isSocialMediaHeadOrSrHead,
} from '@/lib/permissions-server';

const PENDING_APPROVAL_MESSAGE: Record<string, string> = {
  pending_create: 'This task needs sign-off from the Centre Head, Advisor, or GG Campus Events Head before it is allotted.',
  pending_edit: 'An edit to this task needs sign-off from the Centre Head, Advisor, or GG Campus Events Head.',
};

export async function GET(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    if (isModuleBlocked(actor, 'TASKS')) return NextResponse.json([]);

    const items = await readCollection<any>('tasks');
    if (actor.tier === 1) return NextResponse.json(items);

    const viewOverride = moduleViewOverride(actor, 'TASKS');
    const canSeeAll =
      viewOverride !== 'OWN' &&
      (canViewAllTaskDeadlines(actor, settings) ||
        isFaculty(actor) ||
        isCoreCommitteeTier(actor, settings) ||
        isAdvisoryBoard(actor) ||
        isAdvisor(actor) ||
        isPresident(actor) ||
        isVicePresident(actor) ||
        isChiefCoordinator(actor));

    const actorEmailLower = actor.email ? actor.email.toLowerCase() : '';
    const visible: any[] = [];
    for (const t of items) {
      const isPendingOrRejected =
        t.approvalStatus === 'pending_create' ||
        t.approvalStatus === 'pending_edit' ||
        t.approvalStatus === 'rejected';
      const isSubmitter =
        (actorEmailLower && t.submittedByEmail && String(t.submittedByEmail).toLowerCase() === actorEmailLower) ||
        (actor.name && t.creatorName === actor.name);

      if (isPendingOrRejected) {
        if (isSubmitter || canApprovePendingTask(t, actor, settings)) {
          visible.push(t);
        }
        continue;
      }

      if (canSeeAll) {
        visible.push(t);
        continue;
      }

      if (
        isSubmitter ||
        (isSocialMediaPostTask(t) && isSocialMediaHeadOrSrHead(actor)) ||
        (await isTaskAssignee(t, actor))
      ) {
        visible.push(t);
      }
    }
    return NextResponse.json(visible);
  } catch (err: any) {
    return apiError(err, 'tasks-api-get', 500);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    const item = await request.json();
    // Chain of command: decided on the server from the stored Group Policies, not from the flags the browser sent.
    const stored = (await readCollection<any>('tasks')).find((t: any) => t.id === item.id);
    if (!stored) {
      if (!isSystemTask(item)) {
        if (actor.tier !== 1 && (isModuleViewOnly(actor, 'TASKS') || !canCreateTask(actor, settings))) {
          return NextResponse.json({ error: "You don't have permission to create tasks." }, { status: 403 });
        }
        // Never trust an approvalStatus the browser put on a NEW record.
        delete item.approvalStatus;
        delete item.decidedBy;
        delete item.decidedAt;
        const gate = await gateTaskAction(actor, 'CREATE');
        if (gate.requiresApproval) stampPendingCreate(item, gate, actor);
      }
    } else {
      // POST with an existing id replaces the record: it cannot decide a pending task, and content changes go through the edit gate
      if (!isSystemTask(stored) && !isSystemTask(item)) {
        const actorEmailLower = actor.email ? actor.email.toLowerCase() : '';
        const isCreator =
          (actor.name && stored.creatorName === actor.name) ||
          (actorEmailLower && stored.submittedByEmail && String(stored.submittedByEmail).toLowerCase() === actorEmailLower);
        const canModify =
          actor.tier === 1 ||
          isCentreHead(actor, settings) ||
          isBaseLeadership(actor, settings) ||
          isHeadOfEvents(actor) ||
          isEventsHeadGgCampus(actor) ||
          isEventsHeadRtcCampus(actor) ||
          canEditTask(actor, settings) ||
          isCreator ||
          (isSocialMediaPostTask(stored) && isSocialMediaHeadOrSrHead(actor)) ||
          (await isTaskAssignee(stored, actor));
        if (actor.tier !== 1 && isModuleViewOnly(actor, 'TASKS')) {
          return NextResponse.json({ error: 'Tasks are view-only for your account.' }, { status: 403 });
        }
        if (!canModify) {
          return NextResponse.json({ error: "You don't have permission to modify this task." }, { status: 403 });
        }
      }
      const bookkeeping = ['approvalStatus', 'pendingChange', 'submittedBy', 'submittedByEmail', 'approverType', 'approverMemberId', 'approverPolicyTagId', 'approvalPolicyName', 'approverName', 'decidedBy', 'decidedAt', 'rejectionReason'];
      const keys = taskEditKeys(item).filter((k) => JSON.stringify(stored[k]) !== JSON.stringify(item[k]));
      for (const k of bookkeeping) { if (k in stored) item[k] = stored[k]; else delete item[k]; }
      if (keys.length > 0 && !isPendingState(stored.approvalStatus) && !isSystemTask(stored)) {
        const gate = await gateTaskAction(actor, 'EDIT');
        if (gate.requiresApproval) {
          const upd: Record<string, any> = {};
          for (const k of keys) upd[k] = item[k];
          holdEditForApproval(stored, upd, keys, gate, actor);
          const base = { ...stored };
          for (const k of Object.keys(item)) delete item[k];
          Object.assign(item, base, upd);
        }
      }
    }
    const updated = await mutateCollection('tasks', (current) => {
      const idx = current.findIndex((t: any) => t.id === item.id);
      if (idx >= 0) {
        const copy = [...current];
        copy[idx] = item;
        return copy;
      }
      return [item, ...current];
    });
    const created = updated.find((t: any) => t.id === item.id);

    // Route the built-in Group Policy approval gate on this task (see
    // getTaskApprovalRequirement in permissions.ts) into the Approvals
    // module, mirroring the same treatment given to Events. A
    // SPECIFIC_MEMBER/POLICY_TAG approver is resolved to its own custom
    // panel instead of the default trio, so a named faculty/advisor
    // approver actually gets notified.
    if (
      created &&
      (created.approvalStatus === 'pending_create' || created.approvalStatus === 'pending_edit')
    ) {
      try {
        const customPanel = created.approverType && created.approverType !== 'CENTER_HEAD'
          ? await resolveCustomApprovalPanel(created.approverType, created.approverMemberId, created.approverPolicyTagId)
          : undefined;
        await fanOutAutoApproval({
          entityType: 'task',
          entityId: created.id,
          entityTitle: created.title,
          eventId: created.eventId,
          requesterId: created.submittedBy || '',
          requesterName: created.submittedBy || 'A member',
          requesterEmail: created.submittedByEmail,
          message: PENDING_APPROVAL_MESSAGE[created.approvalStatus],
          customPanel,
        });
      } catch (approvalErr) {
        console.error('[tasks-api] Approval fan-out failed:', approvalErr);
      }
    }

    // Queue task email notification(s) with 10-minute quiet buffer — resolved
    // per assigneeType so committee/group tasks reach every member on them,
    // not just a single-assignee 'individual' task.
    if (created) {
      try {
        const members = await readCollection('members');
        const events = await readCollection('events');
        const recipients = resolveTaskEmailRecipients(created, members as any, events as any);

        for (const recipient of recipients) {
          await enqueueTaskEmailNotification({
            id: created.id,
            title: created.title,
            event: created.event || created.eventName,
            dueDate: created.dueDate,
            creatorName: created.creatorName || created.assignerName,
            assigneeEmail: recipient.email,
            assigneeName: recipient.name,
          });
        }
      } catch (emailErr) {
        console.error('[tasks-api] Failed to enqueue task notification:', emailErr);
      }
    }

    return NextResponse.json(created, { status: 201 });
  } catch (err: any) {
    return apiError(err, 'tasks-api-post', 400);
  }
}
