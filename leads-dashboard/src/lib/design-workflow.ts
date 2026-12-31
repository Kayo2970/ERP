/**
 * Shared client/server rules for the Design Portal workflow.
 * Pure functions only — safe to import from both Next.js API routes and client components.
 */

export type NormalizedCaptionStatus =
  | 'pending_submission'
  | 'pending_approval'
  | 'approved'
  | 'changes_requested';

export type DesignWorkflowStage =
  | 'caption_required'
  | 'caption_approval'
  | 'posting_required'
  | 'completed';

export type DesignStepKey =
  | 'draft'
  | 'proofreading'
  | 'changes_requested'
  | 'caption'
  | 'caption_approval'
  | 'posting'
  | 'completed';

export interface DesignLike {
  id?: string;
  category?: string;
  proofreadRequested?: boolean;
  review?: { status?: string; comments?: string; proofreaderName?: string; reviewedAt?: string };
  styleStatus?: string;
  workflowStage?: string;
  captionStatus?: string;
  postingInstagramDone?: boolean;
  postingLinkedinDone?: boolean;
  expiresAt?: string;
  isExpired?: boolean;
  fileUrl?: string;
  fileData?: string;
  linkedTaskId?: string;
  sourceTaskId?: string;
  captionTaskId?: string;
  captionApprovalTaskId?: string;
  postingInstagramTaskId?: string;
  postingLinkedinTaskId?: string;
  eventId?: string;
}

export interface TaskLike {
  id: string;
  title?: string;
  eventId?: string;
  status?: string;
  workflowType?: string;
  taskCategory?: string;
  isDesignDeliverable?: boolean;
  isSocialMediaPost?: boolean;
  designCategory?: string;
  designId?: string;
  platform?: string;
}

export interface MemberLike {
  id: string;
  name?: string;
  email?: string;
  role?: string;
  division?: string;
  department?: string;
  tier?: number;
  status?: string;
}

/** Handles both older live AWS strings (e.g. "pending submission") and newer underscore forms. */
export function normalizeCaptionStatus(status?: string | null): NormalizedCaptionStatus | undefined {
  if (!status || typeof status !== 'string') return undefined;
  const s = status.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'pending_submission') return 'pending_submission';
  if (s === 'pending_approval') return 'pending_approval';
  if (s === 'approved') return 'approved';
  if (s === 'changes_requested') return 'changes_requested';
  return undefined;
}

export function isParentEventTask(task: TaskLike | null | undefined): boolean {
  if (!task) return false;
  return task.workflowType === 'event_social_post' || task.workflowType === 'holiday_design_social';
}

export function isCaptionOrPostingTask(task: TaskLike | null | undefined): boolean {
  if (!task) return false;
  return (
    task.workflowType === 'design_caption_draft' ||
    task.workflowType === 'design_caption_review' ||
    task.workflowType === 'design_social_posting'
  );
}

/** A Design Zone deliverable task (excludes parent event tasks and caption/posting follow-up tasks). */
export function isDesignZoneTask(task: TaskLike | null | undefined): boolean {
  if (!task || isParentEventTask(task) || isCaptionOrPostingTask(task)) return false;
  return task.taskCategory === 'design' || task.isDesignDeliverable === true || Boolean(task.designCategory);
}

/**
 * General rule: ONLY Social Media designs get caption & posting steps.
 * Posters, banners, certificates, brochures, postage, and other designs complete
 * right after proofread approval.
 */
export function isSocialMediaDesign(
  design: DesignLike | null | undefined,
  tasks?: TaskLike[]
): boolean {
  if (!design) return false;
  const cat = (design.category || '').trim().toLowerCase();
  if (cat === 'social media' || cat === 'social media post') return true;
  if (cat.length > 0) return false;

  // Fallback only when category is missing/blank on legacy records
  if (tasks && tasks.length > 0) {
    const linked = tasks.find(
      (t) => (design.sourceTaskId && t.id === design.sourceTaskId) || (design.linkedTaskId && t.id === design.linkedTaskId)
    );
    if (linked) {
      return (
        linked.isSocialMediaPost === true ||
        linked.workflowType === 'design_social_posting' ||
        linked.workflowType === 'event_social_post' ||
        linked.workflowType === 'holiday_design_social' ||
        linked.platform === 'instagram' ||
        linked.platform === 'linkedin'
      );
    }
  }
  return false;
}

export function isDesignProofreadApproved(design: DesignLike | null | undefined): boolean {
  if (!design) return false;
  return !design.proofreadRequested || design.review?.status === 'Proofread Approved';
}

export function getDaysRemainingSafe(expiresAt?: string | null, nowMs: number = Date.now()): number | null {
  if (!expiresAt || typeof expiresAt !== 'string') return null;
  const ms = new Date(expiresAt).getTime();
  if (Number.isNaN(ms)) return null;
  return Math.ceil((ms - nowMs) / (1000 * 60 * 60 * 24));
}

export function isDesignExpiredSafe(design: DesignLike | null | undefined, nowMs: number = Date.now()): boolean {
  if (!design) return false;
  if (design.isExpired === true) return true;
  const days = getDaysRemainingSafe(design.expiresAt, nowMs);
  return days !== null && days <= 0;
}

export function formatSafeDate(dateStr?: string | null): string {
  if (!dateStr || typeof dateStr !== 'string') return '—';
  const part = dateStr.split('T')[0];
  return part || '—';
}

/**
 * Computes the effective workflow stage for a design.
 * Non-Social-Media designs that have passed proofreading are ALWAYS 'completed',
 * even if an older record is still stuck on caption_required / caption_approval / posting_required.
 */
export function getEffectiveWorkflowStage(
  design: DesignLike | null | undefined,
  tasks?: TaskLike[]
): DesignWorkflowStage | undefined {
  if (!design) return undefined;
  if (!isDesignProofreadApproved(design)) return undefined;

  if (!isSocialMediaDesign(design, tasks)) {
    return 'completed';
  }

  if (design.postingInstagramDone && design.postingLinkedinDone) return 'completed';
  if (design.workflowStage === 'completed') return 'completed';

  const captionStatus = normalizeCaptionStatus(design.captionStatus);
  if (design.workflowStage === 'posting_required' || captionStatus === 'approved') {
    return 'posting_required';
  }
  if (design.workflowStage === 'caption_approval' || captionStatus === 'pending_approval') {
    return 'caption_approval';
  }
  return 'caption_required';
}

export function normalizeDesignRecord<T extends DesignLike>(design: T, tasks?: TaskLike[]): T {
  const captionStatus = normalizeCaptionStatus(design.captionStatus);
  const effectiveStage = getEffectiveWorkflowStage(design, tasks);
  const isExpired = isDesignExpiredSafe(design);
  return {
    ...design,
    ...(captionStatus !== undefined ? { captionStatus } : {}),
    ...(effectiveStage !== undefined ? { workflowStage: effectiveStage } : {}),
    isExpired,
  };
}

export interface DesignCurrentStep {
  key: DesignStepKey;
  label: string;
  badgeClass: string;
  tab: 'overview' | 'proofreading' | 'style' | 'workflow';
  nextActionLabel: string;
}

/**
 * Returns the single clear current step + recommended next action for a design.
 * Style Approval is optional and never blocks or overrides the current step.
 */
export function getDesignCurrentStep(
  design: DesignLike | null | undefined,
  tasks?: TaskLike[],
  options?: { canReviewProofread?: boolean; canReviewCaptions?: boolean }
): DesignCurrentStep {
  if (!design) {
    return {
      key: 'draft',
      label: 'Draft',
      badgeClass: 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30',
      tab: 'overview',
      nextActionLabel: 'Open Design',
    };
  }

  if (design.review?.status === 'Changes Requested') {
    return {
      key: 'changes_requested',
      label: 'Changes Requested',
      badgeClass: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30',
      tab: 'overview',
      nextActionLabel: 'Upload Revised File',
    };
  }

  if (design.proofreadRequested && design.review?.status !== 'Proofread Approved') {
    return {
      key: 'proofreading',
      label: 'Proofreading',
      badgeClass: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30',
      tab: 'proofreading',
      nextActionLabel: options?.canReviewProofread ? 'Review Proofread' : 'View Proofread',
    };
  }

  const stage = getEffectiveWorkflowStage(design, tasks);
  if (!isSocialMediaDesign(design, tasks) || stage === 'completed') {
    return {
      key: 'completed',
      label: 'Completed',
      badgeClass: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
      tab: 'overview',
      nextActionLabel: 'View Design',
    };
  }

  if (stage === 'caption_approval') {
    return {
      key: 'caption_approval',
      label: 'Caption',
      badgeClass: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
      tab: 'workflow',
      nextActionLabel: options?.canReviewCaptions ? 'Review Captions' : 'View Captions',
    };
  }

  if (stage === 'posting_required') {
    return {
      key: 'posting',
      label: 'Posting',
      badgeClass: 'bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30',
      tab: 'workflow',
      nextActionLabel: 'Mark as Posted',
    };
  }

  const captionStatus = normalizeCaptionStatus(design.captionStatus);
  return {
    key: 'caption',
    label: captionStatus === 'changes_requested' ? 'Caption Revision' : 'Caption',
    badgeClass:
      captionStatus === 'changes_requested'
        ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30'
        : 'bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30',
    tab: 'workflow',
    nextActionLabel: captionStatus === 'changes_requested' ? 'Revise Captions' : 'Add Captions',
  };
}

/** Matches Centre Head or Advisor — both ticked by default for proofreading. */
export function isDefaultProofreaderMember(member: MemberLike | null | undefined): boolean {
  if (!member || member.status === 'Terminated') return false;
  const roleLower = (member.role || '').toLowerCase();
  const nameLower = (member.name || '').toLowerCase();
  const emailLower = (member.email || '').toLowerCase();
  if (nameLower.includes('ajay') || emailLower.includes('ajay')) return false;
  return (
    roleLower.includes('centre head') ||
    roleLower.includes('center head') ||
    roleLower.includes('advisor') ||
    member.tier === 2
  );
}

/**
 * Resolves the default proofreading approvers: Centre Head and Advisor.
 * Never falls back to just a single arbitrary faculty member.
 */
export function getDefaultProofreaders<T extends MemberLike>(members: T[]): T[] {
  const activeFaculty = (members || []).filter(
    (m) => m && m.status !== 'Terminated' && m.division === 'Faculty'
  );
  const defaults = activeFaculty.filter(isDefaultProofreaderMember);
  if (defaults.length > 0) return defaults;

  // Fallback across all non-terminated members in case Faculty division label differs
  return (members || []).filter((m) => m && m.status !== 'Terminated' && isDefaultProofreaderMember(m));
}

const CAPTION_POSTING_PATCH_FIELDS = new Set([
  'workflowStage',
  'captionStatus',
  'captionTaskId',
  'captionApprovalTaskId',
  'draftInstagramCaption',
  'draftLinkedinCaption',
  'approvedInstagramCaption',
  'approvedLinkedinCaption',
  'captionReviewComments',
  'postingInstagramTaskId',
  'postingLinkedinTaskId',
  'postingInstagramDone',
  'postingLinkedinDone',
]);

const PROTECTED_NON_CAPTION_FIELDS = new Set([
  'fileData',
  'fileName',
  'fileSize',
  'fileType',
  'fileUrl',
  'storageKey',
  'review',
  'styleStatus',
  'styleFeedback',
  'styleDecidedBy',
  'styleDecidedAt',
  'designerId',
  'designerEmail',
  'assignedProofreaderId',
  'assignedProofreaderIds',
  'assignedProofreaders',
  'assignedProofreaderEmail',
]);

/**
 * Returns true when a PATCH body only advances caption/posting workflow fields
 * (so submitters and Social Media team members are allowed to save them).
 */
export function isCaptionOrPostingOnlyPatch(body: Record<string, unknown> | null | undefined): boolean {
  if (!body || typeof body !== 'object') return false;
  const keys = Object.keys(body);
  if (keys.length === 0) return false;
  if (keys.some((k) => PROTECTED_NON_CAPTION_FIELDS.has(k))) return false;
  return keys.some((k) => CAPTION_POSTING_PATCH_FIELDS.has(k));
}
