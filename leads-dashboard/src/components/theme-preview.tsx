'use client';

import React, { useMemo } from 'react';
import { getEmailImageUrl } from '@/lib/email-images';
import type { EmailTheme, EmailThemeSocialLinks } from '@/lib/email-themes';

export interface ThemePreviewProps {
  theme: EmailTheme;
  subject?: string;
  bodyHtml?: string;
  desktop?: boolean;
  className?: string;
  imageUrls?: Record<string, string>;
}

const DEFAULT_SAMPLE_SUBJECT = 'Quarterly Operations Update & Schedule';
const DEFAULT_SAMPLE_BODY = `
  <p style="margin:0 0 12px;">Hello Team,</p>
  <p style="margin:0 0 12px;">Please review the updated operations calendar for the upcoming semester. Key milestones and submission deadlines have been posted in the portal.</p>
  <p style="margin:0 0 16px;">
    <a href="https://example.com" style="text-decoration:underline;font-weight:600;">Open Operations Portal →</a>
  </p>
  <p style="margin:0;">Warm regards,<br/>Operations Desk</p>
`;

const SOCIAL_META: ReadonlyArray<{ key: keyof EmailThemeSocialLinks; label: string; short: string }> = [
  { key: 'website', label: 'Website', short: 'WEB' },
  { key: 'linkedin', label: 'LinkedIn', short: 'in' },
  { key: 'facebook', label: 'Facebook', short: 'f' },
  { key: 'instagram', label: 'Instagram', short: 'IG' },
  { key: 'twitter', label: 'Twitter / X', short: 'X' },
  { key: 'youtube', label: 'YouTube', short: 'YT' },
];

function esc(value: string | undefined | null): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) return esc(trimmed);
  return '';
}

function resolveFooterColors(theme: EmailTheme): { bg: string; text: string; borderTop: string } {
  if (theme.footerStyle === 'match_header') {
    return {
      bg: theme.headerBg || '#0f172a',
      text: '#f1f5f9',
      borderTop: 'rgba(255,255,255,0.12)',
    };
  }
  if (theme.footerStyle === 'beige') {
    return {
      bg: theme.footerBg || '#F3EFE9',
      text: theme.footerTextColor || '#5C5346',
      borderTop: theme.cardBorderColor || '#E4DDD3',
    };
  }
  return {
    bg: theme.footerBg || '#f8fafc',
    text: theme.footerTextColor || '#64748b',
    borderTop: theme.cardBorderColor || '#e2e8f0',
  };
}

export function buildThemePreviewHtml(
  theme: EmailTheme,
  subject = DEFAULT_SAMPLE_SUBJECT,
  bodyHtml = DEFAULT_SAMPLE_BODY,
  imageUrls?: Record<string, string>
): string {
  const align = theme.headerAlignment || 'center';
  const resolveImg = (id?: string) => (id ? imageUrls?.[id] || getEmailImageUrl(id) : '');
  const logoSrc = resolveImg(theme.headerLogoImageId);
  const bannerSrc = resolveImg(theme.headerBannerImageId);
  const footerImgSrc = resolveImg(theme.footerImageId);
  const headerIsDark = /^#(0|1|2|3|4)/i.test((theme.headerBg || '').trim());
  const headerTitleColor = headerIsDark ? '#ffffff' : theme.headingColor || '#0f172a';
  const headerSubColor = headerIsDark ? 'rgba(255,255,255,0.78)' : theme.textColor || '#475569';

  let headerBlock = '';
  if (theme.headerStyle === 'branded') {
    headerBlock = `
      <tr>
        <td style="background:${esc(theme.headerBg)};padding:20px 24px;text-align:${align};">
          ${logoSrc ? `<img src="${esc(logoSrc)}" alt="Logo" style="height:${theme.headerLogoSize}px;max-width:220px;object-fit:contain;display:inline-block;margin-bottom:${theme.showHeaderName && (theme.headerName || theme.headerTagline) ? '8px' : '0'};" />` : ''}
          ${theme.showHeaderName && theme.headerName ? `<div style="font-size:15px;font-weight:700;letter-spacing:0.06em;color:${headerTitleColor};">${esc(theme.headerName)}</div>` : ''}
          ${theme.showHeaderName && theme.headerTagline ? `<div style="font-size:11px;color:${headerSubColor};margin-top:3px;">${esc(theme.headerTagline)}</div>` : ''}
        </td>
      </tr>`;
  } else if (theme.headerStyle === 'banner') {
    headerBlock = `
      <tr>
        <td style="background:${esc(theme.headerBg)};padding:0;text-align:${align};line-height:0;">
          ${bannerSrc
            ? `<img src="${esc(bannerSrc)}" alt="Banner" style="width:100%;max-width:100%;height:auto;display:block;" />`
            : `<div style="padding:26px 20px;text-align:center;font-size:11px;letter-spacing:0.05em;text-transform:uppercase;color:${headerSubColor};background:${esc(theme.headerBg)};border-bottom:1px dashed ${esc(theme.cardBorderColor)};line-height:1.4;">Banner image slot (upload in Header settings)</div>`
          }
          ${theme.showHeaderName && (theme.headerName || theme.headerTagline)
            ? `<div style="padding:12px 24px;line-height:1.4;text-align:${align};">
                ${theme.headerName ? `<div style="font-size:15px;font-weight:700;color:${headerTitleColor};">${esc(theme.headerName)}</div>` : ''}
                ${theme.headerTagline ? `<div style="font-size:11px;color:${headerSubColor};margin-top:2px;">${esc(theme.headerTagline)}</div>` : ''}
              </div>`
            : ''
          }
        </td>
      </tr>`;
  } else if (theme.headerStyle === 'minimal') {
    headerBlock = `
      <tr>
        <td style="background:${esc(theme.cardBg)};padding:14px 24px;text-align:${align};border-bottom:1px solid ${esc(theme.cardBorderColor)};">
          <div style="display:inline-flex;align-items:center;gap:10px;">
            ${logoSrc ? `<img src="${esc(logoSrc)}" alt="Logo" style="height:${Math.min(theme.headerLogoSize, 32)}px;object-fit:contain;" />` : ''}
            ${theme.showHeaderName && theme.headerName ? `<span style="font-size:13px;font-weight:700;color:${esc(theme.headingColor)};">${esc(theme.headerName)}</span>` : ''}
          </div>
          ${theme.showHeaderName && theme.headerTagline ? `<div style="font-size:11px;color:${esc(theme.textColor)};opacity:0.75;margin-top:2px;">${esc(theme.headerTagline)}</div>` : ''}
        </td>
      </tr>`;
  }

  const titleBarBlock = theme.showTitleBar
    ? `
      <tr>
        <td style="background:${esc(theme.titleBarBg)};color:${esc(theme.titleBarTextColor)};padding:14px 24px;font-size:16px;font-weight:700;border-bottom:${theme.titleBarBorderBottomWidth}px solid ${esc(theme.titleBarBorderBottomColor)};">
          ${esc(subject)}
        </td>
      </tr>`
    : '';

  const badgeBlock = theme.showBadge && !theme.plainMessageStyle
    ? `<div style="margin-bottom:14px;"><span style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:11px;font-weight:700;background:${esc(theme.accentColor)}22;color:${esc(theme.headingColor)};border:1px solid ${esc(theme.accentColor)}55;">Official Notice</span></div>`
    : '';

  const bodyHeadingBlock = !theme.showTitleBar && !theme.plainMessageStyle
    ? `<h2 style="margin:0 0 14px;font-size:${Math.round(theme.fontSize * 1.25)}px;color:${esc(theme.headingColor)};line-height:1.35;">${esc(subject)}</h2>`
    : '';

  let footerBlock = '';
  if (theme.footerStyle !== 'hidden') {
    const fc = resolveFooterColors(theme);
    const activeSocials = SOCIAL_META.map((item) => ({
      ...item,
      href: safeHref(theme.socialLinks?.[item.key]),
    })).filter((item) => Boolean(item.href));

    const socialRow = theme.showSocialIcons && activeSocials.length > 0
      ? `<div style="margin:0 0 12px;">
          ${activeSocials
            .map(
              (s) =>
                `<a href="${s.href}" style="display:inline-block;margin:0 4px;padding:4px 8px;border-radius:6px;border:1px solid ${fc.text}44;color:${fc.text};text-decoration:none;font-size:10px;font-weight:700;letter-spacing:0.03em;" title="${esc(s.label)}">${esc(s.short)}</a>`
            )
            .join('')}
        </div>`
      : '';

    const mapHref = safeHref(theme.mapUrl);
    const addressHtml = theme.postalAddress
      ? `<div style="margin-top:6px;font-size:11px;">${
          mapHref
            ? `<a href="${mapHref}" style="color:${fc.text};text-decoration:underline;">${esc(theme.postalAddress)}</a>`
            : esc(theme.postalAddress)
        }</div>`
      : mapHref
      ? `<div style="margin-top:6px;font-size:11px;"><a href="${mapHref}" style="color:${fc.text};text-decoration:underline;">View Location Map</a></div>`
      : '';

    footerBlock = `
      <tr>
        <td style="background:${esc(fc.bg)};color:${esc(fc.text)};padding:18px 24px;text-align:center;font-size:11px;line-height:1.55;border-top:1px solid ${esc(fc.borderTop)};">
          ${footerImgSrc ? `<div style="margin-bottom:10px;"><img src="${esc(footerImgSrc)}" alt="Footer" style="max-width:100%;max-height:72px;object-fit:contain;" /></div>` : ''}
          ${socialRow}
          ${theme.footerText ? `<div style="margin-bottom:6px;">${esc(theme.footerText)}</div>` : ''}
          ${theme.copyrightLine ? `<div style="font-weight:600;">${esc(theme.copyrightLine)}</div>` : ''}
          ${addressHtml}
          ${theme.showAutomatedNotice && (theme.automatedNoticeText || true) ? `<div style="margin-top:8px;opacity:0.8;">${esc(theme.automatedNoticeText || 'This is an automated operational notice.')}</div>` : ''}
          ${theme.showOwnershipLine && (theme.ownershipLineText || true) ? `<div style="margin-top:4px;opacity:0.75;font-size:10px;">${esc(theme.ownershipLineText || '')}</div>` : ''}
        </td>
      </tr>`;
  }

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 12px;
      background: ${esc(theme.pageBg)};
      font-family: ${theme.fontFamily};
      font-size: ${theme.fontSize}px;
      color: ${esc(theme.textColor)};
      line-height: 1.6;
    }
    a { color: ${esc(theme.linkColor)}; }
  </style>
</head>
<body>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:${theme.maxWidth}px;background:${esc(theme.cardBg)};border:${theme.cardBorderWidth}px solid ${esc(theme.cardBorderColor)};border-radius:${theme.cardRadius}px;overflow:hidden;border-collapse:separate;">
          ${headerBlock}
          ${titleBarBlock}
          <tr>
            <td style="padding:${theme.bodyPadding}px;color:${esc(theme.textColor)};font-size:${theme.fontSize}px;">
              ${badgeBlock}
              ${bodyHeadingBlock}
              ${bodyHtml}
            </td>
          </tr>
          ${footerBlock}
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function ThemePreview({
  theme,
  subject = DEFAULT_SAMPLE_SUBJECT,
  bodyHtml = DEFAULT_SAMPLE_BODY,
  desktop = true,
  className = '',
  imageUrls,
}: ThemePreviewProps) {
  const srcDoc = useMemo(
    () => buildThemePreviewHtml(theme, subject, bodyHtml, imageUrls),
    [theme, subject, bodyHtml, imageUrls]
  );

  return (
    <div className={`flex justify-center bg-slate-200/70 rounded-2xl p-3 overflow-auto ${className}`}>
      <iframe
        title={`Theme preview: ${theme.name}`}
        srcDoc={srcDoc}
        sandbox=""
        className={`bg-white rounded-xl border border-slate-300 shadow-sm transition-all duration-200 ${
          desktop ? 'w-full min-h-[540px]' : 'w-[390px] max-w-full min-h-[600px]'
        }`}
      />
    </div>
  );
}

export default ThemePreview;
