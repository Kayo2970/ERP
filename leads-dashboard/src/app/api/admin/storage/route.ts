import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/session';
import { canManageBackup } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';
import { buildStorageReport, moveOrphansToTrash, restoreTrash, deletePreRestoreSnapshots } from '@/lib/storage-report';

export const dynamic = 'force-dynamic';

/** GET: storage usage + orphan report (Super User only). */
export async function GET(request: Request) {
  try {
    const actor = await requireSession(request);
    if (!canManageBackup(actor)) {
      return NextResponse.json({ error: 'You do not have permission to view storage usage.' }, { status: 403 });
    }
    const report = await buildStorageReport();
    // Keep the payload small: top 200 orphans only, plus grouped folder summary
    return NextResponse.json({ ...report, orphans: report.orphans.slice(0, 200), orphanCount: report.orphans.length });
  } catch (err: any) {
    return apiError(err, 'admin-storage-get', 500);
  }
}

/** POST { action: 'delete-orphans' | 'restore-trash' | 'delete-snapshots', trashFolder? } */
export async function POST(request: Request) {
  try {
    const actor = await requireSession(request);
    if (!canManageBackup(actor)) {
      return NextResponse.json({ error: 'You do not have permission to clean up storage.' }, { status: 403 });
    }
    const { action, trashFolder } = await request.json();
    if (action === 'delete-orphans') {
      const result = await moveOrphansToTrash();
      return NextResponse.json({ ...result, deleted: result.moved });
    }
    if (action === 'restore-trash') {
      if (typeof trashFolder !== 'string' || !trashFolder) {
        return NextResponse.json({ error: 'trashFolder is required.' }, { status: 400 });
      }
      return NextResponse.json(await restoreTrash(trashFolder));
    }
    if (action === 'delete-snapshots') return NextResponse.json({ deleted: await deletePreRestoreSnapshots() });
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err: any) {
    return apiError(err, 'admin-storage-post', 500);
  }
}
