/**
 * member-guard.ts — invariants shared by every server route that writes to
 * the members collection (single-record and bulk alike): Kayomarz Pavri
 * always stays an active Super User, and the roster always keeps at least
 * one active Super User. Centralized here so the bulk routes can't drift
 * from the single-record ones.
 */

const KAYOMARZ_EMAILS = new Set(['kayo2970@gmail.com', 'kayo2970@outlook.com']);

export function isKayomarzIdentity(m: any): boolean {
  if (!m) return false;
  return m.id === 'm1' || (m.name || '').toLowerCase().includes('kayomarz') || KAYOMARZ_EMAILS.has((m.email || '').toLowerCase());
}

export function countActiveSuperUsersServer(members: any[]): number {
  return members.filter((m: any) =>
    (m.tier === 1 || m.role === 'Super User' || isKayomarzIdentity(m)) && m.status !== 'Terminated'
  ).length;
}

// Fields that change a member's standing/access in the system — changing any
// of these on ANYONE (including yourself) requires directory-edit access.
// passwordHash is never settable through the members routes at all
// (dedicated set-password/activation/reset routes own that).
export const PRIVILEGED_FIELDS = ['tier', 'role', 'status', 'division', 'department', 'approvalStatus', 'mustSetupPassword'];

/**
 * The Digital Visiting Card's designation: normally mirrors `role` (the
 * Directory-set designation), except a Super User (tier 1) may type a
 * free-text override — enforced server-side in members/[id]/route.ts, so
 * this can trust `cardDesignationOverride` being present at all means it
 * was legitimately set.
 */
export function effectiveCardDesignation(member: any): string {
  if (member?.tier === 1 && member?.cardDesignationOverride) {
    return member.cardDesignationOverride;
  }
  return member?.role || '';
}

/**
 * Returns true if the target tier/role represents Centre Head or Advisor level.
 * Used to warn before granting high-privilege roles and to enforce who can assign them.
 * Super User identity matching (isKayomarzIdentity) is untouched.
 */
export function isTargetHighPrivilegeRole(targetTier?: number, targetRole?: string): boolean {
  if (typeof targetTier === 'number' && targetTier <= 2) return true;
  const r = (targetRole || '').toLowerCase();
  if (!r || r.includes('chief advisor')) return false;
  return r.includes('centre head') || r.includes('center head') || /\badvisor\b/i.test(r);
}

/**
 * Checks whether a non-Super-User is attempting to grant Super User level.
 */
export function isTargetSuperUserLevel(targetTier?: number, targetRole?: string): boolean {
  if (targetTier === 1) return true;
  const r = (targetRole || '').toLowerCase();
  return r.includes('super user') || r.includes('superuser');
}

/**
 * Self-edit lock for privileged fields: anyone whose directory editing comes
 * from a Group Policy (not a built-in admin) cannot change their own title,
 * tier, division, or department.
 */
export function isSelfEscalationAttempt(
  actor: { id?: string; email?: string; tier?: number } | null | undefined,
  target: { id?: string; email?: string } | null | undefined,
  updates: Record<string, any>,
  isBuiltInDirectoryAdmin: boolean
): { blocked: boolean; reason?: string } {
  if (!actor || !target || actor.tier === 1 || isBuiltInDirectoryAdmin) {
    return { blocked: false };
  }
  const sameId = !!(actor.id && target.id && actor.id === target.id);
  const sameEmail = !!(actor.email && target.email && actor.email.toLowerCase() === target.email.toLowerCase());
  if (!sameId && !sameEmail) return { blocked: false };

  const lockedFields = ['role', 'tier', 'division', 'department'];
  if (lockedFields.some((f) => f in updates && updates[f] !== undefined)) {
    return {
      blocked: true,
      reason: 'Security warning: members with Group Policy directory access cannot change their own title or access level.',
    };
  }
  return { blocked: false };
}
