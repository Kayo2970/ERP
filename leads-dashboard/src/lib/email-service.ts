import nodemailer, { Transporter } from 'nodemailer';
import path from 'path';
import fs from 'fs/promises';
import crypto from 'crypto';
import { mutateCollection, readCollection } from './server-db';
import { saveBase64File, readStoredFile, deleteStoredFilesForRecord } from './file-storage';
import { DirectSendTransport } from './direct-smtp-transport';
import { getAppBaseUrl } from './app-url';
import { applyEmailBackground, resolveEmailBackgroundUrl, type EmailBackgroundChoice, type EmailBackgroundSetting } from './email-background';
import { sanitizeEditorHtml } from './mail-merge';
import { CAPABILITY_CATALOG, MODULE_CATALOG } from './permissions';
import {
  DEFAULT_EMAIL_THEME_CONFIG,
  ORIGINAL_THEME_ID,
  applyBuiltInThemes,
  getBuiltInThemes,
  mergeThemeWithOverrides,
  resolveThemeForCategory,
  type EmailTheme,
  type EmailThemeConfig,
} from './email-themes';
import { isEmailImageKey, type EmailImage } from './email-images';

// Referenced as cid:leads-logo in wrapInMasterEmailTemplate when using the
// branded header without a custom logo image.
const EMAIL_LOGO_PATH = path.join(process.cwd(), 'src', 'assets', 'leads-email-logo.png');
let cachedBuiltInLogoBuffer: Buffer | null = null;

async function getBuiltInLogoBuffer(): Promise<Buffer | null> {
  if (cachedBuiltInLogoBuffer) return cachedBuiltInLogoBuffer;
  try {
    cachedBuiltInLogoBuffer = await fs.readFile(EMAIL_LOGO_PATH);
    return cachedBuiltInLogoBuffer;
  } catch {
    return null;
  }
}

export async function loadEmailThemeContext(): Promise<{ themes: EmailTheme[]; config: EmailThemeConfig }> {
  try {
    const [rawThemes, rawConfigs] = await Promise.all([
      readCollection<EmailTheme>('emailThemes'),
      readCollection<EmailThemeConfig>('emailThemeDefaults'),
    ]);
    const themes = applyBuiltInThemes(rawThemes || []);
    const config: EmailThemeConfig =
      rawConfigs && rawConfigs.length > 0 && rawConfigs[0]
        ? { ...DEFAULT_EMAIL_THEME_CONFIG, ...rawConfigs[0] }
        : DEFAULT_EMAIL_THEME_CONFIG;
    return { themes, config };
  } catch (err) {
    console.error('[email-service] Failed to load email theme context:', err);
    return { themes: getBuiltInThemes(), config: DEFAULT_EMAIL_THEME_CONFIG };
  }
}

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
  cid?: string;
}

const EMAIL_IMG_SRC_RE = /src=(["'])(?:https?:\/\/[^/"']+)?\/api\/email\/images\?([^"']+)\1/gi;

async function resolveThemeAndAttachments(options: {
  category: EmailCategory;
  themeId?: string;
  themeOverrides?: Partial<EmailTheme>;
  extraAttachments?: EmailAttachment[];
  bodyHtml?: string;
  forPreview?: boolean;
  isGreetingCard?: boolean;
  hideHeader?: boolean;
  hideFooter?: boolean;
}): Promise<{
  theme: EmailTheme;
  attachments: EmailAttachment[];
  bodyHtml?: string;
  logoCid?: string;
  bannerCid?: string;
  footerImageCid?: string;
  logoSrc?: string;
  bannerSrc?: string;
  footerImageSrc?: string;
}> {
  const { themes, config } = await loadEmailThemeContext();
  const theme = resolveThemeForCategory(
    config,
    themes,
    options.category,
    options.themeOverrides,
    options.themeId
  );

  const attachments: EmailAttachment[] = [...(options.extraAttachments || [])];
  const existingCids = new Set(attachments.map((a) => a.cid).filter(Boolean) as string[]);

  const bodyHtmlIn = options.bodyHtml;
  const inlineImageIds = new Set<string>();
  if (bodyHtmlIn) {
    let m: RegExpExecArray | null;
    EMAIL_IMG_SRC_RE.lastIndex = 0;
    while ((m = EMAIL_IMG_SRC_RE.exec(bodyHtmlIn)) !== null) {
      const params = new URLSearchParams(m[2].replace(/&amp;/g, '&'));
      const id = params.get('id');
      if (id) inlineImageIds.add(id);
    }
  }

  const neededThemeIds = [
    theme.headerLogoImageId,
    theme.headerBannerImageId,
    theme.footerImageId,
  ].filter(Boolean) as string[];

  const imageMap = new Map<string, EmailImage>();
  if (neededThemeIds.length > 0 || inlineImageIds.size > 0) {
    try {
      const allImages = await readCollection<EmailImage>('emailImages');
      for (const img of allImages || []) {
        if (img?.id) imageMap.set(img.id, img);
      }
    } catch (err) {
      console.error('[email-service] Failed to read emailImages collection:', err);
    }
  }

  async function resolveImageRef(
    imageId: string | undefined,
    cidName: string
  ): Promise<{ cid?: string; src?: string }> {
    if (!imageId) return {};
    const meta = imageMap.get(imageId);
    if (!meta || !isEmailImageKey(meta.storageKey)) return {};
    if (!options.forPreview && existingCids.has(cidName)) {
      return { cid: cidName, src: `cid:${cidName}` };
    }
    try {
      const content = await readStoredFile(meta.storageKey);
      const mime = meta.contentType || 'image/png';
      if (options.forPreview) {
        return { src: `data:${mime};base64,${content.toString('base64')}` };
      }
      attachments.push({
        filename: meta.filename || `${cidName}.png`,
        content,
        contentType: mime,
        cid: cidName,
      });
      existingCids.add(cidName);
      return { cid: cidName, src: `cid:${cidName}` };
    } catch (err) {
      console.error(`[email-service] Failed to read theme image ${meta.id}:`, err);
      return {};
    }
  }

  let logoRef: { cid?: string; src?: string } = {};
  if (!options.hideHeader && (theme.headerStyle === 'branded' || theme.headerStyle === 'minimal')) {
    if (theme.headerLogoImageId) {
      logoRef = await resolveImageRef(theme.headerLogoImageId, 'leads-theme-logo');
    } else if (theme.headerStyle === 'branded') {
      const buf = await getBuiltInLogoBuffer();
      if (buf) {
        if (options.forPreview) {
          logoRef = { src: `data:image/png;base64,${buf.toString('base64')}` };
        } else {
          if (!existingCids.has('leads-logo')) {
            attachments.push({
              filename: 'leads-logo.png',
              content: buf,
              contentType: 'image/png',
              cid: 'leads-logo',
            });
            existingCids.add('leads-logo');
          }
          logoRef = { cid: 'leads-logo', src: 'cid:leads-logo' };
        }
      }
    }
  }

  const bannerRef =
    !options.hideHeader && theme.headerStyle === 'banner'
      ? await resolveImageRef(theme.headerBannerImageId, 'leads-theme-banner')
      : {};

  const footerImageRef =
    !options.hideFooter && theme.footerStyle !== 'hidden'
      ? await resolveImageRef(theme.footerImageId, 'leads-theme-footer')
      : {};

  let bodyHtmlOut = bodyHtmlIn;
  if (bodyHtmlIn && inlineImageIds.size > 0) {
    const srcById = new Map<string, string>();
    for (const id of inlineImageIds) {
      const meta = imageMap.get(id);
      if (!meta || !isEmailImageKey(meta.storageKey)) continue;
      const mime = meta.contentType || 'image/png';
      if (options.forPreview) {
        try {
          const content = await readStoredFile(meta.storageKey);
          srcById.set(id, `data:${mime};base64,${content.toString('base64')}`);
        } catch (err) {
          console.error(`[email-service] Failed to read inline preview image ${id}:`, err);
        }
        continue;
      }
      const cidName = `email-img-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      if (!existingCids.has(cidName)) {
        try {
          const content = await readStoredFile(meta.storageKey);
          attachments.push({
            filename: meta.filename || `${cidName}.png`,
            content,
            contentType: mime,
            cid: cidName,
          });
          existingCids.add(cidName);
        } catch (err) {
          console.error(`[email-service] Failed to read inline image ${id}:`, err);
          continue;
        }
      }
      srcById.set(id, `cid:${cidName}`);
    }

    if (srcById.size > 0) {
      bodyHtmlOut = bodyHtmlIn.replace(EMAIL_IMG_SRC_RE, (full, quote, query) => {
        const params = new URLSearchParams(String(query).replace(/&amp;/g, '&'));
        const id = params.get('id');
        const resolvedSrc = id ? srcById.get(id) : undefined;
        return resolvedSrc ? `src=${quote}${resolvedSrc}${quote}` : full;
      });
    }
  }

  return {
    theme,
    attachments,
    bodyHtml: bodyHtmlOut,
    logoCid: logoRef.cid,
    bannerCid: bannerRef.cid,
    footerImageCid: footerImageRef.cid,
    logoSrc: logoRef.src,
    bannerSrc: bannerRef.src,
    footerImageSrc: footerImageRef.src,
  };
}

export type EmailCategory =
  | 'AUTH_OTP'
  | 'ANNOUNCEMENT'
  | 'TASK_ASSIGNMENT'
  | 'TASK_DEADLINE_REMINDER'
  | 'EVENT_ROSTER'
  | 'SYSTEM'
  | 'DIRECT_MESSAGE'
  | 'GUEST_INVITE'
  | 'ACCOUNT_ACTIVATION'
  | 'BIRTHDAY'
  | 'EVENT_REPORT_APPROVAL'
  | 'DESIGN_APPROVAL'
  | 'APPROVAL_REQUEST'
  | 'EVENT_PASS'
  | 'EVENT_INVITATION'
  | 'PROCUREMENT_DECISION'
  | 'GROUP_POLICY_GRANT'
  | 'PROPOSAL'
  | 'CERTIFICATE';

export interface EmailLog {
  id: string;
  to: string;
  subject: string;
  bodyText: string;
  bodyHtml: string;
  category: EmailCategory;
  status: 'SENT' | 'FAILED' | 'BUFFERED' | 'CANCELLED';
  sentAt: string;
  bufferedUntil?: string; // ISO timestamp when the quiet buffer elapses
  batchName?: string;
  themeId?: string;
  themeOverrides?: Partial<EmailTheme>;
  isGreetingCard?: boolean;
  unsubscribeFooter?: boolean;
  attachmentsMeta?: Array<{ filename: string; contentType?: string; cid?: string }>;
  /** Storage keys of the per-recipient attachment files held while the email waits in the buffer (deleted once it is sent or cancelled). */
  attachmentKeys?: string[];
  attachmentFolder?: string;
  /** IDs of shared batch attachments stored once in the `emailAttachments` collection. */
  sharedAttachmentIds?: string[];
  /** Number of SMTP delivery attempts made so far. */
  attemptCount?: number;
  /** ISO timestamp when the next automatic retry is scheduled (temporary failures only). */
  nextRetryAt?: string;
  /** True when the server may already have accepted the mail (e.g. drop after DATA) — do not auto-retry. */
  needsManualCheck?: boolean;
  /** Per-email pacing gap (ms) inherited from the batch. */
  gapMs?: number;
  // Diagnostics for "shows SENT but never arrives" — a resolved sendMail()
  // only means the SMTP server ACCEPTED the message for delivery, not that
  // it reached the recipient's inbox. These surface what the server
  // actually said, without needing shell/log access on the VPS.
  errorMessage?: string;       // set when the send itself threw (auth failure, connection refused, timeout, ...)
  smtpResponse?: string;       // the raw final SMTP response line, e.g. "250 2.0.0 OK ..."
  rejectedRecipients?: string[]; // addresses the SMTP server explicitly rejected, if any
}

export interface SharedEmailAttachmentRecord {
  id: string;
  storageKey: string;
  folder: string;
  filename: string;
  contentType?: string;
  cid?: string;
  size?: number;
  createdAt: string;
}

export interface SendEmailPayload {
  /** Blurred picture behind the e-mail: 'default' (Email Settings, if set; the default when omitted), 'none', or a specific picture. */
  background?: EmailBackgroundChoice;
  to: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  badgeText?: string;
  badgeColor?: string;
  category: EmailCategory;
  // Files attached to the outgoing message, e.g. an approved event report
  // or design asset read straight off disk via file-storage.ts's
  // readStoredFile(). Not persisted on the EmailLog entry (only the fact
  // that an email was sent/failed is), since the file itself already lives
  // in data/uploads and re-storing it on every log entry would duplicate it.
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string; cid?: string }>;
  immediate?: boolean; // if true, bypasses the 10-minute quiet buffer (e.g. for urgent security OTPs or manual flush)
  /** When true, bodyText/bodyHtml is treated as HTML (fragment wrapped in master template, or full <html> passed through untouched). */
  bodyIsHtml?: boolean;
  /** Optional ISO timestamp for scheduled send via the buffered email queue. */
  sendAt?: string;
  /** When true, includes List-Unsubscribe header + clean unsubscribe footer regardless of category. */
  unsubscribeFooter?: boolean;
  /** Optional batch grouping label for bulk sends / queue management. */
  batchName?: string;
  /** Optional pacing gap (ms) for this email/batch. */
  gapMs?: number;
  /** Optional explicit theme ID overriding category default. */
  themeId?: string;
  /** Optional per-send theme overrides. */
  themeOverrides?: Partial<EmailTheme>;
  /** Greeting card mode: suppresses automated/ownership notice lines. */
  isGreetingCard?: boolean;
  hideHeader?: boolean;
  hideFooter?: boolean;
}

export interface EmailSettings {
  id: string; // 'default'
  /** Default blurred background picture for every e-mail (see email-background.ts). */
  background?: EmailBackgroundSetting;
  // 'direct_send' is the built-in outbound engine (src/lib/direct-smtp-transport.ts):
  // the app itself resolves each recipient's MX records and delivers straight
  // to their mail server, with no relay/API in between — the other four
  // options stay available and unaffected for whoever prefers a relay.
  provider: 'gmail' | 'outlook' | 'custom' | 'local_postfix' | 'direct_send';
  smtpHost: string;
  smtpPort: number;
  secure: boolean;
  authUser: string;
  authPass: string;
  fromName: string;
  fromEmail: string;
  replyTo?: string;
  // HELO/EHLO identity used only by the 'direct_send' provider — must match
  // the reverse-DNS (PTR) record on the VPS's outbound IP, or most receiving
  // mail servers will reject the connection outright.
  heloHostname?: string;
  // Optional DKIM signing (nodemailer signs the message itself, independent
  // of whatever the relay/Postfix does) — the single most effective lever
  // this app can pull for automated mail landing in spam, since a relay
  // often doesn't sign on behalf of a domain that isn't its own. Requires
  // the matching public key published as a DNS TXT record at
  // `<dkimSelector>._domainkey.<dkimDomain>` — signing is skipped entirely
  // unless all three fields are set, so this is a no-op until configured.
  dkimDomain?: string;
  dkimSelector?: string;
  dkimPrivateKey?: string;
  /** Delay before sending buffered emails (minutes, 0..1440). Defaults to 10; 0 sends immediately. */
  sendDelayMinutes?: number;
  /** Pause between emails when flushing batches or retrying failures (ms, 0..30000). */
  pacingMs?: number;
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_EMAIL_SETTINGS: EmailSettings = {
  id: 'default',
  provider: 'gmail',
  smtpHost: 'smtp.gmail.com',
  smtpPort: 587,
  secure: false,
  authUser: process.env.ANNOUNCEMENT_FROM_EMAIL || 'leads@msruas.ac.in',
  authPass: process.env.SMTP_PASS || '',
  fromName: process.env.ANNOUNCEMENT_FROM_NAME || 'LEADS Next Gen Centre',
  fromEmail: process.env.ANNOUNCEMENT_FROM_EMAIL || 'leads@msruas.ac.in',
  replyTo: process.env.ANNOUNCEMENT_FROM_EMAIL || 'leads@msruas.ac.in',
  sendDelayMinutes: 10,
  pacingMs: 2000,
  updatedAt: new Date().toISOString(),
};

export async function getEmailSettings(): Promise<EmailSettings> {
  try {
    const list = await readCollection<EmailSettings>('emailSettings');
    if (list && list.length > 0) {
      return { ...DEFAULT_EMAIL_SETTINGS, ...list[0] };
    }
  } catch (e) {
    console.error('[email-service] Failed to read emailSettings collection:', e);
  }
  return DEFAULT_EMAIL_SETTINGS;
}

/**
 * Nodemailer's DKIM signer (nodemailer/lib/dkim/sign.js) silently drops the
 * signature — no error, no log — if crypto.createSign().sign() throws on a
 * malformed key, e.g. a paste artifact where real line breaks became
 * literal "\n" text. The message still sends successfully with no
 * DKIM-Signature header at all, which the receiving server (correctly)
 * treats as a failed authentication check — a "config looks right, save
 * succeeded, send succeeded, but signing silently never happened" failure
 * mode that's nearly impossible to diagnose from the outside. Validating
 * here turns that into an immediate, specific error at save time instead.
 */
function normalizeAndValidateDkimKey(rawKey: string): string {
  let key = rawKey.trim();
  if (!key.includes('\n') && key.includes('\\n')) {
    key = key.replace(/\\n/g, '\n');
  }
  try {
    crypto.createPrivateKey(key);
  } catch {
    throw new Error(
      'DKIM Private Key is not a valid PEM private key. Make sure you pasted the whole block, ' +
      'including the -----BEGIN PRIVATE KEY----- and -----END PRIVATE KEY----- lines, with real line breaks.'
    );
  }
  return key;
}

export async function updateEmailSettings(settings: Partial<EmailSettings>, actorName: string): Promise<EmailSettings> {
  const current = await getEmailSettings();
  const updated: EmailSettings = {
    ...current,
    ...settings,
    updatedAt: new Date().toISOString(),
    updatedBy: actorName,
  };

  if (updated.dkimPrivateKey) {
    updated.dkimPrivateKey = normalizeAndValidateDkimKey(updated.dkimPrivateKey);
  }

  await mutateCollection<EmailSettings>('emailSettings', () => [updated]);
  invalidatePooledTransporter();
  return updated;
}

const DEFAULT_PACING_GAP_MS = 2000; // 2s gap = max 30/min (Microsoft 365 SMTP limit)
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000]; // 1, 5, 15 minutes

function emailSettingsPoolKey(settings: EmailSettings): string {
  return JSON.stringify([
    settings.provider,
    settings.smtpHost,
    settings.smtpPort,
    settings.secure,
    settings.authUser,
    settings.authPass,
    settings.fromEmail,
    settings.heloHostname,
    settings.dkimDomain,
    settings.dkimSelector,
    settings.dkimPrivateKey,
  ]);
}

function invalidatePooledTransporter(): void {
  const cached = globalForEmail.__leadsSmtpPool;
  if (cached) {
    try { cached.transporter.close(); } catch { /* already closed */ }
    globalForEmail.__leadsSmtpPool = undefined;
  }
}

async function getPooledTransporter(): Promise<{ transporter: Transporter; settings: EmailSettings; effectiveHost: string; effectivePort: number; pooled: boolean }> {
  const settings = await getEmailSettings();
  const key = emailSettingsPoolKey(settings);
  const cached = globalForEmail.__leadsSmtpPool;
  if (cached && cached.key === key) {
    return {
      transporter: cached.transporter,
      settings,
      effectiveHost: cached.effectiveHost,
      effectivePort: cached.effectivePort,
      pooled: true,
    };
  }
  invalidatePooledTransporter();
  const built = await buildTransporter(settings, { pool: settings.provider !== 'direct_send' });
  globalForEmail.__leadsSmtpPool = {
    key,
    transporter: built.transporter,
    effectiveHost: built.effectiveHost,
    effectivePort: built.effectivePort,
  };
  return { ...built, pooled: true };
}

async function buildTransporter(
  overrideSettings?: EmailSettings,
  options?: { pool?: boolean }
): Promise<{ transporter: Transporter; settings: EmailSettings; effectiveHost: string; effectivePort: number }> {
  const settings = overrideSettings || await getEmailSettings();

  const dkim = settings.dkimDomain && settings.dkimSelector && settings.dkimPrivateKey
    ? {
        domainName: settings.dkimDomain.trim(),
        keySelector: settings.dkimSelector.trim(),
        privateKey: settings.dkimPrivateKey,
      }
    : undefined;

  if (settings.provider === 'direct_send') {
    // Built-in engine: no host/port/auth to configure — it connects
    // straight to each recipient's own mail server. DKIM signing (above)
    // still applies here exactly as it does for every other provider,
    // since Nodemailer signs the message before handing it to any
    // transport, not just its own SMTPTransport.
    const heloHostname = (settings.heloHostname || settings.dkimDomain || 'localhost').trim();
    const t = nodemailer.createTransport(
      new DirectSendTransport({ heloHostname }),
      dkim ? { dkim } : undefined,
    );
    return { transporter: t, settings, effectiveHost: `direct-send via ${heloHostname}`, effectivePort: 25 };
  }

  let host = settings.smtpHost;
  let port = settings.smtpPort;
  let secure = settings.secure;
  let auth: { user: string; pass: string } | undefined = undefined;

  const cleanedPass = (settings.authPass || '').replace(/\s+/g, '');

  if (settings.provider === 'gmail') {
    host = 'smtp.gmail.com';
    port = settings.smtpPort || 587;
    if (settings.authUser && settings.authPass) {
      auth = { user: settings.authUser.trim(), pass: cleanedPass };
    }
  } else if (settings.provider === 'outlook') {
    host = 'smtp.office365.com';
    port = settings.smtpPort || 587;
    if (settings.authUser && settings.authPass) {
      auth = { user: settings.authUser.trim(), pass: cleanedPass };
    }
  } else if (settings.provider === 'custom') {
    host = settings.smtpHost || 'smtp.gmail.com';
    port = settings.smtpPort || 587;
    if (settings.authUser && settings.authPass) {
      auth = { user: settings.authUser.trim(), pass: cleanedPass };
    }
  } else if (settings.provider === 'local_postfix') {
    host = process.env.SMTP_HOST || 'localhost';
    port = Number(process.env.SMTP_PORT) || 25;
    secure = false;
    auth = undefined;
  }

  const usePool = options?.pool === true;
  const t = nodemailer.createTransport({
    host,
    port,
    secure,
    auth,
    dkim,
    ...(usePool ? { pool: true, maxConnections: 1 } : {}),
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    family: 4, // Force IPv4 to prevent Microsoft/Gmail IPv6 SPF/DKIM block (Error 450 4.7.26)
  } as any);

  return { transporter: t, settings, effectiveHost: host, effectivePort: port };
}

// Subjects land in <title> verbatim below and can carry user-supplied text
// (an event/task/announcement title) — escape it so that text can't break
// out of the tag and corrupt the rest of the <head>.
function escapeHtmlForTitle(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(text: string): string {
  return (text || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildSocialLinksHtml(theme: EmailTheme, textColor: string): string {
  if (!theme.showSocialIcons || !theme.socialLinks) return '';
  const entries: Array<{ key: keyof EmailTheme['socialLinks']; label: string }> = [
    { key: 'website', label: 'Website' },
    { key: 'linkedin', label: 'LinkedIn' },
    { key: 'facebook', label: 'Facebook' },
    { key: 'instagram', label: 'Instagram' },
    { key: 'twitter', label: 'X / Twitter' },
    { key: 'youtube', label: 'YouTube' },
  ];
  const pills = entries
    .map(({ key, label }) => {
      const url = theme.socialLinks?.[key]?.trim();
      if (!url || !/^https?:\/\//i.test(url)) return '';
      return `<a href="${escapeAttr(url)}" target="_blank" style="display: inline-block; margin: 0 4px 6px; padding: 4px 10px; border-radius: 999px; border: 1px solid ${escapeAttr(textColor)}; color: ${escapeAttr(textColor)}; text-decoration: none; font-size: 11px; font-weight: 600;">${label}</a>`;
    })
    .filter(Boolean);
  if (pills.length === 0) return '';
  return `<div style="margin: 10px 0 8px; text-align: center;">${pills.join('')}</div>`;
}

/**
 * Master Institutional Email Wrapper Template
 * Renders using the resolved EmailTheme (frame, header, title bar, badge, body,
 * footer, social links, and removable automated/ownership notice lines).
 * Backward compatible: if no `theme` is passed, uses the built-in Original theme.
 */
export function wrapInMasterEmailTemplate(options: {
  pageTitle: string;
  headerTitle?: string;
  headerSubtitle?: string;
  badgeText?: string;
  badgeColor?: string;
  bodyContentHtml: string;
  theme?: EmailTheme;
  themeOverrides?: Partial<EmailTheme>;
  category?: EmailCategory;
  logoCid?: string;
  bannerCid?: string;
  footerImageCid?: string;
  logoSrc?: string;
  bannerSrc?: string;
  footerImageSrc?: string;
  hideHeader?: boolean;
  hideFooter?: boolean;
  isGreetingCard?: boolean;
}): string {
  const builtIns = getBuiltInThemes();
  const baseTheme =
    options.theme ||
    builtIns.find((t) => t.id === ORIGINAL_THEME_ID) ||
    builtIns[0];
  const theme = options.themeOverrides
    ? mergeThemeWithOverrides(baseTheme, options.themeOverrides)
    : baseTheme;

  const isGreetingCard = options.isGreetingCard === true;
  const pageBg = theme.pageBg || '#f8fafc';
  const cardBg = theme.cardBg || '#ffffff';
  const maxWidth = theme.maxWidth || 580;
  const bodyPadding = typeof theme.bodyPadding === 'number' ? theme.bodyPadding : 28;
  const fontFamily = theme.fontFamily || "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
  const fontSize = theme.fontSize || 14;
  const textColor = theme.textColor || '#334155';
  const headingColor = theme.headingColor || '#0f172a';
  const linkColor = theme.linkColor || '#0284c7';
  const accentColor = theme.accentColor || '#38bdf8';

  const logoSrc = options.logoSrc || (options.logoCid ? `cid:${options.logoCid}` : undefined);
  const bannerSrc = options.bannerSrc || (options.bannerCid ? `cid:${options.bannerCid}` : undefined);
  const footerImageSrc = options.footerImageSrc || (options.footerImageCid ? `cid:${options.footerImageCid}` : undefined);

  const isOmittedBadge =
    !options.badgeText ||
    ['NONE', 'None', 'NO_BADGE', 'none'].includes(options.badgeText.trim());
  const badgeHtml =
    isOmittedBadge || theme.showBadge === false
      ? ''
      : `<span style="font-size: 11px; font-weight: 700; color: ${escapeAttr(options.badgeColor || linkColor)}; background: #f0f9ff; border: 1px solid #bae6fd; padding: 4px 10px; border-radius: 6px; display: inline-block; margin-bottom: 16px;">${options.badgeText}</span>`;

  // Header
  let headerHtml = '';
  const headerHidden = options.hideHeader === true || theme.headerStyle === 'hidden';
  if (!headerHidden) {
    const hAlign = theme.headerAlignment || 'center';
    const hBg = theme.headerBg || '#0f172a';
    const logoSize = theme.headerLogoSize || 36;
    const isLightHeader = /^#([fF]{3}|[fF]{6}|[eE][0-9a-fA-F]{5}|[dD][0-9a-fA-F]{5})/.test(hBg.trim());
    const nameColor = isLightHeader ? headingColor : '#38bdf8';
    const taglineColor = isLightHeader ? '#64748b' : '#94a3b8';

    if (theme.headerStyle === 'banner' && bannerSrc) {
      headerHtml = `
        <div style="background-color: ${escapeAttr(hBg)}; line-height: 0; text-align: ${hAlign};">
          <img src="${escapeAttr(bannerSrc)}" alt="${escapeAttr(theme.headerName || 'Header Banner')}" style="display: block; width: 100%; max-width: 100%; height: auto; border: 0;" />
        </div>`;
    } else if (theme.headerStyle === 'minimal') {
      headerHtml = `
        <div style="background-color: ${escapeAttr(hBg)}; padding: 14px 24px; text-align: ${hAlign}; border-bottom: 1px solid ${escapeAttr(theme.cardBorderColor || '#e2e8f0')};">
          ${logoSrc ? `<img src="${escapeAttr(logoSrc)}" alt="${escapeAttr(theme.headerName || 'Logo')}" style="height: ${Math.min(logoSize, 36)}px; width: auto; vertical-align: middle; margin-right: 10px; border: 0;" />` : ''}
          ${theme.showHeaderName !== false && theme.headerName ? `<span style="color: ${isLightHeader ? headingColor : '#ffffff'}; font-size: 13px; font-weight: 700; letter-spacing: 0.04em; vertical-align: middle;">${escapeHtmlForTitle(theme.headerName)}</span>` : ''}
          ${theme.headerTagline ? `<p style="color: ${taglineColor}; font-size: 11px; margin: 4px 0 0 0;">${escapeHtmlForTitle(theme.headerTagline)}</p>` : ''}
        </div>`;
    } else {
      // 'branded' (or 'banner' without an uploaded banner image)
      const nameHtml =
        theme.showHeaderName !== false && theme.headerName
          ? `<div style="display: inline-block; padding: 5px 12px; background: ${isLightHeader ? 'rgba(15,23,42,0.06)' : 'rgba(56, 189, 248, 0.12)'}; border: 1px solid ${isLightHeader ? 'rgba(15,23,42,0.12)' : 'rgba(56, 189, 248, 0.25)'}; border-radius: 6px; margin-bottom: ${theme.headerTagline ? '8px' : '0'};">
              <span style="color: ${escapeAttr(isLightHeader ? headingColor : accentColor)}; font-size: 11px; font-weight: 800; letter-spacing: 1.5px; text-transform: uppercase;">${escapeHtmlForTitle(theme.headerName)}</span>
            </div>`
          : '';
      const logoHtml = logoSrc
        ? `<div style="margin-bottom: ${nameHtml || theme.headerTagline ? '10px' : '0'};">
            <img src="${escapeAttr(logoSrc)}" alt="${escapeAttr(theme.headerName || 'Logo')}" style="height: ${logoSize}px; width: auto; display: inline-block; border: 0;" />
          </div>`
        : '';
      headerHtml = `
        <div style="background-color: ${escapeAttr(hBg)}; padding: 24px 32px; text-align: ${hAlign};">
          ${logoHtml}
          ${nameHtml}
          ${theme.headerTagline ? `<p style="color: ${taglineColor}; font-size: 12px; margin: 4px 0 0 0; font-weight: 500;">${escapeHtmlForTitle(theme.headerTagline)}</p>` : ''}
        </div>`;
    }
  }

  // Title bar
  const titleBarText = options.headerTitle || options.pageTitle;
  const titleBarHtml =
    !isGreetingCard && theme.showTitleBar && titleBarText
      ? `<div style="background-color: ${escapeAttr(theme.titleBarBg || '#361C6A')}; color: ${escapeAttr(theme.titleBarTextColor || '#FFFFFF')}; padding: 14px 28px; border-bottom: ${theme.titleBarBorderBottomWidth || 0}px solid ${escapeAttr(theme.titleBarBorderBottomColor || '#E34A21')}; font-size: 16px; font-weight: 700; line-height: 1.35;">${escapeHtmlForTitle(titleBarText)}</div>`
      : '';

  // Heading inside body (when not already shown in title bar)
  const showBodyTitle = !isGreetingCard && Boolean(options.headerTitle) && !theme.showTitleBar;

  // Footer
  let footerHtml = '';
  const footerHidden = options.hideFooter === true || theme.footerStyle === 'hidden';
  if (!footerHidden) {
    const fBg =
      theme.footerStyle === 'match_header'
        ? theme.headerBg || '#0f172a'
        : theme.footerStyle === 'beige'
        ? theme.footerBg || '#F3EFE9'
        : theme.footerBg || '#f8fafc';
    const fText = theme.footerTextColor || '#64748b';
    const fBorder = theme.cardBorderColor || '#e2e8f0';

    const footerImgHtml = footerImageSrc
      ? `<div style="margin-bottom: 12px; text-align: center;"><img src="${escapeAttr(footerImageSrc)}" alt="Footer graphic" style="max-width: 100%; height: auto; border: 0; display: inline-block;" /></div>`
      : '';
    const footerTextHtml = theme.footerText
      ? `<p style="margin: 0 0 8px 0; color: ${escapeAttr(fText)}; font-size: 12px;">${escapeHtmlForTitle(theme.footerText)}</p>`
      : '';
    const socialHtml = buildSocialLinksHtml(theme, fText);
    const copyrightHtml = theme.copyrightLine
      ? `<p style="margin: 0 0 6px 0; color: ${escapeAttr(fText)}; font-weight: 600;">${escapeHtmlForTitle(theme.copyrightLine)}</p>`
      : '';
    const addressHtml = theme.postalAddress
      ? theme.mapUrl && /^https?:\/\//i.test(theme.mapUrl)
        ? `<p style="margin: 0 0 6px 0; font-size: 11px;"><a href="${escapeAttr(theme.mapUrl)}" target="_blank" style="color: ${escapeAttr(linkColor)}; text-decoration: none;">${escapeHtmlForTitle(theme.postalAddress)}</a></p>`
        : `<p style="margin: 0 0 6px 0; color: ${escapeAttr(fText)}; font-size: 11px;">${escapeHtmlForTitle(theme.postalAddress)}</p>`
      : theme.mapUrl && /^https?:\/\//i.test(theme.mapUrl)
      ? `<p style="margin: 0 0 6px 0; font-size: 11px;"><a href="${escapeAttr(theme.mapUrl)}" target="_blank" style="color: ${escapeAttr(linkColor)}; text-decoration: none;">View Map</a></p>`
      : '';

    const showAutoNotice = !isGreetingCard && theme.showAutomatedNotice !== false;
    const autoNoticeHtml = showAutoNotice
      ? `<p style="margin: 0 0 6px 0; color: #94a3b8;">${escapeHtmlForTitle(theme.automatedNoticeText || 'This is an automated operational notice. Authorised recipient access only.')}</p>`
      : '';

    const showOwnerLine = !isGreetingCard && theme.showOwnershipLine !== false;
    const ownerLineText = theme.ownershipLineText || 'All Intellectual Property, Copyrights & Licensing belong exclusively to Kayomarz Pavri.';
    const ownerLineHtml = showOwnerLine
      ? `<div style="border-top: 1px solid ${escapeAttr(fBorder)}; padding-top: 8px; margin-top: 8px; color: ${escapeAttr(fText)}; font-size: 10px;">${escapeHtmlForTitle(ownerLineText)}</div>`
      : '';

    const hasFooterContent = Boolean(
      footerImgHtml || footerTextHtml || socialHtml || copyrightHtml || addressHtml || autoNoticeHtml || ownerLineHtml
    );
    if (hasFooterContent) {
      footerHtml = `
        <div style="background-color: ${escapeAttr(fBg)}; border-top: 1px solid ${escapeAttr(fBorder)}; padding: 20px 28px; text-align: center; font-size: 11px; color: ${escapeAttr(fText)}; line-height: 1.6;">
          ${footerImgHtml}
          ${footerTextHtml}
          ${socialHtml}
          ${copyrightHtml}
          ${addressHtml}
          ${autoNoticeHtml}
          ${ownerLineHtml}
        </div>`;
    }
  }

  const cardStyle = theme.plainMessageStyle
    ? `max-width: ${maxWidth}px; margin: 0 auto; background-color: ${escapeAttr(cardBg)};`
    : `max-width: ${maxWidth}px; margin: 0 auto; background-color: ${escapeAttr(cardBg)}; border: ${typeof theme.cardBorderWidth === 'number' ? theme.cardBorderWidth : 1}px solid ${escapeAttr(theme.cardBorderColor || '#e2e8f0')}; border-radius: ${typeof theme.cardRadius === 'number' ? theme.cardRadius : 12}px; overflow: hidden; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);`;

  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${escapeHtmlForTitle(options.pageTitle)}</title>
    </head>
    <body style="background-color: ${escapeAttr(pageBg)}; margin: 0; padding: 24px 12px; font-family: ${escapeAttr(fontFamily)}; color: ${escapeAttr(textColor)}; width: 100%; box-sizing: border-box;">
      <div style="${cardStyle}">
        ${headerHtml}
        ${titleBarHtml}
        <div style="padding: ${bodyPadding}px;">
          ${badgeHtml}
          ${showBodyTitle ? `<h3 style="margin-top: 0; color: ${escapeAttr(headingColor)}; font-size: 18px; font-weight: 700; margin-bottom: ${options.headerSubtitle ? '4px' : '18px'};">${options.headerTitle}</h3>` : ''}
          ${options.headerSubtitle ? `<p style="color: #64748b; font-size: 13px; margin-top: 0; margin-bottom: 18px; font-weight: 400;">${options.headerSubtitle}</p>` : ''}
          <div style="color: ${escapeAttr(textColor)}; font-size: ${fontSize}px; line-height: 1.65;">
            ${options.bodyContentHtml}
          </div>
        </div>
        ${footerHtml}
      </div>
    </body>
    </html>
  `;
}

/**
 * Async wrapper that loads the category's assigned theme and resolves any theme
 * images (using browser preview URLs when `forPreview` is true, or CID refs for SMTP).
 */
export async function wrapInMasterEmailTemplateForCategory(options: {
  category: EmailCategory;
  pageTitle: string;
  headerTitle?: string;
  headerSubtitle?: string;
  badgeText?: string;
  badgeColor?: string;
  bodyContentHtml: string;
  themeId?: string;
  themeOverrides?: Partial<EmailTheme>;
  hideHeader?: boolean;
  hideFooter?: boolean;
  isGreetingCard?: boolean;
  forPreview?: boolean;
}): Promise<string> {
  const resolved = await resolveThemeAndAttachments({
    category: options.category,
    themeId: options.themeId,
    themeOverrides: options.themeOverrides,
    bodyHtml: options.bodyContentHtml,
    forPreview: options.forPreview,
    isGreetingCard: options.isGreetingCard,
    hideHeader: options.hideHeader,
    hideFooter: options.hideFooter,
  });

  return wrapInMasterEmailTemplate({
    pageTitle: options.pageTitle,
    headerTitle: options.headerTitle,
    headerSubtitle: options.headerSubtitle,
    badgeText: options.badgeText,
    badgeColor: options.badgeColor,
    bodyContentHtml: resolved.bodyHtml || options.bodyContentHtml,
    theme: resolved.theme,
    logoCid: resolved.logoCid,
    bannerCid: resolved.bannerCid,
    footerImageCid: resolved.footerImageCid,
    logoSrc: resolved.logoSrc,
    bannerSrc: resolved.bannerSrc,
    footerImageSrc: resolved.footerImageSrc,
    hideHeader: options.hideHeader,
    hideFooter: options.hideFooter,
    isGreetingCard: options.isGreetingCard,
  });
}

/**
 * Turns a raw Nodemailer/SMTP failure into a plain-English diagnosis. The
 * #1 real-world cause of "I entered the correct company email and password
 * but it still won't send through Outlook" is that Microsoft 365 disables
 * SMTP AUTH (plain username/password sign-in) tenant-wide by default as of
 * 2023 — no password is ever accepted until an admin re-enables it for that
 * specific mailbox. Nodemailer surfaces Microsoft's own rejection text
 * (e.g. "535 5.7.139 ... SmtpClientAuthenticationDisabled") verbatim, which
 * reads like a generic auth error unless it's translated here.
 */
function diagnoseSmtpFailure(err: any, provider: string): string {
  const raw = err?.message || String(err);
  const code = String(err?.code || err?.responseCode || '');
  let diagnosis = '';

  if (/SmtpClientAuthentication is disabled/i.test(raw) || /5\.7\.139/.test(raw)) {
    diagnosis =
      'Microsoft 365 has SMTP AUTH (plain username/password sign-in) turned OFF for this mailbox by default — ' +
      'this is a tenant setting, not a wrong password. An admin must enable it: Microsoft 365 admin center → ' +
      'Users → Active users → select this mailbox → Mail → "Manage email apps" → turn on Authenticated SMTP ' +
      '(or run Set-CASMailbox -Identity <email> -SmtpClientAuthenticationDisabled $false in Exchange Online PowerShell). ' +
      'No amount of re-entering the password will fix this until that switch is flipped.';
  } else if (provider === 'outlook' && /535|Invalid login|Username and Password not accepted/i.test(raw)) {
    diagnosis =
      'Outlook/Microsoft 365 rejected the sign-in. If this account has multi-factor authentication (MFA) enabled, ' +
      'the regular account password will not work over SMTP — an admin needs to either create an app password ' +
      'for this mailbox or enable SMTP AUTH as described above. Also confirm there is no typo in the email or password.';
  } else if (/535|Invalid login|Username and Password not accepted/i.test(raw)) {
    diagnosis = 'The mail server rejected the username/password combination — double-check for typos, and whether an app-specific password is required.';
  } else if (/ETIMEDOUT|ESOCKET|ECONNREFUSED|EHOSTUNREACH/i.test(code + raw)) {
    diagnosis =
      `Could not reach the ${provider === 'outlook' ? 'Outlook/Microsoft 365' : 'mail'} server at all — this is a network-reachability ` +
      'failure, not a credentials problem. The most common cause is a hosting provider blocking outbound SMTP ports ' +
      '(587/465) by default to prevent spam abuse; contact your VPS/hosting support to have it unblocked, or try the ' +
      '"Direct Send" provider instead.';
  } else if (/STARTTLS/i.test(raw)) {
    diagnosis = 'The server requires STARTTLS but the connection did not negotiate it — confirm the port is 587 with "secure" off (STARTTLS), not 465.';
  }

  return diagnosis ? `${diagnosis}\n\nRaw server response: ${raw}` : raw;
}

/**
 * `draftSettings` lets the caller test whatever is currently typed into the
 * Settings form — including a provider switch or new credentials that
 * haven't been saved yet. Without this, "Test Connection" always verified
 * the last-*saved* config, silently ignoring in-progress edits: selecting
 * Outlook and testing it could report success/failure for a stale Gmail
 * config underneath, with no way to tell the two apart from the result.
 * Fields the draft leaves unset (DKIM, replyTo, ...) still fall back to
 * whatever is already persisted.
 */
export async function testEmailConnection(testRecipient: string, draftSettings?: Partial<EmailSettings>): Promise<{ success: boolean; message: string }> {
  try {
    const persisted = await getEmailSettings();
    const effectiveSettings: EmailSettings = draftSettings ? { ...persisted, ...draftSettings } : persisted;
    const { transporter: t, settings, effectiveHost, effectivePort } = await buildTransporter(effectiveSettings);
    await t.verify();

    const from = `${settings.fromName || 'LEADS Next Gen Centre'} <${settings.fromEmail || 'leads@msruas.ac.in'}>`;

    const bodyHtml = wrapInMasterEmailTemplate({
      pageTitle: `[LEADS Test Email] SMTP Client Verification`,
      headerTitle: `SMTP Connection Verified`,
      headerSubtitle: `Diagnostic Health Check Successful`,
      badgeText: `SMTP Operational`,
      badgeColor: `#15803d`,
      bodyContentHtml: `
        <p style="margin-top: 0; color: #0f172a; font-weight: 600;">Your LEADS Dashboard email client and SMTP server settings are operational.</p>
        <div style="background: #ffffff; border: 1px solid #e2e8f0; padding: 14px 18px; border-radius: 10px; margin: 16px 0; font-size: 12px;">
          <p style="margin: 0 0 6px 0; color: #64748b;"><strong>Service Provider:</strong> <span style="color: #0284c7; font-weight: 700;">${settings.provider.toUpperCase()}</span></p>
          <p style="margin: 0 0 6px 0; color: #64748b;"><strong>SMTP Host & Port:</strong> <span style="color: #0f172a; font-family: monospace;">${effectiveHost}:${effectivePort}</span></p>
          <p style="margin: 0; color: #64748b;"><strong>Sender Name:</strong> <span style="color: #0f172a;">${settings.fromName}</span></p>
        </div>
        <p style="color: #64748b; font-size: 11px; margin-bottom: 0;">Diagnostic executed at ${new Date().toLocaleString()}</p>
      `
    });

    const info = await t.sendMail({
      from,
      to: testRecipient,
      subject: `[LEADS Test Email] SMTP Client Verification`,
      text: `Hello,\n\nThis is a test notification verifying that your LEADS Dashboard email client and SMTP server (${settings.provider.toUpperCase()} @ ${effectiveHost}) are properly configured and operational.\n\nSent at: ${new Date().toLocaleString()}`,
      html: bodyHtml,
      xMailer: false,
    });

    if (info.rejected && info.rejected.length > 0) {
      return {
        success: false,
        message: `SMTP server rejected the recipient (${info.rejected.join(', ')}). Server said: ${info.response || 'no response text'}`,
      };
    }

    return {
      success: true,
      message: `SMTP accepted the message for ${testRecipient} (server said: "${info.response || 'OK'}"). This confirms the SMTP handoff worked.`,
    };
  } catch (err: any) {
    console.error('[email-service] SMTP Connection Test Failed:', err);
    const provider = draftSettings?.provider || (await getEmailSettings()).provider;
    return { success: false, message: err ? diagnoseSmtpFailure(err, provider) : 'Failed to establish connection to SMTP server.' };
  }
}

export const BUFFER_DELAY_MS = 10 * 60 * 1000; // 10 minutes quiet buffer

interface BufferedEmailEntry {
  id: string;
  payload: SendEmailPayload;
  queuedAt: string;
  bufferedUntil: string;
  timer: NodeJS.Timeout | null;
  /** Attachments held on disk (restored at send time) — set when this entry was rebuilt from the database. */
  persistedAttachments?: number;
}

// Shared via globalThis: Next.js loads this module once per route chunk, and separate copies
// each had their own "already sending" set — so one email could be dispatched twice.
const globalForEmail = globalThis as unknown as {
  __leadsBufferedEmails?: Map<string, BufferedEmailEntry>;
  __leadsSendingInProgress?: Set<string>;
  __leadsSweeperStarted?: boolean;
  __leadsQueueMigrated?: boolean;
  __leadsSmtpPool?: { key: string; transporter: Transporter; effectiveHost: string; effectivePort: number };
  __leadsSerialState?: { chain: Promise<void>; lastSentAt: number };
};
const bufferedEmails: Map<string, BufferedEmailEntry> = (globalForEmail.__leadsBufferedEmails ??= new Map());
const sendingInProgress: Set<string> = (globalForEmail.__leadsSendingInProgress ??= new Set());
const serialState = (globalForEmail.__leadsSerialState ??= { chain: Promise.resolve(), lastSentAt: 0 });

/**
 * Single serial send queue across route chunks, sweeps, flushes, and retries.
 * Enforces at least `gapMs` between the end of one non-urgent send and the start of the next.
 */
function enqueueSerialSend<T>(gapMs: number, fn: () => Promise<T>): Promise<T> {
  const effectiveGap = Number.isFinite(gapMs) && gapMs >= 0 ? gapMs : DEFAULT_PACING_GAP_MS;
  const run = async (): Promise<T> => {
    if (effectiveGap > 0 && serialState.lastSentAt > 0) {
      const waitMs = serialState.lastSentAt + effectiveGap - Date.now();
      if (waitMs > 0) await sleep(waitMs);
    }
    try {
      return await fn();
    } finally {
      serialState.lastSentAt = Date.now();
    }
  };
  const result = serialState.chain.then(run, run);
  serialState.chain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function ensureSweeperInterval(): void {
  if (globalForEmail.__leadsSweeperStarted || typeof setInterval === 'undefined') return;
  globalForEmail.__leadsSweeperStarted = true;
  const interval = setInterval(() => {
    sweepExpiredBufferedEmails().catch(err => {
      console.error('[email-service] Background sweeper tick error:', err);
    });
  }, 30000);
  if (interval.unref) interval.unref();
}

function escapeHtml(text: string): string {
  return (text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function armQueueTimer(item: EmailLog, remainingMs: number): NodeJS.Timeout | null {
  if (remainingMs > 2_147_483_647) return null; // avoid 32-bit setTimeout overflow
  const timer = setTimeout(() => {
    sendBufferedEmailNow(item.id).catch(err => {
      console.error(`[email-service] Failed to dispatch scheduled buffered email ${item.id}:`, err);
    });
  }, Math.max(0, remainingMs));
  if (timer.unref) timer.unref();
  return timer;
}

/**
 * One-time safe migration: any legacy `status === 'BUFFERED'` rows sitting in `emails`
 * are copied into the dedicated `emailQueue` collection without deleting history.
 */
async function migrateLegacyBufferedEmails(): Promise<void> {
  if (globalForEmail.__leadsQueueMigrated) return;
  globalForEmail.__leadsQueueMigrated = true;
  try {
    const [logs, existingQueue] = await Promise.all([
      readCollection<EmailLog>('emails'),
      readCollection<EmailLog>('emailQueue'),
    ]);
    const queuedIds = new Set((existingQueue || []).map(q => q.id));
    const legacy = (logs || []).filter(item => item.status === 'BUFFERED' && !queuedIds.has(item.id));
    if (legacy.length > 0) {
      await mutateCollection<EmailLog>('emailQueue', (current) => {
        const cur = current || [];
        const curIds = new Set(cur.map(c => c.id));
        const toAdd = legacy.filter(l => !curIds.has(l.id));
        return toAdd.length > 0 ? [...cur, ...toAdd] : cur;
      });
    }
  } catch (err) {
    globalForEmail.__leadsQueueMigrated = false;
    console.error('[email-service] Failed to migrate legacy buffered emails to emailQueue:', err);
  }
}

export async function sweepExpiredBufferedEmails(): Promise<number> {
  ensureSweeperInterval();
  await migrateLegacyBufferedEmails();
  let dispatchedCount = 0;
  try {
    const bufferedList = (await readCollection<EmailLog>('emailQueue')) || [];
    if (bufferedList.length === 0) return 0;

    const now = Date.now();
    for (const item of bufferedList) {
      if (item.status !== 'BUFFERED') continue;
      if (sendingInProgress.has(item.id)) continue;
      const untilMs = item.bufferedUntil ? new Date(item.bufferedUntil).getTime() : 0;
      const remainingMs = Math.max(0, untilMs - now);

      if (remainingMs === 0) {
        dispatchedCount++;
        const entry = bufferedEmails.get(item.id);
        if (entry?.timer) clearTimeout(entry.timer);
        bufferedEmails.delete(item.id);

        sendBufferedEmailNow(item.id).catch(err => {
          console.error(`[email-service] Failed to dispatch matured buffered email ${item.id}:`, err);
        });
      } else if (!bufferedEmails.has(item.id)) {
        const timer = armQueueTimer(item, remainingMs);
        bufferedEmails.set(item.id, {
          id: item.id,
          payload: {
            to: item.to,
            subject: item.subject,
            bodyText: item.bodyText,
            bodyHtml: item.bodyHtml,
            category: item.category,
            batchName: item.batchName,
            gapMs: item.gapMs,
            themeId: item.themeId,
            themeOverrides: item.themeOverrides,
            isGreetingCard: item.isGreetingCard,
            unsubscribeFooter: item.unsubscribeFooter,
          },
          queuedAt: item.sentAt || new Date().toISOString(),
          bufferedUntil: item.bufferedUntil || new Date(now + remainingMs).toISOString(),
          timer,
          persistedAttachments: (item.attachmentKeys?.length || 0) + (item.sharedAttachmentIds?.length || 0),
        });
      }
    }
  } catch (err) {
    console.error('[email-service] Failed to sweep buffered emails from emailQueue:', err);
  }
  return dispatchedCount;
}

export async function restoreBufferedQueue(): Promise<void> {
  await sweepExpiredBufferedEmails();
}

type SmtpFailureKind = 'TEMPORARY' | 'PERMANENT' | 'AMBIGUOUS';

function classifySmtpFailure(err: any): SmtpFailureKind {
  const raw = `${err?.message || ''} ${err?.response || ''}`;
  const code = String(err?.code || '');
  const command = String(err?.command || '').toUpperCase();
  const responseCode = Number(err?.responseCode) || (() => {
    const m = raw.match(/\b([45]\d{2})\b/);
    return m ? Number(m[1]) : 0;
  })();

  // If the connection dropped or timed out during/after DATA, the server may have accepted the mail.
  const isDrop = /ECONNRESET|ETIMEDOUT|ESOCKET|EPIPE|connection closed|unexpected close|socket close|timeout/i.test(code + ' ' + raw);
  if ((command === 'DATA' && isDrop) || /after\s+DATA/i.test(raw)) {
    return 'AMBIGUOUS';
  }

  // Never retry 5xx permanent rejections.
  if (responseCode >= 500 && responseCode < 600) return 'PERMANENT';

  // Retry 4xx temporary rejections (421, 432, 451, and other 4xx).
  if (responseCode >= 400 && responseCode < 500) return 'TEMPORARY';

  // Retry connection/network failures before DATA.
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ESOCKET|EHOSTUNREACH|EPIPE|greeting/i.test(code + ' ' + raw)) {
    return 'TEMPORARY';
  }

  return 'PERMANENT';
}

async function executeSmtpSend(payload: SendEmailPayload): Promise<{
  status: 'SENT' | 'FAILED';
  errorMessage?: string;
  smtpResponse?: string;
  rejectedRecipients?: string[];
  failureKind?: SmtpFailureKind;
}> {
  let finalBodyHtml = payload.bodyHtml || payload.bodyText;
  let finalBodyText = payload.bodyText;
  let status: 'SENT' | 'FAILED' = 'FAILED';
  let errorMessage: string | undefined;
  let smtpResponse: string | undefined;
  let rejectedRecipients: string[] | undefined;
  let failureKind: SmtpFailureKind | undefined;

  try {
    const { transporter: t, settings } = await getPooledTransporter();
    const from = `${settings.fromName || 'LEADS Next Gen Centre'} <${settings.fromEmail || 'leads@msruas.ac.in'}>`;
    const domain = (settings.fromEmail || 'leadsnextgencentre.online').split('@')[1] || 'leadsnextgencentre.online';
    const messageId = `<${Date.now()}.${Math.random().toString(36).substring(2, 9)}@${domain}>`;

    const isBulkCategory = payload.category === 'ANNOUNCEMENT' || payload.category === 'EVENT_ROSTER' || payload.category === 'GUEST_INVITE' || payload.category === 'CERTIFICATE';
    const includeUnsubscribe = payload.unsubscribeFooter === true || (payload.unsubscribeFooter !== false && isBulkCategory);
    const unsubscribeAddress = settings.replyTo || settings.fromEmail;
    const headers: Record<string, string> = {
      'Auto-Submitted': 'auto-generated',
      'X-Auto-Response-Suppress': 'OOF, AutoReply, Async, All',
      'Message-ID': messageId,
      'X-Entity-Ref-ID': messageId,
      'X-Priority': '3',
      'Importance': 'normal',
    };
    if (includeUnsubscribe && unsubscribeAddress) {
      headers['List-Unsubscribe'] = `<mailto:${unsubscribeAddress}?subject=Unsubscribe>`;
      headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }

    if (includeUnsubscribe && unsubscribeAddress) {
      const unsubscribeMailto = `mailto:${unsubscribeAddress}?subject=Unsubscribe`;
      const unsubscribeHtml = `<div style="text-align:center;padding:12px 20px 4px;font-size:10px;color:#94a3b8;">Don't want these emails? <a href="${unsubscribeMailto}" style="color:#0284c7;">Unsubscribe</a>.</div>`;
      finalBodyHtml = finalBodyHtml.includes('</body>')
        ? finalBodyHtml.replace('</body>', `${unsubscribeHtml}</body>`)
        : `${finalBodyHtml}${unsubscribeHtml}`;
      finalBodyText = `${finalBodyText}\n\n---\nDon't want these emails? Unsubscribe: ${unsubscribeMailto}`;
    }

    const info = await t.sendMail({
      from,
      to: payload.to,
      subject: payload.subject,
      text: finalBodyText,
      html: finalBodyHtml,
      replyTo: settings.replyTo || settings.fromEmail,
      xMailer: false,
      headers,
      attachments: payload.attachments,
    });

    smtpResponse = info.response;
    if (info.rejected && info.rejected.length > 0) {
      const rejectedList = info.rejected.map(String);
      rejectedRecipients = rejectedList;
      if (!info.accepted || info.accepted.length === 0) {
        status = 'FAILED';
        failureKind = 'PERMANENT';
        errorMessage = `SMTP server rejected all recipients: ${rejectedList.join(', ')}`;
      } else {
        status = 'SENT';
      }
    } else {
      status = 'SENT';
    }
  } catch (err) {
    failureKind = classifySmtpFailure(err);
    const provider = (await getEmailSettings()).provider;
    const diagnosed = diagnoseSmtpFailure(err, provider);
    errorMessage = failureKind === 'AMBIGUOUS'
      ? `Check before resending — connection dropped after DATA and the server may have accepted this mail. ${diagnosed}`
      : diagnosed;
    // Reset pooled socket after transport/connection failure so next attempt gets a fresh connection.
    if (failureKind === 'TEMPORARY' || failureKind === 'AMBIGUOUS') {
      invalidatePooledTransporter();
    }
    console.error(`[email-service] Failed to send to ${payload.to} (${failureKind}):`, errorMessage);
  }

  return { status, errorMessage, smtpResponse, rejectedRecipients, failureKind };
}

/** Adds the blurred background (this send's choice, else the Email Settings default) to a finished e-mail. */
async function withBackground(html: string, payload: SendEmailPayload): Promise<string> {
  try {
    const choice = payload.background;
    if (choice === 'none') return html;
    const url = await resolveEmailBackgroundUrl(choice && choice !== 'default' ? undefined : await getEmailSettings(), choice);
    return url ? applyEmailBackground(html, url) : html;
  } catch (err) {
    console.error('[email-service] Could not apply the e-mail background; sending without it:', err);
    return html;
  }
}

/**
 * Builds the finished HTML of an e-mail AND collects any inline CID attachments
 * required by the resolved theme (logo, banner, footer image) or inline body images.
 */
async function buildEmailHtmlWithAttachments(
  payload: SendEmailPayload,
  options?: { forPreview?: boolean }
): Promise<{ html: string; attachments: EmailAttachment[] }> {
  const forPreview = options?.forPreview === true;
  let badgeTextToUse: string | undefined = payload.badgeText;
  if (!badgeTextToUse) {
    if (payload.category === 'ANNOUNCEMENT') badgeTextToUse = 'Official Announcement';
    else if (payload.category === 'TASK_ASSIGNMENT') badgeTextToUse = 'Task Assignment';
    else if (payload.category === 'TASK_DEADLINE_REMINDER') badgeTextToUse = 'Deadline Reminder';
    else if (payload.category === 'EVENT_ROSTER') badgeTextToUse = 'Event Roster';
    else if (payload.category === 'ACCOUNT_ACTIVATION') badgeTextToUse = 'Account Notice';
    else if (payload.category === 'BIRTHDAY') badgeTextToUse = 'Greetings';
    else if (payload.category === 'EVENT_PASS' || payload.category === 'EVENT_INVITATION') badgeTextToUse = 'Official Event Pass';
    else if (payload.category === 'GROUP_POLICY_GRANT') badgeTextToUse = 'Special Access Granted';
    else if (payload.category === 'CERTIFICATE') badgeTextToUse = 'Certificate of Participation';
    else badgeTextToUse = undefined;
  }

  const rawBodyInput = payload.bodyIsHtml
    ? (payload.bodyHtml ?? payload.bodyText ?? '')
    : (payload.bodyHtml || `<div style="white-space: pre-wrap;">${payload.bodyText}</div>`);

  const resolved = await resolveThemeAndAttachments({
    category: payload.category,
    themeId: payload.themeId,
    themeOverrides: payload.themeOverrides,
    extraAttachments: payload.attachments,
    bodyHtml: rawBodyInput,
    forPreview,
    isGreetingCard: payload.isGreetingCard,
    hideHeader: payload.hideHeader,
    hideFooter: payload.hideFooter,
  });

  if (payload.bodyIsHtml && /^\s*(?:<!doctype\s+html|<html\b)/i.test(rawBodyInput)) {
    const html = await withBackground(resolved.bodyHtml || rawBodyInput, payload);
    return { html, attachments: resolved.attachments };
  }

  if (!payload.bodyIsHtml && payload.bodyHtml && /^\s*(?:<!doctype\s+html|<html\b)/i.test(payload.bodyHtml)) {
    const html = await withBackground(resolved.bodyHtml || payload.bodyHtml, payload);
    return { html, attachments: resolved.attachments };
  }

  const bodyContentHtml = payload.bodyIsHtml
    ? sanitizeEditorHtml(resolved.bodyHtml || rawBodyInput)
    : `<div style="white-space: pre-wrap;">${payload.bodyText}</div>`;

  const wrappedHtml = wrapInMasterEmailTemplate({
    pageTitle: payload.subject,
    headerTitle: payload.subject,
    badgeText: badgeTextToUse,
    badgeColor: payload.badgeColor,
    bodyContentHtml,
    theme: resolved.theme,
    logoCid: resolved.logoCid,
    bannerCid: resolved.bannerCid,
    footerImageCid: resolved.footerImageCid,
    logoSrc: resolved.logoSrc,
    bannerSrc: resolved.bannerSrc,
    footerImageSrc: resolved.footerImageSrc,
    hideHeader: payload.hideHeader,
    hideFooter: payload.hideFooter,
    isGreetingCard: payload.isGreetingCard,
  });

  const html = await withBackground(wrappedHtml, payload);
  return { html, attachments: resolved.attachments };
}

/**
 * The finished HTML of an e-mail exactly as it will be sent: the caller's own HTML, or the themed LEADS template around the
 * text, with the blurred background (this send's choice, else the Email Settings default). Also used for the send-dialog preview.
 */
export async function buildEmailHtml(
  payload: SendEmailPayload,
  options?: { forPreview?: boolean }
): Promise<string> {
  const { html } = await buildEmailHtmlWithAttachments(payload, options);
  return html;
}

async function sendImmediateEmail(payload: SendEmailPayload): Promise<EmailLog> {
  const { html: bodyHtml, attachments } = await buildEmailHtmlWithAttachments(payload);
  const result = await executeSmtpSend({
    ...payload,
    bodyHtml,
    attachments: attachments.length > 0 ? attachments : undefined,
  });

  const newEmail: EmailLog = {
    id: `email-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    to: payload.to,
    subject: payload.subject,
    bodyText: payload.bodyText,
    // Drop bodyHtml once SENT to keep the history collection lean; keep it on FAILED for retry.
    bodyHtml: result.status === 'SENT' ? '' : bodyHtml,
    category: payload.category,
    status: result.status,
    sentAt: new Date().toISOString(),
    attemptCount: 1,
    ...(result.failureKind === 'AMBIGUOUS' ? { needsManualCheck: true } : {}),
    ...(payload.batchName ? { batchName: payload.batchName } : {}),
    ...(payload.themeId ? { themeId: payload.themeId } : {}),
    ...(payload.themeOverrides ? { themeOverrides: payload.themeOverrides } : {}),
    ...(payload.isGreetingCard !== undefined ? { isGreetingCard: payload.isGreetingCard } : {}),
    errorMessage: result.errorMessage,
    smtpResponse: result.smtpResponse,
    rejectedRecipients: result.rejectedRecipients,
    attachmentsMeta: attachments.map(a => ({ filename: a.filename, contentType: a.contentType, ...(a.cid ? { cid: a.cid } : {}) })),
  };

  try {
    await mutateCollection<EmailLog>('emails', (current) => [newEmail, ...(current || [])]);
  } catch (err) {
    console.error('[email-service] Failed to persist email to database:', err);
  }

  return newEmail;
}

// ── Buffered-email attachments ─────────────────────────────────────────────────
// A buffered email can be sent by a different server process/module instance than the one that queued it (scheduled
// certificate sends, a restart, the 30s sweeper...). Attachments only lived in memory, so such sends went out without
// the PDF. They are therefore written to disk, under an unguessable folder, until the email is sent or cancelled.

const ATTACHMENT_CATEGORY = 'email-attachments';

async function persistAttachments(filesIn: EmailAttachment[] | undefined): Promise<{ keys: string[]; folder: string } | null> {
  const files = (filesIn || []).filter((a) => a.content);
  if (files.length === 0) return null;
  const folder = crypto.randomBytes(16).toString('hex');
  try {
    const keys: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const buf = Buffer.isBuffer(files[i].content) ? files[i].content : Buffer.from(String(files[i].content));
      const saved = await saveBase64File(ATTACHMENT_CATEGORY, folder, i, files[i].filename, `data:application/octet-stream;base64,${buf.toString('base64')}`);
      keys.push(saved.storageKey);
    }
    return { keys, folder };
  } catch (err) {
    console.error('[email-service] Failed to persist email attachments:', err);
    return null;
  }
}

async function persistSharedAttachments(filesIn: EmailAttachment[] | undefined): Promise<SharedEmailAttachmentRecord[]> {
  const files = (filesIn || []).filter((a) => a.content);
  if (files.length === 0) return [];
  const folder = `shared-${crypto.randomBytes(16).toString('hex')}`;
  const records: SharedEmailAttachmentRecord[] = [];
  const nowIso = new Date().toISOString();
  try {
    for (let i = 0; i < files.length; i++) {
      const buf = Buffer.isBuffer(files[i].content) ? files[i].content : Buffer.from(String(files[i].content));
      const saved = await saveBase64File(ATTACHMENT_CATEGORY, folder, i, files[i].filename, `data:application/octet-stream;base64,${buf.toString('base64')}`);
      records.push({
        id: `att-${Date.now()}-${i}-${crypto.randomBytes(4).toString('hex')}`,
        storageKey: saved.storageKey,
        folder,
        filename: files[i].filename,
        contentType: files[i].contentType,
        ...(files[i].cid ? { cid: files[i].cid } : {}),
        size: buf.length,
        createdAt: nowIso,
      });
    }
    await mutateCollection<SharedEmailAttachmentRecord>('emailAttachments', (cur) => [...(cur || []), ...records]);
    return records;
  } catch (err) {
    console.error('[email-service] Failed to persist shared batch attachments:', err);
    await deleteStoredFilesForRecord(ATTACHMENT_CATEGORY, folder).catch(() => {});
    return [];
  }
}

async function loadPersistedAttachments(log: EmailLog): Promise<SendEmailPayload['attachments']> {
  const out: NonNullable<SendEmailPayload['attachments']> = [];
  if (log.sharedAttachmentIds?.length) {
    const sharedAll = (await readCollection<SharedEmailAttachmentRecord>('emailAttachments')) || [];
    const byId = new Map(sharedAll.map((r) => [r.id, r]));
    for (const sid of log.sharedAttachmentIds) {
      const rec = byId.get(sid);
      if (!rec) {
        console.error(`[email-service] Shared attachment record ${sid} missing for email ${log.id}`);
        continue;
      }
      try {
        out.push({
          filename: rec.filename,
          contentType: rec.contentType,
          ...(rec.cid ? { cid: rec.cid } : {}),
          content: await readStoredFile(rec.storageKey),
        });
      } catch (err) {
        console.error(`[email-service] Shared attachment ${rec.storageKey} could not be read for email ${log.id}:`, err);
      }
    }
  }
  if (log.attachmentKeys?.length) {
    for (let i = 0; i < log.attachmentKeys.length; i++) {
      try {
        out.push({
          filename: log.attachmentsMeta?.[i]?.filename || `attachment-${i + 1}`,
          contentType: log.attachmentsMeta?.[i]?.contentType,
          cid: log.attachmentsMeta?.[i]?.cid,
          content: await readStoredFile(log.attachmentKeys[i]),
        });
      } catch (err) {
        console.error(`[email-service] Attachment ${log.attachmentKeys[i]} could not be read for email ${log.id}:`, err);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Deletes per-recipient attachment folders and any shared attachment records that are
 * no longer referenced by ANY pending (`emailQueue`) or failed (`emails` with status FAILED) mail.
 */
async function cleanupUnreferencedAttachments(logsToCheck: EmailLog[]): Promise<void> {
  if (logsToCheck.length === 0) return;
  const candidateSharedIds = new Set<string>();
  const foldersToDelete = new Set<string>();
  for (const log of logsToCheck) {
    if (log.attachmentFolder) foldersToDelete.add(log.attachmentFolder);
    for (const sid of log.sharedAttachmentIds || []) candidateSharedIds.add(sid);
  }

  for (const folder of foldersToDelete) {
    await deleteStoredFilesForRecord(ATTACHMENT_CATEGORY, folder).catch(() => {});
  }

  if (candidateSharedIds.size === 0) return;
  const [queue, logs] = await Promise.all([
    readCollection<EmailLog>('emailQueue'),
    readCollection<EmailLog>('emails'),
  ]);
  const stillReferenced = new Set<string>();
  for (const q of queue || []) {
    if (q.status === 'BUFFERED') {
      for (const sid of q.sharedAttachmentIds || []) stillReferenced.add(sid);
    }
  }
  for (const l of logs || []) {
    if (l.status === 'FAILED' || l.status === 'BUFFERED') {
      for (const sid of l.sharedAttachmentIds || []) stillReferenced.add(sid);
    }
  }
  const removableIds = Array.from(candidateSharedIds).filter((id) => !stillReferenced.has(id));
  if (removableIds.length === 0) return;

  const removedFolders = new Set<string>();
  await mutateCollection<SharedEmailAttachmentRecord>('emailAttachments', (cur) => {
    const list = cur || [];
    const removeSet = new Set(removableIds);
    return list.filter((rec) => {
      if (removeSet.has(rec.id)) {
        if (rec.folder) removedFolders.add(rec.folder);
        return false;
      }
      return true;
    });
  });

  // Delete a shared folder only if no remaining record in emailAttachments points to it.
  if (removedFolders.size > 0) {
    const remaining = (await readCollection<SharedEmailAttachmentRecord>('emailAttachments')) || [];
    const activeFolders = new Set(remaining.map((r) => r.folder));
    for (const folder of removedFolders) {
      if (!activeFolders.has(folder)) {
        await deleteStoredFilesForRecord(ATTACHMENT_CATEGORY, folder).catch(() => {});
      }
    }
  }
}

async function discardPersistedAttachments(log: EmailLog): Promise<void> {
  await cleanupUnreferencedAttachments([log]);
}

export async function sendBufferedEmailNow(id: string, options?: { gapMs?: number }): Promise<EmailLog | null> {
  if (sendingInProgress.has(id)) return null;
  sendingInProgress.add(id);

  const entry = bufferedEmails.get(id);
  if (entry?.timer) clearTimeout(entry.timer);
  bufferedEmails.delete(id);

  try {
    const settings = await getEmailSettings();
    const configuredGap = Number(settings.pacingMs ?? DEFAULT_PACING_GAP_MS);
    const effectiveGap = Math.max(
      DEFAULT_PACING_GAP_MS,
      options?.gapMs ?? entry?.payload?.gapMs ?? (Number.isFinite(configuredGap) ? configuredGap : DEFAULT_PACING_GAP_MS)
    );

    return await enqueueSerialSend(effectiveGap, async () => {
      const queueRows = (await readCollection<EmailLog>('emailQueue')) || [];
      let target = queueRows.find(l => l.id === id);
      if (!target) {
        const currentLogs = (await readCollection<EmailLog>('emails')) || [];
        target = currentLogs.find(l => l.id === id);
      }
      if (!target || target.status === 'CANCELLED' || target.status === 'SENT') {
        return null;
      }

      const payloadToSend: SendEmailPayload = entry?.payload || {
        to: target.to,
        subject: target.subject,
        bodyText: target.bodyText,
        bodyHtml: target.bodyHtml,
        category: target.category,
        batchName: target.batchName,
        gapMs: target.gapMs,
        themeId: target.themeId,
        themeOverrides: target.themeOverrides,
        isGreetingCard: target.isGreetingCard,
        unsubscribeFooter: target.unsubscribeFooter,
      };

      const expectedAttachmentCount = (target.attachmentKeys?.length || 0) + (target.sharedAttachmentIds?.length || 0);
      if (!payloadToSend.attachments?.length && expectedAttachmentCount > 0) {
        payloadToSend.attachments = await loadPersistedAttachments(target);
        if ((payloadToSend.attachments?.length || 0) < expectedAttachmentCount) {
          const attemptCount = (target.attemptCount || 0) + 1;
          const failed: EmailLog = {
            ...target,
            status: 'FAILED',
            sentAt: new Date().toISOString(),
            attemptCount,
            errorMessage: 'One or more attachments could not be read, so the email was not sent without them.',
          };
          await mutateCollection<EmailLog>('emailQueue', (cur) => (cur || []).filter(item => item.id !== id));
          await mutateCollection<EmailLog>('emails', (cur) => (cur || []).map(item => (item.id === id ? failed : item)));
          return failed;
        }
      }

      const sendResult = await executeSmtpSend(payloadToSend);
      const attemptCount = (target.attemptCount || 0) + 1;
      const nowIso = new Date().toISOString();

      if (sendResult.status === 'SENT') {
        // Drop bodyHtml once SENT to keep the history collection small.
        const updatedLog: EmailLog = {
          ...target,
          status: 'SENT',
          bodyHtml: '',
          sentAt: nowIso,
          attemptCount,
          nextRetryAt: undefined,
          needsManualCheck: false,
          smtpResponse: sendResult.smtpResponse,
          errorMessage: sendResult.errorMessage,
          rejectedRecipients: sendResult.rejectedRecipients,
        };
        await mutateCollection<EmailLog>('emailQueue', (cur) => (cur || []).filter(item => item.id !== id));
        await mutateCollection<EmailLog>('emails', (cur) => (cur || []).map(item => (item.id === id ? updatedLog : item)));
        await cleanupUnreferencedAttachments([target]);
        return updatedLog;
      }

      // Temporary failure with retries remaining -> re-queue in emailQueue with 1m / 5m / 15m backoff
      if (sendResult.failureKind === 'TEMPORARY' && attemptCount <= RETRY_DELAYS_MS.length) {
        const delayMs = RETRY_DELAYS_MS[attemptCount - 1];
        const nextRetryAt = new Date(Date.now() + delayMs).toISOString();
        const requeued: EmailLog = {
          ...target,
          status: 'BUFFERED',
          bufferedUntil: nextRetryAt,
          nextRetryAt,
          attemptCount,
          smtpResponse: sendResult.smtpResponse,
          errorMessage: sendResult.errorMessage,
          rejectedRecipients: sendResult.rejectedRecipients,
        };
        await mutateCollection<EmailLog>('emailQueue', (cur) => {
          const list = cur || [];
          return list.some(item => item.id === id)
            ? list.map(item => (item.id === id ? requeued : item))
            : [...list, requeued];
        });
        await mutateCollection<EmailLog>('emails', (cur) => (cur || []).map(item => (item.id === id ? requeued : item)));
        const timer = armQueueTimer(requeued, delayMs);
        bufferedEmails.set(id, {
          id,
          payload: payloadToSend,
          queuedAt: requeued.sentAt,
          bufferedUntil: nextRetryAt,
          timer,
          persistedAttachments: expectedAttachmentCount,
        });
        return requeued;
      }

      // Permanent failure, ambiguous post-DATA drop, or retries exhausted -> mark FAILED, keep bodyHtml & attachments
      const failedLog: EmailLog = {
        ...target,
        status: 'FAILED',
        sentAt: nowIso,
        attemptCount,
        nextRetryAt: undefined,
        needsManualCheck: sendResult.failureKind === 'AMBIGUOUS',
        smtpResponse: sendResult.smtpResponse,
        errorMessage: sendResult.errorMessage,
        rejectedRecipients: sendResult.rejectedRecipients,
      };
      await mutateCollection<EmailLog>('emailQueue', (cur) => (cur || []).filter(item => item.id !== id));
      await mutateCollection<EmailLog>('emails', (cur) => (cur || []).map(item => (item.id === id ? failedLog : item)));
      return failedLog;
    });
  } finally {
    sendingInProgress.delete(id);
  }
}

export const flushBufferedEmail = sendBufferedEmailNow;

export async function cancelBufferedEmail(id: string): Promise<boolean> {
  if (sendingInProgress.has(id)) return false;
  const entry = bufferedEmails.get(id);
  if (entry?.timer) clearTimeout(entry.timer);
  bufferedEmails.delete(id);

  let cancelled: EmailLog | undefined;
  await mutateCollection<EmailLog>('emailQueue', (cur) => {
    const list = cur || [];
    const hit = list.find(item => item.id === id);
    if (hit) cancelled = hit;
    return list.filter(item => item.id !== id);
  });

  let found = Boolean(cancelled);
  await mutateCollection<EmailLog>('emails', (current) =>
    (current || []).map(item => {
      if (item.id === id && item.status !== 'SENT' && item.status !== 'CANCELLED') {
        found = true;
        if (!cancelled) cancelled = item;
        return {
          ...item,
          status: 'CANCELLED' as const,
          nextRetryAt: undefined,
          errorMessage: 'Deleted from queue before dispatch',
        };
      }
      return item;
    })
  );

  if (cancelled) await cleanupUnreferencedAttachments([cancelled]);
  return found;
}

/** `only` / `except` narrow a bulk action to (or away from) one category, e.g. certificates have their own Mailroom tab. */
export interface BufferedScope { only?: EmailCategory; except?: EmailCategory }
function matchesScope(item: { category: EmailCategory }, scope?: BufferedScope): boolean {
  return (!scope?.only || item.category === scope.only) && (!scope?.except || item.category !== scope.except);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getPacingMs(): Promise<number> {
  const settings = await getEmailSettings();
  const raw = Number(settings.pacingMs ?? DEFAULT_PACING_GAP_MS);
  if (!Number.isFinite(raw) || raw < DEFAULT_PACING_GAP_MS) return DEFAULT_PACING_GAP_MS;
  return Math.min(60000, Math.round(raw));
}

export async function flushAllBufferedEmails(scope?: BufferedScope): Promise<number> {
  await migrateLegacyBufferedEmails();
  const queueRows = ((await readCollection<EmailLog>('emailQueue')) || []).filter(
    (item) => item.status === 'BUFFERED' && matchesScope(item, scope) && !sendingInProgress.has(item.id)
  );
  const gapMs = await getPacingMs();
  // Fire in background via serial send queue respecting the gap.
  void (async () => {
    for (const item of queueRows) {
      await sendBufferedEmailNow(item.id, { gapMs: item.gapMs ?? gapMs }).catch((err) => {
        console.error(`[email-service] Flush failed for buffered email ${item.id}:`, err);
      });
    }
  })();
  return queueRows.length;
}

export async function flushBatchBufferedEmails(batchName: string): Promise<{ count: number; started: boolean }> {
  await migrateLegacyBufferedEmails();
  const targetRows = ((await readCollection<EmailLog>('emailQueue')) || []).filter(
    (item) => item.status === 'BUFFERED' && item.batchName === batchName && !sendingInProgress.has(item.id)
  );
  if (targetRows.length === 0) return { count: 0, started: false };
  const defaultGap = await getPacingMs();
  // Run in the background through the single serial send queue so the HTTP request returns immediately.
  void (async () => {
    for (const item of targetRows) {
      await sendBufferedEmailNow(item.id, { gapMs: item.gapMs ?? defaultGap }).catch((err) => {
        console.error(`[email-service] Batch flush failed for ${item.id}:`, err);
      });
    }
  })();
  return { count: targetRows.length, started: true };
}

/**
 * Cancels every queued email in `batchName` in ONE DB write to `emailQueue` and ONE DB write to `emails`.
 * Does NOT run the sweep! Leaves any in-flight mail untouched. Cleans up unreferenced attachments afterwards.
 */
export async function cancelBatchBufferedEmails(batchName: string): Promise<number> {
  const queueRows = (await readCollection<EmailLog>('emailQueue')) || [];
  const toCancel = queueRows.filter((item) => item.batchName === batchName && !sendingInProgress.has(item.id));
  if (toCancel.length === 0) return 0;

  const cancelIds = new Set(toCancel.map((i) => i.id));
  for (const id of cancelIds) {
    const entry = bufferedEmails.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    bufferedEmails.delete(id);
  }

  await mutateCollection<EmailLog>('emailQueue', (cur) => (cur || []).filter((item) => !cancelIds.has(item.id)));
  await mutateCollection<EmailLog>('emails', (cur) =>
    (cur || []).map((item) =>
      cancelIds.has(item.id) && item.status !== 'SENT'
        ? {
            ...item,
            status: 'CANCELLED' as const,
            nextRetryAt: undefined,
            errorMessage: 'Deleted from queue before dispatch',
          }
        : item
    )
  );

  await cleanupUnreferencedAttachments(toCancel);
  return toCancel.length;
}

export async function retryFailedEmail(id: string): Promise<EmailLog | null> {
  const logs = await readCollection<EmailLog>('emails');
  const target = (logs || []).find((l) => l.id === id);
  if (!target || target.status !== 'FAILED') return null;

  const gapMs = await getPacingMs();
  return await enqueueSerialSend(gapMs, async () => {
    const attachments = (target.attachmentKeys?.length || target.sharedAttachmentIds?.length)
      ? await loadPersistedAttachments(target)
      : undefined;
    const result = await executeSmtpSend({
      to: target.to,
      subject: target.subject,
      bodyText: target.bodyText,
      bodyHtml: target.bodyHtml,
      category: target.category,
      batchName: target.batchName,
      themeId: target.themeId,
      themeOverrides: target.themeOverrides,
      isGreetingCard: target.isGreetingCard,
      unsubscribeFooter: target.unsubscribeFooter,
      attachments,
    });

    const attemptCount = (target.attemptCount || 0) + 1;
    const updated: EmailLog = {
      ...target,
      status: result.status,
      bodyHtml: result.status === 'SENT' ? '' : target.bodyHtml,
      sentAt: new Date().toISOString(),
      attemptCount,
      nextRetryAt: undefined,
      needsManualCheck: result.failureKind === 'AMBIGUOUS',
      smtpResponse: result.smtpResponse,
      errorMessage: result.errorMessage,
      rejectedRecipients: result.rejectedRecipients,
    };

    await mutateCollection<EmailLog>('emails', (current) =>
      (current || []).map((item) => (item.id === id ? updated : item))
    );
    if (result.status === 'SENT') await cleanupUnreferencedAttachments([target]);
    return updated;
  });
}

export async function retryAllFailedEmails(): Promise<{ attempted: number; sent: number; failed: number }> {
  const logs = await readCollection<EmailLog>('emails');
  const failedIds = (logs || []).filter((l) => l.status === 'FAILED' && !l.needsManualCheck).map((l) => l.id);
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < failedIds.length; i++) {
    const res = await retryFailedEmail(failedIds[i]).catch(() => null);
    if (res?.status === 'SENT') sent++;
    else failed++;
  }
  return { attempted: failedIds.length, sent, failed };
}

export async function deleteEmailLog(id: string): Promise<boolean> {
  return (await deleteEmailLogsBatch([id])) > 0;
}

/** Delete multiple email log entries in ONE DB write to `emails` and ONE write to `emailQueue`. */
export async function deleteEmailLogsBatch(ids: string[]): Promise<number> {
  const uniqueIds = Array.from(new Set(ids.map((s) => s.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return 0;
  const idSet = new Set(uniqueIds);

  const removed: EmailLog[] = [];
  await mutateCollection<EmailLog>('emails', (current) => {
    const list = current || [];
    const kept: EmailLog[] = [];
    for (const item of list) {
      if (idSet.has(item.id)) removed.push(item);
      else kept.push(item);
    }
    return kept;
  });
  await mutateCollection<EmailLog>('emailQueue', (cur) => (cur || []).filter((item) => !idSet.has(item.id)));

  for (const id of idSet) {
    const entry = bufferedEmails.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    bufferedEmails.delete(id);
  }
  if (removed.length > 0) await cleanupUnreferencedAttachments(removed);
  return removed.length;
}

export async function clearEmailLogs(includeBuffered = false): Promise<number> {
  const toDiscard: EmailLog[] = [];
  let removedCount = 0;
  await mutateCollection<EmailLog>('emails', (current) => {
    const list = current || [];
    const kept: EmailLog[] = [];
    for (const item of list) {
      if (includeBuffered || item.status !== 'BUFFERED') {
        removedCount++;
        toDiscard.push(item);
      } else {
        kept.push(item);
      }
    }
    return kept;
  });
  if (includeBuffered) {
    await mutateCollection<EmailLog>('emailQueue', () => []);
    for (const item of toDiscard) {
      const entry = bufferedEmails.get(item.id);
      if (entry?.timer) clearTimeout(entry.timer);
      bufferedEmails.delete(item.id);
    }
  }
  await cleanupUnreferencedAttachments(toDiscard);
  return removedCount;
}

/**
 * Cancels all queued emails (optionally scoped) in ONE write to `emailQueue` and ONE write to `emails`.
 * Does NOT run the sweep! Leaves any in-flight mail untouched. Cleans up unreferenced attachments afterwards.
 */
export async function cancelAllBufferedEmails(scope?: BufferedScope): Promise<number> {
  const queueRows = (await readCollection<EmailLog>('emailQueue')) || [];
  const toCancel = queueRows.filter(
    (item) => matchesScope(item, scope) && !sendingInProgress.has(item.id)
  );
  if (toCancel.length === 0) return 0;

  const cancelIds = new Set(toCancel.map((i) => i.id));
  for (const id of cancelIds) {
    const entry = bufferedEmails.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    bufferedEmails.delete(id);
  }

  await mutateCollection<EmailLog>('emailQueue', (cur) => (cur || []).filter((item) => !cancelIds.has(item.id)));
  await mutateCollection<EmailLog>('emails', (cur) =>
    (cur || []).map((item) =>
      cancelIds.has(item.id) && item.status !== 'SENT'
        ? {
            ...item,
            status: 'CANCELLED' as const,
            nextRetryAt: undefined,
            errorMessage: 'Deleted from queue before dispatch',
          }
        : item
    )
  );

  await cleanupUnreferencedAttachments(toCancel);
  return toCancel.length;
}

export async function getBufferedEmails(): Promise<Array<{
  id: string;
  to: string;
  subject: string;
  category: EmailCategory;
  batchName?: string;
  queuedAt: string;
  bufferedUntil: string;
  remainingMs: number;
  remainingSeconds: number;
  hasAttachments: boolean;
  attachmentCount: number;
  attemptCount?: number;
  nextRetryAt?: string;
  errorMessage?: string;
}>> {
  await migrateLegacyBufferedEmails();
  ensureSweeperInterval();
  const queueRows = ((await readCollection<EmailLog>('emailQueue')) || []).filter((e) => e.status === 'BUFFERED');
  const now = Date.now();
  return queueRows
    .map((entry) => {
      const bufferedUntil = entry.bufferedUntil || new Date(now).toISOString();
      const untilMs = new Date(bufferedUntil).getTime();
      const remainingMs = Math.max(0, untilMs - now);
      const attachmentCount = (entry.attachmentKeys?.length || 0) + (entry.sharedAttachmentIds?.length || 0);
      return {
        id: entry.id,
        to: entry.to,
        subject: entry.subject,
        category: entry.category,
        ...(entry.batchName ? { batchName: entry.batchName } : {}),
        queuedAt: entry.sentAt || new Date(now).toISOString(),
        bufferedUntil,
        remainingMs,
        remainingSeconds: Math.ceil(remainingMs / 1000),
        hasAttachments: attachmentCount > 0,
        attachmentCount,
        ...(entry.attemptCount ? { attemptCount: entry.attemptCount } : {}),
        ...(entry.nextRetryAt ? { nextRetryAt: entry.nextRetryAt } : {}),
        ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
      };
    })
    .sort((a, b) => a.bufferedUntil.localeCompare(b.bufferedUntil));
}

/**
 * Universal Outgoing Email Dispatcher
 *
 * ALL outgoing emails across the LEADS ERP enter the quiet buffer (configured
 * via EmailSettings.sendDelayMinutes, defaulting to 10 minutes; 0 sends immediately).
 *
 * Explicit urgent bypasses (payload.immediate = true or 5-min AUTH_OTP security codes)
 * bypass the quiet buffer.
 */
export async function dispatchEmail(payload: SendEmailPayload): Promise<EmailLog> {
  await restoreBufferedQueue();

  const parsedSendAt = payload.sendAt ? Date.parse(payload.sendAt) : NaN;
  const hasValidSendAt = Number.isFinite(parsedSendAt);
  const settings = await getEmailSettings();
  const rawDelayMin = Number(settings.sendDelayMinutes ?? 10);
  const delayMinutes = Number.isFinite(rawDelayMin) ? Math.min(1440, Math.max(0, Math.round(rawDelayMin))) : 10;

  // Send immediately if explicit immediate flag, AUTH_OTP, sendAt is due, or sendDelayMinutes === 0 (without future sendAt)
  if (
    payload.immediate ||
    payload.category === 'AUTH_OTP' ||
    (hasValidSendAt && parsedSendAt <= Date.now()) ||
    (!hasValidSendAt && delayMinutes === 0)
  ) {
    return sendImmediateEmail(payload);
  }

  // Otherwise, route through the quiet buffer (sendDelayMinutes, or until scheduled sendAt)
  const id = `email-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const queuedAt = new Date().toISOString();
  const delayMs = hasValidSendAt ? parsedSendAt - Date.now() : delayMinutes * 60 * 1000;
  const bufferedUntil = new Date(Date.now() + delayMs).toISOString();

  const { html: finalBodyHtml, attachments: resolvedAttachments } = await buildEmailHtmlWithAttachments(payload);
  const finalBodyText = payload.bodyText;
  const payloadWithAttachments: SendEmailPayload = {
    ...payload,
    bodyHtml: finalBodyHtml,
    bodyText: finalBodyText,
    attachments: resolvedAttachments.length > 0 ? resolvedAttachments : undefined,
  };

  const newEmail: EmailLog = {
    id,
    to: payload.to,
    subject: payload.subject,
    bodyText: finalBodyText,
    bodyHtml: finalBodyHtml,
    category: payload.category,
    status: 'BUFFERED',
    sentAt: queuedAt,
    bufferedUntil,
    ...(payload.batchName ? { batchName: payload.batchName } : {}),
    ...(payload.themeId ? { themeId: payload.themeId } : {}),
    ...(payload.themeOverrides ? { themeOverrides: payload.themeOverrides } : {}),
    ...(payload.isGreetingCard !== undefined ? { isGreetingCard: payload.isGreetingCard } : {}),
    ...(payload.unsubscribeFooter !== undefined ? { unsubscribeFooter: payload.unsubscribeFooter } : {}),
    attachmentsMeta: resolvedAttachments.map(a => ({ filename: a.filename, contentType: a.contentType, ...(a.cid ? { cid: a.cid } : {}) })),
  };
  const persisted = await persistAttachments(payloadWithAttachments.attachments);
  if (persisted) {
    newEmail.attachmentKeys = persisted.keys;
    newEmail.attachmentFolder = persisted.folder;
  }

  try {
    await mutateCollection<EmailLog>('emailQueue', (current) => [...(current || []), newEmail]);
    await mutateCollection<EmailLog>('emails', (current) => [newEmail, ...(current || [])]);
  } catch (err) {
    console.error('[email-service] Failed to persist buffered email to database:', err);
  }

  const timer = armQueueTimer(newEmail, delayMs);

  bufferedEmails.set(id, {
    id,
    payload: payloadWithAttachments,
    queuedAt,
    bufferedUntil,
    timer,
  });

  return newEmail;
}

/**
 * Queue an entire batch in ONE write to `emailAttachments` (for shared files),
 * ONE write to `emailQueue`, and ONE write to `emails`.
 * Each recipient `i` receives `sendAt = start + i * gapMs` (default 2s gap, minimum 2s for multi-recipient batches).
 */
export async function dispatchEmailBatch(
  payloads: SendEmailPayload[],
  options?: { sharedAttachments?: EmailAttachment[]; gapMs?: number; sendAt?: string }
): Promise<EmailLog[]> {
  if (payloads.length === 0) return [];
  if (payloads.length === 1 && !options?.sharedAttachments?.length) {
    const single = await dispatchEmail(payloads[0]);
    return [single];
  }

  await restoreBufferedQueue();
  const settings = await getEmailSettings();
  const rawDelayMin = Number(settings.sendDelayMinutes ?? 10);
  const delayMinutes = Number.isFinite(rawDelayMin) ? Math.min(1440, Math.max(0, Math.round(rawDelayMin))) : 10;

  const parsedStart = options?.sendAt ? Date.parse(options.sendAt) : NaN;
  const startMs = Number.isFinite(parsedStart)
    ? Math.max(Date.now(), parsedStart)
    : Date.now() + delayMinutes * 60 * 1000;

  const requestedGap = Number(options?.gapMs ?? DEFAULT_PACING_GAP_MS);
  const gapMs = payloads.length > 1
    ? Math.max(DEFAULT_PACING_GAP_MS, Number.isFinite(requestedGap) ? Math.round(requestedGap) : DEFAULT_PACING_GAP_MS)
    : 0;

  // Store shared batch attachments ONCE in disk + emailAttachments collection.
  const sharedRecords = await persistSharedAttachments(options?.sharedAttachments);
  const sharedAttachmentIds = sharedRecords.map((r) => r.id);
  const sharedMeta = sharedRecords.map((r) => ({
    filename: r.filename,
    contentType: r.contentType,
    ...(r.cid ? { cid: r.cid } : {}),
  }));

  const nowIso = new Date().toISOString();
  const entries: EmailLog[] = [];
  const inMemoryPayloads: Array<{ log: EmailLog; payload: SendEmailPayload; delayMs: number }> = [];

  for (let i = 0; i < payloads.length; i++) {
    const p = payloads[i];
    const id = `email-${Date.now()}-${i}-${Math.random().toString(36).substring(2, 7)}`;
    const ownSendAt = p.sendAt ? Date.parse(p.sendAt) : NaN;
    const sendAtMs = Number.isFinite(ownSendAt) ? ownSendAt : startMs + i * gapMs;
    const bufferedUntil = new Date(sendAtMs).toISOString();

    const { html: finalBodyHtml, attachments: resolvedPersonal } = await buildEmailHtmlWithAttachments({
      ...p,
      attachments: p.attachments,
    });
    const personalPersisted = await persistAttachments(resolvedPersonal);
    const personalMeta = resolvedPersonal.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      ...(a.cid ? { cid: a.cid } : {}),
    }));

    const log: EmailLog = {
      id,
      to: p.to,
      subject: p.subject,
      bodyText: p.bodyText,
      bodyHtml: finalBodyHtml,
      category: p.category,
      status: 'BUFFERED',
      sentAt: nowIso,
      bufferedUntil,
      ...(p.batchName ? { batchName: p.batchName } : {}),
      ...(gapMs > 0 ? { gapMs } : {}),
      ...(p.themeId ? { themeId: p.themeId } : {}),
      ...(p.themeOverrides ? { themeOverrides: p.themeOverrides } : {}),
      ...(p.isGreetingCard !== undefined ? { isGreetingCard: p.isGreetingCard } : {}),
      ...(p.unsubscribeFooter !== undefined ? { unsubscribeFooter: p.unsubscribeFooter } : {}),
      ...(sharedAttachmentIds.length > 0 ? { sharedAttachmentIds } : {}),
      ...(personalPersisted ? { attachmentKeys: personalPersisted.keys, attachmentFolder: personalPersisted.folder } : {}),
      attachmentsMeta: [...sharedMeta, ...personalMeta],
    };

    entries.push(log);
    inMemoryPayloads.push({
      log,
      payload: {
        ...p,
        bodyHtml: finalBodyHtml,
        gapMs,
        attachments: [...(options?.sharedAttachments || []), ...resolvedPersonal],
      },
      delayMs: Math.max(0, sendAtMs - Date.now()),
    });
  }

  // Persist the entire batch in ONE write to emailQueue and ONE write to emails.
  await mutateCollection<EmailLog>('emailQueue', (cur) => [...(cur || []), ...entries]);
  await mutateCollection<EmailLog>('emails', (cur) => [...entries.slice().reverse(), ...(cur || [])]);

  for (const item of inMemoryPayloads) {
    const timer = armQueueTimer(item.log, item.delayMs);
    bufferedEmails.set(item.log.id, {
      id: item.log.id,
      payload: item.payload,
      queuedAt: nowIso,
      bufferedUntil: item.log.bufferedUntil || nowIso,
      timer,
      persistedAttachments: (item.log.attachmentKeys?.length || 0) + (item.log.sharedAttachmentIds?.length || 0),
    });
  }

  return entries;
}

export function generateGroupPolicyGrantEmailTemplate(
  memberName: string,
  policy: {
    tag: string;
    name: string;
    description?: string;
    capabilities?: string[];
    moduleAccess?: Partial<Record<string, { view?: 'OWN' | 'ALL'; edit?: 'OWN' | 'ALL' | 'NONE' }>>;
    expiresAt?: string;
    createdBy?: string;
  },
  allottedByName: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const baseUrl = getAppBaseUrl();
  const dashboardUrl = `${baseUrl}/dashboard`;

  let validityText = 'Permanent Administrative Grant (Ongoing until revoked)';
  let durationBadge = 'Permanent Access';
  let isTimeLimited = false;

  if (policy.expiresAt) {
    isTimeLimited = true;
    const expiryDate = new Date(policy.expiresAt);
    const now = new Date();
    const diffMs = expiryDate.getTime() - now.getTime();
    const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    const formattedDate = expiryDate.toLocaleString('en-US', {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    if (diffDays > 0) {
      validityText = `Valid until ${formattedDate} (${diffDays} day${diffDays === 1 ? '' : 's'} remaining)`;
      durationBadge = `Time-Limited (${diffDays} day${diffDays === 1 ? '' : 's'})`;
    } else {
      validityText = `Valid until ${formattedDate}`;
      durationBadge = 'Time-Limited Access';
    }
  }

  // Resolve capability items
  const capabilitiesList = (policy.capabilities || []).map(capKey => {
    const found = CAPABILITY_CATALOG.find(c => c.key === capKey);
    return {
      key: capKey,
      label: found?.label || capKey,
      module: found?.module || 'General',
      description: found?.description || '',
    };
  });

  // Resolve module access items
  const moduleAccessList: Array<{ module: string; view?: string; edit?: string }> = [];
  if (policy.moduleAccess) {
    for (const [key, grant] of Object.entries(policy.moduleAccess)) {
      if (grant && (grant.view || grant.edit)) {
        const foundMod = MODULE_CATALOG.find(m => m.key === key);
        moduleAccessList.push({
          module: foundMod?.label || key,
          view: grant.view,
          edit: grant.edit,
        });
      }
    }
  }

  const subject = `[LEADS Special Access] ${policy.name} (${policy.tag})`;

  const capsText = capabilitiesList.length > 0
    ? capabilitiesList.map(c => `  - ${c.label} [${c.module}]: ${c.description}`).join('\n')
    : '  - No specific capability tags assigned';

  const modAccessText = moduleAccessList.length > 0
    ? moduleAccessList.map(m => `  - ${m.module}: View=${m.view || 'Default'}, Edit=${m.edit || 'Default'}`).join('\n')
    : '';

  const bodyText = `Dear ${memberName},\n\n` +
    `You have been allotted special access privileges in the LEADS Next Gen Centre ERP under Group Policy: "${policy.name}" (${policy.tag}).\n\n` +
    `AUTHORITY & GRANT DETAILS:\n` +
    `- Allotted By: ${allottedByName}\n` +
    `- Access Duration: ${validityText}\n` +
    (policy.description ? `- Policy Purpose: ${policy.description}\n` : '') +
    `\nPRIVILEGES & PERMISSIONS ALLOTTED:\n` +
    `${capsText}\n` +
    (modAccessText ? `\nMODULE ACCESS PERMISSIONS:\n${modAccessText}\n` : '') +
    `\nPlease access your elevated dashboard here:\n${dashboardUrl}\n\n` +
    `Security Note: If you believe this access was allotted in error, please immediately contact your Centre Administrator.\n\n` +
    `Regards,\nLEADS Access Management & Information Security`;

  const capsHtml = capabilitiesList.map(c => `
    <div style="padding: 10px 14px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; margin-bottom: 8px;">
      <div style="font-weight: 700; color: #0f172a; font-size: 13px;">${escapeHtml(c.label)}</div>
      <div style="font-size: 11px; color: #64748b; margin-top: 2px;">
        <span style="display: inline-block; padding: 2px 6px; background: #f1f5f9; border-radius: 4px; font-weight: 600; color: #475569; margin-right: 6px;">${escapeHtml(c.module)}</span>
        ${escapeHtml(c.description)}
      </div>
    </div>
  `).join('');

  const modAccessHtml = moduleAccessList.map(m => `
    <div style="padding: 8px 12px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; margin-bottom: 6px; font-size: 12px;">
      <strong style="color: #0f172a;">${escapeHtml(m.module)}:</strong>
      <span style="color: #0284c7; margin-left: 6px;">View: ${m.view || 'Default'}</span> &middot;
      <span style="color: #10b981; margin-left: 4px;">Edit: ${m.edit || 'Default'}</span>
    </div>
  `).join('');

  const bodyContentHtml = `
    <p style="margin-top: 0; color: #0f172a; font-size: 15px; font-weight: 600; line-height: 1.5;">
      Dear ${escapeHtml(memberName)},
    </p>
    <p style="color: #334155; font-size: 13px; line-height: 1.6;">
      You have been granted special access permissions in the LEADS Next Gen Centre ERP under Group Policy: <strong>${escapeHtml(policy.name)}</strong> (<code style="background: #f1f5f9; padding: 2px 5px; border-radius: 4px; color: #6366f1;">${escapeHtml(policy.tag)}</code>).
    </p>

    <!-- Authority & Validity Notice Card -->
    <div style="background: ${isTimeLimited ? '#fffbeb' : '#f8fafc'}; border: 1px solid ${isTimeLimited ? '#fde68a' : '#e2e8f0'}; border-radius: 12px; padding: 14px 18px; margin: 18px 0;">
      <table style="width: 100%; border-collapse: collapse; font-size: 12px;">
        <tr>
          <td style="padding: 4px 0; color: #64748b; width: 130px; font-weight: 600;">Allotted By:</td>
          <td style="padding: 4px 0; color: #0f172a; font-weight: 700;">${escapeHtml(allottedByName)}</td>
        </tr>
        <tr>
          <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Grant Duration:</td>
          <td style="padding: 4px 0; color: ${isTimeLimited ? '#b45309' : '#0f172a'}; font-weight: 700;">
            ${isTimeLimited ? '⏰ ' : '🛡️ '}${escapeHtml(validityText)}
          </td>
        </tr>
        ${policy.description ? `
        <tr>
          <td style="padding: 4px 0; color: #64748b; font-weight: 600;">Description:</td>
          <td style="padding: 4px 0; color: #475569;">${escapeHtml(policy.description)}</td>
        </tr>
        ` : ''}
      </table>
    </div>

    <!-- Privileges & Capabilities -->
    <div style="margin: 20px 0 16px;">
      <h4 style="margin: 0 0 10px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; color: #475569;">
        Special Privileges & Capabilities Allotted:
      </h4>
      ${capsHtml || '<p style="font-size: 12px; color: #94a3b8; font-style: italic;">No capability tags attached.</p>'}
    </div>

    ${moduleAccessList.length > 0 ? `
    <div style="margin: 16px 0;">
      <h4 style="margin: 0 0 10px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; color: #475569;">
        Module View & Edit Permissions:
      </h4>
      ${modAccessHtml}
    </div>
    ` : ''}

    <!-- Call to action button -->
    <div style="text-align: center; margin: 28px 0 16px;">
      <a href="${dashboardUrl}" target="_blank" style="display: inline-block; background: #6366f1; color: #ffffff; text-decoration: none; padding: 12px 28px; border-radius: 10px; font-weight: 700; font-size: 13px; box-shadow: 0 4px 12px rgba(99, 102, 241, 0.25);">
        Open LEADS Dashboard &rarr;
      </a>
    </div>

    <p style="margin: 16px 0 0; font-size: 11px; color: #64748b; text-align: center; line-height: 1.5;">
      Security Notice: This elevated privilege was provisioned by ${escapeHtml(allottedByName)} via LEADS Group Policy Management. If you believe this grant was allotted in error, please report this immediately to your Centre Administrator.
    </p>
  `;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Special Access Permission Allotted`,
    headerSubtitle: isTimeLimited ? `Temporary Elevated Privileges Assigned` : `Administrative Privileges Granted`,
    badgeText: isTimeLimited ? `SPECIAL ACCESS (${durationBadge.toUpperCase()})` : `PRIVILEGE GRANT`,
    badgeColor: isTimeLimited ? `#d97706` : `#6366f1`,
    bodyContentHtml,
  });

  return { subject, bodyText, bodyHtml };
}

export function resolvePolicyRecipients(policy: any, members: any[]): Array<{ id: string; name: string; email: string }> {
  if (!policy || policy.enabled === false) return [];
  const activeMembers = (members || []).filter((m: any) => m.status !== 'Terminated' && m.email);
  return activeMembers.filter((m: any) => {
    if (Array.isArray(policy.targetMemberIds) && policy.targetMemberIds.includes(m.id)) return true;
    if (Array.isArray(policy.targetDivisions) && policy.targetDivisions.length > 0 && policy.targetDivisions.includes(m.division)) return true;
    if (Array.isArray(policy.targetTiers) && policy.targetTiers.length > 0 && policy.targetTiers.includes(m.tier)) return true;
    if (policy.targetDesignationKeyword && typeof policy.targetDesignationKeyword === 'string' && policy.targetDesignationKeyword.trim()) {
      const kw = policy.targetDesignationKeyword.trim().toLowerCase();
      if ((m.role || '').toLowerCase().includes(kw)) return true;
    }
    return false;
  }).map((m: any) => ({ id: m.id, name: m.name, email: m.email }));
}

export function generateOtpEmailTemplate(name: string, otp: string): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `LEADS Portal Security Code: ${otp}`;
  const bodyText = `Hello ${name},\n\n` +
    `You requested a password reset for your LEADS Next Gen Dashboard account.\n\n` +
    `Verification Code: ${otp}\n\n` +
    `This code is valid for 5 minutes. If you did not request this code, please ignore this email.\n\n` +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Password Reset Request`,
    headerSubtitle: `Security Verification Code`,
    badgeText: `Security Verification`,
    badgeColor: `#0284c7`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${name}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">You requested a password reset for your LEADS account. Use the verification code below to complete your password update:</p>

      <div style="text-align: center; margin: 28px 0;">
        <span style="font-family: monospace; font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #0f172a; background: #f8fafc; border: 1px solid #cbd5e1; padding: 14px 28px; border-radius: 10px; display: inline-block;">
          ${otp}
        </span>
        <p style="color: #64748b; font-size: 12px; margin-top: 10px;">Valid for 5 minutes</p>
      </div>

      <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin-bottom: 0;">If you did not request this code, you can safely ignore this message.</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Welcome / Account Activation.
 * Sent once, right when a member is first added to the Directory — the
 * account exists (in the members collection) but has no passwordHash yet,
 * so this link is the only way in until the recipient sets their own
 * password. The link carries a long-lived opaque token (see
 * src/lib/account-activation.ts), not a short OTP, since it's meant to be
 * clicked from an inbox rather than typed in.
 */
export function generateWelcomeActivationEmailTemplate(name: string, activationLink: string): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `LEADS Portal Account Activation: ${name}`;
  const bodyText = `Hello ${name},\n\n` +
    `An account has been created for you on the LEADS Next Gen Centre Operations Dashboard.\n\n` +
    `Set your password and activate your account:\n${activationLink}\n\n` +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Account Activation`,
    headerSubtitle: `LEADS Operations Portal`,
    badgeText: `Account Setup`,
    badgeColor: `#0284c7`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${name}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">You have been added to the LEADS Next Gen Centre roster. Select the link below to set your account password:</p>

      <div style="text-align: center; margin: 28px 0;">
        <a href="${activationLink}" style="display: inline-block; background: #0284c7; color: #ffffff; font-weight: 700; font-size: 14px; padding: 12px 28px; border-radius: 10px; text-decoration: none;">
          Set Up My Account
        </a>
      </div>

      <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin-bottom: 0;">If the button does not open, copy and paste this link into your browser:<br /><span style="word-break: break-all; color: #0284c7;">${activationLink}</span></p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Welcome Email when added to Directory
 */
export function generateNewMemberWelcomeTemplate(member: {
  name: string;
  email: string;
  role: string;
  division?: string;
  department?: string;
}): { subject: string; bodyText: string; bodyHtml: string } {
  const roleStr = member.role || 'Member';
  const divisionStr = member.division || 'Core Committee';
  const departmentStr = member.department ? ` (${member.department})` : '';
  const baseUrl = getAppBaseUrl();

  const subject = `LEADS Portal Account Created: ${member.name}`;
  const bodyText = `Hello ${member.name},\n\n` +
    `Welcome to LEADS Next Gen Centre. You have officially been registered as a member on the LEADS Operations Dashboard.\n\n` +
    `Account Summary:\n` +
    `• Designation / Role: ${roleStr}\n` +
    `• Division: ${divisionStr}${departmentStr}\n` +
    `• Registered Email: ${member.email}\n\n` +
    `Password Setup:\n` +
    `When you log in for the first time at ${baseUrl} using your email (${member.email}), you will be prompted directly to set your password.\n\n` +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Welcome to LEADS Next Gen Centre`,
    headerSubtitle: `Member Registration Notice`,
    badgeText: `Official Notice`,
    badgeColor: `#0284c7`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${member.name}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">You have officially been registered as a member of <strong>LEADS Next Gen Centre</strong>. Here are your onboarding details:</p>

      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-left: 4px solid #0284c7; padding: 18px 22px; border-radius: 10px; margin: 20px 0; font-size: 13px;">
        <p style="margin: 0 0 8px 0; color: #64748b;"><strong>Designation / Role:</strong> <span style="color: #0f172a; font-weight: 700; font-size: 14px;">${roleStr}</span></p>
        <p style="margin: 0 0 8px 0; color: #64748b;"><strong>Division:</strong> <span style="color: #0f172a; font-weight: 600;">${divisionStr}${departmentStr}</span></p>
        <p style="margin: 0; color: #64748b;"><strong>Registered Email:</strong> <span style="color: #0284c7; font-family: monospace; font-weight: 600;">${member.email}</span></p>
      </div>

      <div style="background: #f0f9ff; border: 1px solid #bae6fd; padding: 16px 20px; border-radius: 10px; margin: 20px 0;">
        <h4 style="margin: 0 0 6px 0; color: #0369a1; font-size: 14px; font-weight: 700;">Password Setup Instructions</h4>
        <p style="margin: 0; color: #334155; font-size: 13px; line-height: 1.5;">When you log in for the first time, simply enter your registered email address (<strong>${member.email}</strong>). You will be prompted directly to set up your password.</p>
      </div>

      <div style="text-align: center; margin: 28px 0;">
        <a href="${baseUrl}" style="display: inline-block; background: #0284c7; color: #ffffff; font-weight: 700; font-size: 14px; padding: 12px 28px; border-radius: 10px; text-decoration: none;">
          Log In & Set Up Password &rarr;
        </a>
      </div>

      <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin-bottom: 0;">If you have any questions or require assistance, please reach out to your Centre Head or System Administrator.</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Email Change Confirmation OTP.
 */
export function generateEmailChangeOtpTemplate(name: string, otp: string, newEmail: string): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `LEADS Portal Email Verification Code: ${otp}`;
  const bodyText = `Hello ${name},\n\n` +
    `A request was made to update your login email to: ${newEmail}\n\n` +
    `Verification Code: ${otp}\n\n` +
    `Valid for 5 minutes. If you did not request this, please ignore this email.\n\n` +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Email Address Update`,
    headerSubtitle: `Security Verification Code`,
    badgeText: `Security Verification`,
    badgeColor: `#0284c7`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${name}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">A request was made to update your login email to <strong style="color: #0f172a;">${newEmail}</strong>. Use the verification code below to authorize this change:</p>

      <div style="text-align: center; margin: 28px 0;">
        <span style="font-family: monospace; font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #0f172a; background: #f8fafc; border: 1px solid #cbd5e1; padding: 14px 28px; border-radius: 10px; display: inline-block;">
          ${otp}
        </span>
        <p style="color: #64748b; font-size: 12px; margin-top: 10px;">Valid for 5 minutes</p>
      </div>

      <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin-bottom: 0;">If you did not request this change, you can safely ignore this message.</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Email Change OTP — step 2 of 2, sent to the NEW
 * address the member is trying to move to, after they've already proven
 * ownership of the old one. Confirms the OLD address in the copy so the
 * recipient has context even if this lands in an inbox they haven't used
 * with this account before.
 */
export function generateNewEmailConfirmationOtpTemplate(name: string, otp: string, oldEmail: string): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `LEADS Portal — Confirm This Is Your New Email: ${otp}`;
  const bodyText = `Hello ${name},\n\n` +
    `This is the second and final step of moving your LEADS Portal login email away from ${oldEmail} to this address.\n\n` +
    `Verification Code: ${otp}\n\n` +
    `Valid for 5 minutes. If you did not request this, please ignore this email — no change will be made without this code.\n\n` +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Confirm Your New Email`,
    headerSubtitle: `Final Step — Security Verification Code`,
    badgeText: `Security Verification`,
    badgeColor: `#0284c7`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${name}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">This is the second and final step of moving your LEADS Portal login email away from <strong style="color: #0f172a;">${oldEmail}</strong> to this address. Use the code below to confirm you can receive mail here:</p>

      <div style="text-align: center; margin: 28px 0;">
        <span style="font-family: monospace; font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #0f172a; background: #f8fafc; border: 1px solid #cbd5e1; padding: 14px 28px; border-radius: 10px; display: inline-block;">
          ${otp}
        </span>
        <p style="color: #64748b; font-size: 12px; margin-top: 10px;">Valid for 5 minutes</p>
      </div>

      <p style="color: #64748b; font-size: 12px; line-height: 1.5; margin-bottom: 0;">If you did not request this change, you can safely ignore this message — no change will be made without this code.</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Announcement Alert
 */
export function generateAnnouncementEmailTemplate(memberName: string, title: string, content: string, author: string): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `LEADS Notice: ${title}`;
  const baseUrl = getAppBaseUrl();
  const bodyText = `Hello ${memberName},\n\nA new announcement has been published on the LEADS Dashboard by ${author}:\n\n` +
    `Title: ${title}\n\n` +
    `Details: ${content}\n\n` +
    `Regards,\nLEADS Next Gen Centre`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: title,
    headerSubtitle: `Published by ${author}`,
    badgeText: `Official Announcement`,
    badgeColor: `#0369a1`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #334155;">Hello <strong>${memberName}</strong>,</p>
      <p style="color: #0f172a; white-space: pre-wrap; font-size: 14px; line-height: 1.7;">${content}</p>
      <div style="margin-top: 24px; padding-top: 18px; border-top: 1px solid #e2e8f0; text-align: center;">
        <a href="${baseUrl}/dashboard/announcements" style="background: #0284c7; color: #ffffff; padding: 10px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 12px; display: inline-block;">View in Dashboard &rarr;</a>
      </div>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Task Assignment Alert
 */
export function generateTaskEmailTemplate(memberName: string, taskTitle: string, eventName: string, dueDate: string, creatorName: string): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `LEADS Task Assignment: ${taskTitle}`;
  const baseUrl = getAppBaseUrl();
  const bodyText = `Hello ${memberName},\n\nYou have been assigned a new task on LEADS Dashboard.\n\n` +
    `Task: ${taskTitle}\n` +
    `Context: ${eventName || 'LEADS Operations'}\n` +
    `Due Date: ${dueDate}\n` +
    `Assigned By: ${creatorName || 'Committee Admin'}\n\n` +
    `Please log in to your dashboard to view details and update progress.`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: taskTitle,
    headerSubtitle: `Assigned by ${creatorName || 'Committee Admin'}`,
    badgeText: `Task Assignment`,
    badgeColor: `#0284c7`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #334155;">Hello <strong>${memberName}</strong>,</p>
      <p style="color: #334155; font-size: 14px;">You have been assigned a deliverable on the LEADS Dashboard:</p>
      
      <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #334155; margin: 16px 0;">
        <tr>
          <td style="padding: 8px 0; color: #64748b; width: 120px;">Context:</td>
          <td style="padding: 8px 0; font-weight: 600; color: #0f172a;">${eventName || 'LEADS Operations'}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; color: #64748b;">Due Date:</td>
          <td style="padding: 8px 0; font-weight: 700; color: #0f172a;">${dueDate}</td>
        </tr>
      </table>

      <div style="margin-top: 20px; text-align: center;">
        <a href="${baseUrl}/dashboard/tasks" style="background: #0284c7; color: #ffffff; padding: 10px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 12px; display: inline-block;">Open Tasks Desk &rarr;</a>
      </div>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Task Deadline Reminder (sent 1 day before dueDate)
 */
export function generateTaskDeadlineReminderEmailTemplate(memberName: string, taskTitle: string, eventName: string, dueDate: string): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `Deadline Tomorrow: ${taskTitle}`;
  const bodyText = `Hello ${memberName},\n\nThis is a reminder that the following task is due tomorrow.\n\n` +
    `Task: ${taskTitle}\n` +
    `Context: ${eventName || 'LEADS Operations'}\n` +
    `Due Date: ${dueDate}\n\n` +
    `Please log in to your dashboard to review and complete it in time.`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: taskTitle,
    headerSubtitle: `Due ${dueDate}`,
    badgeText: `Deadline Reminder`,
    badgeColor: `#d97706`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #334155;">Hello <strong>${memberName}</strong>,</p>
      <p style="color: #334155; font-size: 14px;">This is a reminder that the following task is due <strong>tomorrow</strong>:</p>

      <table style="width: 100%; border-collapse: collapse; font-size: 13px; color: #334155; margin: 16px 0;">
        <tr>
          <td style="padding: 8px 0; color: #64748b; width: 120px;">Context:</td>
          <td style="padding: 8px 0; font-weight: 600; color: #0f172a;">${eventName || 'LEADS Operations'}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; color: #64748b;">Due Date:</td>
          <td style="padding: 8px 0; font-weight: 700; color: #d97706;">${dueDate}</td>
        </tr>
      </table>

      <div style="margin-top: 20px; text-align: center;">
        <a href="https://leadsnextgencentre.online/dashboard/tasks" style="background: #d97706; color: #ffffff; padding: 10px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 12px; display: inline-block;">Open Tasks Desk &rarr;</a>
      </div>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Event Committee Roster Assignment
 */
export function generateEventRosterEmailTemplate(memberName: string, eventTitle: string, committeeName: string, startDate: string): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `LEADS Event Assignment: ${eventTitle}`;
  const baseUrl = getAppBaseUrl();
  const bodyText = `Hello ${memberName},\n\nYou have been added to the "${committeeName}" committee for the upcoming event "${eventTitle}".\n\n` +
    `Event Start Date: ${startDate}\n\n` +
    `Check the LEADS Dashboard for details.`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: eventTitle,
    headerSubtitle: `Committee Assignment`,
    badgeText: `Event Assignment`,
    badgeColor: `#0284c7`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #334155;">Hello <strong>${memberName}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">You have been assigned to the <strong>${committeeName}</strong> committee for <strong>${eventTitle}</strong>.</p>
      
      <div style="background: #f8fafc; border-left: 4px solid #0284c7; padding: 14px 18px; margin: 18px 0; border-radius: 6px;">
        <p style="margin: 0; font-size: 13px; color: #0f172a;"><strong>Event Start Date:</strong> ${startDate}</p>
      </div>

      <div style="margin-top: 20px; text-align: center;">
        <a href="${baseUrl}/dashboard/events" style="background: #0284c7; color: #ffffff; padding: 10px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 12px; display: inline-block;">View Event Details &rarr;</a>
      </div>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Happy Birthday
 */
export function generateBirthdayEmailTemplate(memberName: string): { subject: string; bodyText: string; bodyHtml: string } {
  const firstName = memberName.split(' ')[0] || memberName;
  const subject = `Happy Birthday, ${firstName}!`;
  const bodyText = `Hello ${memberName},\n\n` +
    `Wishing you a very Happy Birthday from all of us at LEADS Next Gen Centre!\n\n` +
    `Warm regards,\nLEADS Next Gen Centre, MSRUAS`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Happy Birthday, ${firstName}!`,
    headerSubtitle: `From everyone at LEADS Next Gen Centre`,
    badgeText: `Greetings`,
    badgeColor: `#0284c7`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Dear <strong>${memberName}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">On behalf of the entire LEADS Next Gen Centre family, we wish you a wonderful birthday! Thank you for your energy and dedication.</p>
      <p style="color: #64748b; font-size: 13px; line-height: 1.6; margin-bottom: 0;">Have a fantastic year ahead!</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Resolves the fixed recipient set for the two approved-attachment emails
 * (event reports, design assets) directly off plain member records — NOT
 * permissions.ts's isCentreHead/isEventsHeadGgCampus/isPresident, which read
 * from getAccessLevelSettings()'s localStorage-backed config and are meant
 * to run client-side against a single signed-in user. This mirrors the same
 * simple tier/role matching resolveDesignReviewer() already does client-side
 * for proofreader routing, just server-side and scanning every member.
 */
export interface ApprovalRecipients {
  centreHead?: { name: string; email: string };
  advisor?: { name: string; email: string };
  eventsHeadGg?: { name: string; email: string };
  president?: { name: string; email: string };
  superUsers?: Array<{ name: string; email: string }>;
  superUser?: { name: string; email: string };
}

export function findApprovalRecipients(members: Array<{ id?: string; name: string; email?: string; role?: string; tier?: number; status?: string }>): ApprovalRecipients {
  const active = members.filter(m => m.status !== 'Terminated' && m.email);

  // Titled "Centre Head" first — NOT tier === 1, which is Super User and
  // would otherwise outrank the actual Centre Head simply for sorting
  // first in the roster. Super User is only the fallback when no titled
  // Centre Head exists at all, mirroring resolveDesignReviewer()'s
  // established precedent for the same ambiguity.
  const centreHead = active.find(m => {
    const role = (m.role || '').toLowerCase();
    return role.includes('centre head') || role.includes('center head');
  }) || active.find(m => m.tier === 1);

  // Whole-word "advisor" match, mirroring permissions.ts's isCentreHead()
  // keyword check — deliberately excludes "Advisory Board Member" etc.
  const advisor = active.find(m => /\badvisor\b/.test((m.role || '').toLowerCase()));

  const eventsHeadGg = active.find(m => {
    const role = (m.role || '').toLowerCase();
    if (role.includes('finance')) return false;
    return m.tier === 2.5 || (role.includes('events head') && role.includes('gg')) || (role.includes('head of events') && role.includes('gg'));
  });

  const president = active.find(m => {
    const role = (m.role || '').toLowerCase();
    return role.includes('president') && !role.includes('vice');
  });

  const superUsers = active
    .filter(m => m.tier === 1 || (m.role || '').toLowerCase().includes('super user') || (m.role || '').toLowerCase().includes('superuser'))
    .map(m => ({ name: m.name, email: m.email! }));
  const superUser = superUsers[0];

  return {
    centreHead: centreHead ? { name: centreHead.name, email: centreHead.email! } : undefined,
    advisor: advisor ? { name: advisor.name, email: advisor.email! } : undefined,
    eventsHeadGg: eventsHeadGg ? { name: eventsHeadGg.name, email: eventsHeadGg.email! } : undefined,
    president: president ? { name: president.name, email: president.email! } : undefined,
    superUsers,
    superUser,
  };
}

/**
 * Template Generator: Event Report Approved (sent with the report file
 * attached to the Centre Head, Advisor, Super User, and leadership once
 * signed off).
 */
export function generateEventReportApprovedEmailTemplate(
  eventTitle: string,
  submitterName: string,
  reviewerName?: string,
  reviewerRole?: string,
  comments?: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `Event Report Approved: ${eventTitle}`;
  const reviewerLine = reviewerName ? `Approved by: ${reviewerName}${reviewerRole ? ` (${reviewerRole})` : ''}\n` : '';
  const commentsLine = comments ? `Reviewer Comments: "${comments}"\n\n` : '\n';
  const bodyText = `Hello,\n\n` +
    `The event report for "${eventTitle}", submitted by ${submitterName}, has been approved.\n` +
    reviewerLine +
    commentsLine +
    `The full report is attached to this email.\n\n` +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Event Report Approved`,
    headerSubtitle: eventTitle,
    badgeText: `Report Approved`,
    badgeColor: `#15803d`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">The event report for <strong>${eventTitle}</strong>, submitted by <strong>${submitterName}</strong>, has been approved.</p>
      ${reviewerName ? `<p style="color: #334155; font-size: 13px; margin: 6px 0;"><strong>Approved by:</strong> ${reviewerName}${reviewerRole ? ` (${reviewerRole})` : ''}</p>` : ''}
      ${comments ? `<div style="margin: 12px 0; padding: 12px; background-color: #f8fafc; border-left: 3px solid #15803d; border-radius: 4px; font-style: italic; color: #475569; font-size: 13px;">"${comments}"</div>` : ''}
      <p style="color: #334155; font-size: 14px; line-height: 1.6; margin-top: 12px;">The full report is attached to this email.</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Design Captions Approved (sent with the design asset
 * re-attached and the approved Instagram/LinkedIn caption text inline, once
 * the caption reviewer marks captionStatus 'approved' — see
 * reviewDesignCaptions in local-data.ts).
 */
export function generateCaptionsApprovedEmailTemplate(
  designTitle: string,
  designerName: string,
  instagramCaption?: string,
  linkedinCaption?: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `Captions Approved: ${designTitle}`;
  const captionBlockText = [
    instagramCaption ? `Instagram caption:\n${instagramCaption}` : '',
    linkedinCaption ? `LinkedIn caption:\n${linkedinCaption}` : '',
  ].filter(Boolean).join('\n\n');
  const bodyText = `Hello,\n\n` +
    `The captions for design "${designTitle}", submitted by ${designerName}, have been approved and the design is now ready to post.\n\n` +
    `${captionBlockText}\n\n` +
    `The final asset is attached to this email.\n\n` +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const captionBlockHtml = (label: string, text?: string) => text ? `
      <div style="background: #f8fafc; border-left: 3px solid #38bdf8; padding: 10px 14px; border-radius: 4px; margin: 10px 0;">
        <p style="margin: 0 0 4px; color: #0f172a; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em;">${label}</p>
        <p style="margin: 0; color: #334155; font-size: 14px; line-height: 1.6; white-space: pre-wrap;">${text}</p>
      </div>
    ` : '';

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Captions Approved`,
    headerSubtitle: designTitle,
    badgeText: `Ready to Post`,
    badgeColor: `#15803d`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">The captions for design <strong>${designTitle}</strong>, submitted by <strong>${designerName}</strong>, have been approved and the design is now ready to post.</p>
      ${captionBlockHtml('Instagram Caption', instagramCaption)}
      ${captionBlockHtml('LinkedIn Caption', linkedinCaption)}
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">The final asset is attached to this email.</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Design Style Approved (sent with the design asset
 * attached once the Design Head marks it Style Approved). Doubles as the
 * Centre Head's approval-of-record notice, so it names who submitted the
 * design, when, and who approved it, alongside the attached final asset.
 */
export function generateDesignApprovedEmailTemplate(
  designTitle: string,
  designerName: string,
  submittedAt?: string,
  approvedByName?: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `Design Approved: ${designTitle}`;
  const submittedAtFormatted = submittedAt ? new Date(submittedAt).toLocaleString() : undefined;

  const bodyText = `Hello,\n\n` +
    `The design "${designTitle}", submitted by ${designerName}` +
    (submittedAtFormatted ? ` on ${submittedAtFormatted}` : '') +
    `, has been Style Approved` +
    (approvedByName ? ` by ${approvedByName}` : '') +
    `.\n\n` +
    `The final asset is attached to this email.\n\n` +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Design Approved`,
    headerSubtitle: designTitle,
    badgeText: `Style Approved`,
    badgeColor: `#15803d`,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">The design <strong>${designTitle}</strong> has been Style Approved${approvedByName ? ` by <strong>${approvedByName}</strong>` : ''}.</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Submitted by <strong>${designerName}</strong>${submittedAtFormatted ? ` on <strong>${submittedAtFormatted}</strong>` : ''}.</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">The final asset is attached to this email.</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}


/**
 * Template Generator: Design Decision Notification (sent to the designer who
 * submitted the file, every time a proofread or style decision is recorded
 * against their submission — approved or rejected/changes requested). This
 * is the designer-facing counterpart to generateDesignApprovedEmailTemplate
 * (which notifies the Centre Head/Advisor/GG Campus Head of Events instead).
 */
export function generateDesignDecisionEmailTemplate(
  designTitle: string,
  designerName: string,
  stage: 'Proofreading' | 'Style Approval',
  approved: boolean,
  decidedByName: string,
  comments?: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const outcome = approved ? 'Approved' : (stage === 'Proofreading' ? 'Changes Requested' : 'Rejected');
  const subject = `${stage} ${outcome}: ${designTitle}`;
  const bodyText = `Hello ${designerName},\n\n` +
    `Your design submission "${designTitle}" has been reviewed at the ${stage} stage by ${decidedByName}.\n\n` +
    `Decision: ${outcome}\n` +
    (comments ? `Comments:\n${comments}\n\n` : '\n') +
    (approved
      ? `No further action is needed from you at this stage.\n\n`
      : `Please review the feedback above and resubmit or update your design accordingly.\n\n`) +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const badgeColor = approved ? '#15803d' : '#be123c';

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `${stage} ${outcome}`,
    headerSubtitle: designTitle,
    badgeText: outcome,
    badgeColor,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${designerName}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Your design submission <strong>${designTitle}</strong> has been reviewed at the <strong>${stage}</strong> stage by <strong>${decidedByName}</strong>.</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Decision: <strong style="color: ${badgeColor};">${outcome}</strong></p>
      ${comments ? `
      <div style="background: #f8fafc; border-left: 3px solid ${badgeColor}; padding: 10px 14px; border-radius: 4px; margin: 10px 0;">
        <p style="margin: 0 0 4px; color: #0f172a; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em;">Comments</p>
        <p style="margin: 0; color: #334155; font-size: 14px; line-height: 1.6; white-space: pre-wrap;">${comments}</p>
      </div>` : ''}
      <p style="color: #64748b; font-size: 13px; line-height: 1.6;">${approved ? 'No further action is needed from you at this stage.' : 'Please review the feedback above and resubmit or update your design accordingly.'}</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Procurement Request Decision (sent to the requester
 * once the Centre Head or Advisor approves/rejects their materials request).
 */
export function generateProcurementDecisionEmailTemplate(
  requesterName: string,
  itemsSummary: string,
  approved: boolean,
  decidedByName: string,
  decisionNotes?: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const outcome = approved ? 'Approved' : 'Rejected';
  const subject = `Procurement Request ${outcome}: ${itemsSummary}`;
  const bodyText = `Hello ${requesterName},\n\n` +
    `Your procurement request for ${itemsSummary} has been ${outcome.toLowerCase()} by ${decidedByName}.\n\n` +
    (decisionNotes ? `Notes:\n${decisionNotes}\n\n` : '\n') +
    (approved
      ? `The items are cleared for procurement.\n\n`
      : `You may revise and resubmit the request if needed.\n\n`) +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const badgeColor = approved ? '#15803d' : '#be123c';

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Procurement Request ${outcome}`,
    headerSubtitle: itemsSummary,
    badgeText: outcome,
    badgeColor,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${requesterName}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Your procurement request for <strong>${itemsSummary}</strong> has been reviewed by <strong>${decidedByName}</strong>.</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Decision: <strong style="color: ${badgeColor};">${outcome}</strong></p>
      ${decisionNotes ? `
      <div style="background: #f8fafc; border-left: 3px solid ${badgeColor}; padding: 10px 14px; border-radius: 4px; margin: 10px 0;">
        <p style="margin: 0 0 4px; color: #0f172a; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em;">Notes</p>
        <p style="margin: 0; color: #334155; font-size: 14px; line-height: 1.6; white-space: pre-wrap;">${decisionNotes}</p>
      </div>` : ''}
      <p style="color: #64748b; font-size: 13px; line-height: 1.6;">${approved ? 'The items are cleared for procurement.' : 'You may revise and resubmit the request if needed.'}</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Design Resubmitted Notification (sent to the same
 * reviewers who rejected a design — faculty proofreaders, or the Centre
 * Head/Advisor/GG Campus Head of Events panel — once the designer replaces
 * the file to address the feedback). Counterpart to the request/approved
 * templates above, but for the "revised and resubmitted" step in between.
 */
export function generateDesignResubmittedEmailTemplate(
  designTitle: string,
  designerName: string,
  stage: 'Proofreading' | 'Style Approval',
  designLink: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const subject = `Design Resubmitted: ${designTitle}`;
  const feedbackLabel = stage === 'Proofreading' ? 'proofread feedback' : 'style feedback';
  const bodyText = `Hello,\n\n` +
    `${designerName} has revised and resubmitted the design "${designTitle}" following your earlier ${feedbackLabel}.\n\n` +
    `Please review the updated asset here:\n${designLink}\n\n` +
    `Regards,\nLEADS Design Portal`;

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: 'Design Resubmitted',
    headerSubtitle: designTitle,
    badgeText: 'Revised & Resubmitted',
    badgeColor: '#6366f1',
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;"><strong>${designerName}</strong> has revised and resubmitted the design <strong>${designTitle}</strong> following your earlier ${feedbackLabel}.</p>
      <div style="text-align: center; margin: 24px 0 12px;">
        <a href="${designLink}" target="_blank" style="display: inline-block; background: #6366f1; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 12px; font-weight: 600; font-size: 14px;">
          Review Updated Design
        </a>
      </div>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Approval Request Decision (sent to the requester
 * once their request is approved or rejected by a reviewer).
 */
export function generateApprovalDecisionEmailTemplate(
  requesterName: string,
  entityTitle: string,
  entityType: string,
  approved: boolean,
  decidedByName: string,
  comments?: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const typeCapitalized = entityType ? (entityType.charAt(0).toUpperCase() + entityType.slice(1).replace('-', ' ')) : 'Request';
  const outcome = approved ? 'Approved' : 'Rejected';
  const subject = `Approval Request ${outcome}: ${entityTitle} (${typeCapitalized})`;

  const bodyText = `Hello ${requesterName},\n\n` +
    `Your approval request for ${typeCapitalized} "${entityTitle}" has been ${outcome.toLowerCase()} by ${decidedByName}.\n\n` +
    `Decision: ${outcome}\n` +
    (comments ? `Reviewer Comments:\n${comments}\n\n` : '\n') +
    (approved
      ? `Your request has been approved. No further action is required.\n\n`
      : `Please review the comments above and make any necessary adjustments.\n\n`) +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const badgeColor = approved ? '#15803d' : '#be123c';

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `${typeCapitalized} ${outcome}`,
    headerSubtitle: entityTitle,
    badgeText: outcome.toUpperCase(),
    badgeColor,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${requesterName}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Your approval request for <strong>${typeCapitalized}</strong> "<strong>${entityTitle}</strong>" has been reviewed and <strong>${outcome.toLowerCase()}</strong> by <strong>${decidedByName}</strong>.</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Decision: <strong style="color: ${badgeColor};">${outcome}</strong></p>
      ${comments ? `
      <div style="background: #f8fafc; border-left: 3px solid ${badgeColor}; padding: 10px 14px; border-radius: 4px; margin: 10px 0;">
        <p style="margin: 0 0 4px; color: #0f172a; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em;">Reviewer Comments</p>
        <p style="margin: 0; color: #334155; font-size: 14px; line-height: 1.6; white-space: pre-wrap;">${comments}</p>
      </div>` : ''}
      <p style="color: #64748b; font-size: 13px; line-height: 1.6;">${approved ? 'Your request has been approved. No further action is required.' : 'Please review the comments above and make any necessary adjustments.'}</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

/**
 * Template Generator: Event Report Decision (sent to the submitter/General Secretary
 * once their event report is approved or rejected by the Centre Head or GG Events Head).
 */
export function generateEventReportDecisionEmailTemplate(
  eventTitle: string,
  submitterName: string,
  approved: boolean,
  decidedByName: string,
  reviewerRole: string = 'Reviewer',
  comments?: string
): { subject: string; bodyText: string; bodyHtml: string } {
  const outcome = approved ? 'Approved' : 'Changes Requested';
  const subject = `Event Report ${outcome}: ${eventTitle}`;

  const bodyText = `Hello ${submitterName},\n\n` +
    `Your event report for "${eventTitle}" has been reviewed by ${decidedByName} (${reviewerRole}).\n\n` +
    `Decision: ${outcome}\n` +
    (comments ? `Reviewer Comments:\n${comments}\n\n` : '\n') +
    (approved
      ? `The event report has been accepted and finalized.\n\n`
      : `Please review the feedback above and resubmit a corrected report file.\n\n`) +
    `Regards,\nLEADS Next Gen Centre, MSRUAS`;

  const badgeColor = approved ? '#15803d' : '#be123c';

  const bodyHtml = wrapInMasterEmailTemplate({
    pageTitle: subject,
    headerTitle: `Report ${outcome}`,
    headerSubtitle: eventTitle,
    badgeText: outcome.toUpperCase(),
    badgeColor,
    bodyContentHtml: `
      <p style="margin-top: 0; color: #0f172a; font-size: 14px;">Hello <strong>${submitterName}</strong>,</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Your event report for <strong>${eventTitle}</strong> has been reviewed by <strong>${decidedByName}</strong> (${reviewerRole}).</p>
      <p style="color: #334155; font-size: 14px; line-height: 1.6;">Decision: <strong style="color: ${badgeColor};">${outcome}</strong></p>
      ${comments ? `
      <div style="background: #f8fafc; border-left: 3px solid ${badgeColor}; padding: 10px 14px; border-radius: 4px; margin: 10px 0;">
        <p style="margin: 0 0 4px; color: #0f172a; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em;">Reviewer Feedback</p>
        <p style="margin: 0; color: #334155; font-size: 14px; line-height: 1.6; white-space: pre-wrap;">${comments}</p>
      </div>` : ''}
      <p style="color: #64748b; font-size: 13px; line-height: 1.6;">${approved ? 'The event report has been accepted and finalized.' : 'Please review the feedback above and resubmit a corrected report file.'}</p>
    `
  });

  return { subject, bodyText, bodyHtml };
}

