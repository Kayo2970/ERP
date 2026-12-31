/**
 * email-images.ts — Metadata types and pure validation helpers for the email image library.
 *
 * Pure module (no fs / server-db imports) so client components and server routes share it safely.
 */
export type EmailImageKind = 'library' | 'logo' | 'banner' | 'footer';

export interface EmailImage {
  id: string;
  name: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  storageKey: string;
  folder: string;
  kind: EmailImageKind;
  width?: number;
  height?: number;
  createdAt: string;
  createdBy?: string;
}

export const EMAIL_IMAGES_CATEGORY = 'email-images';
export const EMAIL_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const ALLOWED_EMAIL_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

const IMAGE_KINDS: readonly EmailImageKind[] = ['library', 'logo', 'banner', 'footer'];

export function isAllowedEmailImageType(mime: string): boolean {
  return (ALLOWED_EMAIL_IMAGE_TYPES as readonly string[]).includes((mime || '').toLowerCase());
}

export function isEmailImageKey(key: unknown): key is string {
  return typeof key === 'string' && key.startsWith(`${EMAIL_IMAGES_CATEGORY}/`) && !key.includes('..');
}

export function getEmailImageUrl(id: string): string {
  return `/api/email/images?id=${encodeURIComponent(id)}&raw=1`;
}

export function sanitizeImageKind(raw: unknown): EmailImageKind {
  return IMAGE_KINDS.includes(raw as EmailImageKind) ? (raw as EmailImageKind) : 'library';
}

export function sanitizeImageName(raw: unknown, fallback = 'Image'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().slice(0, 100);
  return cleaned || fallback;
}
