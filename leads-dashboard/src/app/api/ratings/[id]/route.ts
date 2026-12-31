import { NextResponse } from 'next/server';
import { mutateCollection, readCollection } from '@/lib/server-db';
import { requireSession, requirePermission } from '@/lib/session';
import { canEditRating, getAccessLevelSettingsServer, isDesignHead } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireSession(request);
    const { id } = await params;
    const settings = await getAccessLevelSettingsServer();
    const existing = await readCollection<any>('ratings');
    const target = existing.find((r: any) => r.id === id) || null;
    const updates = await request.json();

    // Design Head may update/upsert their own design deliverable rating.
    let isDesignHeadAllowed = false;
    const taskIdForCheck = target?.taskId || updates?.taskId;
    if (taskIdForCheck && isDesignHead(actor, settings)) {
      const tasks = await readCollection<any>('tasks');
      const task = tasks.find((t: any) => t.id === taskIdForCheck);
      const isDesignDeliverable =
        !!task && (task.isDesignDeliverable === true || /design approved|design deliverable/i.test(task.title || ''));
      if (isDesignDeliverable && (!target || target.raterName === actor.name || target.reviewerRole === 'DESIGN_HEAD')) {
        isDesignHeadAllowed = true;
      }
    }

    requirePermission(
      canEditRating(target, actor, settings) || isDesignHeadAllowed,
      'You do not have permission to edit this rating.'
    );
    // Upsert: if this id isn't in the server's collection yet (e.g. client-bundled
    // sample/seed data never POSTed), create it instead of 404ing and silently
    // dropping the edit.
    const updatedAt = new Date().toISOString().split('T')[0];
    const updated = await mutateCollection('ratings', (current) => {
      const idx = current.findIndex((item: any) => item.id === id);
      const next = idx === -1 ? [...current, { id, ...updates, updatedAt }] : [...current];
      const nextRow = idx === -1 ? next[next.length - 1] : { ...next[idx], ...updates, updatedAt };
      if (idx !== -1) next[idx] = nextRow;

      // When a team/committee/group placeholder rating is updated, propagate the
      // updated scores from the same reviewer to each individual member row.
      if (nextRow?.isGroupPlaceholder && nextRow?.taskId) {
        const matchSameReviewer = (r: any) =>
          (nextRow.reviewerRole && r.reviewerRole === nextRow.reviewerRole) ||
          (!nextRow.reviewerRole && nextRow.raterName && r.raterName === nextRow.raterName);
        for (let i = 0; i < next.length; i++) {
          const r = next[i];
          if (!r || r.id === id || r.isGroupPlaceholder) continue;
          if (r.taskId === nextRow.taskId && matchSameReviewer(r)) {
            next[i] = {
              ...r,
              criteriaSet: nextRow.criteriaSet,
              scores: nextRow.scores,
              quality: nextRow.quality,
              timeliness: nextRow.timeliness,
              initiative: nextRow.initiative,
              collaboration: nextRow.collaboration,
              overallScore: nextRow.overallScore,
              updatedAt,
            };
          }
        }
      }
      return next;
    });
    return NextResponse.json(updated.find((r: any) => r.id === id));
  } catch (err: any) {
    return apiError(err, 'ratings-id-api-patch', 400);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const actor = await requireSession(request);
    const { id } = await params;
    const settings = await getAccessLevelSettingsServer();
    const existing = await readCollection<any>('ratings');
    const target = existing.find((r: any) => r.id === id);
    if (!target) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    requirePermission(canEditRating(target, actor, settings), 'You do not have permission to delete this rating.');
    let found = false;
    await mutateCollection('ratings', (current) => {
      const filtered = current.filter((r: any) => r.id !== id);
      found = filtered.length < current.length;
      return filtered;
    });
    if (!found) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err: any) {
    return apiError(err, 'ratings-id-api-delete', 500);
  }
}
