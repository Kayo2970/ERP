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

function normalizePolicyPayload(raw: any): any {
  const clean: any = { ...raw };
  if (typeof clean.expiresAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(clean.expiresAt.trim())) {
    clean.expiresAt = endOfDayIST(clean.expiresAt.trim());
  }
  const nullableKeys = [
    'expiresAt',
    'targetDesignationKeyword',
    'description',
    'eventVisibilityScope',
    'approverType',
    'approverMemberId',
    'approverPolicyTagId',
  ];
  for (const k of nullableKeys) {
    if (clean[k] === null || clean[k] === '') delete clean[k];
  }
  if (clean.moduleAccess === null || (clean.moduleAccess && typeof clean.moduleAccess === 'object' && Object.keys(clean.moduleAccess).length === 0)) {
    delete clean.moduleAccess;
  }
  if (!clean.targetDesignationKeyword) {
    delete clean.targetDesignationExact;
  }
  return clean;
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

export async function GET(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    requirePermission(canAccessGroupPoliciesServer(actor, settings), 'Only Centre Head, Events Head (GG Campus), or Super User can view Group Policies.');
    const items = await readCollection('groupPolicies');
    return NextResponse.json(items);
  } catch (err: any) {
    return apiError(err, 'group-policies-api-get', 500);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    requirePermission(canAccessGroupPoliciesServer(actor, settings), 'Only Centre Head, Events Head (GG Campus), or Super User can create Group Policies.');

    const rawItem = await request.json();
    const item = normalizePolicyPayload(rawItem);

    // Privilege escalation guard: only Super User, Centre Head, or Advisor can grant Backup & Restore or Group Policies rights
    if (grantsPrivilegedAccess(item) && !canGrantPrivilegedAccess(actor, settings)) {
      return NextResponse.json(
        { error: 'Only a Super User, Centre Head, or Advisor can grant Backup & Restore or Group Policies rights.' },
        { status: 403 }
      );
    }

    const updated = await mutateCollection('groupPolicies', (current) => {
      const idx = current.findIndex((p: any) => p.id === item.id);
      if (idx >= 0) {
        const copy = [...current];
        copy[idx] = item;
        return copy;
      }
      return [item, ...current];
    });
    const created = updated.find((p: any) => p.id === item.id) || item;

    // Dispatches group policy grant notification emails to targeted members (queued via 10-minute buffer)
    if (created && created.enabled !== false) {
      try {
        const { resolvePolicyRecipients, generateGroupPolicyGrantEmailTemplate, dispatchEmail } = await import('@/lib/email-service');
        const members = await readCollection('members');
        const recipients = resolveRecipientsExactAware(created, members, resolvePolicyRecipients);
        for (const r of recipients) {
          const template = generateGroupPolicyGrantEmailTemplate(r.name, created, actor.name || 'Centre Administration');
          await dispatchEmail({
            to: r.email,
            subject: template.subject,
            bodyText: template.bodyText,
            bodyHtml: template.bodyHtml,
            category: 'GROUP_POLICY_GRANT',
            badgeText: 'Special Access Granted',
            badgeColor: created.expiresAt ? '#d97706' : '#6366f1',
          });
        }
      } catch (emailErr) {
        console.error('[group-policies-api-post] Failed to queue policy grant email:', emailErr);
      }
    }

    return NextResponse.json(created, { status: 201 });
  } catch (err: any) {
    return apiError(err, 'group-policies-api-post', 400);
  }
}
