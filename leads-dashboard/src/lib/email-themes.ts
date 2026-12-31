/**
 * email-themes.ts — Look-only email themes, built-ins, and pure resolution helpers.
 *
 * Pure module (no fs / server-db imports) so both client editors and server mail
 * dispatchers can import it safely. Themes NEVER store message body or subject text.
 */
import type { EmailCategory } from './email-service';

export type EmailThemeHeaderStyle = 'branded' | 'banner' | 'minimal' | 'hidden';
export type EmailThemeFooterStyle = 'light' | 'match_header' | 'beige' | 'hidden';
export type EmailThemeAlignment = 'left' | 'center' | 'right';

export interface EmailThemeSocialLinks {
  website?: string;
  linkedin?: string;
  facebook?: string;
  instagram?: string;
  twitter?: string;
  youtube?: string;
}

export interface EmailTheme {
  id: string;
  name: string;
  description?: string;
  builtIn?: boolean;
  isOriginal?: boolean;
  createdAt?: string;
  updatedAt?: string;

  // Frame / page
  pageBg: string;
  cardBg: string;
  cardBorderColor: string;
  cardBorderWidth: number;
  cardRadius: number;
  maxWidth: number;
  bodyPadding: number;

  // Typography
  fontFamily: string;
  fontSize: number;
  textColor: string;
  headingColor: string;
  linkColor: string;
  accentColor: string;
  plainMessageStyle: boolean;

  // Title bar / badge
  showTitleBar: boolean;
  titleBarBg: string;
  titleBarTextColor: string;
  titleBarBorderBottomColor: string;
  titleBarBorderBottomWidth: number;
  showBadge: boolean;

  // Header
  headerStyle: EmailThemeHeaderStyle;
  headerBg: string;
  headerLogoImageId?: string;
  headerLogoSize: number;
  headerBannerImageId?: string;
  showHeaderName: boolean;
  headerName: string;
  headerTagline: string;
  headerAlignment: EmailThemeAlignment;

  // Footer
  footerStyle: EmailThemeFooterStyle;
  footerBg: string;
  footerTextColor: string;
  footerImageId?: string;
  footerText: string;
  copyrightLine: string;
  postalAddress: string;
  mapUrl: string;
  socialLinks: EmailThemeSocialLinks;
  showSocialIcons: boolean;
  showAutomatedNotice: boolean;
  automatedNoticeText?: string;
  showOwnershipLine: boolean;
  ownershipLineText?: string;

  // Background / greeting card defaults
  backgroundStorageKey?: string;
  backgroundBlur?: number;
  cardFooterEnabled?: boolean;
}

export interface EmailThemeConfig {
  defaultThemeId: string;
  categoryThemes: Partial<Record<EmailCategory, string>>;
}

export const ORIGINAL_THEME_ID = 'builtin-original';
export const RTBI_SAMPLE_THEME_ID = 'builtin-rtbi-sample';
export const GREETING_CARD_THEME_ID = 'builtin-greeting-card';

export const DEFAULT_EMAIL_THEME_CONFIG: EmailThemeConfig = {
  defaultThemeId: ORIGINAL_THEME_ID,
  categoryThemes: {},
};

export const SAFE_EMAIL_FONT_STACKS: ReadonlyArray<{ label: string; value: string }> = [
  {
    label: 'System Sans (Default)',
    value: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  },
  { label: 'Arial / Helvetica', value: 'Arial, Helvetica, sans-serif' },
  { label: 'Verdana / Geneva', value: 'Verdana, Geneva, sans-serif' },
  { label: 'Trebuchet MS', value: "'Trebuchet MS', Helvetica, sans-serif" },
  { label: 'Georgia (Serif)', value: "Georgia, 'Times New Roman', Times, serif" },
  { label: 'Times New Roman', value: "'Times New Roman', Times, serif" },
];

const ORIGINAL_THEME: EmailTheme = {
  id: ORIGINAL_THEME_ID,
  name: 'Original ERP Theme',
  description: 'Mirrors the standard LEADS Next Gen Centre master email template. Immutable built-in default.',
  builtIn: true,
  isOriginal: true,

  pageBg: '#f8fafc',
  cardBg: '#ffffff',
  cardBorderColor: '#e2e8f0',
  cardBorderWidth: 1,
  cardRadius: 12,
  maxWidth: 580,
  bodyPadding: 28,

  fontFamily: SAFE_EMAIL_FONT_STACKS[0].value,
  fontSize: 14,
  textColor: '#334155',
  headingColor: '#0f172a',
  linkColor: '#0284c7',
  accentColor: '#38bdf8',
  plainMessageStyle: false,

  showTitleBar: false,
  titleBarBg: '#0f172a',
  titleBarTextColor: '#ffffff',
  titleBarBorderBottomColor: '#38bdf8',
  titleBarBorderBottomWidth: 0,
  showBadge: true,

  headerStyle: 'branded',
  headerBg: '#0f172a',
  headerLogoSize: 36,
  showHeaderName: true,
  headerName: 'LEADS NEXT GEN CENTRE',
  headerTagline: 'Ramaiah University of Applied Sciences · Operations Portal',
  headerAlignment: 'center',

  footerStyle: 'light',
  footerBg: '#f8fafc',
  footerTextColor: '#64748b',
  footerText: '',
  copyrightLine: '© 2026 LEADS Next Gen Centre · MSRUAS Internal Operations Portal',
  postalAddress: '',
  mapUrl: '',
  socialLinks: {},
  showSocialIcons: false,
  showAutomatedNotice: true,
  automatedNoticeText: 'This is an automated operational notice. Authorised recipient access only.',
  showOwnershipLine: true,
  ownershipLineText: 'All Intellectual Property, Copyrights & Licensing belong exclusively to Kayomarz Pavri.',
};

const RTBI_SAMPLE_THEME: EmailTheme = {
  id: RTBI_SAMPLE_THEME_ID,
  name: 'Institutional Banner Sample',
  description: 'Warm off-white frame, full-width banner slot, deep purple title bar with orange accent, and beige footer with social links.',
  builtIn: true,

  pageBg: '#FAF8F5',
  cardBg: '#FFFFFF',
  cardBorderColor: '#E4DDD3',
  cardBorderWidth: 1,
  cardRadius: 8,
  maxWidth: 580,
  bodyPadding: 30,

  fontFamily: SAFE_EMAIL_FONT_STACKS[0].value,
  fontSize: 14,
  textColor: '#2D2A26',
  headingColor: '#361C6A',
  linkColor: '#E34A21',
  accentColor: '#E34A21',
  plainMessageStyle: false,

  showTitleBar: true,
  titleBarBg: '#361C6A',
  titleBarTextColor: '#FFFFFF',
  titleBarBorderBottomColor: '#E34A21',
  titleBarBorderBottomWidth: 3,
  showBadge: false,

  headerStyle: 'banner',
  headerBg: '#FFFFFF',
  headerLogoSize: 48,
  showHeaderName: false,
  headerName: '',
  headerTagline: '',
  headerAlignment: 'center',

  footerStyle: 'beige',
  footerBg: '#F3EFE9',
  footerTextColor: '#5C5346',
  footerText: '',
  copyrightLine: '',
  postalAddress: '',
  mapUrl: '',
  socialLinks: {},
  showSocialIcons: true,
  showAutomatedNotice: false,
  showOwnershipLine: false,
};

const GREETING_CARD_THEME: EmailTheme = {
  id: GREETING_CARD_THEME_ID,
  name: 'Greeting Card',
  description: 'Clean frameless card look with header hidden and optional footer for invitations, wishes, and visual announcements.',
  builtIn: true,

  pageBg: '#f8fafc',
  cardBg: '#ffffff',
  cardBorderColor: '#e2e8f0',
  cardBorderWidth: 1,
  cardRadius: 12,
  maxWidth: 600,
  bodyPadding: 24,

  fontFamily: SAFE_EMAIL_FONT_STACKS[0].value,
  fontSize: 14,
  textColor: '#334155',
  headingColor: '#0f172a',
  linkColor: '#0284c7',
  accentColor: '#0284c7',
  plainMessageStyle: false,

  showTitleBar: false,
  titleBarBg: '#0f172a',
  titleBarTextColor: '#ffffff',
  titleBarBorderBottomColor: '#0284c7',
  titleBarBorderBottomWidth: 0,
  showBadge: false,

  headerStyle: 'hidden',
  headerBg: '#ffffff',
  headerLogoSize: 36,
  showHeaderName: false,
  headerName: '',
  headerTagline: '',
  headerAlignment: 'center',

  footerStyle: 'hidden',
  footerBg: '#f8fafc',
  footerTextColor: '#64748b',
  footerText: '',
  copyrightLine: '',
  postalAddress: '',
  mapUrl: '',
  socialLinks: {},
  showSocialIcons: false,
  showAutomatedNotice: false,
  showOwnershipLine: false,
  cardFooterEnabled: false,
};

const BUILT_IN_THEMES: readonly EmailTheme[] = [
  ORIGINAL_THEME,
  RTBI_SAMPLE_THEME,
  GREETING_CARD_THEME,
];

function cloneTheme(theme: EmailTheme): EmailTheme {
  return { ...theme, socialLinks: { ...(theme.socialLinks || {}) } };
}

export function getBuiltInThemes(): EmailTheme[] {
  return BUILT_IN_THEMES.map(cloneTheme);
}

export function isBuiltInThemeId(id: unknown): boolean {
  return typeof id === 'string' && BUILT_IN_THEMES.some((t) => t.id === id);
}

export function applyBuiltInThemes(customThemes: EmailTheme[]): EmailTheme[] {
  const builtIns = getBuiltInThemes();
  const builtInIds = new Set(builtIns.map((t) => t.id));
  const custom = (customThemes || [])
    .filter((t) => t && typeof t.id === 'string' && !builtInIds.has(t.id))
    .map((t) => ({ ...cloneTheme(t), builtIn: false, isOriginal: false }));
  return [...builtIns, ...custom];
}

export function mergeThemeWithOverrides(
  base: EmailTheme,
  overrides?: Partial<EmailTheme>
): EmailTheme {
  if (!overrides) return cloneTheme(base);
  const clean = sanitizeThemeInput(overrides);
  return {
    ...cloneTheme(base),
    ...clean,
    id: base.id,
    builtIn: base.builtIn,
    isOriginal: base.isOriginal,
    socialLinks: {
      ...(base.socialLinks || {}),
      ...(clean.socialLinks || {}),
    },
  };
}

export function resolveThemeForCategory(
  config: EmailThemeConfig | undefined | null,
  themes: EmailTheme[],
  category: EmailCategory,
  overrides?: Partial<EmailTheme>,
  overrideThemeId?: string
): EmailTheme {
  const pool = themes && themes.length > 0 ? themes : getBuiltInThemes();
  const findById = (id?: string) => (id ? pool.find((t) => t.id === id) : undefined);

  const selected =
    findById(overrideThemeId) ||
    findById(config?.categoryThemes?.[category]) ||
    findById(config?.defaultThemeId) ||
    findById(ORIGINAL_THEME_ID) ||
    cloneTheme(ORIGINAL_THEME);

  return mergeThemeWithOverrides(selected, overrides);
}

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const HEADER_STYLES: readonly EmailThemeHeaderStyle[] = ['branded', 'banner', 'minimal', 'hidden'];
const FOOTER_STYLES: readonly EmailThemeFooterStyle[] = ['light', 'match_header', 'beige', 'hidden'];
const ALIGNMENTS: readonly EmailThemeAlignment[] = ['left', 'center', 'right'];
const SOCIAL_KEYS: readonly (keyof EmailThemeSocialLinks)[] = [
  'website',
  'linkedin',
  'facebook',
  'instagram',
  'twitter',
  'youtube',
];

function cleanHex(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed : undefined;
}

function cleanNumber(v: unknown, min: number, max: number): number | undefined {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function cleanSafeUrl(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return trimmed.slice(0, 500);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function cleanText(v: unknown, maxLen: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  return v.trim().slice(0, maxLen);
}

function cleanId(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed) return '';
  return /^[a-zA-Z0-9_.:/-]{1,200}$/.test(trimmed) && !trimmed.includes('..') ? trimmed : undefined;
}

/**
 * Strictly allow-lists theme appearance fields and strips any message body/subject
 * or unsafe values. Used for both API saves and per-send overrides.
 */
export function sanitizeThemeInput(raw: unknown): Partial<EmailTheme> {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const out: Partial<EmailTheme> = {};

  const assignStr = (key: keyof EmailTheme, val: string | undefined) => {
    if (val !== undefined) (out as Record<string, unknown>)[key] = val;
  };
  const assignBool = (key: keyof EmailTheme) => {
    if (typeof src[key] === 'boolean') (out as Record<string, unknown>)[key] = src[key];
  };
  const assignNum = (key: keyof EmailTheme, min: number, max: number) => {
    if (src[key] !== undefined) {
      const n = cleanNumber(src[key], min, max);
      if (n !== undefined) (out as Record<string, unknown>)[key] = n;
    }
  };
  const assignHex = (key: keyof EmailTheme) => {
    const h = cleanHex(src[key]);
    if (h !== undefined) (out as Record<string, unknown>)[key] = h;
  };

  assignStr('name', cleanText(src.name, 80));
  assignStr('description', cleanText(src.description, 300));

  // Frame / page
  assignHex('pageBg');
  assignHex('cardBg');
  assignHex('cardBorderColor');
  assignNum('cardBorderWidth', 0, 8);
  assignNum('cardRadius', 0, 32);
  assignNum('maxWidth', 400, 900);
  assignNum('bodyPadding', 0, 64);

  // Typography
  if (typeof src.fontFamily === 'string') {
    const f = src.fontFamily.trim().slice(0, 180);
    if (f && !/[;<>"{}]/.test(f)) out.fontFamily = f;
  }
  assignNum('fontSize', 11, 22);
  assignHex('textColor');
  assignHex('headingColor');
  assignHex('linkColor');
  assignHex('accentColor');
  assignBool('plainMessageStyle');

  // Title bar / badge
  assignBool('showTitleBar');
  assignHex('titleBarBg');
  assignHex('titleBarTextColor');
  assignHex('titleBarBorderBottomColor');
  assignNum('titleBarBorderBottomWidth', 0, 12);
  assignBool('showBadge');

  // Header
  if (HEADER_STYLES.includes(src.headerStyle as EmailThemeHeaderStyle)) {
    out.headerStyle = src.headerStyle as EmailThemeHeaderStyle;
  }
  assignHex('headerBg');
  assignStr('headerLogoImageId', cleanId(src.headerLogoImageId));
  assignNum('headerLogoSize', 16, 240);
  assignStr('headerBannerImageId', cleanId(src.headerBannerImageId));
  assignBool('showHeaderName');
  assignStr('headerName', cleanText(src.headerName, 120));
  assignStr('headerTagline', cleanText(src.headerTagline, 200));
  if (ALIGNMENTS.includes(src.headerAlignment as EmailThemeAlignment)) {
    out.headerAlignment = src.headerAlignment as EmailThemeAlignment;
  }

  // Footer
  if (FOOTER_STYLES.includes(src.footerStyle as EmailThemeFooterStyle)) {
    out.footerStyle = src.footerStyle as EmailThemeFooterStyle;
  }
  assignHex('footerBg');
  assignHex('footerTextColor');
  assignStr('footerImageId', cleanId(src.footerImageId));
  assignStr('footerText', cleanText(src.footerText, 500));
  assignStr('copyrightLine', cleanText(src.copyrightLine, 240));
  assignStr('postalAddress', cleanText(src.postalAddress, 300));
  assignStr('mapUrl', cleanSafeUrl(src.mapUrl));

  if (src.socialLinks && typeof src.socialLinks === 'object') {
    const links: EmailThemeSocialLinks = {};
    const rawLinks = src.socialLinks as Record<string, unknown>;
    for (const k of SOCIAL_KEYS) {
      const url = cleanSafeUrl(rawLinks[k]);
      if (url !== undefined) links[k] = url;
    }
    out.socialLinks = links;
  }

  assignBool('showSocialIcons');
  assignBool('showAutomatedNotice');
  assignStr('automatedNoticeText', cleanText(src.automatedNoticeText, 240));
  assignBool('showOwnershipLine');
  assignStr('ownershipLineText', cleanText(src.ownershipLineText, 240));

  // Background / greeting card defaults
  if (typeof src.backgroundStorageKey === 'string') {
    const key = src.backgroundStorageKey.trim();
    if (!key) {
      out.backgroundStorageKey = '';
    } else if (key.startsWith('email-backgrounds/') && !key.includes('..')) {
      out.backgroundStorageKey = key;
    }
  }
  assignNum('backgroundBlur', 0, 40);
  assignBool('cardFooterEnabled');

  return out;
}

export function sanitizeThemeConfig(
  raw: unknown,
  validThemeIds?: Set<string>
): EmailThemeConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const isValid = (id: unknown): id is string =>
    typeof id === 'string' && id.length > 0 && (!validThemeIds || validThemeIds.has(id));

  const defaultThemeId = isValid(src.defaultThemeId) ? src.defaultThemeId : ORIGINAL_THEME_ID;
  const categoryThemes: Partial<Record<EmailCategory, string>> = {};

  if (src.categoryThemes && typeof src.categoryThemes === 'object') {
    for (const [cat, themeId] of Object.entries(src.categoryThemes as Record<string, unknown>)) {
      if (isValid(themeId)) {
        categoryThemes[cat as EmailCategory] = themeId;
      }
    }
  }

  return { defaultThemeId, categoryThemes };
}
