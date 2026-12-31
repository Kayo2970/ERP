import { NextResponse } from 'next/server';
import { readCollection, mutateCollection } from '@/lib/server-db';
import { saveBase64File } from '@/lib/file-storage';
import { fanOutAutoApproval } from '@/lib/approval-sync';
import { requireSession } from '@/lib/session';
import { apiError } from '@/lib/api-error';
import { getDefaultProofreaders, normalizeDesignRecord, isSocialMediaDesign, isDesignProofreadApproved } from '@/lib/design-workflow';

export const maxDuration = 60; // 60s execution limit for large uploads (up to 25 MB)

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB

export async function GET(request: Request) {
  try {
    await requireSession(request);
    const [items, tasks] = await Promise.all([
      readCollection<any>('designs'),
      readCollection<any>('tasks').catch(() => [] as any[]),
    ]);
    const normalized = (items || []).map((d: any) => normalizeDesignRecord(d, tasks));
    return NextResponse.json(normalized);
  } catch (err: any) {
    return apiError(err, 'designs-api-get', 500);
  }
}

export async function POST(request: Request) {
  try {
    await requireSession(request); // any signed-in member may submit a design
    const item = await request.json();

    if (!item.title || !item.fileName || !item.fileSize) {
      return NextResponse.json({ error: 'Title, file name, and file size are required.' }, { status: 400 });
    }

    if (item.fileSize > MAX_FILE_SIZE_BYTES) {
      return NextResponse.json(
        { error: 'File size exceeds the maximum limit of 25 MB.' },
        { status: 400 }
      );
    }

    const now = new Date();
    const submittedAt = item.submittedAt || now.toISOString();
    const expiresAt = item.expiresAt || new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const id = item.id || 'des_' + Date.now();

    // Resolve assigned faculty proofreaders from the submission.
    // If nobody is picked, default to Centre Head and Advisor (both, never just the first faculty member).
    const allMembers = await readCollection<any>('members').catch(() => [] as any[]);
    let selectedFaculty: { id: string; name: string; email: string; role?: string }[] = [];
    if (Array.isArray(item.assignedProofreaders) && item.assignedProofreaders.length > 0) {
      selectedFaculty = item.assignedProofreaders.filter((f: any) => f && f.email);
    } else if (Array.isArray(item.assignedProofreaderIds) && item.assignedProofreaderIds.length > 0) {
      selectedFaculty = item.assignedProofreaderIds
        .map((pid: string) => allMembers.find((m: any) => m.id === pid))
        .filter((m: any): m is any => Boolean(m && m.email))
        .map((m: any) => ({ id: m.id, name: m.name, email: m.email, role: m.role }));
    } else if (item.assignedProofreaderEmail) {
      selectedFaculty = [{
        id: item.assignedProofreaderId || item.assignedProofreaderEmail,
        name: item.assignedProofreaderName || 'Faculty Proofreader',
        email: item.assignedProofreaderEmail,
      }];
    }

    if (selectedFaculty.length === 0) {
      selectedFaculty = getDefaultProofreaders(allMembers)
        .filter((m: any) => Boolean(m?.email))
        .map((m: any) => ({ id: m.id, name: m.name, email: m.email, role: m.role }));
    }

    const tasks = await readCollection<any>('tasks').catch(() => [] as any[]);
    const primaryReviewer = selectedFaculty[0];
    const proofreaderNames = selectedFaculty.map((f) => f.name).filter(Boolean).join(', ');

    const newDesign: any = normalizeDesignRecord(
      {
        ...item,
        id,
        submittedAt,
        expiresAt,
        isExpired: false,
        proofreadRequested: item.proofreadRequested ?? true,
        ...(selectedFaculty.length > 0
          ? {
              assignedProofreaders: selectedFaculty,
              assignedProofreaderIds: selectedFaculty.map((f) => f.id),
              assignedProofreaderId: item.assignedProofreaderId || primaryReviewer?.id,
              assignedProofreaderName: item.assignedProofreaderName || proofreaderNames || primaryReviewer?.name,
              assignedProofreaderEmail: item.assignedProofreaderEmail || primaryReviewer?.email,
              review: item.review || {
                proofreaderId: primaryReviewer?.id || 'reviewer',
                proofreaderName: proofreaderNames || primaryReviewer?.name || 'Faculty Proofreader',
                status: 'Pending Proofread',
              },
            }
          : {}),
      },
      tasks
    );

    if (!isSocialMediaDesign(newDesign, tasks) && isDesignProofreadApproved(newDesign)) {
      newDesign.workflowStage = 'completed';
    }

    // Persist the uploaded asset as a real file on disk under data/uploads/ instead
    // of keeping its full base64 payload inline in designs.json.
    if (typeof newDesign.fileData === 'string' && newDesign.fileData.startsWith('data:')) {
      const stored = await saveBase64File('designs', id, 0, newDesign.fileName, newDesign.fileData);
      newDesign.fileUrl = stored.url;
      newDesign.storageKey = stored.storageKey;
      delete newDesign.fileData;
    }

    const updated = await mutateCollection('designs', (current) => {
      const idx = current.findIndex((d: any) => d.id === newDesign.id);
      if (idx >= 0) {
        current[idx] = newDesign;
        return [...current];
      }
      return [newDesign, ...current];
    });

    const created = updated.find((d: any) => d.id === newDesign.id);

    // Fan-out approval request to the Approvals inbox of the selected faculty proofreaders
    if (created && selectedFaculty.length > 0) {
      try {
        await fanOutAutoApproval({
          entityType: 'design',
          entityId: created.id,
          entityTitle: created.title,
          eventId: created.eventId,
          requesterId: created.designerId || '',
          requesterName: created.designerName || 'A designer',
          requesterEmail: created.designerEmail,
          message: 'This design submission needs your faculty proofreading sign-off.',
          customPanel: selectedFaculty.map(f => ({
            id: f.id,
            name: f.name,
            email: f.email,
            label: f.role || 'Faculty Proofreader',
          })),
        });
      } catch (approvalErr) {
        console.error('[designs-api] Approval fan-out failed:', approvalErr);
      }
    }

    // Proofread Request Email Dispatch — sent EXCLUSIVELY to the selected faculty proofreaders
    if (created && selectedFaculty.length > 0) {
      try {
        const { dispatchEmail, wrapInMasterEmailTemplateForCategory } = await import('@/lib/email-service');
        const { getAppBaseUrl } = await import('@/lib/app-url');
        const baseUrl = getAppBaseUrl(request);
        const designLink = `${baseUrl}/dashboard/designs?highlight=${created.id}`;
        const subject = `Proofread Request: ${created.title}`;

        for (const faculty of selectedFaculty) {
          if (!faculty.email) continue;
          const bodyText = `Dear ${faculty.name},\n\nA design asset has been submitted and assigned to you for faculty proofreading: "${created.title}".\n\nCategory: ${created.category || 'Design Asset'}\nEvent: ${created.eventTitle || 'LEADS Event'}\nSubmitted By: ${created.designerName || 'Designer'} (${created.designerEmail || 'N/A'})\n\nPlease inspect and complete your proofread review here:\n${designLink}\n\nRegards,\nLEADS Design Portal`;

          const bodyHtml = await wrapInMasterEmailTemplateForCategory({
            category: 'SYSTEM',
            pageTitle: subject,
            badgeText: 'PROOFREAD REQUEST',
            badgeColor: '#6366f1',
            headerTitle: 'Faculty Proofread Request',
            bodyContentHtml: `
            <p style="margin: 0 0 16px; font-size: 14px; color: #475569; line-height: 1.6;">
              Dear <strong>${faculty.name}</strong>,<br/>
              A new design asset has been submitted and assigned to you for faculty proofreading sign-off.
            </p>

            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; margin-bottom: 20px;">
              <strong style="color: #6366f1; font-size: 15px;">🎨 ${created.title}</strong>
              <div style="font-size: 12px; color: #64748b; margin-top: 8px; line-height: 1.5;">
                <span><strong>Category:</strong> ${created.category || 'Poster'}</span><br/>
                <span><strong>Event:</strong> ${created.eventTitle || 'LEADS Operations'}</span><br/>
                <span><strong>Designer:</strong> ${created.designerName} (${created.designerEmail})</span>
              </div>
            </div>

            <div style="text-align: center; margin: 24px 0 12px;">
              <a href="${designLink}" target="_blank" style="display: inline-block; background: #6366f1; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 12px; font-weight: 600; font-size: 14px;">
                🔍 Inspect & Proofread Design
              </a>
            </div>
            `,
          });

          await dispatchEmail({
            to: faculty.email,
            subject,
            bodyText,
            bodyHtml,
            category: 'SYSTEM',
          });
        }
      } catch (emailErr) {
        console.error('[designs-api] Proofread email dispatch failed:', emailErr);
      }
    }

    return NextResponse.json(created, { status: 201 });
  } catch (err: any) {
    return apiError(err, 'designs-api-post', 500);
  }
}
