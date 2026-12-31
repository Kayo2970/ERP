/**
 * announcement-scope.ts — the single source of truth for "who does an
 * announcement's `scope` actually target." Pure (no window/localStorage),
 * so it's safe to import from both server Route Handlers and client pages.
 *
 * Fixes the recipient targeting that `Member.committee` was meant to cover
 * but never can — every real member has `committee: undefined`; the field
 * that actually holds a value like "Executive Council" is `department`.
 * Ad-hoc scope values that aren't a division or a department (e.g. a named
 * event committee from getCommittees()) are resolved by matching against
 * EventCommittee.memberIds, which only exists nested inside EventItem —
 * not on Member at all.
 */
import type { Member, EventItem } from './local-data';

const DIVISION_SCOPES = ['Advisory Board', 'Core Committee', 'Training Associate', 'Alumni', 'Faculty'];

function isActiveMember(m: Member): boolean {
  return m.status !== 'Terminated' && !m.terminatedAt;
}

/** Pure, server-and-client-safe: given a scope string, the full member list, and
 *  the full event list, returns the active (non-terminated) members that scope
 *  actually targets. This is the ONLY place recipient-set logic should live —
 *  used for real sending (server) and anywhere the UI needs to preview/count who
 *  a scope reaches. */
export function resolveAnnouncementRecipients(
  scope: string,
  members: Member[],
  events: EventItem[] = [],
  recipientIds?: string[]
): Member[] {
  const activeMembers = members.filter(isActiveMember);

  // Explicit hand-picked member selection (stored on the announcement as recipientIds)
  if (Array.isArray(recipientIds) && recipientIds.length > 0) {
    const idSet = new Set(recipientIds);
    return activeMembers.filter(m => idSet.has(m.id));
  }

  // 'All Center Members' was a stale mislabel the announcements page used to
  // store for this scope — kept as an alias so announcements already saved
  // with it (from before that was fixed) still resolve recipients correctly.
  if (!scope || scope === 'All Members' || scope === 'All Center Members') return activeMembers;

  // Hand-picked members label without saved recipientIds — never fall through to everyone
  if (scope.includes('Specific Member')) return [];

  // Event -> Committee format ("Event Title → Committee Name")
  if (scope.includes('→')) {
    const [eventPart = '', commPart = ''] = scope.split('→').map(s => s.trim());
    const eventNeedle = eventPart.toLowerCase();
    const commNeedle = commPart.toLowerCase();
    const eventMatch = events.find(e => e.title.toLowerCase() === eventNeedle)
      || events.find(e => e.title.toLowerCase().includes(eventNeedle));
    const commMatch = eventMatch?.committees?.find(c => c.name.toLowerCase() === commNeedle)
      || eventMatch?.committees?.find(c => c.name.toLowerCase().includes(commNeedle));
    if (!commMatch) return [];
    const matchedIds = new Set<string>(commMatch.memberIds || []);
    if (commMatch.leadMemberId) matchedIds.add(commMatch.leadMemberId);
    const matchedNames = new Set(Array.from(matchedIds).map(v => v.toLowerCase()));
    return activeMembers.filter(m => matchedIds.has(m.id) || matchedNames.has(m.name.toLowerCase()));
  }

  // Event-level format ("Event: Event Title")
  if (scope.startsWith('Event:')) {
    const eventNeedle = scope.slice('Event:'.length).trim().toLowerCase();
    const eventMatch = events.find(e => e.title.toLowerCase() === eventNeedle)
      || events.find(e => e.title.toLowerCase().includes(eventNeedle));
    if (!eventMatch) return [];
    const allComms = eventMatch.committees || [];
    if (allComms.length === 0) return activeMembers;
    const matchedIds = new Set<string>();
    const matchedNames = new Set<string>();
    allComms.forEach(c => {
      (c.memberIds || []).forEach(idOrName => {
        matchedIds.add(idOrName);
        matchedNames.add(idOrName.toLowerCase());
      });
      if (c.leadMemberId) {
        matchedIds.add(c.leadMemberId);
        matchedNames.add(c.leadMemberId.toLowerCase());
      }
    });
    return activeMembers.filter(m => matchedIds.has(m.id) || matchedNames.has(m.name.toLowerCase()));
  }

  if (scope === 'Advisory Board') {
    return activeMembers.filter(m => m.division === 'Advisory Board' || m.tier === 4);
  }
  if (scope === 'Core Committee') {
    return activeMembers.filter(m => m.division === 'Core Committee' || m.tier === 5);
  }
  if (scope === 'Training Associate' || scope === 'Training Associates') {
    return activeMembers.filter(m => m.division === 'Training Associate' || m.tier === 6);
  }
  if (scope === 'Faculty' || scope === 'Faculty Members') {
    return activeMembers.filter(m => m.division === 'Faculty');
  }
  if (scope === 'Executive Leadership' || scope === 'Executive Council') {
    return activeMembers.filter(m => {
      const role = (m.role || '').toLowerCase();
      return m.tier <= 2 || role.includes('president') || role.includes('secretary');
    });
  }

  if (DIVISION_SCOPES.includes(scope)) {
    return activeMembers.filter(m => m.division === scope);
  }

  const byDepartmentOrCommittee = activeMembers.filter(m => m.department === scope || m.committee === scope);
  if (byDepartmentOrCommittee.length > 0) return byDepartmentOrCommittee;

  // Ad-hoc event-committee scope (e.g. "Design & Media Committee") — resolve via
  // EventCommittee.memberIds, matching both member id and name (existing legacy
  // dual-matching convention used elsewhere, e.g. canViewTask/getStudentProfile).
  const matchingCommittees = events.flatMap(e => e.committees || []).filter(c => c.name === scope);
  if (matchingCommittees.length === 0) return [];

  const matchedIds = new Set<string>();
  const matchedNames = new Set<string>();
  matchingCommittees.forEach(c => {
    (c.memberIds || []).forEach(idOrName => {
      matchedIds.add(idOrName);
      matchedNames.add(idOrName.toLowerCase());
    });
    if (c.leadMemberId) {
      matchedIds.add(c.leadMemberId);
      matchedNames.add(c.leadMemberId.toLowerCase());
    }
  });

  return activeMembers.filter(m => matchedIds.has(m.id) || matchedNames.has(m.name.toLowerCase()));
}

/** Per-viewer relevance check ("is this announcement meant for me"), used to filter
 *  the notification feed. Base leadership (tier <= 3) always sees everything. */
export function getAnnouncementScopeMatch(
  scope: string,
  user: { tier: number; division?: string; committee?: string; department?: string; role?: string } | null | undefined
): boolean {
  if (!user) return false;
  if (!scope || scope === 'All Members' || scope === 'All Center Members') return true;
  if (user.tier <= 3) return true; // mirrors permissions.isBaseLeadership
  if (scope === 'Training Associates' || scope === 'Training Associate') {
    return user.division === 'Training Associate' || user.tier === 6;
  }
  if (scope === 'Faculty Members' || scope === 'Faculty') {
    return user.division === 'Faculty';
  }
  if (scope === 'Executive Leadership' || scope === 'Executive Council') {
    const role = (user.role || '').toLowerCase();
    return user.tier <= 2 || role.includes('president') || role.includes('secretary');
  }
  if (DIVISION_SCOPES.includes(scope)) return scope === user.division;
  return scope === user.department || scope === user.committee;
}
