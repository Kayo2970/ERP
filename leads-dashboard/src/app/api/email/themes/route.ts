import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/session';
import { getAccessLevelSettingsServer, canManageEmailSettings } from '@/lib/permissions-server';
import { apiError } from '@/lib/api-error';
import { readCollection, mutateCollection } from '@/lib/server-db';
import {
  DEFAULT_EMAIL_THEME_CONFIG,
  ORIGINAL_THEME_ID,
  applyBuiltInThemes,
  getBuiltInThemes,
  isBuiltInThemeId,
  mergeThemeWithOverrides,
  sanitizeThemeConfig,
  sanitizeThemeInput,
  type EmailTheme,
  type EmailThemeConfig,
} from '@/lib/email-themes';
import type { EmailCategory } from '@/lib/email-service';

async function loadThemesAndConfig() {
  const [customThemes, defaultsRows] = await Promise.all([
    readCollection<EmailTheme>('emailThemes'),
    readCollection<EmailThemeConfig & { id?: string }>('emailThemeDefaults'),
  ]);
  const builtInThemes = getBuiltInThemes();
  const themes = applyBuiltInThemes(customThemes || []);
  const validIds = new Set(themes.map((t) => t.id));
  const rawConfig = defaultsRows && defaultsRows.length > 0 ? defaultsRows[0] : DEFAULT_EMAIL_THEME_CONFIG;
  const config = sanitizeThemeConfig(rawConfig, validIds);
  return { themes, builtInThemes, config, validIds };
}

export async function GET(request: Request) {
  try {
    await requireSession(request);
    const { themes, builtInThemes, config } = await loadThemesAndConfig();
    return NextResponse.json({
      themes,
      builtInThemes,
      config,
      originalThemeId: ORIGINAL_THEME_ID,
    });
  } catch (err: any) {
    return apiError(err, 'email-themes-get', 500);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    if (!canManageEmailSettings(actor, settings)) {
      return NextResponse.json({ error: 'You do not have permission to manage email themes.' }, { status: 403 });
    }

    const body = await request.json();
    const rawTheme = body?.theme ?? body;
    const requestedId = typeof rawTheme?.id === 'string' ? rawTheme.id.trim() : '';

    if (requestedId && isBuiltInThemeId(requestedId)) {
      return NextResponse.json(
        { error: 'Built-in themes cannot be modified. Duplicate it as a custom theme instead.' },
        { status: 400 }
      );
    }

    const sanitized = sanitizeThemeInput(rawTheme);
    if (!requestedId && !sanitized.name) {
      return NextResponse.json({ error: 'Theme name is required.' }, { status: 400 });
    }

    const now = new Date().toISOString();
    const originalBase = getBuiltInThemes().find((t) => t.id === ORIGINAL_THEME_ID)!;
    let savedTheme: EmailTheme | null = null;

    await mutateCollection<EmailTheme>('emailThemes', (list) => {
      const items = Array.isArray(list) ? [...list] : [];
      if (requestedId) {
        const idx = items.findIndex((t) => t.id === requestedId);
        if (idx >= 0) {
          savedTheme = {
            ...mergeThemeWithOverrides(items[idx], sanitized),
            id: requestedId,
            builtIn: false,
            isOriginal: false,
            createdAt: items[idx].createdAt || now,
            updatedAt: now,
          };
          items[idx] = savedTheme;
          return items;
        }
      }

      const newId = requestedId && /^[a-zA-Z0-9_-]{3,80}$/.test(requestedId)
        ? requestedId
        : `theme_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      savedTheme = {
        ...mergeThemeWithOverrides(originalBase, sanitized),
        id: newId,
        name: sanitized.name || 'Custom Theme',
        builtIn: false,
        isOriginal: false,
        createdAt: now,
        updatedAt: now,
      };
      items.push(savedTheme);
      return items;
    });

    const { themes, builtInThemes, config } = await loadThemesAndConfig();
    return NextResponse.json({ theme: savedTheme, themes, builtInThemes, config });
  } catch (err: any) {
    return apiError(err, 'email-themes-post', 500);
  }
}

export async function PUT(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    if (!canManageEmailSettings(actor, settings)) {
      return NextResponse.json({ error: 'You do not have permission to update email theme defaults.' }, { status: 403 });
    }

    const body = await request.json();
    if (body?.action === 'restore_original') {
      const restored: EmailThemeConfig = {
        defaultThemeId: ORIGINAL_THEME_ID,
        categoryThemes: {},
      };
      await mutateCollection<EmailThemeConfig & { id: string; updatedAt: string }>('emailThemeDefaults', () => [
        { id: 'default', ...restored, updatedAt: new Date().toISOString() },
      ]);
      const { themes, builtInThemes } = await loadThemesAndConfig();
      return NextResponse.json({ config: restored, themes, builtInThemes, originalThemeId: ORIGINAL_THEME_ID });
    }

    const { validIds } = await loadThemesAndConfig();
    const rawConfig = body?.config ?? body;
    const nextConfig = sanitizeThemeConfig(rawConfig, validIds);

    await mutateCollection<EmailThemeConfig & { id: string; updatedAt: string }>('emailThemeDefaults', () => [
      { id: 'default', ...nextConfig, updatedAt: new Date().toISOString() },
    ]);

    return NextResponse.json({ config: nextConfig, originalThemeId: ORIGINAL_THEME_ID });
  } catch (err: any) {
    return apiError(err, 'email-themes-put', 500);
  }
}

export async function DELETE(request: Request) {
  try {
    const actor = await requireSession(request);
    const settings = await getAccessLevelSettingsServer();
    if (!canManageEmailSettings(actor, settings)) {
      return NextResponse.json({ error: 'You do not have permission to delete email themes.' }, { status: 403 });
    }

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

    if (!id) return NextResponse.json({ error: 'Theme id is required.' }, { status: 400 });
    if (isBuiltInThemeId(id)) {
      return NextResponse.json({ error: 'Built-in themes cannot be deleted.' }, { status: 400 });
    }

    let removed = false;
    await mutateCollection<EmailTheme>('emailThemes', (list) => {
      const items = Array.isArray(list) ? list : [];
      const next = items.filter((t) => t.id !== id);
      removed = next.length !== items.length;
      return next;
    });

    if (!removed) {
      return NextResponse.json({ error: 'Theme not found.' }, { status: 404 });
    }

    // Revert any default/category mapping that pointed to the deleted theme.
    await mutateCollection<EmailThemeConfig & { id: string; updatedAt: string }>('emailThemeDefaults', (rows) => {
      const current = rows && rows.length > 0 ? rows[0] : { ...DEFAULT_EMAIL_THEME_CONFIG };
      const nextCategoryThemes: Partial<Record<EmailCategory, string>> = {};
      for (const [cat, themeId] of Object.entries(current.categoryThemes || {})) {
        nextCategoryThemes[cat as EmailCategory] = themeId === id ? ORIGINAL_THEME_ID : themeId;
      }
      return [
        {
          id: 'default',
          defaultThemeId: current.defaultThemeId === id ? ORIGINAL_THEME_ID : current.defaultThemeId || ORIGINAL_THEME_ID,
          categoryThemes: nextCategoryThemes,
          updatedAt: new Date().toISOString(),
        },
      ];
    });

    const { themes, builtInThemes, config } = await loadThemesAndConfig();
    return NextResponse.json({ deleted: id, themes, builtInThemes, config });
  } catch (err: any) {
    return apiError(err, 'email-themes-delete', 500);
  }
}
