import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { readDb, getSyncVersion } from '@/lib/server-db';
import { requireSession } from '@/lib/session';
import {
  getAccessLevelSettingsServer,
  seesOnlyOwnForms,
  isBaseLeadership,
  isCentreHead,
  isAdvisor,
  isFaculty,
  isHeadRole,
  isSectorHead,
  isFinanceHead,
  isExecutiveRole,
  isAlumniRole,
  isOwnCreatedGuest,
  hasCap,
} from '@/lib/permissions-server';
import { visibleFormsFor, visibleSubmissionsFor, visibleApprovalRequestsFor } from '@/lib/forms-visibility';
import { apiError } from '@/lib/api-error';

// Only the collections the client actually hydrates from this poll. Everything
// else (emails, emailQueue, reset/activation tokens, email settings, certificates...)
// stays on the server: smaller payload, fewer decrypts per poll, nothing sensitive sent.
const CLIENT_SYNC_KEYS = [
  'members', 'events', 'tasks', 'ratings', 'reimbursements', 'announcements', 'forms', 'formTemplates',
  'submissions', 'designs', 'groupPolicies', 'accessLevelSettings', 'systemSettings', 'guests', 'budgets',
  'incomeSources', 'auditLogs', 'approvalRequests', 'event_passes', 'eventReports',
] as const;

function normalizeEtag(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/^W\//i, '').replace(/^"|"$/g, '').trim();
}

function getActivePoliciesForUser(policies: any[], actor: any): any[] {
  if (!actor || actor.tier === 1) return [];
  const now = new Date().toISOString();
  return (policies || []).filter((p: any) => {
    if (p?.enabled === false) return false;
    if (p?.expiresAt && p.expiresAt <= now) return false;
    if (actor.id && p.targetMemberIds?.includes(actor.id)) return true;
    if (p.targetDivisions?.length && actor.division && p.targetDivisions.includes(actor.division)) return true;
    if (p.targetTiers?.length && typeof actor.tier === 'number' && p.targetTiers.includes(actor.tier)) return true;
    if (p.targetDesignationKeyword?.trim()) {
      const kw = p.targetDesignationKeyword.trim().toLowerCase();
      if ((actor.role || '').toLowerCase().includes(kw)) return true;
    }
    return false;
  });
}

function hasModuleViewAll(policies: any[], moduleKey: string): boolean {
  return policies.some((p: any) => p.moduleAccess?.[moduleKey]?.view === 'ALL');
}

function hasModuleOwnRestriction(policies: any[], moduleKey: string): boolean {
  if (hasModuleViewAll(policies, moduleKey)) return false;
  return policies.some((p: any) => p.moduleAccess?.[moduleKey]?.view === 'OWN' || p.moduleAccess?.[moduleKey]?.edit === 'OWN');
}

export async function GET(request: Request) {
  const t0 = performance.now();
  try {
    const actor = await requireSession(request);
    const tAuth = performance.now();

    // Fast ETag check across synced collection files ONLY (email logs / emailQueue excluded).
    const dataVersion = await getSyncVersion(CLIENT_SYNC_KEYS);
    const actorFingerprint = crypto
      .createHash('sha1')
      .update(`${actor?.id || ''}|${actor?.email || ''}|${actor?.tier ?? ''}|${actor?.role || ''}|${actor?.division || ''}|${actor?.department || ''}`)
      .digest('hex')
      .slice(0, 10);
    const etag = `v1-${dataVersion}-${actorFingerprint}`;

    const url = new URL(request.url);
    const sinceParam = normalizeEtag(url.searchParams.get('since'));
    const ifNoneMatch = normalizeEtag(request.headers.get('if-none-match'));
    if ((sinceParam && sinceParam === etag) || (ifNoneMatch && ifNoneMatch === etag)) {
      const authMs = tAuth - t0;
      const totalMs = performance.now() - t0;
      return new NextResponse(null, {
        status: 304,
        headers: {
          ETag: `"${etag}"`,
          'Cache-Control': 'no-store, max-age=0',
          'Server-Timing': `auth;dur=${authMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`,
        },
      });
    }

    const db: any = await readDb(CLIENT_SYNC_KEYS as any);
    const tRead = performance.now();

    // Strip fields that must never leave the server, regardless of caller:
    // password hashes on every member record, and the sessions collection.
    const allMembers: any[] = db.members || [];
    db.members = allMembers.map((m: any) => {
      const { passwordHash, ...safe } = m;
      return { ...safe, hasPassword: !!passwordHash };
    });
    delete db.sessions;

    const settings = await getAccessLevelSettingsServer();
    const actorPolicies = getActivePoliciesForUser(db.groupPolicies || [], actor);
    const isSuper = actor?.tier === 1;
    const isCH = isCentreHead(actor, settings);
    const isAdv = isAdvisor(actor);
    const isFac = isFaculty(actor);
    const isAlumni = isAlumniRole(actor);
    const actorEmailLower = (actor?.email || '').trim().toLowerCase();
    const actorNameLower = (actor?.name || '').trim().toLowerCase();
    const actorRoleLower = (actor?.role || '').toLowerCase();
    const actorDivLower = (actor?.division || '').toLowerCase();

    // 1. Forms (Training Associates only see their own forms & responses)
    if (seesOnlyOwnForms(actor, settings)) {
      const allForms = db.forms || [];
      db.forms = visibleFormsFor(allForms, actor, settings);
      db.submissions = visibleSubmissionsFor(db.submissions || [], allForms, actor, settings);
      db.approvalRequests = visibleApprovalRequestsFor(db.approvalRequests || [], allForms, actor, settings);
    }

    // 2. Ratings — sent only to authorized reviewers, dept heads (own dept), or the member being rated.
    const canSeeAllRatings =
      isSuper ||
      isBaseLeadership(actor, settings) ||
      isCH ||
      isAdv ||
      isFac ||
      hasCap(actor, 'VIEW_ALL_REPORTS') ||
      hasCap(actor, 'CREATE_RATING') ||
      hasModuleViewAll(actorPolicies, 'RATINGS') ||
      hasModuleViewAll(actorPolicies, 'REPORTS');
    if (!canSeeAllRatings) {
      const memberDeptById = new Map<string, string>();
      const memberDeptByName = new Map<string, string>();
      for (const m of allMembers) {
        if (m?.id && m?.department) memberDeptById.set(m.id, m.department);
        if (m?.name && m?.department) memberDeptByName.set(String(m.name).toLowerCase(), m.department);
      }
      const actorDept = actor?.department || (actor?.id ? memberDeptById.get(actor.id) : '') || '';
      const isHead = isHeadRole(actor, settings);
      db.ratings = (db.ratings || []).filter((r: any) => {
        if (r?.targetId && r.targetId === actor?.id) return true;
        if (r?.targetName && actorNameLower && String(r.targetName).toLowerCase() === actorNameLower) return true;
        if (r?.raterName && actorNameLower && String(r.raterName).toLowerCase() === actorNameLower) return true;
        if (isHead && actorDept) {
          const targetDept = (r?.targetId && memberDeptById.get(r.targetId)) ||
            (r?.targetName && memberDeptByName.get(String(r.targetName).toLowerCase()));
          if (targetDept === actorDept) return true;
        }
        return false;
      });
    }

    // 3. Reimbursements — claims and bank details sent only to claimant and reviewers.
    const canSeeAllReimbursements =
      isSuper ||
      isCH ||
      isAdv ||
      isSectorHead(actor, settings) ||
      hasCap(actor, 'REIMBURSEMENTS_VIEW_ALL') ||
      hasModuleViewAll(actorPolicies, 'REIMBURSEMENTS');
    if (!canSeeAllReimbursements) {
      const isFin = isFinanceHead(actor, settings);
      db.reimbursements = (db.reimbursements || []).filter((c: any) => {
        const isOwn =
          (c?.memberEmail && actorEmailLower && String(c.memberEmail).toLowerCase() === actorEmailLower) ||
          (c?.memberId && actor?.id && c.memberId === actor.id);
        if (isOwn) return true;
        if (isFin && c?.status !== 'Pending') return true;
        return false;
      });
    }

    // 4. Budgets & income sources — sent only to authorized leadership/faculty/finance/policy holders.
    const canSeeBudgets =
      isSuper ||
      isCH ||
      isAdv ||
      isFac ||
      isExecutiveRole(actor) ||
      isFinanceHead(actor, settings) ||
      hasCap(actor, 'PROPOSE_BUDGET') ||
      hasCap(actor, 'MANAGE_BUDGET') ||
      hasModuleViewAll(actorPolicies, 'BUDGET');
    if (!canSeeBudgets) {
      db.budgets = [];
      db.incomeSources = [];
    }

    // 5. Guests — Faculty Ambassadors no longer get standing Guest Directory access.
    const isFacultyAmbassador = actorRoleLower.includes('faculty ambassador');
    const isExecWithoutFA =
      !isFacultyAmbassador &&
      (actorRoleLower.includes('president') ||
        actorRoleLower.includes('vice president') ||
        actorRoleLower.includes('chief coordinator') ||
        (actorRoleLower.includes('general secretary') && !actorRoleLower.includes('senior')));
    const isAdvisoryBoard = actorDivLower.includes('advisory') || actor?.tier === 4;
    const hasGuestViewAllPolicy = hasModuleViewAll(actorPolicies, 'GUEST_DIRECTORY');
    const hasGuestOwnPolicy = hasModuleOwnRestriction(actorPolicies, 'GUEST_DIRECTORY');
    const hasGuestEditPolicy = actorPolicies.some((p: any) => !!p.moduleAccess?.GUEST_DIRECTORY?.edit && p.moduleAccess.GUEST_DIRECTORY.edit !== 'NONE');
    const hasStandingGuestAccess =
      !isAlumni && (isSuper || isCH || isFac || isExecWithoutFA || isAdvisoryBoard);

    if (isSuper) {
      // Super User always sees all guests.
    } else if (hasGuestOwnPolicy) {
      // Explicit OWN policy always wins over standing access.
      db.guests = (db.guests || []).filter((g: any) => isOwnCreatedGuest(g, actor));
    } else if (hasStandingGuestAccess || hasGuestViewAllPolicy || hasCap(actor, 'GUEST_DIRECTORY_ACCESS')) {
      // Standing roles + explicit ALL view grants see full list.
    } else if (hasGuestEditPolicy) {
      db.guests = (db.guests || []).filter((g: any) => isOwnCreatedGuest(g, actor));
    } else {
      db.guests = [];
    }

    // 6. Audit logs — Super Users and Centre Head only.
    if (!isSuper && !isCH) {
      db.auditLogs = [];
    }

    // 7. Tasks — hide unapproved/rejected from unrelated users; enforce role-based visibility.
    const canSeeAllTasks =
      isSuper ||
      (typeof actor?.tier === 'number' && actor.tier <= 4) ||
      isFac ||
      actorDivLower === 'core committee' ||
      actorDivLower.includes('advisory') ||
      actorRoleLower.includes('president') ||
      actorRoleLower.includes('vice president') ||
      actorRoleLower.includes('chief coordinator') ||
      hasCap(actor, 'TASKS_VIEW_ALL') ||
      hasModuleViewAll(actorPolicies, 'TASKS');

    const eventsById = new Map<string, any>();
    for (const ev of db.events || []) {
      if (ev?.id) eventsById.set(ev.id, ev);
    }

    db.tasks = (db.tasks || []).filter((t: any) => {
      const isPendingOrRejected = t?.approvalStatus === 'pending_create' || t?.approvalStatus === 'rejected';
      const isSubmitter = !!t?.submittedByEmail && !!actorEmailLower && String(t.submittedByEmail).toLowerCase() === actorEmailLower;
      const isDesignatedApprover = !!t?.approverMemberId && !!actor?.id && t.approverMemberId === actor.id;
      const isCreator = !!t?.creatorName && !!actorNameLower && String(t.creatorName).toLowerCase() === actorNameLower;

      if (isPendingOrRejected && !isSuper && !isCH && !isSubmitter && !isDesignatedApprover && !isCreator) {
        return false;
      }
      if (canSeeAllTasks) return true;
      if (isSubmitter || isDesignatedApprover || isCreator) return true;

      if (t?.assigneeType === 'committee' && actor?.id) {
        const targetEvents = t.eventId ? [eventsById.get(t.eventId)].filter(Boolean) : (db.events || []);
        const inCommittee = targetEvents.some((e: any) =>
          (e.committees || []).some(
            (c: any) =>
              (c.id === t.eventCommitteeId || (c.name || '').toLowerCase() === (t.assignee || '').toLowerCase()) &&
              ((c.memberIds || []).includes(actor.id) || c.leadMemberId === actor.id)
          )
        );
        if (inCommittee) return true;
      }

      return Boolean(
        (t?.assignee && actorNameLower && String(t.assignee).toLowerCase() === actorNameLower) ||
        (t?.assigneeEmail && actorEmailLower && String(t.assigneeEmail).toLowerCase() === actorEmailLower) ||
        (t?.assigneeId && actor?.id && t.assigneeId === actor.id) ||
        (actor?.id && Array.isArray(t?.assigneeIds) && t.assigneeIds.includes(actor.id))
      );
    });

    db.etag = etag;

    const authMs = tAuth - t0;
    const readMs = tRead - tAuth;
    const totalMs = performance.now() - t0;
    if (totalMs > 500) {
      console.warn(`[api/data] Slow poll: auth=${authMs.toFixed(0)}ms read=${readMs.toFixed(0)}ms total=${totalMs.toFixed(0)}ms`);
    }

    return NextResponse.json(db, {
      headers: {
        ETag: `"${etag}"`,
        'Cache-Control': 'no-store, max-age=0',
        'Server-Timing': `auth;dur=${authMs.toFixed(1)}, dbread;dur=${readMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`,
      },
    });
  } catch (err: any) {
    return apiError(err, 'data-api-get');
  }
}
