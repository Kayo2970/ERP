'use client';

import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { authHeaders } from '@/lib/local-data';
import type { EmailTheme } from '@/lib/email-themes';

type Background = 'default' | 'none' | { storageKey: string; blur: number } | undefined;

/** Wraps an HTML fragment the way a mail client's reading pane would (a full document is shown as it is). */
function toDocument(html: string, frameColor: string): string {
  return /<body[\s>]/i.test(html) ? html : `<html><body style="margin:0;padding:12px;background:${frameColor};">${html}</body></html>`;
}

/**
 * The finished e-mail, as it will actually be sent — header banner, badge, message card and the blurred background — built by the
 * server with the same code that sends mail (POST /api/email/preview). Re-renders (debounced) whenever the content or the
 * background choice changes. For e-mails that bring their own HTML (event passes) pass `bodyHtml`; it is shown straight away
 * and replaced by the server's version (with the background) once it arrives.
 */
export function EmailHtmlPreview({
  subject = '',
  bodyText = '',
  bodyHtml,
  bodyIsHtml,
  category = 'DIRECT_MESSAGE',
  badgeText,
  badgeColor,
  background,
  themeId,
  themeOverrides,
  isGreetingCard,
  rawHtml,
  className = 'w-full h-[420px] rounded-2xl border border-slate-200 dark:border-white/15 bg-slate-200',
  frameColor = '#e2e8f0',
  title = 'Email preview',
}: {
  subject?: string;
  bodyText?: string;
  bodyHtml?: string;
  bodyIsHtml?: boolean;
  category?: string;
  badgeText?: string;
  badgeColor?: string;
  background?: Background;
  themeId?: string;
  themeOverrides?: Partial<EmailTheme>;
  isGreetingCard?: boolean;
  rawHtml?: string;
  className?: string;
  frameColor?: string;
  title?: string;
}) {
  const [html, setHtml] = useState('');
  const [loading, setLoading] = useState(false);
  const bgKey = JSON.stringify(background ?? null);
  const overridesKey = JSON.stringify(themeOverrides ?? null);

  useEffect(() => {
    if (rawHtml !== undefined) {
      setHtml('');
      setLoading(false);
      return;
    }
    let cancelled = false;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch('/api/email/preview', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            subject,
            bodyText,
            bodyHtml,
            bodyIsHtml,
            category,
            badgeText,
            badgeColor,
            background,
            ...(themeId ? { themeId } : {}),
            ...(themeOverrides && Object.keys(themeOverrides).length > 0 ? { themeOverrides } : {}),
            ...(isGreetingCard ? { isGreetingCard: true } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!cancelled) setHtml(res.ok && typeof data.html === 'string' ? data.html : '');
      } catch {
        if (!cancelled) setHtml('');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
    // `background` and `themeOverrides` are tracked via serialized keys to avoid refetch loops
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subject, bodyText, bodyHtml, bodyIsHtml, category, badgeText, badgeColor, bgKey, themeId, overridesKey, isGreetingCard, rawHtml]);

  const shown = rawHtml ?? (html || bodyHtml || '');
  return (
    <div className="relative">
      <iframe title={title} sandbox="" srcDoc={shown ? toDocument(shown, frameColor) : ''} className={className} />
      {loading && <Loader2 className="absolute top-2 right-2 h-4 w-4 animate-spin text-slate-500" />}
    </div>
  );
}
