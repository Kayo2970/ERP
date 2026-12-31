/**
 * greeting-card.ts — Pure types, validation, slice math, and email-safe HTML builder
 * for Greeting Card emails.
 *
 * Client-safe module (no `@napi-rs/canvas`, `fs`, or server-db imports) so both
 * browser composers and server routes can import it safely.
 */

export type GreetingCardMode = 'background_text' | 'image_only';
export type GreetingCardFormat = 'png' | 'jpeg';
export type GreetingCardTextAlign = 'left' | 'center' | 'right';
export type GreetingCardVerticalAlign = 'top' | 'center' | 'bottom';

export interface GreetingCardLink {
  label: string;
  url: string;
  /** Optional vertical slice start ratio (0..1) used when 2+ distinct links exist. */
  yStartRatio?: number;
  /** Optional vertical slice end ratio (0..1) used when 2+ distinct links exist. */
  yEndRatio?: number;
}

export interface GreetingCardSpec {
  mode: GreetingCardMode;
  width?: number;
  height?: number;
  backgroundImageId?: string;
  backgroundImageDataUrl?: string;
  backgroundColor?: string;
  overlayOpacity?: number;
  title?: string;
  body?: string;
  signature?: string;
  textColor?: string;
  titleColor?: string;
  fontSize?: number;
  textAlign?: GreetingCardTextAlign;
  verticalAlign?: GreetingCardVerticalAlign;
  padding?: number;
  format?: GreetingCardFormat;
  includeFooter?: boolean;
  links?: GreetingCardLink[];
  buttonBg?: string;
  buttonTextColor?: string;
  altText?: string;
}

export interface FlattenedCardSlice {
  cid: string;
  filename: string;
  contentType: string;
  contentBase64: string;
  url?: string;
  label?: string;
  height: number;
}

export interface FlattenedCardResult {
  slices: FlattenedCardSlice[];
  width: number;
  height: number;
  html: string;
  plainText: string;
  includeFooter: boolean;
  altText: string;
}

export interface CardSliceBound {
  startY: number;
  endY: number;
  height: number;
  link?: GreetingCardLink;
}

export const DEFAULT_GREETING_CARD_SPEC: GreetingCardSpec = {
  mode: 'background_text',
  width: 580,
  height: 720,
  backgroundColor: '#0f172a',
  overlayOpacity: 0.35,
  title: '',
  body: '',
  signature: '',
  textColor: '#f8fafc',
  titleColor: '#ffffff',
  fontSize: 16,
  textAlign: 'center',
  verticalAlign: 'center',
  padding: 40,
  format: 'png',
  includeFooter: false,
  links: [],
  buttonBg: '#0284c7',
  buttonTextColor: '#ffffff',
  altText: 'Greeting Card',
};

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const IMAGE_ID_RE = /^[a-zA-Z0-9_.:/-]{1,200}$/;
const MAX_DATA_URL_LEN = 8 * 1024 * 1024; // ~6 MB decoded

export function isSafeCardUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanHex(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback;
  const trimmed = v.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function clampNum(v: unknown, min: number, max: number, fallback: number, round = true): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return round ? Math.round(clamped) : clamped;
}

function cleanOptionalRatio(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(1, Math.max(0, n));
}

function cleanString(v: unknown, maxLen: number): string {
  return typeof v === 'string' ? v.slice(0, maxLen) : '';
}

export function sanitizeGreetingCardSpec(raw: unknown): GreetingCardSpec {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mode: GreetingCardMode = src.mode === 'image_only' ? 'image_only' : 'background_text';
  const format: GreetingCardFormat = src.format === 'jpeg' ? 'jpeg' : 'png';
  const textAlign: GreetingCardTextAlign =
    src.textAlign === 'left' || src.textAlign === 'right' ? src.textAlign : 'center';
  const verticalAlign: GreetingCardVerticalAlign =
    src.verticalAlign === 'top' || src.verticalAlign === 'bottom' ? src.verticalAlign : 'center';

  const rawId = typeof src.backgroundImageId === 'string' ? src.backgroundImageId.trim() : '';
  const backgroundImageId =
    rawId && IMAGE_ID_RE.test(rawId) && !rawId.includes('..') ? rawId : undefined;

  const rawDataUrl = typeof src.backgroundImageDataUrl === 'string' ? src.backgroundImageDataUrl.trim() : '';
  const backgroundImageDataUrl =
    rawDataUrl && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(rawDataUrl) && rawDataUrl.length <= MAX_DATA_URL_LEN
      ? rawDataUrl
      : undefined;

  const links: GreetingCardLink[] = [];
  if (Array.isArray(src.links)) {
    for (const item of src.links.slice(0, 10)) {
      if (!item || typeof item !== 'object') continue;
      const l = item as Record<string, unknown>;
      const url = typeof l.url === 'string' ? l.url.trim() : '';
      if (!isSafeCardUrl(url)) continue;
      const label = typeof l.label === 'string' ? l.label.trim().slice(0, 80) : '';
      const yStartRatio = cleanOptionalRatio(l.yStartRatio);
      const yEndRatio = cleanOptionalRatio(l.yEndRatio);
      links.push({
        label,
        url,
        ...(yStartRatio !== undefined ? { yStartRatio } : {}),
        ...(yEndRatio !== undefined ? { yEndRatio } : {}),
      });
    }
  }

  return {
    mode,
    width: clampNum(src.width, 320, 1200, DEFAULT_GREETING_CARD_SPEC.width!),
    height: clampNum(src.height, 200, 2000, DEFAULT_GREETING_CARD_SPEC.height!),
    ...(backgroundImageId ? { backgroundImageId } : {}),
    ...(backgroundImageDataUrl ? { backgroundImageDataUrl } : {}),
    backgroundColor: cleanHex(src.backgroundColor, DEFAULT_GREETING_CARD_SPEC.backgroundColor!),
    overlayOpacity: clampNum(src.overlayOpacity, 0, 0.95, DEFAULT_GREETING_CARD_SPEC.overlayOpacity!, false),
    title: cleanString(src.title, 200),
    body: cleanString(src.body, 2000),
    signature: cleanString(src.signature, 200),
    textColor: cleanHex(src.textColor, DEFAULT_GREETING_CARD_SPEC.textColor!),
    titleColor: cleanHex(src.titleColor, DEFAULT_GREETING_CARD_SPEC.titleColor!),
    fontSize: clampNum(src.fontSize, 11, 36, DEFAULT_GREETING_CARD_SPEC.fontSize!),
    textAlign,
    verticalAlign,
    padding: clampNum(src.padding, 0, 120, DEFAULT_GREETING_CARD_SPEC.padding!),
    format,
    includeFooter: typeof src.includeFooter === 'boolean' ? src.includeFooter : false,
    links,
    buttonBg: cleanHex(src.buttonBg, DEFAULT_GREETING_CARD_SPEC.buttonBg!),
    buttonTextColor: cleanHex(src.buttonTextColor, DEFAULT_GREETING_CARD_SPEC.buttonTextColor!),
    altText: cleanString(src.altText, 200).trim() || 'Greeting Card',
  };
}

/** Keep valid links with distinct URLs, preserving order. */
export function getDistinctValidCardLinks(links: GreetingCardLink[] | undefined): GreetingCardLink[] {
  if (!Array.isArray(links)) return [];
  const seen = new Set<string>();
  const out: GreetingCardLink[] = [];
  for (const l of links) {
    if (!l || !isSafeCardUrl(l.url)) continue;
    const key = l.url.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...l, url: key });
  }
  return out;
}

/**
 * Compute seamless horizontal slice boundaries covering [0, totalHeight].
 * - 0 or 1 distinct valid link: returns a single full-height slice.
 * - 2+ distinct valid links: uses explicit yStartRatio/yEndRatio when provided,
 *   otherwise distributes evenly across the card height.
 */
export function computeCardSliceBounds(
  links: GreetingCardLink[] | undefined,
  totalHeight: number
): CardSliceBound[] {
  const height = Math.max(1, Math.round(totalHeight));
  const distinct = getDistinctValidCardLinks(links);

  if (distinct.length <= 1) {
    return [{ startY: 0, endY: height, height, link: distinct[0] }];
  }

  const hasCustomRatios = distinct.some(
    (l) => l.yStartRatio !== undefined || l.yEndRatio !== undefined
  );

  const count = distinct.length;
  const rawBands = distinct.map((link, idx) => {
    const defaultStart = idx / count;
    const defaultEnd = (idx + 1) / count;
    const startRatio = hasCustomRatios && link.yStartRatio !== undefined ? link.yStartRatio : defaultStart;
    const endRatio = hasCustomRatios && link.yEndRatio !== undefined ? link.yEndRatio : defaultEnd;
    return { link, startRatio, endRatio };
  });

  if (hasCustomRatios) {
    rawBands.sort((a, b) => a.startRatio - b.startRatio);
  }

  const bounds: CardSliceBound[] = [];
  let cursor = 0;

  for (let i = 0; i < rawBands.length; i++) {
    const isLast = i === rawBands.length - 1;
    const remaining = rawBands.length - 1 - i;
    let endY = isLast ? height : Math.round(rawBands[i].endRatio * height);
    if (!isLast && i + 1 < rawBands.length && rawBands[i + 1].startRatio > rawBands[i].endRatio) {
      // Close any gap cleanly at the midpoint so slices stay seamless.
      endY = Math.round(((rawBands[i].endRatio + rawBands[i + 1].startRatio) / 2) * height);
    }
    const minEnd = cursor + 1;
    const maxEnd = height - remaining;
    endY = isLast ? height : Math.min(maxEnd, Math.max(minEnd, endY));

    bounds.push({
      startY: cursor,
      endY,
      height: Math.max(1, endY - cursor),
      link: rawBands[i].link,
    });
    cursor = endY;
  }

  return bounds;
}

/**
 * Build email-safe table-based HTML for a flattened greeting card.
 * - 0 links: single centred inline image.
 * - 1 distinct link: whole card wrapped in one `<a>`, plus a text link underneath.
 * - 2+ distinct links: stacked zero-gap `<tr><td>` image slices, each wrapped in its `<a>`,
 *   plus clean text fallback links underneath.
 */
export function buildGreetingCardHtml(
  slices: Array<{ src: string; alt: string; url?: string; label?: string; height: number }>,
  width: number,
  links: GreetingCardLink[] = []
): string {
  const safeWidth = Math.max(200, Math.round(width));
  const distinctLinks = getDistinctValidCardLinks(links);

  const rows = slices
    .map((slice) => {
      const alt = escapeHtml(slice.alt || slice.label || 'Greeting Card');
      const src = escapeHtml(slice.src);
      const img = `<img src="${src}" alt="${alt}" width="${safeWidth}" style="display:block;width:100%;max-width:${safeWidth}px;height:auto;border:0;outline:none;text-decoration:none;-ms-interpolation-mode:bicubic;" />`;
      const content =
        slice.url && isSafeCardUrl(slice.url)
          ? `<a href="${escapeHtml(slice.url)}" target="_blank" rel="noopener noreferrer" style="display:block;border:0;outline:none;text-decoration:none;line-height:0;font-size:0;">${img}</a>`
          : img;
      return `<tr><td align="center" style="padding:0;margin:0;line-height:0;font-size:0;">${content}</td></tr>`;
    })
    .join('\n');

  let textLinksHtml = '';
  if (distinctLinks.length > 0) {
    const items = distinctLinks
      .map((l) => {
        const label = escapeHtml(l.label || l.url);
        const href = escapeHtml(l.url);
        return `<a href="${href}" target="_blank" rel="noopener noreferrer" style="color:#0284c7;text-decoration:underline;font-weight:500;">${label}</a>`;
      })
      .join(' &nbsp;&middot;&nbsp; ');
    textLinksHtml = `\n<tr><td align="center" style="padding:12px 16px 4px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:13px;line-height:1.5;color:#475569;">${items}</td></tr>`;
  }

  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;mso-table-lspace:0pt;mso-table-rspace:0pt;margin:0;padding:0;">
<tr><td align="center" style="padding:0;margin:0;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="${safeWidth}" style="border-collapse:collapse;mso-table-lspace:0pt;mso-table-rspace:0pt;width:100%;max-width:${safeWidth}px;margin:0 auto;">
${rows}${textLinksHtml}
</table>
</td></tr>
</table>`;
}

export function buildGreetingCardPlainText(spec: GreetingCardSpec): string {
  const parts: string[] = [];
  if (spec.title?.trim()) parts.push(spec.title.trim());
  if (spec.body?.trim()) parts.push(spec.body.trim());
  if (spec.signature?.trim()) parts.push(spec.signature.trim());
  const links = getDistinctValidCardLinks(spec.links);
  if (links.length > 0) {
    parts.push(links.map((l) => (l.label ? `${l.label}: ${l.url}` : l.url)).join('\n'));
  }
  if (parts.length === 0 && spec.altText) parts.push(spec.altText);
  return parts.join('\n\n');
}
