import { NextResponse } from 'next/server';
import { readCollection, mutateCollection } from '@/lib/server-db';
import { requireSession, requirePermission } from '@/lib/session';
import {
  canAccessGroupPoliciesServer,
  canGrantPrivilegedAccess,
  endOfDayIST,
  getAccessLevelSettingsServer,
  PRIVILEGED_ESCALATION_CAPABILITIES,
  PRIVILEGED_ESCALATION_MODULES,
} from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';

function grantsPrivilegedAccess(policy: any): boolean {
  if (!policy) return false;
  if (Array.isArray(policy.capabilities) && policy.capabilities.some((c: string) => (PRIVILEGED_ESCALATION_CAPABILITIES as readonly string[]).includes(c))) {
    return true;
  }
  if (policy.moduleAccess && typeof policy.moduleAccess === 'object') {
    for (const mod of PRIVILEGED_ESCALATION_MODULES) {
      const entry = policy.moduleAccess[mod];
      if (entry && (entry.edit === 'ALL' || entry.edit === 'OWN' || entry.view === 'ALL')) return true;
    }
  }
  return false;
}

const CLEARABLE_KEYS = [
  'expiresAt',
  'targetDesignationKeyword',
  'description',
  'eventVisibilityScope',
  'approverType',
  'approverMemberId',
  'approverPolicyTagId',
] as const;

function applyPolicyUpdates(existing: any, updates: any): any {
  const next: any = { ...existing, ...updates };
  if (typeof updates.expiresAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(updates.expiresAt.trim())) {
    next.expiresAt = endOfDayIST(updates.expiresAt.trim());
  }
  // Explicitly delete cleared fields so removed values never come back on reload
  for (const k of CLEARABLE_KEYS) {
    if (k in updates && (updates[k] === null || updates[k] === '')) {
      delete next[k];
    }
  }
  if ('moduleAccess' in updates) {
    if (updates.moduleAccess === null || (typeof updates.moduleAccess === 'object' && Object.keys(updates.moduleAccess).length === 0)) {
      delete next.moduleAccess;
    } else {
      // Replace moduleAccess wholesale so removed module entries don't linger
      next.moduleAccess = updates.moduleAccess;
    }
  }
  if (!next.targetDesignationKeyword) {
    delete next.targetDesignationExact;
  }
  return next;
}

function resolveRecipientsExactAware(policy: any, members: any[], resolvePolicyRecipients: (p: any, m: any[]) => Array<{ id: string; name: string; email: string }>) {
  if (!policy || policy.enabled === false) return [];
  if (policy.expiresAt && policy.expiresAt <= new Date().toISOString()) return [];
  if (!policy.targetDesignationExact || !policy.targetDesignationKeyword?.trim()) {
    return resolvePolicyRecipients(policy, members);
  }
  const exactKw = policy.targetDesignationKeyword.trim().toLowerCase();
  const activeMembers = (members || []).filter((m: any) => m.status !== 'Terminated' && m.email);
  return activeMembers.filter((m: any) => {
    if (Array.isArray(policy.targetMemberIds) && policy.targetMemberIds.includes(m.id)) return true;
    if (Array.isArray(policy.targetDivisions) && policy.targetDivisions.length > 0 && policy.targetDivisions.includes(m.division)) return true;
    if (Array.isArray(policy.targetTiers) && policy.targetTiers.length > 0 && policy.targetTiers.includes(m.tier)) return true;
    return (m.role || '').trim().toLowerCase() === exactKw;
  }).map((m: any) => ({ id: m.id, name: m.name, email: m.email }));
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    requirePermission(canAccessGroupPoliciesServer(actor, settings), 'Only Centre Head, Events Head (GG Campus), or Super User can update Group Policies.');

    const { id } = await params;
    const updates = await request.json();

    const currentPolicies = await readCollection<any>('groupPolicies');
    const previousPolicy = currentPolicies.find((item: any) => item.id === id) || null;
    const candidate = previousPolicy ? applyPolicyUpdates(previousPolicy, updates) : applyPolicyUpdates({ id }, updates);

    // Privilege escalation guard: only Super User, Centre Head, or Advisor can grant Backup & Restore or Group Policies rights
    if (grantsPrivilegedAccess(candidate) && !canGrantPrivilegedAccess(actor, settings)) {
      return NextResponse.json(
        { error: 'Only a Super User, Centre Head, or Advisor can grant Backup & Restore or Group Policies rights.' },
        { status: 403 }
      );
    }

    const updated = await mutateCollection('groupPolicies', (current) => {
      const idx = current.findIndex((item: any) => item.id === id);
      if (idx === -1) return [...current, applyPolicyUpdates({ id }, updates)];
      const next = [...current];
      next[idx] = applyPolicyUpdates(next[idx], updates);
      return next;
    });
    const saved = updated.find((p: any) => p.id === id);

    // Email "access granted" ONLY to people who newly get access
    if (saved && saved.enabled !== false) {
      try {
        const { resolvePolicyRecipients, generateGroupPolicyGrantEmailTemplate, dispatchEmail } = await import('@/lib/email-service');
        const members = await readCollection('members');
        const prevRecipients = resolveRecipientsExactAware(previousPolicy, members, resolvePolicyRecipients);
        const prevEmailSet = new Set(prevRecipients.map((r) => r.email.toLowerCase()));
        const nextRecipients = resolveRecipientsExactAware(saved, members, resolvePolicyRecipients);
        const newlyGranted = nextRecipients.filter((r) => !prevEmailSet.has(r.email.toLowerCase()));
        for (const r of newlyGranted) {
          const template = generateGroupPolicyGrantEmailTemplate(r.name, saved, actor.name || 'Centre Administration');
          await dispatchEmail({
            to: r.email,
            subject: template.subject,
            bodyText: template.bodyText,
            bodyHtml: template.bodyHtml,
            category: 'GROUP_POLICY_GRANT',
            badgeText: 'Special Access Granted',
            badgeColor: saved.expiresAt ? '#d97706' : '#6366f1',
          });
        }
      } catch (emailErr) {
        console.error('[group-policies-id-api-patch] Failed to queue policy grant email:', emailErr);
      }
    }

    return NextResponse.json(saved);
  } catch (err: any) {
    return apiError(err, 'group-policies-id-api-patch', 400);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    requirePermission(canAccessGroupPoliciesServer(actor, settings), 'Only Centre Head, Events Head (GG Campus), or Super User can delete Group Policies.');

    const { id } = await params;
    let found = false;
    await mutateCollection('groupPolicies', (current) => {
      const filtered = current.filter((p: any) => p.id !== id);
      found = filtered.length < current.length;
      return filtered;
    });
    if (!found) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err: any) {
    return apiError(err, 'group-policies-id-api-delete', 500);
  }
}
