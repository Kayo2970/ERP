import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/session';
import { apiError } from '@/lib/api-error';
import { readCollection } from '@/lib/server-db';
import { parseDataUrl, readStoredFile } from '@/lib/file-storage';
import { type EmailImage } from '@/lib/email-images';
import {
  buildGreetingCardHtml,
  buildGreetingCardPlainText,
  computeCardSliceBounds,
  sanitizeGreetingCardSpec,
  type FlattenedCardSlice,
} from '@/lib/greeting-card';

export const runtime = 'nodejs';

function isLightHex(hex: string): boolean {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return (r * 299 + g * 587 + b * 114) / 1000 > 155;
}

function wrapLines(
  ctx: { measureText: (s: string) => { width: number } },
  text: string,
  maxWidth: number
): string[] {
  const lines: string[] = [];
  for (const para of text.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (!current || ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

function drawRoundedRect(
  ctx: {
    beginPath: () => void;
    moveTo: (x: number, y: number) => void;
    lineTo: (x: number, y: number) => void;
    quadraticCurveTo: (cpx: number, cpy: number, x: number, y: number) => void;
    closePath: () => void;
  },
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function encodeCanvas(
  canvas: import('@napi-rs/canvas').Canvas,
  format: 'png' | 'jpeg'
): Promise<Buffer> {
  return format === 'jpeg' ? canvas.encode('jpeg', 90) : canvas.encode('png');
}

export async function POST(request: Request) {
  try {
    await requireSession(request);
    const body = await request.json().catch(() => ({}));
    const rawSpec = body && typeof body === 'object' && 'spec' in body ? body.spec : body;
    const spec = sanitizeGreetingCardSpec(rawSpec);

    // Load optional background/card image
    let imageBuffer: Buffer | null = null;
    if (spec.backgroundImageId) {
      const images = (await readCollection<EmailImage>('emailImages')) || [];
      const found = images.find((img) => img.id === spec.backgroundImageId);
      if (!found) {
        return NextResponse.json({ error: 'Selected image was not found.' }, { status: 404 });
      }
      imageBuffer = await readStoredFile(found.storageKey);
    } else if (spec.backgroundImageDataUrl) {
      const parsed = parseDataUrl(spec.backgroundImageDataUrl);
      if (parsed.buffer.length > 0) imageBuffer = parsed.buffer;
    }

    const { createCanvas, loadImage } = await import('@napi-rs/canvas');

    let loadedImg: Awaited<ReturnType<typeof loadImage>> | null = null;
    if (imageBuffer) {
      try {
        loadedImg = await loadImage(imageBuffer);
      } catch {
        return NextResponse.json({ error: 'Could not decode the selected image.' }, { status: 400 });
      }
    }

    const width = spec.width || 580;
    let height = spec.height || 720;

    // In image_only mode, preserve the image's natural aspect ratio cleanly at target width.
    if (spec.mode === 'image_only' && loadedImg && loadedImg.width > 0 && loadedImg.height > 0) {
      const naturalHeight = Math.round((loadedImg.height / loadedImg.width) * width);
      height = Math.min(2000, Math.max(200, naturalHeight));
    }

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    // 1. Solid background fill
    ctx.fillStyle = spec.backgroundColor || '#0f172a';
    ctx.fillRect(0, 0, width, height);

    // 2. Background / card image
    if (loadedImg && loadedImg.width > 0 && loadedImg.height > 0) {
      if (spec.mode === 'image_only') {
        const scale = Math.min(width / loadedImg.width, height / loadedImg.height);
        const dw = loadedImg.width * scale;
        const dh = loadedImg.height * scale;
        ctx.drawImage(loadedImg, (width - dw) / 2, (height - dh) / 2, dw, dh);
      } else {
        // Cover-fit in background_text mode
        const scale = Math.max(width / loadedImg.width, height / loadedImg.height);
        const dw = loadedImg.width * scale;
        const dh = loadedImg.height * scale;
        ctx.drawImage(loadedImg, (width - dw) / 2, (height - dh) / 2, dw, dh);
      }
    }

    // 3. Slice bounds (shared pure math with HTML builder)
    const bounds = computeCardSliceBounds(spec.links, height);
    const isMultiLink = bounds.length > 1;
    const singleLinkWithLabel = !isMultiLink && bounds[0]?.link?.label ? bounds[0].link : undefined;

    // 4. Overlay & typography in background_text mode
    if (spec.mode === 'background_text') {
      const opacity = spec.overlayOpacity ?? 0.35;
      if (opacity > 0) {
        ctx.fillStyle = isLightHex(spec.textColor || '#f8fafc')
          ? `rgba(15, 23, 42, ${opacity})`
          : `rgba(255, 255, 255, ${opacity})`;
        ctx.fillRect(0, 0, width, height);
      }

      const padding = Math.min(spec.padding ?? 40, Math.floor(width / 4));
      const maxTextWidth = Math.max(80, width - padding * 2);
      const baseFontSize = spec.fontSize ?? 16;
      const titleFontSize = Math.round(baseFontSize * 1.85);
      const sigFontSize = Math.max(12, Math.round(baseFontSize * 0.95));
      const fontStack = "'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

      const titleLineH = Math.round(titleFontSize * 1.25);
      const bodyLineH = Math.round(baseFontSize * 1.5);
      const sigLineH = Math.round(sigFontSize * 1.4);

      ctx.font = `700 ${titleFontSize}px ${fontStack}`;
      const titleLines = spec.title?.trim() ? wrapLines(ctx, spec.title.trim(), maxTextWidth) : [];

      ctx.font = `400 ${baseFontSize}px ${fontStack}`;
      const bodyLines = spec.body?.trim() ? wrapLines(ctx, spec.body.trim(), maxTextWidth) : [];

      ctx.font = `italic 600 ${sigFontSize}px ${fontStack}`;
      const sigLines = spec.signature?.trim() ? wrapLines(ctx, spec.signature.trim(), maxTextWidth) : [];

      const titleGap = titleLines.length && (bodyLines.length || sigLines.length) ? Math.round(baseFontSize * 0.9) : 0;
      const sigGap = sigLines.length && bodyLines.length ? Math.round(baseFontSize * 1.1) : 0;
      const totalBlockHeight =
        titleLines.length * titleLineH +
        titleGap +
        bodyLines.length * bodyLineH +
        sigGap +
        sigLines.length * sigLineH;

      const bottomReserve = singleLinkWithLabel ? 68 : 0;
      const availableHeight = Math.max(totalBlockHeight, height - padding * 2 - bottomReserve);

      let y = padding;
      if (spec.verticalAlign === 'center') {
        y = padding + Math.max(0, (availableHeight - totalBlockHeight) / 2);
      } else if (spec.verticalAlign === 'bottom') {
        y = height - padding - bottomReserve - totalBlockHeight;
      }

      const align = spec.textAlign || 'center';
      ctx.textAlign = align;
      ctx.textBaseline = 'top';
      const x = align === 'left' ? padding : align === 'right' ? width - padding : width / 2;

      if (titleLines.length > 0) {
        ctx.font = `700 ${titleFontSize}px ${fontStack}`;
        ctx.fillStyle = spec.titleColor || '#ffffff';
        for (const line of titleLines) {
          ctx.fillText(line, x, y);
          y += titleLineH;
        }
        y += titleGap;
      }

      if (bodyLines.length > 0) {
        ctx.font = `400 ${baseFontSize}px ${fontStack}`;
        ctx.fillStyle = spec.textColor || '#f8fafc';
        for (const line of bodyLines) {
          if (line) ctx.fillText(line, x, y);
          y += bodyLineH;
        }
        y += sigGap;
      }

      if (sigLines.length > 0) {
        ctx.font = `italic 600 ${sigFontSize}px ${fontStack}`;
        ctx.fillStyle = spec.textColor || '#f8fafc';
        for (const line of sigLines) {
          if (line) ctx.fillText(line, x, y);
          y += sigLineH;
        }
      }
    }

    // 5. Render rounded button(s) directly onto the card canvas
    const buttonBg = spec.buttonBg || '#0284c7';
    const buttonTextColor = spec.buttonTextColor || '#ffffff';
    const btnFontStack = "'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

    const drawButtonInBand = (label: string, bandStartY: number, bandHeight: number) => {
      const trimmed = label.trim().slice(0, 60);
      if (!trimmed || bandHeight < 36) return;
      const btnFontSize = Math.max(12, Math.min(16, Math.round(bandHeight * 0.22)));
      ctx.font = `600 ${btnFontSize}px ${btnFontStack}`;
      const metrics = ctx.measureText(trimmed);
      const padX = 24;
      const btnH = Math.min(44, Math.max(30, bandHeight - 12));
      const btnW = Math.min(width - 40, Math.max(120, Math.round(metrics.width + padX * 2)));
      const bx = Math.round((width - btnW) / 2);
      const marginBottom = Math.min(isMultiLink ? 14 : 28, Math.max(6, Math.floor((bandHeight - btnH) / 2)));
      const by = Math.round(bandStartY + bandHeight - btnH - marginBottom);

      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.22)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 3;
      drawRoundedRect(ctx, bx, by, btnW, btnH, 999);
      ctx.fillStyle = buttonBg;
      ctx.fill();
      ctx.restore();

      ctx.font = `600 ${btnFontSize}px ${btnFontStack}`;
      ctx.fillStyle = buttonTextColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(trimmed, width / 2, by + btnH / 2 + 0.5);
    };

    for (const bound of bounds) {
      if (bound.link?.label?.trim()) {
        drawButtonInBand(bound.link.label, bound.startY, bound.height);
      }
    }

    // 6. Export full canvas or seamless vertical slices
    const format = spec.format || 'png';
    const contentType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const slices: FlattenedCardSlice[] = [];

    if (!isMultiLink) {
      const buf = await encodeCanvas(canvas, format);
      slices.push({
        cid: 'greeting-card-0',
        filename: `greeting-card-0.${ext}`,
        contentType,
        contentBase64: buf.toString('base64'),
        ...(bounds[0]?.link?.url ? { url: bounds[0].link.url } : {}),
        ...(bounds[0]?.link?.label ? { label: bounds[0].link.label } : {}),
        height,
      });
    } else {
      for (let i = 0; i < bounds.length; i++) {
        const b = bounds[i];
        const sliceCanvas = createCanvas(width, b.height);
        const sctx = sliceCanvas.getContext('2d');
        sctx.drawImage(canvas, 0, b.startY, width, b.height, 0, 0, width, b.height);
        const buf = await encodeCanvas(sliceCanvas, format);
        slices.push({
          cid: `greeting-card-${i}`,
          filename: `greeting-card-${i}.${ext}`,
          contentType,
          contentBase64: buf.toString('base64'),
          ...(b.link?.url ? { url: b.link.url } : {}),
          ...(b.link?.label ? { label: b.link.label } : {}),
          height: b.height,
        });
      }
    }

    const altText = spec.altText || 'Greeting Card';
    const html = buildGreetingCardHtml(
      slices.map((s) => ({
        src: `cid:${s.cid}`,
        alt: s.label || altText,
        url: s.url,
        label: s.label,
        height: s.height,
      })),
      width,
      spec.links || []
    );

    const previewHtml = buildGreetingCardHtml(
      slices.map((s) => ({
        src: `data:${s.contentType};base64,${s.contentBase64}`,
        alt: s.label || altText,
        url: s.url,
        label: s.label,
        height: s.height,
      })),
      width,
      spec.links || []
    );

    return NextResponse.json({
      slices,
      width,
      height,
      html,
      previewHtml,
      plainText: buildGreetingCardPlainText(spec),
      includeFooter: Boolean(spec.includeFooter),
      altText,
      spec,
    });
  } catch (err: any) {
    return apiError(err, 'email-card-post', 500);
  }
}
