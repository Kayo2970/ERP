/**
 * permissions.ts — Centralized role/access checks for the LEADS dashboard.
 *
 * Built on top of the real data model already in production:
 *   - `Member.tier` (1 = Super User ... 7 = Alumni)
 *   - `Member.division` ('Advisory Board' | 'Core Committee' | 'Training Associate' | 'Alumni')
 *   - `Member.department` (real department name, e.g. "Design and Social Media")
 *   - "Head" designation expressed as a role-string convention: any role containing
 *     the word "Head" (e.g. "Head of Events", "Logistics Head", "Head Design and
 *     Social Media") — there is no separate designations array.
 *
 * There is no session-scoped "current user" object here; every function takes the
 * user explicitly so it works the same in pages, modals, and background sync code.
 */
import { Member, Guest, TaskItem, RatingItem, ReimbursementItem, BudgetItem, ProcurementRequestItem, GroupPolicy, EventItem, PublicFormItem, ModuleAccessKey, getMembers, getGroupPolicies, getAccessLevelSettings, canViewTask, isTaskAssignee } from './local-data';

export type SessionUser = {
  id?: string;
  name: string;
  email: string;
  tier: number;
  division?: string;
  committee?: string;
  department?: string;
  role?: string;
} | null | undefined;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Convert a bare date string (YYYY-MM-DD) to the end of that day in India
 * Standard Time (IST, UTC+05:30), i.e. 23:59:59.999+05:30 as an ISO string.
 * Prevents policies from expiring at 5:29 AM IST the next morning.
 */
export function endOfDayIST(dateStr: string): string {
  const s = (dateStr || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  const d = new Date(`${s}T23:59:59.999+05:30`);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

/** Exact case-insensitive job title match (trimmed). */
export function isExactJobTitleMatch(role: string, keyword: string): boolean {
  return (role || '').trim().toLowerCase() === (keyword || '').trim().toLowerCase();
}

/** True for Faculty Ambassador roles — always treated as students, never as Faculty. */
export function isFacultyAmbassador(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return role.includes('faculty ambassador');
}

/** True for Advisory Board members (division, tier 4, or role containing "advisory"). */
export function isAdvisoryBoard(user: SessionUser): boolean {
  if (!user) return false;
  const division = ((user as any)?.division || '').toLowerCase();
  const role = ((user as any)?.role || '').toLowerCase();
  return division === 'advisory board' || user.tier === 4 || role.includes('advisory');
}

/** Vice President specifically (not plain President). */
export function isVicePresident(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return role.includes('vice president');
}

/** Capabilities & modules that only Super User, Centre Head, or Advisor may grant. */
export const PRIVILEGED_ESCALATION_CAPABILITIES = ['MANAGE_BACKUP', 'MANAGE_GROUP_POLICIES'] as const;
export const PRIVILEGED_ESCALATION_MODULES: ModuleAccessKey[] = ['BACKUP', 'POLICIES'];

/** Only Super User, Centre Head, or Advisor can grant Backup & Restore or Group Policies rights. */
export function canGrantPrivilegedAccess(user: SessionUser): boolean {
  if (!user) return false;
  return isSuperUser(user) || isCentreHead(user) || isAdvisor(user);
}

/** Check if user holds an executive role: President, Vice President, Chief
 *  Coordinator, or Faculty Ambassador (Core Committee/Advisory Board — see
 *  directory/page.tsx's CorePosition options). */
export function isExecutiveRole(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return role.includes('president') || role.includes('vice president') || role.includes('chief coordinator') || role.includes('faculty ambassador');
}

/** President specifically (not Vice President) — used to resolve who gets
 *  cc'd on the approved-event-report email. Matches "President" and the
 *  Advisory Board's "Senior President" variant. */
export function isPresident(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return role.includes('president') && !role.includes('vice');
}

/**
 * The Core Committee's "General Secretary" position (see directory/page.tsx's
 * CorePosition options) — a student-level role, tier 5, distinct from the
 * Advisory Board's senior variant. This is who the Event Report module lets
 * submit a report for an event.
 */
export function isGeneralSecretary(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return user.tier === 5 && role.includes('general secretary') && !role.includes('senior');
}

/** Check if user is a Chief Coordinator. */
export function isChiefCoordinator(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return role.includes('chief coordinator');
}

/** Who may submit an event report — the General Secretary, Chief Coordinator, Super User, or someone granted EVENT_REPORTS submit/edit permission. */
export function canSubmitEventReport(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'EVENT_REPORTS') === 'NONE') return false;
  if (resolveModuleEditOverride(user, 'EVENT_REPORTS') === 'ALL' || resolveModuleEditOverride(user, 'EVENT_REPORTS') === 'OWN') return true;
  if (hasCapability(user, 'EVENT_REPORTS_SUBMIT')) return true;
  return isGeneralSecretary(user) || isChiefCoordinator(user);
}

/** Who reviews/approves a pending event report — Centre Head (which already
 *  folds in Advisor, see isCentreHead), GG Campus Events Head, or someone holding
 *  EVENT_REPORTS_REVIEW capability. */
export function canReviewEventReports(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (hasCapability(user, 'EVENT_REPORTS_REVIEW')) return true;
  if (resolveModuleEditOverride(user, 'EVENT_REPORTS') === 'ALL') return true;
  return isCentreHead(user) || isEventsHeadGgCampus(user);
}

/** Who may score a submitted event report — reviewers always can; EVENT_REPORTS_SCORE lets a policy grant scoring alone. */
export function canScoreEventReports(user: SessionUser): boolean {
  if (!user) return false;
  return canReviewEventReports(user) || hasCapability(user, 'EVENT_REPORTS_SCORE');
}

/** Who may act on a design's pending proofread request — an explicitly assigned
 *  faculty proofreader, Centre Head, Advisor, GG Campus Events Head, Faculty, or Super User. */
export function canReviewDesignProofread(user: SessionUser, design?: { assignedProofreaderIds?: string[]; assignedProofreaderEmail?: string; assignedProofreaderId?: string }): boolean {
  if (!user) return false;
  if (isChiefAdvisor(user)) return false; // view-only — never an editing/approval action
  if (design?.assignedProofreaderIds && user.id && design.assignedProofreaderIds.includes(user.id)) return true;
  if (design?.assignedProofreaderEmail && design.assignedProofreaderEmail === user.email) return true;
  if (design?.assignedProofreaderId && user.id && design.assignedProofreaderId === user.id) return true;
  return isCentreHead(user) || isEventsHeadGgCampus(user) || isFaculty(user) || user.tier === 1;
}

/**
 * Full standing access to the Event Report module — Centre Head/Advisor, GG Campus
 * Events Head, General Secretary, Chief Coordinator/President/VP, Super
 * User, or someone holding Group Policy capability or moduleAccess grants.
 */
export function canViewEventReports(user: SessionUser): boolean {
  if (!user) return false;
  return (
    canReviewEventReports(user) ||
    canSubmitEventReport(user) ||
    isGeneralSecretary(user) ||
    isChiefCoordinator(user) ||
    isExecutiveRole(user) ||
    user.tier === 1 ||
    hasCapability(user, 'EVENT_REPORTS_SUBMIT') ||
    hasCapability(user, 'EVENT_REPORTS_VIEW_ALL') ||
    hasCapability(user, 'EVENT_REPORTS_REVIEW') ||
    hasCapability(user, 'EVENT_REPORTS_SCORE') ||
    hasModuleViewAllGrant(user, 'EVENT_REPORTS')
  );
}

/** Check if user holds Alumni role/tier. */
export function isAlumniRole(user: SessionUser): boolean {
  if (!user) return false;
  const division = ((user as any)?.division || '').toLowerCase();
  const role = ((user as any)?.role || '').toLowerCase();
  return user.tier === 7 || division.includes('alumni') || role.includes('alumni');
}

/** Build a whole-word, case-insensitive matcher for one configured keyword. */
function keywordMatches(text: string, keyword: string): boolean {
  const kw = keyword.trim();
  if (!kw) return false;
  return new RegExp(`\\b${escapeRegex(kw)}\\b`, 'i').test(text);
}

/** Build a whole-word, case-insensitive matcher for a comma-separated list of phrases. */
function anyKeywordMatches(text: string, keywords: string): boolean {
  return keywords
    .split(',')
    .map(k => k.trim())
    .filter(Boolean)
    .some(k => new RegExp(`\\b${escapeRegex(k)}\\b`, 'i').test(text));
}

/**
 * True for any member whose role string contains the configured "Head"
 * keyword (default "head", whole-word, case-insensitive) — covers "Head of
 * Events", "Logistics Head", "Head Design and Social Media", "Centre Head",
 * etc. The keyword itself is editable by the Super User (see
 * getAccessLevelSettings / the Group Policies page's Built-in Access Rules
 * panel) instead of being fixed in code.
 */
export function isHeadRole(user: SessionUser): boolean {
  const role = (user as any)?.role;
  if (!user || typeof role !== 'string') return false;
  return keywordMatches(role, getAccessLevelSettings().headKeyword);
}

/** Check if user holds the tag of Sector Head (Centre Head / Sector Head / Department Head / Base Leadership). */
export function isSectorHead(user: SessionUser): boolean {
  if (!user) return false;
  const role = (user as any)?.role || '';
  const settings = getAccessLevelSettings();
  const isSectorOrCentreHead = anyKeywordMatches(role, settings.sectorHeadKeywords);
  const isGeneralHead = isHeadRole(user) && !keywordMatches(role, settings.financeKeyword);
  return user.tier <= settings.sectorHeadMaxTier || isSectorOrCentreHead || isGeneralHead || hasCapability(user, 'APPROVE_REIMBURSEMENTS_SECTOR');
}

/** Check if user holds the tag of Finance Head (Finance Head / Finance Lead / Finance Department). */
export function isFinanceHead(user: SessionUser): boolean {
  if (!user) return false;
  const role = (user as any)?.role || '';
  const dept = user.department || resolveMember(user)?.department || '';
  const financeKeyword = getAccessLevelSettings().financeKeyword;
  const isFinanceRole = keywordMatches(role, financeKeyword);
  const isFinanceDept = keywordMatches(dept, financeKeyword);
  // tier === 1 (the true Super User) is deliberately hardcoded, never configurable —
  // see AccessLevelSettings' doc comment for why.
  return user.tier === 1 || isFinanceRole || isFinanceDept || hasCapability(user, 'APPROVE_REIMBURSEMENTS_FINANCE');
}

/** Base leadership: tier <= the configured threshold (default 3) — Super User, Centre Head, Head of Events. */
export function isBaseLeadership(user: SessionUser): boolean {
  return !!user && user.tier <= getAccessLevelSettings().baseLeadershipMaxTier;
}

/** Core Committee: tier === the configured value (default 5). */
export function isCoreCommitteeTier(user: SessionUser): boolean {
  return !!user && user.tier === getAccessLevelSettings().coreCommitteeTier;
}

/** Check if user is Super User (tier 1 or role contains Super User). */
export function isSuperUser(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return user.tier === 1 || role.includes('super user') || role.includes('superuser');
}

/** Check if user is an Advisor (role contains advisor or division is Advisory Board). */
/**
 * The "Chief Advisor" Faculty position (directory/page.tsx's FacultyPosition
 * options) — a deliberately view-only designation, never to be confused
 * with the real, edit-capable "Advisor" position despite the role text
 * containing the word "Advisor". isAdvisor() and isCentreHead() below both
 * explicitly exclude this check's match before doing their own "advisor"
 * keyword matching, so a Chief Advisor never inherits either position's
 * privileges.
 */
export function isChiefAdvisor(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return role.includes('chief advisor');
}

export function isAdvisor(user: SessionUser): boolean {
  if (!user) return false;
  if (isSuperUser(user)) return false;
  if (isChiefAdvisor(user)) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  const division = ((user as any)?.division || '').toLowerCase();
  return keywordMatches(role, 'advisor') || role.includes('advisor') || division.includes('advisory');
}

/** Check if user is Centre Head (Super User tier 1, or tier <= 2 / Centre Head / Advisor designation). */
export function isCentreHead(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (isChiefAdvisor(user)) return false;
  const role = (user as any)?.role || '';
  const settings = getAccessLevelSettings();
  // Whole-word match on "advisor" so "Faculty Advisor" qualifies but "Advisory
  // Board Member" does not (a raw substring check would wrongly match
  // "Advisory" too, since it starts with the letters "advisor").
  return user.tier <= settings.sectorHeadMaxTier || anyKeywordMatches(role, settings.sectorHeadKeywords) || keywordMatches(role, 'advisor');
}

/**
 * Download an event's details plus the details of every student in it (CSV).
 * Always allowed for Super User, Centre Head and Advisor; anyone else needs the
 * EVENT_EXPORT capability through a Group Policy. Exported data includes
 * personal contact info, so the Chief Advisor's view-only restriction is
 * irrelevant here — it's a read, and isCentreHead/isAdvisor decide the rest.
 */
export function canExportEventDetails(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1 || isCentreHead(user) || isAdvisor(user)) return true;
  return hasCapability(user, 'EVENT_EXPORT');
}

/** Check if user holds the designation of Head of Events (or Events Head). */
export function isHeadOfEvents(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  return role.includes('head of event') || role.includes('head of events') || role.includes('events head');
}

/** Check if user is Events Head for GG Campus or holds Tier 2.5 leadership. */
export function isEventsHeadGgCampus(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  if (role.includes('finance')) return false;
  if (user.tier === 2.5) return true;
  const committee = ((user as any)?.committee || '').toLowerCase();
  const campus = ((user as any)?.memberCampus || (user as any)?.campus || '').toLowerCase();
  return (role.includes('events head') && role.includes('gg')) || 
         (role.includes('head of events') && role.includes('gg')) ||
         (role.includes('events') && role.includes('gg campus')) ||
         ((committee.includes('gg campus') || campus.includes('gg')) && isHeadOfEvents(user));
}

/**
 * Whether `user` is trusted to create event committees / allot their student
 * rosters immediately, with no sign-off needed — and, symmetrically, who is
 * allowed to approve someone else's pending committee action. Deliberately
 * fixed to just these two roles rather than reusing isBaseLeadership (which
 * would also cover President/Vice President): those two roles CAN create
 * events and edit them without approval, but their committee creation and
 * student allotment specifically must still be signed off by Centre Head or
 * GG Campus Head of Events.
 */
export function isCommitteeApprover(user: SessionUser): boolean {
  return isCentreHead(user) || isEventsHeadGgCampus(user);
}

/** Check if user is Events Head for RTC Campus. */
export function isEventsHeadRtcCampus(user: SessionUser): boolean {
  if (!user) return false;
  const role = ((user as any)?.role || '').toLowerCase();
  const committee = ((user as any)?.committee || '').toLowerCase();
  const campus = ((user as any)?.memberCampus || (user as any)?.campus || '').toLowerCase();
  return (role.includes('events head') && role.includes('rtc')) || 
         (role.includes('head of events') && role.includes('rtc')) ||
         (role.includes('events') && role.includes('rtc campus')) ||
         ((committee.includes('rtc campus') || campus.includes('rtc')) && isHeadOfEvents(user));
}

/**
 * Manually (re-)send a task's "this has been allotted to you" assignment
 * email on demand — see POST /api/tasks/[id]/notify. Deliberately hard-
 * restricted to exactly these three roles with no Group Policy capability
 * escape hatch, unlike most of this file's other checks — isCentreHead
 * already covers Super User (tier 1), so this only needs one extra check
 * for Advisor.
 */
export function canSendTaskAllotmentEmail(user: SessionUser): boolean {
  return isCentreHead(user) || isAdvisor(user);
}

/** Request a social-media post task for a festival/holiday — leadership, any Head role, Faculty, or a FESTIVALS_MANAGE grant. Previously ungated (anyone could trigger this). */
export function canManageFestivals(user: SessionUser): boolean {
  if (!user) return false;
  return isBaseLeadership(user) || isHeadRole(user) || isFaculty(user) || hasCapability(user, 'FESTIVALS_MANAGE');
}

/**
 * Multi-reviewer evaluation rule: Super User, Centre Head, Advisor, and GG Campus Events Head
 * can each submit independent evaluations for a task deliverable, and the score shown is the
 * live average of all submitted reviews. A Design Portal deliverable task (`isDesignDeliverable`)
 * also allows the Design Head to rate.
 */
export function canEvaluateEventStudent(user: SessionUser, eventCampus?: string, isDesignDeliverable?: boolean): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (isDesignDeliverable && isDesignHead(user)) return true;
  return isSuperUser(user) || isAdvisor(user) || isCentreHead(user) || isEventsHeadGgCampus(user) || user.tier === 2.5 || hasCapability(user, 'CREATE_RATING');
}

/**
 * Checks whether a task is eligible for ratings & evaluation.
 * Procurement tasks and administrative approval requests are strictly excluded
 * from ratings and reviews.
 */
export function isTaskRatable(task: { workflowType?: string; isProcurement?: boolean; procurementId?: string; title?: string } | null | undefined): boolean {
  if (!task) return false;
  if (task.workflowType === 'holiday_social_approval' || task.workflowType === 'procurement' || task.isProcurement || task.procurementId) return false;
  if (typeof task.title === 'string' && /procure items|procurement/i.test(task.title)) return false;
  return true;
}

/** The fixed reviewer slots a rating submission fills. */
export type RatingReviewerRole = 'SUPER_USER' | 'CENTRE_HEAD' | 'ADVISOR' | 'GG_HEAD' | 'DESIGN_HEAD';

/**
 * Resolves which reviewer slot `user` fills when submitting a rating —
 * SUPER_USER, CENTRE_HEAD, ADVISOR, and GG_HEAD are the evaluators averaged together
 * for student deliverables. DESIGN_HEAD is the design-deliverable lane.
 */
export function resolveRatingReviewerRole(user: SessionUser, isDesignDeliverable?: boolean): RatingReviewerRole | null {
  if (!user) return null;
  if (isSuperUser(user)) return 'SUPER_USER';
  if (isAdvisor(user)) return 'ADVISOR';
  if (isCentreHead(user)) return 'CENTRE_HEAD';
  if (isEventsHeadGgCampus(user) || user.tier === 2.5) return 'GG_HEAD';
  if (isDesignDeliverable && isDesignHead(user)) return 'DESIGN_HEAD';
  return null;
}

/** Check if user is a Design Head (Head role + Design department/role). */
export function isDesignHead(user: SessionUser): boolean {
  if (!user) return false;
  if (isCentreHead(user)) return true; // Super User, Centre Head, and Advisor all have design review authority
  const role = ((user as any)?.role || '').toLowerCase();
  const dept = (user.department || resolveMember(user)?.department || '').toLowerCase();
  const isDesign = role.includes('design') || dept.includes('design') || role.includes('social media') || dept.includes('social media');
  return isHeadRole(user) && isDesign;
}

/**
 * Canva Link Library (Design Portal): the standalone directory of every
 * design-brief task's Canva reference link, including CSV export/import.
 * Deliberately the exact same roster as design review authority — Design
 * Head, Centre Head, Advisor, and Super User — isDesignHead() already folds
 * in the latter three via isCentreHead(), so this is just a named alias for
 * that check kept separate in case the two ever need to diverge.
 */
export function canManageCanvaLibrary(user: SessionUser): boolean {
  return isDesignHead(user);
}

/** Resolve the full Member record for a session user (persona objects are a subset of Member). */
function resolveMember(user: SessionUser): Member | undefined {
  if (!user) return undefined;
  const members = getMembers();
  return (
    (user.id && members.find(m => m.id === user.id)) ||
    members.find(m => m.email.toLowerCase() === user.email.toLowerCase())
  );
}

/**
 * Group Policy Management — dynamic, Super User-managed access control.
 *
 * A fixed catalog of grantable capabilities, split at resource+action grain
 * (Events and Tasks each get CREATE/EDIT/DELETE/VIEW_ALL) so a policy can grant
 * exactly one slice of access — e.g. "create events" without also granting
 * "delete events" or "view everyone's events." Every capability key here maps
 * to an existing `can*` check below via `hasCapability()`, so a Group Policy
 * grant has the exact same effect as the hardcoded tier/role rules already
 * covering that action — it's an additional grant path, never a replacement.
 */
export const CAPABILITY_CATALOG: { key: string; label: string; description: string; module: string }[] = [
  { key: 'EVENTS_CREATE', label: 'Create Events', description: 'Create new events and their sub-committees.', module: 'Events' },
  { key: 'EVENTS_EDIT', label: 'Edit Events', description: "Edit any existing event's details.", module: 'Events' },
  { key: 'EVENTS_DELETE', label: 'Delete Events', description: 'Delete any event.', module: 'Events' },
  { key: 'EVENTS_VIEW_ALL', label: 'View All Events', description: 'See every event, not just ones created by or listing this person.', module: 'Events' },
  { key: 'EVENT_EXPORT', label: 'Download Event & Participant Details', description: 'Download an event\'s details together with the details of every student in it (committees, roles, contact info) as a CSV — from the Events page and the Members Directory. Centre Head, Advisor, and Super User always have this.', module: 'Events' },
  { key: 'FESTIVALS_MANAGE', label: 'Manage Festivals', description: 'Create, edit, and organize festival schedules and events.', module: 'Festivals' },
  { key: 'TASKS_CREATE', label: 'Create Tasks', description: 'Assign new tasks to individuals or committees.', module: 'Tasks' },
  { key: 'TASKS_EDIT', label: 'Edit Tasks', description: 'Edit any existing task.', module: 'Tasks' },
  { key: 'TASKS_DELETE', label: 'Delete Tasks', description: 'Delete any task.', module: 'Tasks' },
  { key: 'TASKS_VIEW_ALL', label: 'View All Tasks', description: "See every task, not just this person's own or their department's.", module: 'Tasks' },
  { key: 'DECIDE_TASK_EXTENSION', label: 'Decide Task Extensions', description: 'Approve or reject a Pending Extension request on a task.', module: 'Tasks' },
  { key: 'EDIT_DIRECTORY', label: 'Edit Own Directory Records', description: 'One-time edit of a member record this person personally added — never adding, removing, or bulk-managing the roster. That stays locked to Centre Head, Advisor, and Super User and cannot be delegated here.', module: 'Members Directory' },
  { key: 'VIEW_FULL_DIRECTORY', label: 'View Full Directory', description: 'See the entire member roster, not just their own profile.', module: 'Members Directory' },
  { key: 'TERMINATE_MEMBER', label: 'Terminate/Reactivate Members', description: 'Terminate or reactivate any member account.', module: 'Members Directory' },
  { key: 'GUEST_DIRECTORY_ACCESS', label: 'Access Guest Directory', description: 'Open the Guest Directory module at all (visiting-card contacts) — same baseline as Centre Head/Faculty/Executive get by default.', module: 'Guest Directory' },
  { key: 'GUEST_DIRECTORY_DELETE', label: 'Delete Guest Records', description: 'Remove any guest from the Guest Directory, not just ones they added.', module: 'Guest Directory' },
  { key: 'VISITING_CARD_ACCESS', label: 'Access Visiting Cards', description: 'Access and manage digital keycards and scanned visiting cards.', module: 'Visiting Card' },
  { key: 'VIEW_ALL_DESIGNS', label: 'View All Design Submissions', description: 'See every submission in the Design Portal, not just their own.', module: 'Design Portal' },
  { key: 'DESIGN_STYLE_APPROVE', label: 'Style Approve/Reject Designs', description: 'Approve or reject a design submission on the Style Review step.', module: 'Design Portal' },
  { key: 'DESIGN_DELETE', label: 'Delete Design Submissions', description: 'Delete any design submission, not just their own.', module: 'Design Portal' },
  { key: 'APPROVE_REIMBURSEMENTS_SECTOR', label: 'Approve Reimbursements (Sector Head stage)', description: 'First-pass reimbursement review and approval.', module: 'Reimbursements' },
  { key: 'APPROVE_REIMBURSEMENTS_FINANCE', label: 'Approve Reimbursements (Finance Head stage)', description: 'Final-stage reimbursement approval.', module: 'Reimbursements' },
  { key: 'REIMBURSEMENTS_VIEW_ALL', label: 'View All Reimbursements', description: 'See all reimbursement claims across the organization.', module: 'Reimbursements' },
  { key: 'PROPOSE_BUDGET', label: 'Propose Budgets', description: 'Propose an annual or monthly budget request.', module: 'Budget & Funds' },
  { key: 'MANAGE_BUDGET', label: 'Manage Budget & Funds', description: 'Propose and manage budget requests beyond the built-in Centre Head/Finance Head roles.', module: 'Budget & Funds' },
  { key: 'BUILD_FORMS', label: 'Build Public Forms', description: 'Create and edit public-facing forms.', module: 'Public Forms' },
  { key: 'FORMS_VIEW_RESPONSES', label: 'View Form Responses', description: 'View and export submissions for public forms.', module: 'Public Forms' },
  { key: 'FORMS_DELETE', label: 'Delete Public Forms', description: 'Delete public forms and their configurations.', module: 'Public Forms' },
  { key: 'CREATE_ANNOUNCEMENT', label: 'Publish Announcements', description: 'Author and publish announcements to a chosen scope.', module: 'Announcements' },
  { key: 'APPROVE_ANNOUNCEMENT', label: 'Approve Announcements', description: 'Approve or reject a Pending announcement before it circulates.', module: 'Announcements' },
  { key: 'DELETE_ANNOUNCEMENT', label: 'Delete Announcements', description: 'Delete published announcements.', module: 'Announcements' },
  { key: 'CREATE_RATING', label: 'Create Member Ratings', description: 'Rate and evaluate performance on completed tasks.', module: 'Ratings & Reports' },
  { key: 'RATING_EDIT_ANY', label: 'Edit/Delete Any Rating', description: 'Edit or delete a rating authored by someone else.', module: 'Ratings & Reports' },
  { key: 'VIEW_ALL_REPORTS', label: 'View All Performance Reports', description: 'See every report/rating record, not just their own or their department’s.', module: 'Ratings & Reports' },
  { key: 'EVENT_REPORTS_SUBMIT', label: 'Submit Event Reports', description: 'Submit formal post-event reports for approval.', module: 'Event Reports' },
  { key: 'EVENT_REPORTS_REVIEW', label: 'Review Event Reports', description: 'Approve or reject submitted event reports.', module: 'Event Reports' },
  { key: 'EVENT_REPORTS_SCORE', label: 'Score Event Reports', description: 'Give a submitted event report its quality score (clarity, flow, timeliness, errors, geotagged photos) from Event Reports or the Ratings page — without being able to approve or reject it.', module: 'Event Reports' },
  { key: 'EVENT_REPORTS_VIEW_ALL', label: 'View All Event Reports', description: 'See every submitted event report, not just ones this person submitted or is reviewing.', module: 'Event Reports' },
  { key: 'EVENT_REPORTS_DELETE', label: 'Delete Event Reports', description: 'Delete submitted event reports.', module: 'Event Reports' },
  { key: 'MANAGE_GUEST_INVITES', label: 'Manage Mail Merge', description: 'Access the Mail Merge tool (personalized bulk email — formerly "Guest Invites").', module: 'Mail Merge' },
  { key: 'MANAGE_EVENT_PASSES', label: 'Manage Event Passes & Tickets', description: 'Open the Pass Studio: issue passes (single and bulk CSV), design each event\'s pass look (artwork, logo, colours, QR style, event-title options for the wallet pass and the 3D card), manage rosters and broadcast push alerts. Includes editing, dispatching and deleting passes.', module: 'Event Passes' },
  { key: 'EVENT_PASSES_EDIT', label: 'Edit Issued Passes & Wallet Passes', description: 'Edit any aspect of an issued pass (details, event, valid days, colours, text size, QR style, event-title options) and re-issue its Apple / Google Wallet pass — without full Event Passes management.', module: 'Event Passes' },
  { key: 'EVENT_PASSES_DISPATCH', label: 'Email & Dispatch Event Passes', description: 'Preview and email passes to attendees: single send, bulk "Preview & dispatch", and "Email Unsent Passes".', module: 'Event Passes' },
  { key: 'EVENT_PASSES_DELETE', label: 'Delete Event Passes', description: 'Delete issued event passes (also removes their stored files and revokes the wallet pass).', module: 'Event Passes' },
  { key: 'EVENT_PASSES_VIEW', label: 'View Guest List & Issued Certificates', description: 'Read-only: open Event Passes to see the guest list (issued passes per event) and the certificates issued/sent for each event — without being able to issue, edit, email or delete passes or change the certificate design. Also shows passes and certificates on the event page.', module: 'Event Passes' },
  { key: 'SCAN_EVENT_PASSES', label: 'Scan & Admit Turnstile Passes', description: 'Operate turnstile camera QR scanner and check in attendees at venue gates.', module: 'Event Passes' },
  { key: 'CERTIFICATES_SEND', label: 'Send Attendance Certificates', description: 'Preview, email and schedule PDF attendance certificates to checked-in attendees of a finished event ("Send Certificates" in Event Passes) — without being able to email passes or change the certificate design.', module: 'Certificates' },
  { key: 'CERTIFICATES_DESIGN', label: 'Design Certificates & Fonts', description: 'Edit the certificate design for an event (artwork, text boxes, which details are printed) and upload / import / delete custom certificate fonts.', module: 'Certificates' },
  { key: 'CERTIFICATES_DELETE', label: 'Delete Issued Certificates', description: 'Permanently delete issued certificates from the Issued Certificates box (their verify links stop working).', module: 'Certificates' },
  { key: 'MANAGE_BACKUP', label: 'Access Backup & Restore', description: 'Download system backups and restore from an archive.', module: 'Administration' },
  { key: 'MANAGE_EMAIL_SETTINGS', label: 'Access Email Management', description: 'View dispatch logs and manage email settings.', module: 'Administration' },
  { key: 'MANAGE_GROUP_POLICIES', label: 'Manage Group Policies', description: 'Create, edit, and configure group policies and dynamic RBAC tags.', module: 'Administration' },
];

/** True if a policy is enabled and, when it has an expiry date, hasn't passed it yet. */
function isPolicyActive(policy: GroupPolicy): boolean {
  if (policy.enabled === false) return false;
  if (policy.expiresAt && policy.expiresAt <= new Date().toISOString()) return false;
  return true;
}

/** True if a member satisfies ANY of a policy's non-empty target criteria. */
function memberMatchesPolicy(member: Member, policy: GroupPolicy): boolean {
  if (policy.targetMemberIds?.includes(member.id)) return true;
  if (policy.targetDivisions?.length && policy.targetDivisions.includes(member.division)) return true;
  if (policy.targetTiers?.length && policy.targetTiers.includes(member.tier)) return true;
  if (policy.targetDesignationKeyword?.trim()) {
    const kw = policy.targetDesignationKeyword.trim().toLowerCase();
    const role = (member.role || '').trim().toLowerCase();
    if ((policy as any).targetDesignationExact ? role === kw : role.includes(kw)) return true;
  }
  return false;
}

/**
 * Resolve whether `user` currently holds `capability` through any enabled
 * Group Policy tag whose targeting matches them. Super User (tier 1) always
 * has every capability implicitly and never needs an explicit policy.
 */
export function hasCapability(user: SessionUser, capability: string): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  const member = resolveMember(user);
  if (!member) return false;
  const policies = getGroupPolicies().filter(isPolicyActive);
  return policies.some(p => p.capabilities?.includes(capability) && memberMatchesPolicy(member, p));
}

/**
 * Module View/Edit Access — the generalized, every-module version of the
 * eventVisibilityScope pattern (GroupPolicy.moduleAccess). Each module gets a
 * canonical key + label here for the Group Policies UI; the actual grant/
 * restriction resolution lives in the functions below and is threaded into
 * each module's existing can*() checks as an additional path, never a
 * replacement — a policy with no moduleAccess entry for a module changes
 * nothing about that module's built-in behavior.
 */
export const MODULE_CATALOG: { key: ModuleAccessKey; label: string; description: string; ownershipNote?: string }[] = [
  { key: 'EVENTS', label: 'Events', description: 'Event records and their committees.', ownershipNote: 'Ownership = the event’s creator or a listed committee member.' },
  { key: 'EVENT_PASSES', label: 'Event Passes & Tickets', description: 'Pass studio (issue, design look, QR style, event-title options), issued-pass roster, editing, email dispatch, Apple / Google Wallet credentials, and turnstile gate scanner.', ownershipNote: 'Ownership = passes issued by the member or for events they manage.' },
  { key: 'TASKS', label: 'Tasks', description: 'Assigned task deliverables.', ownershipNote: 'Ownership = the task’s creator or assignee.' },
  { key: 'DIRECTORY', label: 'Members Directory', description: 'The member roster.', ownershipNote: 'Ownership = whoever added the member record. Edit ‘Own’ is one-time, within 24 hours of adding. Edit here only ever affects editing an existing record’s fields — adding a new member or removing one is locked to Centre Head, Advisor, and Super User and cannot be granted through this Edit column.' },
  { key: 'GUEST_DIRECTORY', label: 'Guest Directory', description: 'Visiting-card guest contacts.', ownershipNote: 'Ownership = whoever added the guest record. Edit ‘Own’ is one-time, within 24 hours of adding.' },
  { key: 'DESIGNS', label: 'Design Portal', description: 'Design submissions and proofreading.' },
  { key: 'REIMBURSEMENTS', label: 'Reimbursements', description: 'Reimbursement claims.', ownershipNote: 'Ownership = the claimant.' },
  { key: 'BUDGET', label: 'Budget & Funds', description: 'Budget proposals and verification.' },
  { key: 'FORMS', label: 'Public Forms', description: 'Public-facing forms and their submissions.' },
  { key: 'ANNOUNCEMENTS', label: 'Announcements', description: 'Published announcements.' },
  { key: 'RATINGS', label: 'Ratings & Performance', description: 'Student performance evaluations and ratings.', ownershipNote: 'Ownership = the rating’s author.' },
  { key: 'REPORTS', label: 'Performance Reports', description: 'Performance and task deliverable analytical reports.', ownershipNote: 'Ownership = the rating’s author.' },
  { key: 'EVENT_REPORTS', label: 'Event Reports', description: 'Post-event formal report submissions, review, and dual approvals.', ownershipNote: 'Ownership = the report’s submitter.' },
  { key: 'FESTIVALS', label: 'Festivals', description: 'Festival schedules, committees, and events.' },
  { key: 'VISITING_CARD', label: 'Visiting Cards', description: 'Digital keycards and visiting contacts.' },
  { key: 'GUEST_INVITES', label: 'Mail Merge', description: 'Personalized bulk email tool (formerly "Guest Invites").' },
  { key: 'APPROVALS', label: 'Approvals Queue', description: 'Cross-module multi-department approval requests.' },
  { key: 'BACKUP', label: 'Backup & Restore', description: 'System backups and disaster recovery restorations.' },
  { key: 'EMAIL', label: 'Email Management', description: 'Dispatch logs and email settings.' },
  { key: 'POLICIES', label: 'Group Policies', description: 'Dynamic access control and permissions management.' },
  { key: 'PROCUREMENT', label: 'Procurement Requests', description: 'Material requests for events and tasks.', ownershipNote: 'Ownership = the request’s submitter. Approving/rejecting is always restricted to the Centre Head and Advisor, regardless of any policy grant here.' },
];

/** Active, targeting-matched policies that set a moduleAccess entry for `moduleKey` (or, for EVENTS only, the legacy eventVisibilityScope flag). */
function matchingModulePolicies(user: SessionUser, moduleKey: ModuleAccessKey): GroupPolicy[] {
  if (!user) return [];
  const member = resolveMember(user);
  if (!member) return [];
  return getGroupPolicies().filter(p => {
    if (!isPolicyActive(p) || !memberMatchesPolicy(member, p)) return false;
    if (p.moduleAccess?.[moduleKey]) return true;
    if (moduleKey === 'EVENTS' && p.eventVisibilityScope === 'OWN_ONLY') return true;
    return false;
  });
}

/** True if an active policy grants this member full ("ALL") view access to `moduleKey`, beyond whatever their built-in role/tier already gives them. Super User always true. */
export function hasModuleViewAllGrant(user: SessionUser, moduleKey: ModuleAccessKey): boolean {
  if (user?.tier === 1) return true;
  return matchingModulePolicies(user, moduleKey).some(p => p.moduleAccess?.[moduleKey]?.view === 'ALL');
}

/**
 * True if this member should be restricted to only records they created for
 * `moduleKey` — purely restrictive, exactly like the legacy eventVisibilityScope
 * OWN_ONLY flag it generalizes: an explicit 'ALL' grant from ANY matching
 * policy always wins over a restriction from another. Never true for Super User.
 */
export function hasModuleViewOwnRestriction(user: SessionUser, moduleKey: ModuleAccessKey): boolean {
  if (user?.tier === 1) return false;
  const policies = matchingModulePolicies(user, moduleKey);
  if (policies.some(p => p.moduleAccess?.[moduleKey]?.view === 'ALL')) return false;
  return policies.some(p => p.moduleAccess?.[moduleKey]?.view === 'OWN' || (moduleKey === 'EVENTS' && p.eventVisibilityScope === 'OWN_ONLY'));
}

/**
 * Explicit Edit override from a Group Policy for `moduleKey`: 'ALL' grants
 * unrestricted edit access beyond the module's built-in rule; 'NONE' revokes
 * edit outright, even overriding a tier/role that would otherwise qualify —
 * the "cannot edit, view only" lever; 'OWN' limits edit to records this
 * member created (only meaningful for modules whose records track a
 * creator — see each MODULE_CATALOG entry's ownershipNote). Returns
 * undefined when no matching policy sets an edit override at all, so the
 * caller should fall back to that module's own default entirely. When
 * multiple matching policies disagree, the most permissive wins (ALL > OWN >
 * NONE) — the same "more permissive path wins" rule getApprovalRequirement
 * already uses. Super User (tier 1) always resolves to 'ALL' and can never
 * be downgraded by a policy.
 */
export function resolveModuleEditOverride(user: SessionUser, moduleKey: ModuleAccessKey): 'ALL' | 'OWN' | 'NONE' | undefined {
  if (user?.tier === 1) return 'ALL';
  const edits = matchingModulePolicies(user, moduleKey)
    .map(p => p.moduleAccess?.[moduleKey]?.edit)
    .filter((e): e is 'ALL' | 'OWN' | 'NONE' => !!e);
  if (edits.length === 0) return undefined;
  if (edits.includes('ALL')) return 'ALL';
  if (edits.includes('OWN')) return 'OWN';
  return 'NONE';
}

/**
 * Explicit View override from a Group Policy for `moduleKey`: 'ALL' grants
 * unrestricted view access; 'NONE' blocks access completely; 'OWN' limits view
 * to records this member created or met. Returns undefined when no policy sets a view override.
 * Super User (tier 1) always resolves to 'ALL'.
 */
export function resolveModuleViewOverride(user: SessionUser, moduleKey: ModuleAccessKey): 'ALL' | 'OWN' | 'NONE' | undefined {
  if (user?.tier === 1) return 'ALL';
  const views = matchingModulePolicies(user, moduleKey)
    .map(p => (p.moduleAccess?.[moduleKey]?.view as 'ALL' | 'OWN' | 'NONE' | undefined))
    .filter((v): v is 'ALL' | 'OWN' | 'NONE' => v === 'ALL' || v === 'OWN' || v === 'NONE');
  if (views.length === 0) return undefined;
  if (views.includes('ALL')) return 'ALL';
  if (views.includes('OWN')) return 'OWN';
  return 'NONE';
}

/** True if a Group Policy explicitly blocks access to `moduleKey` (View = None). */
export function isModuleBlocked(user: SessionUser, moduleKey: ModuleAccessKey): boolean {
  if (!user || user.tier === 1) return false;
  return resolveModuleViewOverride(user, moduleKey) === 'NONE';
}

/** True if a Group Policy explicitly makes `moduleKey` view-only (Edit = None). */
export function isModuleViewOnly(user: SessionUser, moduleKey: ModuleAccessKey): boolean {
  if (!user || user.tier === 1) return false;
  return resolveModuleEditOverride(user, moduleKey) === 'NONE';
}

/** True if a Group Policy limits `moduleKey` to the user's own items (View or Edit = Own). */
export function isModuleOwnOnly(user: SessionUser, moduleKey: ModuleAccessKey): boolean {
  if (!user || user.tier === 1) return false;
  const v = resolveModuleViewOverride(user, moduleKey);
  const e = resolveModuleEditOverride(user, moduleKey);
  return v === 'OWN' || e === 'OWN';
}

/**
 * Standing Guest Directory access among students: ONLY General Secretaries,
 * Chief Coordinators, President, Vice President, and Advisory Board
 * (plus Professors/Faculty and Centre Head/Super Users).
 * Faculty Ambassadors are explicitly excluded.
 */
export function isStandingGuestDirectoryMember(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1 || isCentreHead(user) || isFaculty(user)) return true;
  if (isFacultyAmbassador(user)) return false;
  return (
    isGeneralSecretary(user) ||
    isChiefCoordinator(user) ||
    isPresident(user) ||
    isVicePresident(user) ||
    isAdvisoryBoard(user)
  );
}

export function isOwnCreatedGuest(guest: { createdBy?: string; metBy?: string }, user: SessionUser): boolean {
  if (!user) return false;
  const userEmail = (user.email || '').trim().toLowerCase();
  const userName = (user.name || '').trim().toLowerCase();
  const userId = (user.id || '').trim().toLowerCase();

  const createdBy = (guest.createdBy || '').trim().toLowerCase();
  const metBy = (guest.metBy || '').trim().toLowerCase();

  if (createdBy && (createdBy === userEmail || createdBy === userId || createdBy === userName)) return true;
  if (metBy && metBy === userName) return true;
  return false;
}

/** One-time self-edit window for records that track a creator (Members, Guests) — 24 hours from creation. */
export const SELF_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

function isOwnCreatedRecordEditable(record: { createdBy?: string; metBy?: string; createdAt?: string; selfEditUsedAt?: string }, user: SessionUser): boolean {
  if (!user) return false;
  if (!isOwnCreatedGuest(record, user)) return false;
  if (record.selfEditUsedAt) return false;
  if (!record.createdAt) return false;
  const createdAt = new Date(record.createdAt).getTime();
  if (Number.isNaN(createdAt)) return false;
  return Date.now() - createdAt <= SELF_EDIT_WINDOW_MS;
}

/** Check if user can view a specific guest record (strictly filtered when moduleAccess.GUEST_DIRECTORY.view === 'OWN' or edit === 'OWN'; blocked on 'NONE'). */
export function canViewGuestRecord(guest: Guest, user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;

  const viewOverride = resolveModuleViewOverride(user, 'GUEST_DIRECTORY');
  const editOverride = resolveModuleEditOverride(user, 'GUEST_DIRECTORY');

  if (viewOverride === 'NONE' || (editOverride === 'NONE' && !viewOverride)) return false;

  // An explicit 'OWN' override ALWAYS takes precedence over built-in role/tier defaults
  if (viewOverride === 'OWN' || editOverride === 'OWN' || hasModuleViewOwnRestriction(user, 'GUEST_DIRECTORY')) {
    return isOwnCreatedGuest(guest, user);
  }

  if (viewOverride === 'ALL' || editOverride === 'ALL') {
    return true;
  }

  // Standing Guest Directory members can view any entry
  if (isStandingGuestDirectoryMember(user)) return true;

  // Temporary / policy-only users default to viewing only their own created/met guests
  return isOwnCreatedGuest(guest, user);
}

/**
 * Per-row Member Directory edit permission — three tiers of control:
 * 1) Super User / base leadership (Centre Head, Head of Events): unrestricted,
 *    same as before this feature existed.
 * 2) An explicit moduleAccess.DIRECTORY.edit override from a Group Policy
 *    ('ALL' unrestricted, 'NONE' revoked, 'OWN' restricted per (3)) always wins
 *    over the default for anyone who isn't base leadership.
 * 3) Default for a non-leadership member who only holds EDIT_DIRECTORY via a
 *    Group Policy capability grant (no explicit edit override set): they may
 *    edit ONLY the member record they personally added, ONLY ONCE, and ONLY
 *    within 24 hours of adding it — after that (or after their one edit),
 *    the record is theirs to view but never edit again; a full admin can
 *    still edit it anytime.
 */
export function canEditMemberRecordRow(member: Member, user: SessionUser): boolean {
  if (isExecutiveRole(user) || isAlumniRole(user)) return false;
  if (user?.tier === 1) return true;
  const override = resolveModuleEditOverride(user, 'DIRECTORY');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  if (isBaseLeadership(user)) return true;
  if (override === 'OWN') return isOwnCreatedRecordEditable(member, user);
  if (hasCapability(user, 'EDIT_DIRECTORY')) return isOwnCreatedRecordEditable(member, user);
  return false;
}

/**
 * Per-row Guest Directory edit permission — explicit Group Policy 'OWN', 'NONE',
 * or 'ALL' override ALWAYS takes precedence over built-in role defaults.
 * Standing members can edit any entry; temporary 'OWN' users can edit their
 * own entry only once within 24 hours.
 */
export function canEditGuestRecord(guest: Guest, user: SessionUser): boolean {
  if (!user) return false;
  if (user?.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'GUEST_DIRECTORY');
  const override = resolveModuleEditOverride(user, 'GUEST_DIRECTORY');
  if (viewOverride === 'NONE' || override === 'NONE') return false;
  if (override === 'ALL') return true;
  if (override === 'OWN' || viewOverride === 'OWN') return isOwnCreatedRecordEditable(guest, user);
  if (isStandingGuestDirectoryMember(user)) return true;
  if (!canAccessGuestDirectory(user)) return false;
  return isOwnCreatedRecordEditable(guest, user);
}

/**
 * True when `user`'s Directory edit access is the restricted, one-time-per-
 * record kind rather than full admin access — the Directory page uses this
 * right after a successful save to decide whether to stamp selfEditUsedAt
 * (spending the editor's one-time use) or leave the record untouched
 * (a full admin can edit the same record again later).
 */
export function isRestrictedDirectoryEditor(user: SessionUser): boolean {
  if (user?.tier === 1) return false;
  if (resolveModuleEditOverride(user, 'DIRECTORY') === 'ALL') return false;
  return !isBaseLeadership(user);
}

/** Same as isRestrictedDirectoryEditor, for the Guest Directory page. */
export function isRestrictedGuestEditor(user: SessionUser): boolean {
  if (user?.tier === 1) return false;
  const override = resolveModuleEditOverride(user, 'GUEST_DIRECTORY');
  const viewOverride = resolveModuleViewOverride(user, 'GUEST_DIRECTORY');
  if (override === 'OWN' || viewOverride === 'OWN') return true;
  if (override === 'ALL') return false;
  return !isStandingGuestDirectoryMember(user);
}

export interface ApprovalRequirement {
  requiresApproval: boolean;
  approverType?: GroupPolicy['approverType'];
  approverMemberId?: string;
  approverPolicyTagId?: string;
  approverName?: string; // human-readable, for the "submitted for approval from X" toast
  policyName?: string;
}

function resolveApproverName(policy: GroupPolicy): string {
  if (policy.approverType === 'SPECIFIC_MEMBER' && policy.approverMemberId) {
    return getMembers().find(m => m.id === policy.approverMemberId)?.name || 'the designated approver';
  }
  if (policy.approverType === 'POLICY_TAG' && policy.approverPolicyTagId) {
    const tagPolicy = getGroupPolicies().find(p => p.id === policy.approverPolicyTagId);
    return tagPolicy ? `anyone holding "${tagPolicy.name}"` : 'the designated approver';
  }
  return 'the Center Head';
}

/**
 * Whether `user` acting under `capability` needs sign-off before their action takes
 * effect, and who from. `builtInGranted` is whether the user already has this
 * capability through a hardcoded tier/role rule (in which case approval never
 * applies — approval only ever gates access that came SOLELY from a policy tag).
 * If the user holds the capability through multiple matching policies and at least
 * one of them doesn't require approval, that non-approval grant wins (the more
 * permissive path is used) — approval is only imposed when EVERY grant path demands it.
 */
export function resolveApproverOverrideMember(user: SessionUser): Member | null {
  const self = resolveMember(user);
  const overrideId = self?.approverOverrideId;
  if (!self || !overrideId || overrideId === self.id) return null;
  const target = getMembers().find(m => m.id === overrideId && m.status !== 'Terminated');
  return target || null;
}

function applyClientApproverOverride(user: SessionUser, req: ApprovalRequirement): ApprovalRequirement {
  if (!req.requiresApproval) return req;
  const override = resolveApproverOverrideMember(user);
  if (!override) return req;
  return {
    ...req,
    approverType: 'SPECIFIC_MEMBER',
    approverMemberId: override.id,
    approverPolicyTagId: undefined,
    approverName: override.name,
  };
}

export function getApprovalRequirement(user: SessionUser, capability: string, builtInGranted: boolean): ApprovalRequirement {
  if (builtInGranted || !user) return { requiresApproval: false };
  const member = resolveMember(user);
  if (!member) return { requiresApproval: false };

  const policies = getGroupPolicies().filter(
    p => isPolicyActive(p) && p.capabilities?.includes(capability) && memberMatchesPolicy(member, p)
  );
  if (policies.length === 0) return { requiresApproval: false };
  if (policies.some(p => !p.requiresApproval)) return { requiresApproval: false };

  const policy = policies[0];
  return applyClientApproverOverride(user, {
    requiresApproval: true,
    approverType: policy.approverType || 'CENTER_HEAD',
    approverMemberId: policy.approverMemberId,
    approverPolicyTagId: policy.approverPolicyTagId,
    approverName: resolveApproverName(policy),
    policyName: policy.name,
  });
}

/** Sector Head first-stage approval permission. */
export function canApproveAsSectorHead(user: SessionUser): boolean {
  if (isExecutiveRole(user) || isAlumniRole(user)) return false;
  return isSectorHead(user);
}

/** Centre Head first-stage verification permission for reimbursement claims. */
export function canVerifyReimbursementCentreHead(user: SessionUser): boolean {
  return isCentreHead(user) || user?.tier === 1;
}

/** Finance Head second-stage approval permission for reimbursement claims. */
export function canApproveAsFinanceHead(user: SessionUser, claim?: ReimbursementItem): boolean {
  if (!user || !isFinanceHead(user) || isExecutiveRole(user) || isAlumniRole(user)) return false;
  if (user.tier === 1 || isCentreHead(user)) return true;
  if (!claim) return true;
  return claim.centreHeadVerified === true || claim.status === 'Verified by Centre Head' || claim.status === 'Under Review';
}

/** Centre Head can propose budgets (annual + monthly breakdowns), or a PROPOSE_BUDGET/MANAGE_BUDGET grant. A moduleAccess.BUDGET.edit override always wins. */
export function canSubmitBudget(user: SessionUser): boolean {
  const override = resolveModuleEditOverride(user, 'BUDGET');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  return isCentreHead(user) || hasCapability(user, 'PROPOSE_BUDGET') || hasCapability(user, 'MANAGE_BUDGET');
}

/** Centre Head stage-1 verification permission for a Pending budget request. */
export function canVerifyBudgetCentreHead(user: SessionUser): boolean {
  return isCentreHead(user) || user?.tier === 1;
}

/**
 * Finance Head stage-2 final decision on a budget request. Requires the
 * Centre Head's stage-1 verification first, unless the Finance Head is also
 * the Centre Head (or Super User) — same bypass shape as
 * canApproveAsFinanceHead() for reimbursements.
 */
export function canDecideBudget(user: SessionUser, budget?: BudgetItem): boolean {
  if (!user || !isFinanceHead(user)) return false;
  if (user.tier === 1 || isCentreHead(user)) return true;
  if (!budget) return true;
  return budget.centreHeadVerified === true;
}

/**
 * Procurement Requests approve/reject gate — deliberately just these two
 * roles per the module's own design, unlike almost every other approval
 * gate in this file: no GG Campus Events Head, no capability-grant escape
 * hatch, no Group Policy override. isCentreHead() already folds in Super
 * User (tier 1) and anyone whose role literally contains "advisor"; isAdvisor()
 * additionally covers the Advisory Board division for members whose role text
 * doesn't happen to say "advisor".
 */
export function canDecideProcurementRequest(user: SessionUser): boolean {
  return isCentreHead(user) || isAdvisor(user);
}

/**
 * Visibility rule for procurement requests:
 * - Approved requests are visible to everybody (per the module's design).
 * - Pending/Rejected requests are visible only to the requester and to
 *   whoever can decide them (Centre Head/Advisor), so a rejected or
 *   still-pending materials ask isn't broadcast centre-wide.
 */
export function canViewProcurementRequest(user: SessionUser, request: ProcurementRequestItem): boolean {
  if (!user) return false;
  if (request.status === 'Approved' || request.status === 'Completed') return true;
  if (canDecideProcurementRequest(user)) return true;
  if (request.requesterId && request.requesterId === user.id) return true;
  return !!request.requesterEmail && !!user.email && request.requesterEmail.toLowerCase() === user.email.toLowerCase();
}

/** Announcement approval gatekeeper — Centre Head or GG Campus Events Head (Tier 2.5). */
export function canApproveAnnouncement(user: SessionUser): boolean {
  if (!user) return false;
  return isCentreHead(user) || isEventsHeadGgCampus(user) || user.tier === 1 || user.tier === 2.5 || hasCapability(user, 'APPROVE_ANNOUNCEMENT');
}

/**
 * Visibility rule for reimbursement claims:
 * - Claimant sees their own claims.
 * - Super User sees all.
 * - Sector Head sees all claims (including 'Pending' claims awaiting Sector Head approval).
 * - Finance Head sees claims ONLY AFTER Sector Head has approved them ('Under Review', 'Approved', 'Denied').
 *   Pending claims do NOT reflect on Finance Head's dashboard until Sector Head approves!
 */
export function canViewReimbursement(claim: ReimbursementItem, user: SessionUser): boolean {
  if (!user) return false;

  // Claimant always sees their own claims
  if (user.email && claim.memberEmail.toLowerCase() === user.email.toLowerCase()) {
    return true;
  }

  // Super User sees all
  if (user.tier === 1) return true;

  // An explicit moduleAccess.REIMBURSEMENTS.view === 'ALL' Group Policy grant,
  // or the REIMBURSEMENTS_VIEW_ALL capability
  if (hasModuleViewAllGrant(user, 'REIMBURSEMENTS') || hasCapability(user, 'REIMBURSEMENTS_VIEW_ALL')) return true;

  // Sector Head sees all claims, including stage-1 Pending claims
  if (isSectorHead(user)) return true;

  // Centre Head (or Centre-Head-equivalent, e.g. a Faculty Advisor) verifies
  // stage-1 claims directly on the Reimbursements page — they need to see
  // Pending claims too, or the verify/reject buttons they're entitled to
  // would never actually appear on anything.
  if (isCentreHead(user)) return true;

  // Finance Head sees claims ONLY AFTER Sector Head approval ('Under Review', 'Approved', 'Denied')
  if (isFinanceHead(user)) {
    return claim.status !== 'Pending';
  }

  return false;
}

/** Event creation — leadership, Core Committee, any Head, or an EVENTS_CREATE grant. Edit 'NONE' makes Events view-only. */
export function canCreateEvent(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'EVENTS') === 'NONE') return false;
  return isBaseLeadership(user) || isCoreCommitteeTier(user) || isHeadRole(user) || hasCapability(user, 'EVENTS_CREATE');
}

/**
 * Event editing — same baseline as creation, or an EVENTS_EDIT grant. A
 * moduleAccess.EVENTS.edit override from a Group Policy always wins over
 * that baseline: 'NONE' revokes edit even for a role that would otherwise
 * qualify, 'ALL' grants it outright.
 */
export function canEditEvent(user: SessionUser): boolean {
  const override = resolveModuleEditOverride(user, 'EVENTS');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  return isBaseLeadership(user) || isCoreCommitteeTier(user) || isHeadRole(user) || hasCapability(user, 'EVENTS_EDIT');
}

/** Event deletion — base leadership only by default, or an EVENTS_DELETE grant. Edit 'NONE' blocks deletion. */
export function canDeleteEvent(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'EVENTS') === 'NONE') return false;
  return isBaseLeadership(user) || hasCapability(user, 'EVENTS_DELETE');
}

/** Umbrella check for "can this user manage events at all" — gates the events UI's
 *  create button and per-row edit/delete affordances the same way the old single
 *  canManageTasksAndEvents() did, now backed by the finer create/edit/delete checks. */
export function canManageEvents(user: SessionUser): boolean {
  return canCreateEvent(user) || canEditEvent(user) || canDeleteEvent(user);
}

/** Check if user is authorized to issue and manage on-the-spot event passes and tickets. */
export function canManageEventPasses(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  const override = resolveModuleEditOverride(user, 'EVENT_PASSES');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  return isBaseLeadership(user) || isHeadRole(user) || user.tier === 2.5 || hasCapability(user, 'MANAGE_EVENT_PASSES') || hasCapability(user, 'EVENTS_EDIT');
}

/**
 * Check if user is authorized to scan QR passes at turnstiles/entrances to verify and check in attendees.
 * Core Committee and Advisory Board get the desk scanner from their role; department heads keep their pass rights.
 */
export function canScanEventPasses(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  const editOverride = resolveModuleEditOverride(user, 'EVENT_PASSES');
  const viewOverride = resolveModuleViewOverride(user, 'EVENT_PASSES');
  if (viewOverride === 'NONE') return false;
  if (editOverride === 'NONE' && viewOverride === 'OWN') return false;
  if (canManageEventPasses(user) || hasCapability(user, 'SCAN_EVENT_PASSES') || viewOverride === 'ALL') return true;
  if (isCoreCommitteeTier(user) || (user as any)?.division === 'Core Committee' || isAdvisoryBoard(user)) return true;
  return false;
}

/** Named alias for desk scanner permission (Core Committee, Advisory Board, Heads, leadership, or SCAN_EVENT_PASSES). */
export function canUseDeskScanner(user: SessionUser): boolean {
  return canScanEventPasses(user);
}

/** Edit an issued pass (details, design, QR, wallet re-issue). Managers always can; the capability extends it to others. */
export function canEditEventPasses(user: SessionUser): boolean {
  if (!user) return false;
  return canManageEventPasses(user) || hasCapability(user, 'EVENT_PASSES_EDIT');
}

/** Email passes to attendees (single, bulk preview & dispatch, "email unsent"). */
export function canDispatchEventPasses(user: SessionUser): boolean {
  if (!user) return false;
  return canManageEventPasses(user) || hasCapability(user, 'EVENT_PASSES_DISPATCH');
}

/** Email / preview / schedule attendance certificates. Anyone who can dispatch passes keeps this; CERTIFICATES_SEND grants it on its own. */
export function canSendCertificates(user: SessionUser): boolean {
  if (!user) return false;
  return canDispatchEventPasses(user) || hasCapability(user, 'CERTIFICATES_SEND');
}

/** Change an event's certificate design and manage custom certificate fonts. Anyone who can edit passes keeps this; CERTIFICATES_DESIGN grants it on its own. */
export function canDesignCertificates(user: SessionUser): boolean {
  if (!user) return false;
  return canEditEventPasses(user) || hasCapability(user, 'CERTIFICATES_DESIGN');
}

/** Delete issued event passes. Edit 'NONE' blocks deletion. */
export function canDeleteEventPasses(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'EVENT_PASSES') === 'NONE') return false;
  return canManageEventPasses(user) || hasCapability(user, 'EVENT_PASSES_DELETE');
}

/** Delete issued certificates. Anyone who can delete passes keeps this; CERTIFICATES_DELETE grants it on its own. */
export function canDeleteCertificates(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'EVENT_PASSES') === 'NONE') return false;
  return canDeleteEventPasses(user) || hasCapability(user, 'CERTIFICATES_DELETE');
}

/** Can open the Issued Event Passes roster (managers, or anyone granted edit / dispatch / delete). */
export function canViewIssuedEventPasses(user: SessionUser): boolean {
  if (!user) return false;
  return canManageEventPasses(user) || canEditEventPasses(user) || canDispatchEventPasses(user) || canDeleteEventPasses(user) || hasCapability(user, 'EVENT_PASSES_VIEW');
}

/** Can see the guest list (issued passes) of an event — same rule as the Issued Event Passes roster. */
export function canViewEventGuestList(user: SessionUser): boolean {
  return canViewIssuedEventPasses(user);
}

/** Can see the ledger of certificates issued / sent per event (read-only). Includes everyone who can view the guest list or use the certificate tools. */
export function canViewIssuedCertificates(user: SessionUser): boolean {
  if (!user) return false;
  return canViewIssuedEventPasses(user) || canSendCertificates(user) || canDesignCertificates(user);
}

/** Check if user is authorized to see and open the Event Passes navigation module. */
export function canAccessEventPassesModule(user: SessionUser): boolean {
  if (!user) return false;
  return canViewIssuedEventPasses(user) || canViewIssuedCertificates(user) || canScanEventPasses(user) || canSendCertificates(user) || canDesignCertificates(user) || hasCapability(user, 'MANAGE_EVENT_PASSES') || hasCapability(user, 'SCAN_EVENT_PASSES') || resolveModuleViewOverride(user, 'EVENT_PASSES') === 'ALL';
}

/** Check if user is authorized to view and manage Group Policies (Super User, Centre Head, Events Head GG Campus, or capability). */
export function canAccessGroupPolicies(user: SessionUser): boolean {
  if (!user) return false;
  return user.tier === 1 || isCentreHead(user) || isEventsHeadGgCampus(user) || hasCapability(user, 'MANAGE_GROUP_POLICIES') || resolveModuleEditOverride(user, 'POLICIES') === 'ALL';
}

/**
 * Per-event visibility. The DEFAULT is unchanged from before this feature existed —
 * every member sees every event — UNLESS the Super User has explicitly created a
 * Group Policy targeting this member with `eventVisibilityScope: 'OWN_ONLY'`, in
 * which case they only see events they created or are listed on a committee for.
 * This is deliberately restrictive-by-opt-in only: nothing narrows for anyone until
 * a policy is built for them, so existing behavior never regresses on its own.
 */
export function canViewEvent(event: EventItem, user: SessionUser): boolean {
  if (!user) return false;
  // Auto-synced public holidays aren't sensitive LEADS event data — they're
  // always visible, regardless of a restrictive OWN_ONLY event-visibility policy.
  if (event.isHoliday) return true;

  const isRtcHead = isEventsHeadRtcCampus(user);
  const isGgHead = isEventsHeadGgCampus(user) || user.tier === 2.5;

  // Asymmetric restriction: RTC Head cannot view GG Campus events
  if (event.campus === 'GG Campus' && isRtcHead && !isGgHead && !isCentreHead(user) && user.tier !== 1) {
    return false;
  }

  if (isBaseLeadership(user) || isHeadRole(user) || user.tier === 2.5 || hasCapability(user, 'EVENTS_VIEW_ALL') || hasModuleViewAllGrant(user, 'EVENTS')) return true;

  const member = resolveMember(user);
  if (!member) return true;

  if (!hasModuleViewOwnRestriction(user, 'EVENTS')) return true;

  if (event.createdBy && (event.createdBy === user.name || event.createdBy === user.email)) return true;
  return (event.committees || []).some(c => (c.memberIds || []).includes(member.id));
}

/** Whether `user` acting under `action` (create/edit) needs approval, and from whom. */
export function getEventApprovalRequirement(user: SessionUser, action: 'CREATE' | 'EDIT' | 'DELETE'): ApprovalRequirement {
  if (isExecutiveRole(user) && !isCentreHead(user) && user?.tier !== 1) {
    return applyClientApproverOverride(user, {
      requiresApproval: true,
      approverType: 'CENTER_HEAD',
      approverName: 'the Centre Head or Advisor',
      policyName: 'Executive Event Sign-off Requirement'
    });
  }
  if (action === 'DELETE') {
    // Deletion's built-in (no-approval-needed) grant is narrower than create/edit's —
    // it mirrors canDeleteEvent() exactly: Base Leadership only, not every Head/Core
    // Committee role, since deleting is destructive and irreversible.
    return getApprovalRequirement(user, 'EVENTS_DELETE', isBaseLeadership(user));
  }
  const capability = action === 'CREATE' ? 'EVENTS_CREATE' : 'EVENTS_EDIT';
  const builtIn = isBaseLeadership(user) || user?.tier === 2.5 || isCoreCommitteeTier(user) || isHeadRole(user);
  return getApprovalRequirement(user, capability, builtIn);
}

/** Whether `user` is the resolved approver for a specific pending event (create, edit, or delete). */
export function canApprovePendingEvent(event: EventItem, user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true; // Super User always overrides — sees and can decide everything.
  if (event.approvalStatus !== 'pending_create' && event.approvalStatus !== 'pending_edit' && event.approvalStatus !== 'pending_delete') return false;

  // Never let whoever submitted the change be the one who signs off on it —
  // even a Centre Head/GG Campus Events Head submitting their own edit still
  // needs a genuinely different approver (one of the others, or Super User).
  if (event.submittedByEmail && user.email && event.submittedByEmail.toLowerCase() === user.email.toLowerCase()) return false;

  const member = resolveMember(user);
  if (!member) return false;

  if (event.approverType === 'SPECIFIC_MEMBER') return member.id === event.approverMemberId;
  if (event.approverType === 'POLICY_TAG' && event.approverPolicyTagId) {
    const tagPolicy = getGroupPolicies().find(p => p.id === event.approverPolicyTagId);
    return !!tagPolicy && memberMatchesPolicy(member, tagPolicy);
  }
  // CENTER_HEAD (default): Centre Head (which already folds in Advisor — see
  // isCentreHead's doc comment) or the GG Campus Events Head. Was isSectorHead()
  // before, which both missed Advisor (not in the configurable sectorHeadKeywords
  // list) and over-included any role merely containing the word "head" — this
  // matches canApprovePendingTask's equivalent branch instead.
  return isCentreHead(user) || isEventsHeadGgCampus(user);
}

/**
 * Whether creating/editing a task lands immediately or needs sign-off first.
 * Deliberately narrower than getEventApprovalRequirement's trusted set:
 * a plain Core Committee tier (no Head role, no Base Leadership) always
 * routes through approval here — Tasks assigns real people real deliverables,
 * so it trusts fewer roles unconditionally than Events does.
 */
export function getTaskApprovalRequirement(user: SessionUser, action: 'CREATE' | 'EDIT'): ApprovalRequirement {
  if (isExecutiveRole(user) && !isCentreHead(user) && user?.tier !== 1) {
    return applyClientApproverOverride(user, {
      requiresApproval: true,
      approverType: 'CENTER_HEAD',
      approverName: 'the Centre Head, Advisor, or GG Campus Events Head',
      policyName: 'Executive Task Sign-off Requirement'
    });
  }
  const trusted = isBaseLeadership(user) || user?.tier === 2.5 || isHeadRole(user);
  if (trusted) return { requiresApproval: false };

  // Not trusted, but they may still hold create/edit access from a different
  // built-in rule entirely (Core Committee's canCreateTask/canEditTask grant
  // needs no policy at all) or from a TASKS_CREATE/TASKS_EDIT policy capability.
  // getApprovalRequirement() can't see the former — it only ever reasons about
  // policy-granted capabilities — so check the real access gate directly and,
  // if they have it by any means, always route it through approval here.
  const hasAccess = action === 'CREATE' ? canCreateTask(user) : canEditTask(user);
  if (!hasAccess) return { requiresApproval: false };
  return applyClientApproverOverride(user, {
    requiresApproval: true,
    approverType: 'CENTER_HEAD',
    approverName: 'the Centre Head, Advisor, or GG Campus Events Head',
    policyName: 'Task Sign-off Requirement',
  });
}

/** Whether `user` is the resolved approver for a specific pending task (create or edit). */
export function canApprovePendingTask(task: TaskItem, user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true; // Super User always overrides — sees and can decide everything.
  if (task.approvalStatus !== 'pending_create' && task.approvalStatus !== 'pending_edit') return false;

  // Never let whoever submitted the change be the one who signs off on it.
  // This is what was letting a Centre Head/GG Campus Events Head who
  // delegated an auto-generated task (see delegateAutoTask) turn around and
  // approve their own delegation — the generic CENTER_HEAD resolution below
  // would otherwise match them too, since they genuinely hold that role.
  if (task.submittedByEmail && user.email && task.submittedByEmail.toLowerCase() === user.email.toLowerCase()) return false;

  const member = resolveMember(user);
  if (!member) return false;

  if (task.approverType === 'SPECIFIC_MEMBER') return member.id === task.approverMemberId;
  if (task.approverType === 'POLICY_TAG' && task.approverPolicyTagId) {
    const tagPolicy = getGroupPolicies().find(p => p.id === task.approverPolicyTagId);
    return !!tagPolicy && memberMatchesPolicy(member, tagPolicy);
  }
  return isCentreHead(user) || isEventsHeadGgCampus(user); // CENTER_HEAD (default): Centre Head or GG Campus Events Head
}

/** Who can answer the weekly holiday-scheduler's "is a social media post
 *  needed for this festival?" task (workflowType 'holiday_social_approval',
 *  see src/lib/holiday-scheduler.ts + local-data.ts's respondToHolidayApproval) —
 *  Super User, Centre Head, or the GG Campus Events Head only. The RTC Campus
 *  Events Head is deliberately excluded (previously granted via isHeadOfEvents/
 *  isEventsHeadRtcCampus, both removed here) — festival/social-media posting
 *  approval for this workflow is a GG-only responsibility, matching the same
 *  GG-only pattern already used by canApprovePendingTask above. */
export function canRespondToHolidayApproval(task: TaskItem, user: SessionUser): boolean {
  if (!user) return false;
  if (task.workflowType !== 'holiday_social_approval') return false;
  return isCentreHead(user) || isEventsHeadGgCampus(user);
}

/**
 * Whether `user` currently holds the auto-generated event-lapse task
 * (event_social_post's group ask to the senior Head of Design + Core
 * Committee, event_report_assignment's group ask to the Centre Head/Advisor/
 * GG Campus Events Head to pick a student, or event_report_request's ask to
 * that student) and may delegate it to a specific member — see
 * delegateAutoTask in local-data.ts. Blocked while a delegation is already
 * pending sign-off.
 */
export function canDelegateAutoTask(task: TaskItem, user: SessionUser): boolean {
  if (!user) return false;
  if (
    task.workflowType !== 'event_social_post' &&
    task.workflowType !== 'holiday_design_social' &&
    task.workflowType !== 'event_report_assignment' &&
    task.workflowType !== 'event_report_request'
  ) return false;
  if (task.approvalStatus === 'pending_edit' || task.approvalStatus === 'pending_create') return false;
  const member = resolveMember(user);
  if (!member) return false;
  if (isSocialMediaPostTask(task) && isSocialMediaHeadOrSrHead(user)) return true;
  if (task.assigneeType === 'group') return (task.assigneeIds || []).includes(member.id);
  return task.assigneeId === member.id || (!!task.assigneeEmail && task.assigneeEmail.toLowerCase() === user.email.toLowerCase());
}

/**
 * Who may see a task's full delegation trail — who it was submitted for
 * review to, approved/rejected by, and reassigned/delegated to, in order
 * (see TaskDelegationEvent in local-data.ts). Centre Head and GG Campus
 * Events Head only, so leadership can audit how a committee task was routed
 * without exposing that history to every viewer of the task.
 */
export function canViewTaskDelegationTrail(user: SessionUser): boolean {
  return isCentreHead(user) || isEventsHeadGgCampus(user);
}

/** Task creation — leadership, Core Committee, any Head, or a TASKS_CREATE grant. Edit 'NONE' makes Tasks view-only. */
export function canCreateTask(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'TASKS') === 'NONE') return false;
  return isBaseLeadership(user) || isCoreCommitteeTier(user) || isHeadRole(user) || hasCapability(user, 'TASKS_CREATE');
}

/**
 * Task editing — same baseline as creation, or a TASKS_EDIT grant. A
 * moduleAccess.TASKS.edit override always wins over that baseline.
 */
export function canEditTask(user: SessionUser): boolean {
  const override = resolveModuleEditOverride(user, 'TASKS');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  return isBaseLeadership(user) || isCoreCommitteeTier(user) || isHeadRole(user) || hasCapability(user, 'TASKS_EDIT');
}

/**
 * Task deletion — base leadership or a TASKS_DELETE grant can delete any task
 * immediately. Passing the task additionally lets its own creator delete it.
 * Edit 'NONE' blocks deletion.
 */
export function canDeleteTask(user: SessionUser, task?: TaskItem): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'TASKS') === 'NONE') return false;
  if (isBaseLeadership(user) || hasCapability(user, 'TASKS_DELETE')) return true;
  if (task && user?.name && task.creatorName === user.name) return true;
  return false;
}

/** Umbrella check replacing the old canManageTasksAndEvents() for the Tasks page. */
export function canManageTasks(user: SessionUser): boolean {
  return canCreateTask(user) || canEditTask(user) || canDeleteTask(user);
}

/**
 * President, Vice President, and Chief Coordinators keep seeing all tasks and
 * deadlines (plus Super User, Centre Head, Base Leadership, or TASKS_VIEW_ALL).
 * Respects an explicit Group Policy View = 'NONE' or 'OWN' override.
 */
export function canViewAllTaskDeadlines(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'TASKS');
  if (viewOverride === 'NONE' || viewOverride === 'OWN') return false;
  if (viewOverride === 'ALL' || hasCapability(user, 'TASKS_VIEW_ALL')) return true;
  return isBaseLeadership(user) || isCentreHead(user) || isPresident(user) || isVicePresident(user) || isChiefCoordinator(user) || isExecutiveRole(user);
}

/**
 * Extended task visibility: wraps the existing `canViewTask` (individual assignee /
 * event-committee membership) and adds department-scoped visibility for Heads, so a
 * Head sees every task assigned to a member of their own department, not just tasks
 * they personally own or committees they sit on. Respects explicit Group Policy
 * View = 'NONE' / 'OWN' overrides so policies can override built-in access.
 */
export function canViewTaskExtended(task: TaskItem, user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'TASKS');
  if (viewOverride === 'NONE') return false;
  if (viewOverride === 'OWN') return canViewTask(task as any, user as any);
  if (viewOverride === 'ALL' || hasCapability(user, 'TASKS_VIEW_ALL')) return true;
  if (isExecutiveRole(user)) return true;
  if (canViewTask(task as any, user as any)) return true;
  if (isSocialMediaPostTask(task) && isSocialMediaHeadOrSrHead(user)) return true;
  if (!isHeadRole(user)) return false;

  const department = user.department || resolveMember(user)?.department;
  if (!department) return false;

  if (task.assigneeType === 'individual') {
    const members = getMembers();
    const assigneeMember = task.assigneeId
      ? members.find(m => m.id === task.assigneeId)
      : members.find(m =>
          (task.assigneeEmail && m.email.toLowerCase() === task.assigneeEmail.toLowerCase()) ||
          m.name.toLowerCase() === (task.assignee || '').toLowerCase()
        );
    return assigneeMember?.department === department;
  }

  return false;
}

/** Check if user is Dr. Subhadeep / Centre Head Leadership. */
export function isDrSubhadeep(user: SessionUser): boolean {
  if (!user) return false;
  const name = (user.name || '').toLowerCase();
  const email = (user.email || '').toLowerCase();
  return name.includes('subhadeep') || name.includes('subhadip') || name.includes('subhadeepmukherjee') || email.includes('subhadeep');
}

/**
 * Check if user is Kayomarz Pavri — the founding Super User (seeded as member
 * 'm1'). Identity-based (matches by id, name, or either of his known login
 * emails) rather than tier/role alone, so it keeps working even if his tier,
 * role string, or login email ever changes, and even as additional Super User
 * accounts are added that would otherwise be just as hidden from him as they
 * are from everyone else.
 */
export function isKayomarzPavri(user: SessionUser): boolean {
  if (!user) return false;
  const name = (user.name || '').toLowerCase();
  const email = (user.email || '').toLowerCase();
  return user.id === 'm1' || name.includes('kayomarz') || email === 'kayo2970@gmail.com' || email === 'kayo2970@outlook.com';
}

/**
 * Full, unrestricted account visibility — sees every member record, including
 * other Super User accounts that are otherwise hidden from the general
 * directory (see the Security & Privacy filter in the Directory page). Any
 * Super User already sees every other hidden account; Kayomarz Pavri gets
 * this by identity as well, so the override survives regardless of which
 * account/tier he's currently logged in under.
 */
export function canViewHiddenAccounts(user: SessionUser): boolean {
  if (!user) return false;
  return user.tier === 1 || user.role === 'Super User' || isKayomarzPavri(user);
}

/**
 * Rating & Report visibility: leadership, Centre Head, and Dr. Subhadeep Mukherjee see everything;
 * a Head sees ratings for members of their own department (their "team"); everyone else sees only ratings given to them.
 */
export function canViewRating(rating: RatingItem, user: SessionUser): boolean {
  if (!user) return false;
  if (isBaseLeadership(user) || isCentreHead(user) || isAdvisor(user) || isDrSubhadeep(user) || hasCapability(user, 'VIEW_ALL_REPORTS') || hasModuleViewAllGrant(user, 'RATINGS')) return true;

  const isOwn =
    rating.targetId === user.id ||
    rating.targetName.toLowerCase() === user.name.toLowerCase();
  if (isOwn) return true;

  if (isHeadRole(user)) {
    const department = user.department || resolveMember(user)?.department;
    if (!department) return false;
    const members = getMembers();
    const targetMember = members.find(m => m.id === rating.targetId) ||
      members.find(m => m.name.toLowerCase() === rating.targetName.toLowerCase());
    return targetMember?.department === department;
  }

  return false;
}

/**
 * Rating edit/delete permission: the rating's own author, Centre Head, Advisor, a
 * RATING_EDIT_ANY grant, or a moduleAccess.RATINGS.edit override ('ALL'
 * grants edit-any, 'NONE' revokes even the author's own edit rights).
 */
export function canEditRating(rating: RatingItem, user: SessionUser): boolean {
  if (!user) return false;
  const override = resolveModuleEditOverride(user, 'RATINGS');
  const isAuthor = user.name === rating.raterName;
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  if (user.tier === 1 || isAuthor || isCentreHead(user) || isAdvisor(user) || hasCapability(user, 'RATING_EDIT_ANY')) return true;
  if (override === 'OWN') return isAuthor;

  return false;
}

/**
 * Full member roster visibility: everyone tier <= 5 (Advisory Board through Core
 * Committee, which already covers every Head-role member seeded at tier 5, plus the
 * tier-3 "Head of Events" case). Training Associates (tier 6) and Alumni (tier 7) only
 * see their own profile. Explicit Group Policy View = 'OWN' or 'NONE' restricts
 * visibility to the user's own profile (never locking them out of their own profile).
 */
export function canViewFullDirectory(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'DIRECTORY');
  if (viewOverride === 'OWN' || viewOverride === 'NONE') return false;
  if (viewOverride === 'ALL' || hasCapability(user, 'VIEW_FULL_DIRECTORY')) return true;
  return user.tier <= 5 || isHeadRole(user) || isExecutiveRole(user);
}

/**
 * Checks whether `actor` may add a member at the given division/tier/role level.
 * - Super User (tier 1) can always add anyone.
 * - Super User level can NEVER be granted through Group Policy or by a non-Super-User.
 * - Centre Head / Advisor level can only be granted by Super User, Centre Head, or Advisor.
 * - Group Policy EDIT_DIRECTORY: trainee can add only students; faculty can add faculty and students.
 */
export function canAddMemberWithLevel(
  actor: SessionUser,
  targetDivision?: string,
  targetTier?: number,
  targetRole?: string
): { allowed: boolean; reason?: string } {
  if (!actor || isAlumniRole(actor)) return { allowed: false, reason: 'Not authorized to add members.' };
  const roleLower = (targetRole || '').toLowerCase();
  const isTargetSuperUser = targetTier === 1 || roleLower.includes('super user') || roleLower.includes('superuser');
  if (isTargetSuperUser && actor.tier !== 1) {
    return { allowed: false, reason: 'Super User level can never be granted this way.' };
  }
  if (actor.tier === 1) return { allowed: true };

  const isTargetHighPriv =
    (typeof targetTier === 'number' && targetTier <= 2) ||
    (!roleLower.includes('chief advisor') &&
      (roleLower.includes('centre head') || roleLower.includes('center head') || /\badvisor\b/i.test(roleLower)));

  if (isCentreHead(actor) || isAdvisor(actor)) {
    return { allowed: true };
  }

  if (isTargetHighPriv) {
    return { allowed: false, reason: 'Only a Super User, Centre Head, or Advisor can assign Centre Head or Advisor level.' };
  }

  const hasPolicyAdd =
    hasCapability(actor, 'EDIT_DIRECTORY') ||
    resolveModuleEditOverride(actor, 'DIRECTORY') === 'ALL';
  if (!hasPolicyAdd) {
    return { allowed: false, reason: 'You do not have permission to add members.' };
  }

  const isTargetFaculty =
    targetDivision === 'Faculty' ||
    ((roleLower.includes('faculty') || roleLower.includes('professor') || roleLower.includes('prof.')) &&
      !roleLower.includes('faculty ambassador'));

  if (isTargetFaculty && !isFaculty(actor)) {
    return { allowed: false, reason: 'Only faculty (or Centre Head / Advisor / Super User) can add faculty members.' };
  }

  return { allowed: true };
}

/** True when a role/tier assignment would give Centre Head or Advisor level (triggers confirmation warning). */
export function isTargetHighPrivilegeRole(targetTier?: number, targetRole?: string): boolean {
  if (typeof targetTier === 'number' && targetTier <= 2) return true;
  const r = (targetRole || '').toLowerCase();
  if (!r || r.includes('chief advisor')) return false;
  return r.includes('centre head') || r.includes('center head') || /\badvisor\b/i.test(r);
}

/**
 * Self-edit lock: nobody whose member editing comes from a Group Policy can
 * change their own title, tier, division, or department.
 */
export function isSelfTitleOrLevelEditBlocked(
  actor: SessionUser,
  targetMember: { id?: string; email?: string },
  updates: Record<string, any>
): { blocked: boolean; reason?: string } {
  if (!actor || !targetMember || actor.tier === 1 || isCentreHead(actor) || isAdvisor(actor)) {
    return { blocked: false };
  }
  const sameId = !!(actor.id && targetMember.id && actor.id === targetMember.id);
  const sameEmail = !!(actor.email && targetMember.email && actor.email.toLowerCase() === targetMember.email.toLowerCase());
  if (!sameId && !sameEmail) return { blocked: false };
  const lockedFields = ['role', 'tier', 'division', 'department'];
  if (lockedFields.some(f => f in updates && updates[f] !== undefined)) {
    return {
      blocked: true,
      reason: 'Security warning: members with Group Policy directory access cannot change their own title or access level.',
    };
  }
  return { blocked: false };
}

/**
 * Roster CRUD access at all (shows the Add Member button, CSV import, and
 * the Remove Member action) — a hard lock to Centre Head, Advisor, and
 * Super User (all covered by isCentreHead — see its own doc comment).
 * Deliberately NOT overridable by a Group Policy grant (no EDIT_DIRECTORY
 * capability, no moduleAccess 'ALL' override consulted here) — granting
 * someone Members Directory access through Group Policies can only ever
 * give them view access (canViewFullDirectory / moduleAccess.DIRECTORY.view),
 * never the ability to add or remove a member; see the Policies page, whose
 * Module Access row for Members Directory omits the Edit column for this
 * exact reason. PER-ROW edit permission for a specific member (fixing a
 * typo in a record you personally added) is a separate, narrower mechanism
 * — see canEditMemberRecordRow — and is unaffected by this restriction.
 */
export function canEditDirectory(user: SessionUser): boolean {
  if (isExecutiveRole(user) || isAlumniRole(user)) return false;
  return isCentreHead(user);
}

/**
 * Whether `user` may open the Add Member flow — Centre Head, Advisor, and
 * Super User only (same restriction as canEditDirectory; an Executive role
 * like President/Vice President/Chief Coordinator no longer gets an
 * exception here — adding and removing roster members is limited to
 * leadership that already manages the directory).
 */
export function canAddMember(user: SessionUser): boolean {
  if (isAlumniRole(user)) return false;
  return canEditDirectory(user);
}

/**
 * Whether adding a new member to the roster lands immediately or needs
 * sign-off first. An Executive role (President, Vice President, Chief
 * Coordinator) is trusted BY their designation to add a member and allot
 * them to the roster, committees, events, and tasks immediately — same as
 * they're already trusted to create events/tasks and allot committee
 * rosters — with no pre-approval gate blocking the addition from landing.
 * Any oversight from the Centre Head or GG Campus Events Head happens AFTER
 * the member is already added and visible, as a purely tracked, non-blocking
 * ask-and-answer (see local-data.ts's requestApproval/ApprovalRequest and
 * the Directory page's "Request Approval" action) — never before it. The
 * only thing that can still gate a roster addition is an explicit,
 * admin-configured Group Policy that grants EDIT_DIRECTORY with
 * requiresApproval set — the same generic mechanism every other module's
 * approval requirement already falls back to.
 */
export function getMemberApprovalRequirement(user: SessionUser): ApprovalRequirement {
  return getApprovalRequirement(user, 'EDIT_DIRECTORY', isBaseLeadership(user) || isExecutiveRole(user));
}

/** Whether `user` is the resolved approver for a specific pending member addition — Centre Head or Super User only, mirroring canApprovePendingTask's fixed CENTER_HEAD default. */
export function canApprovePendingMember(member: Member, user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (member.approvalStatus !== 'pending_create') return false;
  if (member.approverType === 'SPECIFIC_MEMBER' && member.approverMemberId) {
    return resolveMember(user)?.id === member.approverMemberId;
  }
  return isCentreHead(user);
}

/** Check if user can terminate members (Centre Head or Super User only). */
export function canTerminateMember(user: SessionUser): boolean {
  if (isExecutiveRole(user) || isAlumniRole(user)) return false;
  return isCentreHead(user) || user?.tier === 1 || hasCapability(user, 'TERMINATE_MEMBER');
}

/**
 * Directly set another member's password, taking effect immediately with no OTP
 * or self-setup step for them to complete. Deliberately Super User (tier 1) ONLY —
 * unlike most admin actions in this file, isCentreHead() is NOT accepted here.
 * Centre Head can still ask a member to set up their own password on next login
 * (see requestMemberPasswordReset), just not assign one directly.
 */
export function canSetMemberPassword(user: SessionUser): boolean {
  return user?.tier === 1;
}

/** Check if user is in the Faculty division or holds a professor/faculty title.
 *  Faculty Ambassadors are explicitly excluded — they are students, never Faculty. */
export function isFaculty(user: SessionUser): boolean {
  if (!user) return false;
  if (isFacultyAmbassador(user)) return false;
  if (user.division === 'Faculty') return true;
  const role = (user.role || '').toLowerCase();
  return role.includes('faculty') || role.includes('professor') || role.includes('prof.');
}

/** Check if a member belongs to the student Social Media team. Professors/Faculty are strictly excluded. */
export function isSocialMediaTeamMember(member: { division?: string; department?: string; committee?: string; role?: string; status?: string } | null | undefined): boolean {
  if (!member || isFaculty(member as SessionUser) || member.status === 'Terminated') return false;
  const dept = (member.department || '').toLowerCase();
  const comm = (member.committee || '').toLowerCase();
  const role = (member.role || '').toLowerCase();
  return (
    dept.includes('social media') ||
    comm.includes('social media') ||
    role.includes('social media')
  );
}

/** Check if a member is the Head or Senior Head of Social Media. */
export function isSocialMediaHeadOrSrHead(member: { division?: string; department?: string; committee?: string; role?: string; status?: string } | null | undefined): boolean {
  if (!member || isFaculty(member as SessionUser) || member.status === 'Terminated') return false;
  if (!isSocialMediaTeamMember(member)) return false;
  const role = (member.role || '').toLowerCase();
  return role.includes('head') || role.includes('lead');
}

/** Check if a member is the Head of Social Media (non-senior). */
export function isSocialMediaHead(member: { division?: string; department?: string; committee?: string; role?: string; status?: string } | null | undefined): boolean {
  if (!member || isFaculty(member as SessionUser) || member.status === 'Terminated') return false;
  if (!isSocialMediaTeamMember(member)) return false;
  const role = (member.role || '').toLowerCase();
  return (role.includes('head') || role.includes('lead')) && !role.includes('senior') && !role.includes('sr');
}

/** Check if a member is the Senior Head of Social Media. */
export function isSocialMediaSrHead(member: { division?: string; department?: string; committee?: string; role?: string; status?: string } | null | undefined): boolean {
  if (!member || isFaculty(member as SessionUser) || member.status === 'Terminated') return false;
  if (!isSocialMediaTeamMember(member)) return false;
  const role = (member.role || '').toLowerCase();
  return (role.includes('head') || role.includes('lead')) && (role.includes('senior') || role.includes('sr.') || role.includes('sr '));
}

/** Check if a task is a social media posting/design deliverable task. */
export function isSocialMediaPostTask(task: {
  title?: string;
  workflowType?: string;
  taskCategory?: string;
  isSocialMediaPost?: boolean;
  platform?: string;
} | null | undefined): boolean {
  if (!task) return false;
  if (task.workflowType === 'design_social_posting' || task.workflowType === 'holiday_design_social' || task.workflowType === 'event_social_post') {
    return true;
  }
  if (task.isSocialMediaPost === true) return true;
  if (task.platform === 'instagram' || task.platform === 'linkedin') return true;
  const title = (task.title || '').toLowerCase();
  return title.includes('social media') || title.includes('[social media posting]');
}

/**
 * Guest Directory (visiting-card contacts) — standing access for Centre Head,
 * Super User, Faculty/Professors, General Secretaries, Chief Coordinators,
 * President, Vice President, and Advisory Board (Faculty Ambassadors excluded).
 * Explicit Group Policy View/Edit 'NONE' blocks access completely; 'OWN'/'ALL'
 * or GUEST_DIRECTORY_ACCESS grants access.
 */
export function canAccessGuestDirectory(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'GUEST_DIRECTORY');
  const editOverride = resolveModuleEditOverride(user, 'GUEST_DIRECTORY');
  if (viewOverride === 'NONE' || editOverride === 'NONE') return false;
  if (viewOverride === 'ALL' || viewOverride === 'OWN' || editOverride === 'ALL' || editOverride === 'OWN') return true;
  if (hasCapability(user, 'GUEST_DIRECTORY_ACCESS')) return true;
  return isStandingGuestDirectoryMember(user);
}

/** Check if user can delete contacts from guest directory — Centre Head/Super User by default, or an explicit GUEST_DIRECTORY_DELETE grant. */
export function canRemoveGuestContact(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'GUEST_DIRECTORY') === 'NONE') return false;
  if (resolveModuleViewOverride(user, 'GUEST_DIRECTORY') === 'NONE') return false;
  if (isExecutiveRole(user) && !isCentreHead(user)) return false;
  return isCentreHead(user) || hasCapability(user, 'GUEST_DIRECTORY_DELETE');
}

/**
 * Form builder access — existing convention (tier 1 or tier 5), plus any Head
 * regardless of tier, or a BUILD_FORMS grant. A moduleAccess.FORMS.edit
 * override always wins: 'NONE' revokes, 'ALL' grants outright.
 */
export function canBuildForms(user: SessionUser): boolean {
  if (isAlumniRole(user)) return false;
  const override = resolveModuleEditOverride(user, 'FORMS');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  return (!!user && (user.tier === 1 || user.tier === 5)) || isHeadRole(user) || isExecutiveRole(user) || hasCapability(user, 'BUILD_FORMS');
}

/** Training Associates (division 'Training Associate'): may build public forms of their own, which go for sign-off first. */
export function isTrainingAssociate(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  return (user as any).division === 'Training Associate';
}

/** Anyone who may create public forms: the usual form builders, plus Training Associates (their forms always need sign-off). */
export function canCreateForms(user: SessionUser): boolean {
  if (canBuildForms(user)) return true;
  return isTrainingAssociate(user) && resolveModuleEditOverride(user, 'FORMS') !== 'NONE';
}

/** A Training Associate who is not a full form builder some other way sees only the forms they created. */
export function seesOnlyOwnForms(user: SessionUser): boolean {
  return isTrainingAssociate(user) && !canBuildForms(user);
}

export function isOwnForm(form: { createdById?: string; submittedByEmail?: string }, user: SessionUser): boolean {
  if (!user) return false;
  if (form.createdById) return form.createdById === user.id;
  return !!form.submittedByEmail && !!user.email && form.submittedByEmail.toLowerCase() === user.email.toLowerCase();
}

/** Check if user can delete public forms (Centre Head or Super User only), or a moduleAccess.FORMS.edit === 'ALL' grant. */
export function canDeleteForms(user: SessionUser): boolean {
  if (isExecutiveRole(user) || isAlumniRole(user)) return false;
  if (resolveModuleEditOverride(user, 'FORMS') === 'NONE') return false;
  return isCentreHead(user) || user?.tier === 1 || resolveModuleEditOverride(user, 'FORMS') === 'ALL';
}

/**
 * Whether building/editing/deleting a public form lands immediately or needs
 * Centre Head sign-off first. Forms are public-facing (a live link goes out
 * the moment it's built), so the trusted-without-approval set is narrower and
 * specific: Centre Head, Finance Head, any of the three named Events Head
 * roles, or Design Head — a generic/unnamed "Head" role, Executive roles,
 * Advisory Board, and Core Committee all route through approval.
 */
export function getFormApprovalRequirement(user: SessionUser, action: 'CREATE' | 'EDIT' | 'DELETE'): ApprovalRequirement {
  const trusted = user?.tier === 1 || isCentreHead(user) || isFinanceHead(user) || isDesignHead(user) || isHeadOfEvents(user);
  if (trusted) return { requiresApproval: false };

  // canBuildForms()/canDeleteForms() grant Core Committee, any generic Head
  // role, and Executive roles access with no policy involved at all —
  // getApprovalRequirement() only reasons about policy-granted capabilities,
  // so it can't see that built-in grant. Check the real access gate directly
  // and route it through approval whenever they have access by any means.
  const hasAccess = action === 'DELETE' ? canDeleteForms(user) || canCreateForms(user) : canCreateForms(user);
  if (!hasAccess) return { requiresApproval: false };
  return applyClientApproverOverride(user, {
    requiresApproval: true,
    approverType: 'CENTER_HEAD',
    approverName: 'the Centre Head',
    policyName: 'Public Form Sign-off Requirement',
  });
}

/** Whether `user` is the resolved approver for a specific pending form (create, edit, or delete). */
export function canApprovePendingForm(form: PublicFormItem, user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (form.approvalStatus !== 'pending_create' && form.approvalStatus !== 'pending_edit' && form.approvalStatus !== 'pending_delete') return false;

  const member = resolveMember(user);
  if (!member) return false;

  if (form.approverType === 'SPECIFIC_MEMBER') return member.id === form.approverMemberId;
  if (form.approverType === 'POLICY_TAG' && form.approverPolicyTagId) {
    const tagPolicy = getGroupPolicies().find(p => p.id === form.approverPolicyTagId);
    return !!tagPolicy && memberMatchesPolicy(member, tagPolicy);
  }
  // CENTER_HEAD (default). A Training Associate's form is also decided by the GG Campus Events Head.
  return isCentreHead(user) || (form.createdByDivision === 'Training Associate' && isEventsHeadGgCampus(user));
}

/**
 * Announcement authoring — Core Committee, Advisory Board, Faculty, Heads,
 * Centre Head & GG Campus Events Head, or a CREATE_ANNOUNCEMENT grant. A
 * moduleAccess.ANNOUNCEMENTS.edit override always wins over that baseline.
 */
export function canCreateAnnouncement(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  const override = resolveModuleEditOverride(user, 'ANNOUNCEMENTS');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  if (isChiefAdvisor(user)) return false; // view-only
  return isBaseLeadership(user) || isCoreCommitteeTier(user) || user.tier === 4 || user.tier === 5 || isFaculty(user) || isHeadRole(user) || hasCapability(user, 'CREATE_ANNOUNCEMENT');
}

/** Delete/retract a published announcement — Centre Head, Super User, or a DELETE_ANNOUNCEMENT grant. Enforced server-side too, see /api/announcements/[id]'s DELETE. Edit 'NONE' blocks deletion. */
export function canDeleteAnnouncement(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (resolveModuleEditOverride(user, 'ANNOUNCEMENTS') === 'NONE') return false;
  return isCentreHead(user) || hasCapability(user, 'DELETE_ANNOUNCEMENT');
}

/**
 * Design Portal visibility: a plain Design submitter only sees their own uploads
 * (plus anything explicitly assigned to them to proofread — handled separately in
 * the page's own "proofread" tab). Leadership and any Head see every submission.
 * Also doubles as the Design Portal's edit-any-submission gate (see designs/page.tsx),
 * so a moduleAccess.DESIGNS.view === 'ALL' grant here also grants edit-any there.
 */
export function canViewAllDesigns(user: SessionUser): boolean {
  if (isAlumniRole(user) || isExecutiveRole(user)) return false;
  return isBaseLeadership(user) || isDesignHead(user) || hasCapability(user, 'VIEW_ALL_DESIGNS') || hasModuleViewAllGrant(user, 'DESIGNS');
}

/** Task extension request permission: own task or a team member in department (for Heads). */
export function canRequestTaskExtension(task: TaskItem, user: SessionUser): boolean {
  if (!user) return false;
  if (user.id && task.assigneeId === user.id) return true;
  if (user.email && task.assigneeEmail?.toLowerCase() === user.email.toLowerCase()) return true;
  if (user.name && task.assignee.toLowerCase() === user.name.toLowerCase()) return true;

  if (isHeadRole(user)) {
    const department = user.department || resolveMember(user)?.department;
    if (!department) return false;
    const members = getMembers();
    const assigneeMember = members.find(m => m.id === task.assigneeId || m.name.toLowerCase() === task.assignee.toLowerCase());
    return assigneeMember?.department === department;
  }
  return false;
}

/** Task extension approval/rejection: base leadership, or Faculty. */
export function canDecideTaskExtension(user: SessionUser): boolean {
  if (isChiefAdvisor(user)) return false; // view-only
  return isBaseLeadership(user) || isFaculty(user) || hasCapability(user, 'DECIDE_TASK_EXTENSION');
}

/**
 * Who may actually change a task's status — acknowledge it (Assigned →
 * In Progress) or mark it complete. Deliberately narrower than canViewTask/
 * canEditTask: the assignee themselves (isTaskAssignee — individual, or a
 * member of the assigned committee/group), the Centre Head, either campus's
 * Head of Events, or the Super User. Nobody else — not Core Committee, not
 * Executive roles, not other Heads — can act on a task they aren't assigned
 * to just because they can see or manage it.
 */
export function canChangeTaskStatus(task: TaskItem, user: SessionUser): boolean {
  if (!user || !task) return false;
  if (task.approvalStatus === 'pending_create' || task.approvalStatus === 'pending_edit' || task.approvalStatus === 'rejected') {
    return false;
  }
  if (user.tier === 1) return true;
  if (isCentreHead(user)) return true;
  if (isHeadOfEvents(user) || isEventsHeadGgCampus(user) || isEventsHeadRtcCampus(user)) return true;
  if (isSocialMediaPostTask(task) && isSocialMediaHeadOrSrHead(user)) return true;
  return isTaskAssignee(task, user);
}

/** Mail Merge tool (displayed name — internally still "Guest Invites"/GUEST_INVITES/MANAGE_GUEST_INVITES to avoid touching routes, permission keys, or stored data) — Centre Head/Super User by default, or a MANAGE_GUEST_INVITES/moduleAccess grant. */
export function canManageGuestInvites(user: SessionUser): boolean {
  const override = resolveModuleEditOverride(user, 'GUEST_INVITES');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  return isCentreHead(user) || hasCapability(user, 'MANAGE_GUEST_INVITES');
}

/** Backup & Restore access — Super User by default, or a MANAGE_BACKUP grant / moduleAccess.BACKUP.edit === 'ALL'.
 *  Never revocable from Super User (tier 1). */
export function canManageBackup(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  const editOverride = resolveModuleEditOverride(user, 'BACKUP');
  if (editOverride === 'NONE') return false;
  if (editOverride === 'ALL') return true;
  return hasCapability(user, 'MANAGE_BACKUP');
}

/** Email Management access — Super User/Centre Head by default, or a MANAGE_EMAIL_SETTINGS grant. */
export function canManageEmailSettings(user: SessionUser): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  const override = resolveModuleEditOverride(user, 'EMAIL');
  if (override === 'NONE') return false;
  if (override === 'ALL') return true;
  return isCentreHead(user) || hasCapability(user, 'MANAGE_EMAIL_SETTINGS');
}

/**
 * Centre mailbox lock helper: allows anyone allowed to send mail AND preserves
 * event pass email, certificate email, and termination notice sending today.
 */
export function canSendCentreMail(
  actor: SessionUser,
  context?: { purpose?: 'event_pass' | 'termination_notice' | 'certificate' | 'general' }
): boolean {
  if (!actor) return false;
  if (actor.tier === 1 || isCentreHead(actor) || isAdvisor(actor) || canManageEmailSettings(actor)) return true;
  const purpose = context?.purpose;
  if (purpose === 'event_pass') return canDispatchEventPasses(actor);
  if (purpose === 'certificate') return canSendCertificates(actor);
  if (purpose === 'termination_notice') return canTerminateMember(actor);
  return false;
}

/** Performance Reports module view helper (wired to moduleAccess.REPORTS). */
export function canViewReports(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'REPORTS');
  if (viewOverride === 'NONE') return false;
  if (viewOverride === 'ALL' || viewOverride === 'OWN') return true;
  return isBaseLeadership(user) || isCentreHead(user) || isAdvisor(user) || isHeadRole(user) || hasCapability(user, 'VIEW_ALL_REPORTS');
}

/** Performance Reports module edit helper (wired to moduleAccess.REPORTS). */
export function canEditReports(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  const editOverride = resolveModuleEditOverride(user, 'REPORTS');
  if (editOverride === 'NONE') return false;
  if (editOverride === 'ALL') return true;
  return isBaseLeadership(user) || isCentreHead(user) || isAdvisor(user) || hasCapability(user, 'RATING_EDIT_ANY');
}

/** Visiting Card module helper (wired to moduleAccess.VISITING_CARD & VISITING_CARD_ACCESS). */
export function canManageVisitingCards(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'VISITING_CARD');
  const editOverride = resolveModuleEditOverride(user, 'VISITING_CARD');
  if (viewOverride === 'NONE' || editOverride === 'NONE') return false;
  if (viewOverride === 'ALL' || editOverride === 'ALL') return true;
  return isCentreHead(user) || isFaculty(user) || isStandingGuestDirectoryMember(user) || hasCapability(user, 'VISITING_CARD_ACCESS');
}

/** Approvals Queue module helper (wired to moduleAccess.APPROVALS). */
export function canAccessApprovalsQueue(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'APPROVALS');
  if (viewOverride === 'NONE') return false;
  if (viewOverride === 'ALL' || viewOverride === 'OWN') return true;
  return isCentreHead(user) || isAdvisor(user) || isEventsHeadGgCampus(user) || isHeadRole(user) || isExecutiveRole(user);
}

/** Procurement module view helper (wired to moduleAccess.PROCUREMENT). Approval stays locked to Centre Head & Advisor. */
export function canViewProcurementModule(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  const viewOverride = resolveModuleViewOverride(user, 'PROCUREMENT');
  if (viewOverride === 'NONE') return false;
  return true;
}

/** Procurement submission helper (wired to moduleAccess.PROCUREMENT). Edit 'NONE' makes it view-only. */
export function canSubmitProcurementRequest(user: SessionUser): boolean {
  if (!user || isAlumniRole(user)) return false;
  if (user.tier === 1) return true;
  const editOverride = resolveModuleEditOverride(user, 'PROCUREMENT');
  if (editOverride === 'NONE') return false;
  return true;
}

/**
 * Whether an announcement's target `scope` matches a given viewer — the canonical
 * implementation (and the recipient-set builder it shares logic with) lives in
 * announcement-scope.ts so both real email dispatch (server) and this per-viewer
 * relevance check can use the exact same scope-matching rules.
 */
export { getAnnouncementScopeMatch } from './announcement-scope';
