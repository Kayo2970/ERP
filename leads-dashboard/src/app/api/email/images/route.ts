import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/session';
import { getAccessLevelSettingsServer, canManageEmailSettings } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';
import { readCollection, mutateCollection } from '@/lib/server-db';
import { deleteStoredFile, parseDataUrl, readStoredFile, saveBase64File } from '@/lib/file-storage';
import {
  EMAIL_IMAGES_CATEGORY,
  EMAIL_IMAGE_MAX_BYTES,
  isAllowedEmailImageType,
  sanitizeImageKind,
  sanitizeImageName,
  type EmailImage,
} from '@/lib/email-images';

function getSigningSecret(): string {
  const fromEnv =
    process.env.EMAIL_IMAGE_SECRET ||
    process.env.ENCRYPTION_KEY ||
    process.env.AUTH_SECRET ||
    process.env.SESSION_SECRET;
  if (fromEnv) return fromEnv;
  const g = globalThis as typeof globalThis & { __emailImageSigningSecret?: string };
  if (!g.__emailImageSigningSecret) {
    g.__emailImageSigningSecret = crypto.randomBytes(32).toString('hex');
  }
  return g.__emailImageSigningSecret;
}

function signImageId(id: string): string {
  return crypto.createHmac('sha256', getSigningSecret()).update(id).digest('hex');
}

function verifyImageSig(id: string, sig: string | null): boolean {
  if (!sig || !id) return false;
  const expected = signImageId(id);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function buildSignedImageUrl(id: string): string {
  return `/api/email/images?id=${encodeURIComponent(id)}&raw=1&sig=${signImageId(id)}`;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function isSharedBrandKind(kind: EmailImage['kind']): boolean {
  return kind === 'logo' || kind === 'banner' || kind === 'footer';
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const id = params.get('id')?.trim();
    const raw = params.get('raw');
    const kindFilter = params.get('kind')?.trim();

    if (id && raw === '1') {
      if (!verifyImageSig(id, params.get('sig'))) {
        await requireSession(request);
      }
      const images = (await readCollection<EmailImage>('emailImages')) || [];
      const found = images.find((img) => img.id === id);
      if (!found) return NextResponse.json({ error: 'Image not found.' }, { status: 404 });
      const buf = await readStoredFile(found.storageKey);
      return new NextResponse(new Uint8Array(buf), {
        status: 200,
        headers: {
          'Content-Type': found.contentType || 'application/octet-stream',
          'Cache-Control': 'private, max-age=3600',
        },
      });
    }

    await requireSession(request);
    const images = (await readCollection<EmailImage>('emailImages')) || [];
    const filtered = kindFilter
      ? images.filter((img) => img.kind === sanitizeImageKind(kindFilter))
      : images;

    const sorted = [...filtered].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return NextResponse.json({
      images: sorted.map((img) => ({ ...img, url: buildSignedImageUrl(img.id) })),
    });
  } catch (err: any) {
    return apiError(err, 'email-images-get', 500);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireSession(request);
    const body = await request.json();
    const dataUrl = typeof body?.dataUrl === 'string' ? body.dataUrl : '';
    const kind = sanitizeImageKind(body?.kind);

    if (isSharedBrandKind(kind)) {
      const settings = await getAccessLevelSettingsServer();
      if (!canManageEmailSettings(actor, settings)) {
        return NextResponse.json(
          { error: 'You do not have permission to upload shared email brand images.' },
          { status: 403 }
        );
      }
    }

    if (!dataUrl) {
      return NextResponse.json({ error: 'Image data is required.' }, { status: 400 });
    }

    const { mime, buffer } = parseDataUrl(dataUrl);
    if (!isAllowedEmailImageType(mime)) {
      return NextResponse.json({ error: 'Only PNG, JPG, WebP, or GIF images are allowed.' }, { status: 400 });
    }
    if (buffer.length === 0 || buffer.length > EMAIL_IMAGE_MAX_BYTES) {
      return NextResponse.json({ error: 'Image must be smaller than 5 MB.' }, { status: 400 });
    }

    const ext = EXT_BY_MIME[mime.toLowerCase()] || 'png';
    const id = `eimg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const name = sanitizeImageName(body?.name, `${kind}-${id}.${ext}`);
    const filename = `${id}.${ext}`;
    const stored = await saveBase64File(EMAIL_IMAGES_CATEGORY, id, 0, filename, dataUrl);

    const width = Number.isFinite(Number(body?.width)) && Number(body.width) > 0 ? Math.round(Number(body.width)) : undefined;
    const height = Number.isFinite(Number(body?.height)) && Number(body.height) > 0 ? Math.round(Number(body.height)) : undefined;
    const folder = typeof body?.folder === 'string' ? body.folder.trim().slice(0, 80) : kind;

    const image: EmailImage = {
      id,
      name,
      filename,
      contentType: mime.toLowerCase(),
      sizeBytes: stored.size,
      storageKey: stored.storageKey,
      folder: folder || kind,
      kind,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      createdAt: new Date().toISOString(),
      createdBy: actor?.email || actor?.id,
    };

    await mutateCollection<EmailImage>('emailImages', (list) => [
      ...(Array.isArray(list) ? list : []),
      image,
    ]);

    return NextResponse.json({ image: { ...image, url: buildSignedImageUrl(image.id) } });
  } catch (err: any) {
    return apiError(err, 'email-images-post', 500);
  }
}

export async function DELETE(request: Request) {
  try {
    const actor = await requireSession(request);
    const urlId = new URL(request.url).searchParams.get('id') || '';
    let id = urlId.trim();
    if (!id) {
      try {
        const body = await request.json();
        id = typeof body?.id === 'string' ? body.id.trim() : '';
      } catch {
        /* no body */
      }
    }
    if (!id) return NextResponse.json({ error: 'Image id is required.' }, { status: 400 });

    const images = (await readCollection<EmailImage>('emailImages')) || [];
    const target = images.find((img) => img.id === id);
    if (!target) return NextResponse.json({ error: 'Image not found.' }, { status: 404 });

    const settings = await getAccessLevelSettingsServer();
    const isAdmin = canManageEmailSettings(actor, settings);
    const isOwner = !!target.createdBy && (target.createdBy === actor?.email || target.createdBy === actor?.id);

    if (isSharedBrandKind(target.kind) && !isAdmin) {
      return NextResponse.json({ error: 'You do not have permission to delete shared email brand images.' }, { status: 403 });
    }
    if (!isAdmin && !isOwner) {
      return NextResponse.json({ error: 'You do not have permission to delete this image.' }, { status: 403 });
    }

    await deleteStoredFile(target.storageKey);
    await mutateCollection<EmailImage>('emailImages', (list) =>
      (Array.isArray(list) ? list : []).filter((img) => img.id !== id)
    );

    return NextResponse.json({ deleted: id });
  } catch (err: any) {
    return apiError(err, 'email-images-delete', 500);
  }
}
