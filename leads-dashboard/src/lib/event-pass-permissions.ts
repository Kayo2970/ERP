/**
 * event-pass-permissions.ts — Server-side authorization helpers for Event Pass
 * scanning, check-in, cancellation, and wallet pass messaging.
 *
 * Role matrix:
 * - Super Users, Centre Head, Advisors: everything.
 * - Core Committee & Advisory Board: scan, check in, cancel passes, message guests' wallet passes.
 * - Training Associates: scan and check in ONLY (no cancel, no wallet message).
 * - Any other member without scanner/pass rights: refused (403).
 */
import {
  type AccessLevelSettings,
  type ServerUser,
  canScanEventPasses,
  isAdvisoryBoard,
  isAdvisor,
  isBaseLeadership,
  isCentreHead,
  isCoreCommitteeTier,
  isHeadRole,
  isModuleBlocked,
  isTrainingAssociate,
  hasCap,
  moduleEditOverride,
} from './permissions-server';

function isElevatedPassAuthority(user: ServerUser, settings: AccessLevelSettings): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (isCentreHead(user, settings) || isAdvisor(user)) return true;
  if (isBaseLeadership(user, settings) || isHeadRole(user, settings) || user.tier === 2.5) return true;
  return hasCap(user, 'MANAGE_EVENT_PASSES') || moduleEditOverride(user, 'EVENT_PASSES') === 'ALL';
}

function isCoreOrAdvisory(user: ServerUser, settings: AccessLevelSettings): boolean {
  if (!user) return false;
  return isCoreCommitteeTier(user, settings) || user.division === 'Core Committee' || isAdvisoryBoard(user);
}

/** Can scan QR passes and check guests in. Includes Training Associates (unless blocked by policy). */
export function canScanOrCheckInPass(user: ServerUser, settings: AccessLevelSettings): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (isModuleBlocked(user, 'EVENT_PASSES')) return false;
  if (canScanEventPasses(user, settings)) return true;
  return isTrainingAssociate(user);
}

/** Can cancel passes. Super User, Centre Head, Advisors, Core Committee, Advisory Board, or explicit delete cap. Refuses Training Associates. */
export function canCancelEventPass(user: ServerUser, settings: AccessLevelSettings): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (isModuleBlocked(user, 'EVENT_PASSES')) return false;
  if (isElevatedPassAuthority(user, settings)) return true;
  if (isCoreOrAdvisory(user, settings)) return true;
  if (hasCap(user, 'EVENT_PASSES_DELETE')) return true;
  return false;
}

/** Can message guests' wallet passes. Super User, Centre Head, Advisors, Core Committee, Advisory Board, or explicit dispatch cap. Refuses Training Associates. */
export function canMessageWalletPasses(user: ServerUser, settings: AccessLevelSettings): boolean {
  if (!user) return false;
  if (user.tier === 1) return true;
  if (isModuleBlocked(user, 'EVENT_PASSES')) return false;
  if (isElevatedPassAuthority(user, settings)) return true;
  if (isCoreOrAdvisory(user, settings)) return true;
  if (hasCap(user, 'EVENT_PASSES_DISPATCH')) return true;
  return false;
}

/** Current calendar date in IST (YYYY-MM-DD), matching the centre's timezone. */
export function todayIsoIST(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}
