import { NextResponse } from 'next/server';
import { readCollection, mutateCollection } from '@/lib/server-db';
import { saveBase64File } from '@/lib/file-storage';
import { fanOutAutoApproval } from '@/lib/approval-sync';
import { requireSession, ForbiddenError } from '@/lib/session';
import { getAccessLevelSettingsServer, canReviewEventReports, isModuleBlocked, isModuleViewOnly, isModuleOwnOnly } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';

function isEventReportAuthor(existing: any, actor: any): boolean {
  if (!existing || !actor) return false;
  if (existing.submittedById && actor.id && actor.id === existing.submittedById) return true;
  if (existing.submittedBy && actor.id === existing.submittedBy) return true;
  if (existing.submittedByEmail && actor.email && actor.email.toLowerCase() === existing.submittedByEmail.toLowerCase()) return true;
  if (existing.submittedBy && actor.name && actor.name.toLowerCase() === String(existing.submittedBy).toLowerCase()) return true;
  return false;
}

export const maxDuration = 60; // 60s execution limit for large uploads (up to 25 MB)

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB

export async function GET(request: Request) {
  try {
    const actor = await requireSession(request);
    if (isModuleBlocked(actor, 'EVENT_REPORTS')) throw new ForbiddenError();
    const settings = await getAccessLevelSettingsServer();
    const items = await readCollection<any>('eventReports');
    if (isModuleOwnOnly(actor, 'EVENT_REPORTS') && !canReviewEventReports(actor, settings)) {
      return NextResponse.json((items || []).filter((r: any) => isEventReportAuthor(r, actor)));
    }
    return NextResponse.json(items);
  } catch (err: any) {
    return apiError(err, 'event-reports-api-get', 500);
  }
}

export async function POST(request: Request) {
  try {
    // Submission-assignment logic lives client-side/elsewhere and isn't
    // fully visible here — err permissive and only require being signed in.
    const actor = await requireSession(request);
    if (isModuleBlocked(actor, 'EVENT_REPORTS') || isModuleViewOnly(actor, 'EVENT_REPORTS')) {
      throw new ForbiddenError();
    }
    const item = await request.json();

    if (!item.eventId || !item.fileName || !item.fileSize) {
      return NextResponse.json({ error: 'Event, file name, and file size are required.' }, { status: 400 });
    }
    if (item.fileSize > MAX_FILE_SIZE_BYTES) {
      return NextResponse.json({ error: 'File size exceeds the maximum limit of 25 MB.' }, { status: 400 });
    }

    const id = item.id || 'evrep_' + Date.now();
    const newReport = {
      ...item,
      id,
      submittedById: actor.id,
      submittedBy: item.submittedBy || actor.name,
      submittedByEmail: item.submittedByEmail || actor.email,
    };

    if (typeof newReport.fileData === 'string' && newReport.fileData.startsWith('data:')) {
      const stored = await saveBase64File('event-reports', id, 0, newReport.fileName, newReport.fileData);
      newReport.fileUrl = stored.url;
      newReport.storageKey = stored.storageKey;
      newReport.fileSize = stored.size;
      delete newReport.fileData;
    }

    const updated = await mutateCollection('eventReports', (current) => [newReport, ...(current || [])]);
    const created = updated.find((r: any) => r.id === id);

    // A freshly submitted report needs a tick from the Centre Head, Advisor,
    // or GG Campus Events Head — fan that out to the Approvals module.
    if (created) {
      try {
        await fanOutAutoApproval({
          entityType: 'event-report',
          entityId: created.id,
          entityTitle: created.eventTitle,
          eventId: created.eventId,
          requesterId: created.submittedBy || '',
          requesterName: created.submittedBy || 'A member',
          requesterEmail: created.submittedByEmail,
          message: 'This event report needs your sign-off before it is accepted.',
        });
      } catch (approvalErr) {
        console.error('[event-reports-api] Approval fan-out failed:', approvalErr);
      }
    }

    return NextResponse.json(created, { status: 201 });
  } catch (err: any) {
    return apiError(err, 'event-reports-api-post', 400);
  }
}
