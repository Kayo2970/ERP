import { NextResponse } from 'next/server';
import { readCollection, mutateCollection } from '@/lib/server-db';
import { requireSession, requirePermission } from '@/lib/session';
import { getAccessLevelSettingsServer, canSubmitBudget } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';

export async function GET(request: Request) {
  try {
    await requireSession(request);
    const budgets = await readCollection('budgets');
    return NextResponse.json(budgets);
  } catch (err: any) {
    return apiError(err, 'budgets-api-get', 500);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    requirePermission(canSubmitBudget(actor, settings), 'You do not have permission to submit a budget request.');

    const budget = await request.json();
    if (!budget.id || typeof budget.amount !== 'number') {
      return NextResponse.json({ error: 'Budget id and amount are required.' }, { status: 400 });
    }

    let denied = false;
    const updated = await mutateCollection('budgets', (current) => {
      const idx = current.findIndex((b: any) => b.id === budget.id);
      if (idx >= 0) {
        const existing = current[idx];
        const isSubmitter = !!(
          existing?.submittedByEmail &&
          actor?.email &&
          String(existing.submittedByEmail).toLowerCase() === String(actor.email).toLowerCase()
        );
        const triesSelfApprove = budget.status === 'Approved' && existing?.status !== 'Approved';
        const triesApprovedAmount = 'approvedAmount' in budget && budget.approvedAmount !== existing?.approvedAmount;
        if (isSubmitter && (triesSelfApprove || triesApprovedAmount)) {
          denied = true;
          return current;
        }
        current[idx] = budget;
        return [...current];
      }
      // New budget requests always start Pending with no approved amount.
      const newBudget = { ...budget, status: 'Pending', centreHeadVerified: false };
      delete newBudget.approvedAmount;
      delete newBudget.decidedBy;
      delete newBudget.decidedAt;
      delete newBudget.centreHeadVerifiedBy;
      delete newBudget.centreHeadVerifiedAt;
      return [newBudget, ...current];
    });
    if (denied) {
      return NextResponse.json(
        { error: 'You cannot approve your own budget or change its approved amount.' },
        { status: 403 }
      );
    }

    const created = updated.find((b: any) => b.id === budget.id);
    return NextResponse.json(created, { status: 201 });
  } catch (err: any) {
    return apiError(err, 'budgets-api-post', 400);
  }
}
