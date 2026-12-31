import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/session';
import { apiError } from '@/lib/api-error';
import { buildEmailHtml, type EmailCategory } from '@/lib/email-service';
import { cleanBackgroundChoice } from '@/lib/email-background';

const CATEGORIES = new Set<EmailCategory>([
  'AUTH_OTP',
  'ANNOUNCEMENT',
  'TASK_ASSIGNMENT',
  'TASK_DEADLINE_REMINDER',
  'EVENT_ROSTER',
  'SYSTEM',
  'DIRECT_MESSAGE',
  'GUEST_INVITE',
  'ACCOUNT_ACTIVATION',
  'BIRTHDAY',
  'EVENT_REPORT_APPROVAL',
  'DESIGN_APPROVAL',
  'APPROVAL_REQUEST',
  'EVENT_PASS',
  'EVENT_INVITATION',
  'PROCUREMENT_DECISION',
  'GROUP_POLICY_GRANT',
  'PROPOSAL',
  'CERTIFICATE',
]);

/**
 * POST { subject, bodyText?, body?, bodyHtml?, category?, themeId?, themeOverrides?, hideHeader?, hideFooter?, isGreetingCard?, badgeText?, badgeColor?, background?, bodyIsHtml? } → { html }
 * Renders the finished email with the resolved theme using browser-safe image URLs (`/api/email/images?id=...&raw=1`).
 */
export async function POST(request: Request) {
  try {
    await requireSession(request);
    const body = await request.json();
    const subject = typeof body.subject === 'string' ? body.subject.slice(0, 300) : '';
    const rawText = typeof body.bodyText === 'string' ? body.bodyText : (typeof body.body === 'string' ? body.body : '');
    const bodyText = rawText.slice(0, 20000);
    const bodyHtml = typeof body.bodyHtml === 'string' && body.bodyHtml.length <= 600_000 ? body.bodyHtml : undefined;
    const category: EmailCategory = CATEGORIES.has(body.category) ? body.category : 'DIRECT_MESSAGE';
    const html = await buildEmailHtml(
      {
        to: 'preview@example.com',
        subject,
        bodyText,
        bodyHtml,
        bodyIsHtml: body.bodyIsHtml === true,
        category,
        themeId: typeof body.themeId === 'string' && body.themeId.trim() ? body.themeId.trim().slice(0, 120) : undefined,
        themeOverrides: body.themeOverrides && typeof body.themeOverrides === 'object' ? body.themeOverrides : undefined,
        hideHeader: body.hideHeader === true,
        hideFooter: body.hideFooter === true,
        isGreetingCard: body.isGreetingCard === true,
        badgeText: typeof body.badgeText === 'string' ? body.badgeText.slice(0, 80) : undefined,
        badgeColor: typeof body.badgeColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(body.badgeColor) ? body.badgeColor : undefined,
        background: cleanBackgroundChoice(body.background),
      },
      { forPreview: true }
    );
    return NextResponse.json({ html });
  } catch (err: any) {
    return apiError(err, 'email-preview', 500);
  }
}
