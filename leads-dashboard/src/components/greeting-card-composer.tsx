'use client';

import React, { useRef, useState } from 'react';
import {
  Image as ImageIcon,
  Layers,
  Plus,
  Trash2,
  Loader2,
  Check,
  Upload,
  Link2,
  X,
  Code2,
} from 'lucide-react';
import { EmailImageLibrary } from '@/components/email-image-library';
import { EMAIL_IMAGE_MAX_BYTES, getEmailImageUrl, isAllowedEmailImageType } from '@/lib/email-images';
import {
  ORIGINAL_THEME_ID,
  getBuiltInThemes,
  type EmailTheme,
  type EmailThemeAlignment,
  type EmailThemeFooterStyle,
  type EmailThemeHeaderStyle,
  type EmailThemeSocialLinks,
} from '@/lib/email-themes';
import { authHeaders } from '@/lib/local-data';
import {
  DEFAULT_GREETING_CARD_SPEC,
  getDistinctValidCardLinks,
  type FlattenedCardResult,
  type GreetingCardFormat,
  type GreetingCardLink,
  type GreetingCardMode,
  type GreetingCardSpec,
  type GreetingCardTextAlign,
  type GreetingCardVerticalAlign,
} from '@/lib/greeting-card';

export type CardHeaderMode = 'default' | 'custom';

export interface CardHeaderConfig {
  enabled: boolean;
  mode: CardHeaderMode;
  custom: Partial<EmailTheme>;
}

export type CardFooterMode = 'default' | 'custom';

export interface CardFooterConfig {
  mode: CardFooterMode;
  custom: Partial<EmailTheme>;
}

const SOCIAL_LINK_FIELDS: ReadonlyArray<{ key: keyof EmailThemeSocialLinks; label: string; placeholder: string }> = [
  { key: 'website', label: 'Website', placeholder: 'https://...' },
  { key: 'linkedin', label: 'LinkedIn', placeholder: 'https://linkedin.com/...' },
  { key: 'facebook', label: 'Facebook', placeholder: 'https://facebook.com/...' },
  { key: 'instagram', label: 'Instagram', placeholder: 'https://instagram.com/...' },
  { key: 'twitter', label: 'X / Twitter', placeholder: 'https://x.com/...' },
  { key: 'youtube', label: 'YouTube', placeholder: 'https://youtube.com/...' },
];

function emptySocialLinks(): EmailThemeSocialLinks {
  return {
    website: '',
    linkedin: '',
    facebook: '',
    instagram: '',
    twitter: '',
    youtube: '',
  };
}

function getOriginalTheme(): EmailTheme {
  const builtIns = getBuiltInThemes();
  return builtIns.find((t) => t.id === ORIGINAL_THEME_ID) ?? builtIns[0];
}

function getOriginalHeaderFields(): Partial<EmailTheme> {
  const original = getOriginalTheme();
  return {
    headerStyle: original.headerStyle,
    headerBg: original.headerBg,
    headerLogoImageId: original.headerLogoImageId ?? '',
    headerLogoSize: original.headerLogoSize,
    headerBannerImageId: original.headerBannerImageId ?? '',
    showHeaderName: original.showHeaderName,
    headerName: original.headerName,
    headerTagline: original.headerTagline,
    headerAlignment: original.headerAlignment,
  };
}

export function getFooterFieldsFromTheme(theme: EmailTheme): Partial<EmailTheme> {
  const style: EmailThemeFooterStyle =
    theme.footerStyle && theme.footerStyle !== 'hidden' ? theme.footerStyle : 'beige';
  return {
    footerStyle: style,
    footerBg: theme.footerBg || '#F3EFE9',
    footerTextColor: theme.footerTextColor || '#5C5346',
    footerImageId: theme.footerImageId ?? '',
    footerText: theme.footerText ?? '',
    copyrightLine: theme.copyrightLine ?? '',
    postalAddress: theme.postalAddress ?? '',
    mapUrl: theme.mapUrl ?? '',
    showSocialIcons: Boolean(theme.showSocialIcons),
    socialLinks: {
      ...emptySocialLinks(),
      ...(theme.socialLinks || {}),
    },
  };
}

export function getDefaultCardHeaderConfig(): CardHeaderConfig {
  return {
    enabled: false,
    mode: 'default',
    custom: getOriginalHeaderFields(),
  };
}

export function getDefaultCardFooterConfig(): CardFooterConfig {
  return {
    mode: 'default',
    custom: {},
  };
}

export function buildCardHeaderOverrides(config: CardHeaderConfig): Partial<EmailTheme> {
  if (!config.enabled) {
    return { headerStyle: 'hidden' };
  }
  const base = getOriginalHeaderFields();
  if (config.mode === 'default') {
    return base;
  }
  const merged = { ...base, ...config.custom };
  return {
    ...merged,
    headerLogoImageId: merged.headerLogoImageId ?? '',
    headerBannerImageId: merged.headerBannerImageId ?? '',
  };
}

export function buildCardFooterOverrides(
  includeFooter: boolean,
  config: CardFooterConfig,
  fallbackFooterStyle?: EmailThemeFooterStyle
): Partial<EmailTheme> {
  if (!includeFooter) {
    return { footerStyle: 'hidden' };
  }
  if (config.mode === 'default') {
    return {
      footerStyle:
        fallbackFooterStyle && fallbackFooterStyle !== 'hidden'
          ? fallbackFooterStyle
          : 'beige',
    };
  }
  const c = config.custom || {};
  const style: EmailThemeFooterStyle =
    c.footerStyle && c.footerStyle !== 'hidden' ? c.footerStyle : 'beige';
  return {
    footerStyle: style,
    footerBg: c.footerBg || '#F3EFE9',
    footerTextColor: c.footerTextColor || '#5C5346',
    footerImageId: c.footerImageId ?? '',
    footerText: c.footerText ?? '',
    copyrightLine: c.copyrightLine ?? '',
    postalAddress: c.postalAddress ?? '',
    mapUrl: c.mapUrl ?? '',
    showSocialIcons: Boolean(c.showSocialIcons),
    socialLinks: {
      ...emptySocialLinks(),
      ...(c.socialLinks || {}),
    },
  };
}

export interface GreetingCardComposerProps {
  value?: GreetingCardSpec;
  onChange?: (spec: GreetingCardSpec) => void;
  onApply?: (result: FlattenedCardResult & { previewHtml: string; spec: GreetingCardSpec }) => void;
  headerConfig?: CardHeaderConfig;
  onHeaderConfigChange?: (cfg: CardHeaderConfig) => void;
  footerConfig?: CardFooterConfig;
  onFooterConfigChange?: (cfg: CardFooterConfig) => void;
  baseThemeForSave?: EmailTheme;
  onThemeSaved?: (theme: EmailTheme) => void;
  compact?: boolean;
}

type FlattenedPreview = FlattenedCardResult & { previewHtml: string; spec: GreetingCardSpec };

export function GreetingCardComposer({
  value,
  onChange,
  onApply,
  headerConfig,
  onHeaderConfigChange,
  footerConfig,
  onFooterConfigChange,
  baseThemeForSave,
  onThemeSaved,
  compact = false,
}: GreetingCardComposerProps) {
  const [internalSpec, setInternalSpec] = useState<GreetingCardSpec>(
    () => value ?? { ...DEFAULT_GREETING_CARD_SPEC }
  );
  const spec = value ?? internalSpec;

  const [internalHeaderConfig, setInternalHeaderConfig] = useState<CardHeaderConfig>(() =>
    getDefaultCardHeaderConfig()
  );
  const currentHeaderConfig = headerConfig ?? internalHeaderConfig;

  const [internalFooterConfig, setInternalFooterConfig] = useState<CardFooterConfig>(() =>
    getDefaultCardFooterConfig()
  );
  const currentFooterConfig = footerConfig ?? internalFooterConfig;

  const [showHeaderImagePicker, setShowHeaderImagePicker] = useState<'logo' | 'banner' | null>(null);
  const [showFooterImagePicker, setShowFooterImagePicker] = useState(false);
  const [saveThemeName, setSaveThemeName] = useState('');
  const [savingTheme, setSavingTheme] = useState(false);
  const [saveThemeMsg, setSaveThemeMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [showLibrary, setShowLibrary] = useState(false);
  const [selectedImageName, setSelectedImageName] = useState<string>('');
  const [flattening, setFlattening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<FlattenedPreview | null>(null);
  const [showHtml, setShowHtml] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const updateHeaderConfig = (next: CardHeaderConfig) => {
    if (!headerConfig) setInternalHeaderConfig(next);
    onHeaderConfigChange?.(next);
  };

  const updateCustomHeader = <K extends keyof EmailTheme>(key: K, val: EmailTheme[K]) => {
    updateHeaderConfig({
      ...currentHeaderConfig,
      custom: { ...getOriginalHeaderFields(), ...currentHeaderConfig.custom, [key]: val },
    });
  };

  const updateFooterConfig = (next: CardFooterConfig) => {
    if (!footerConfig) setInternalFooterConfig(next);
    onFooterConfigChange?.(next);
  };

  const getFooterBaseFields = (): Partial<EmailTheme> =>
    getFooterFieldsFromTheme(baseThemeForSave ?? getOriginalTheme());

  const updateCustomFooter = <K extends keyof EmailTheme>(key: K, val: EmailTheme[K]) => {
    updateFooterConfig({
      ...currentFooterConfig,
      custom: { ...getFooterBaseFields(), ...currentFooterConfig.custom, [key]: val },
    });
  };

  const updateCustomFooterSocial = (key: keyof EmailThemeSocialLinks, val: string) => {
    const base = getFooterBaseFields();
    const prevSocial = {
      ...emptySocialLinks(),
      ...(base.socialLinks || {}),
      ...(currentFooterConfig.custom.socialLinks || {}),
    };
    updateFooterConfig({
      ...currentFooterConfig,
      custom: {
        ...base,
        ...currentFooterConfig.custom,
        socialLinks: { ...prevSocial, [key]: val },
      },
    });
  };

  const handleSaveAsTheme = async () => {
    const trimmed = saveThemeName.trim();
    if (!trimmed) {
      setSaveThemeMsg({ type: 'error', text: 'Enter a theme name first.' });
      return;
    }
    setSavingTheme(true);
    setSaveThemeMsg(null);
    try {
      const base = baseThemeForSave ?? getOriginalTheme();
      const lookFields: Partial<EmailTheme> = { ...base };
      delete lookFields.id;
      delete lookFields.builtIn;
      delete lookFields.isOriginal;
      delete lookFields.createdAt;
      delete lookFields.updatedAt;
      const payload = {
        ...lookFields,
        ...buildCardHeaderOverrides(currentHeaderConfig),
        ...buildCardFooterOverrides(Boolean(spec.includeFooter), currentFooterConfig, base.footerStyle),
        name: trimmed,
      };
      const res = await fetch('/api/email/themes', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ theme: payload }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not save theme.');
      setSaveThemeName('');
      setSaveThemeMsg({ type: 'success', text: `Saved theme "${data.theme?.name || trimmed}".` });
      if (data.theme) onThemeSaved?.(data.theme as EmailTheme);
    } catch (err: any) {
      setSaveThemeMsg({ type: 'error', text: err?.message || 'Could not save theme.' });
    } finally {
      setSavingTheme(false);
    }
  };

  const updateSpec = (patch: Partial<GreetingCardSpec>) => {
    const next = { ...spec, ...patch };
    if (!value) setInternalSpec(next);
    onChange?.(next);
    setPreview(null);
  };

  const links = spec.links || [];
  const distinctLinkCount = getDistinctValidCardLinks(links).length;

  const handleAddLink = () => {
    updateSpec({ links: [...links, { label: '', url: '' }] });
  };

  const handleUpdateLink = (index: number, patch: Partial<GreetingCardLink>) => {
    const next = links.map((l, i) => (i === index ? { ...l, ...patch } : l));
    updateSpec({ links: next });
  };

  const handleRemoveLink = (index: number) => {
    updateSpec({ links: links.filter((_, i) => i !== index) });
  };

  const handleUploadLocal = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (!isAllowedEmailImageType(file.type)) {
      setError('Only PNG, JPG, WebP, or GIF images are allowed.');
      return;
    }
    if (file.size > EMAIL_IMAGE_MAX_BYTES) {
      setError('Image must be smaller than 5 MB.');
      return;
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Could not read file.'));
        reader.readAsDataURL(file);
      });
      setSelectedImageName(file.name);
      updateSpec({ backgroundImageDataUrl: dataUrl, backgroundImageId: undefined });
    } catch (err: any) {
      setError(err?.message || 'Could not load image.');
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleFlatten = async () => {
    setFlattening(true);
    setError(null);
    try {
      const res = await fetch('/api/email/card', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ spec }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to flatten greeting card.');
      setPreview(data as FlattenedPreview);
    } catch (err: any) {
      setError(err?.message || 'Failed to flatten greeting card.');
    } finally {
      setFlattening(false);
    }
  };

  const hasImage = Boolean(spec.backgroundImageId || spec.backgroundImageDataUrl);
  const currentThumbSrc = spec.backgroundImageId
    ? getEmailImageUrl(spec.backgroundImageId)
    : spec.backgroundImageDataUrl || '';

  return (
    <div className={`space-y-4 ${compact ? 'text-xs' : 'text-sm'}`}>
      {/* Mode selector */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2">
        <div className="flex items-center gap-1.5">
          {(['background_text', 'image_only'] as GreetingCardMode[]).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => updateSpec({ mode })}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                spec.mode === mode
                  ? 'bg-slate-900 text-white shadow-sm'
                  : 'bg-white text-slate-600 hover:bg-slate-100'
              }`}
            >
              {mode === 'background_text' ? 'Background + Text' : 'Image Only'}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
            <input
              type="checkbox"
              checked={currentHeaderConfig.enabled}
              onChange={(e) =>
                updateHeaderConfig({ ...currentHeaderConfig, enabled: e.target.checked })
              }
              className="h-3.5 w-3.5 rounded border-slate-300 text-sky-600"
            />
            <span>Include header</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
            <input
              type="checkbox"
              checked={Boolean(spec.includeFooter)}
              onChange={(e) => updateSpec({ includeFooter: e.target.checked })}
              className="h-3.5 w-3.5 rounded border-slate-300 text-sky-600"
            />
            <span>Include footer</span>
          </label>
        </div>
      </div>

      {currentHeaderConfig.enabled && (() => {
        const customFields = { ...getOriginalHeaderFields(), ...currentHeaderConfig.custom };
        const headerStyleVal: EmailThemeHeaderStyle =
          customFields.headerStyle && customFields.headerStyle !== 'hidden'
            ? customFields.headerStyle
            : 'branded';
        return (
          <div className="space-y-3 rounded-lg border border-slate-200 bg-white p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700">Card Header</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => updateHeaderConfig({ ...currentHeaderConfig, mode: 'default' })}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    currentHeaderConfig.mode === 'default'
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  Default LEADS header
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateHeaderConfig({
                      ...currentHeaderConfig,
                      mode: 'custom',
                      custom: { ...getOriginalHeaderFields(), ...currentHeaderConfig.custom },
                    })
                  }
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    currentHeaderConfig.mode === 'custom'
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  Customise
                </button>
              </div>
            </div>

            {currentHeaderConfig.mode === 'default' ? (
              <p className="text-[11px] text-slate-500">
                Uses the standard LEADS header from the Original ERP Theme regardless of which theme is selected.
              </p>
            ) : (
              <div className="space-y-2.5 border-t border-slate-100 pt-2.5">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <label className="space-y-1 text-[11px] text-slate-600">
                    <span>Header style</span>
                    <select
                      value={headerStyleVal}
                      onChange={(e) =>
                        updateCustomHeader('headerStyle', e.target.value as EmailThemeHeaderStyle)
                      }
                      className="w-full rounded border border-slate-200 bg-white px-1.5 py-1 text-xs"
                    >
                      <option value="branded">Branded</option>
                      <option value="banner">Banner</option>
                      <option value="minimal">Minimal</option>
                    </select>
                  </label>

                  <label className="space-y-1 text-[11px] text-slate-600">
                    <span>Header bg</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="color"
                        value={customFields.headerBg || '#0f172a'}
                        onChange={(e) => updateCustomHeader('headerBg', e.target.value)}
                        className="h-7 w-8 shrink-0 cursor-pointer rounded border border-slate-200"
                      />
                      <input
                        type="text"
                        value={customFields.headerBg || '#0f172a'}
                        onChange={(e) => updateCustomHeader('headerBg', e.target.value)}
                        className="min-w-0 flex-1 rounded border border-slate-200 px-1.5 py-1 font-mono text-[11px]"
                      />
                    </div>
                  </label>

                  <label className="space-y-1 text-[11px] text-slate-600">
                    <span>Alignment</span>
                    <select
                      value={customFields.headerAlignment || 'center'}
                      onChange={(e) =>
                        updateCustomHeader('headerAlignment', e.target.value as EmailThemeAlignment)
                      }
                      className="w-full rounded border border-slate-200 bg-white px-1.5 py-1 text-xs"
                    >
                      <option value="left">Left</option>
                      <option value="center">Center</option>
                      <option value="right">Right</option>
                    </select>
                  </label>

                  <label className="space-y-1 text-[11px] text-slate-600">
                    <span>Logo size (px)</span>
                    <input
                      type="number"
                      min={16}
                      max={240}
                      value={customFields.headerLogoSize ?? 36}
                      onChange={(e) => updateCustomHeader('headerLogoSize', Number(e.target.value))}
                      className="w-full rounded border border-slate-200 px-1.5 py-1 text-xs"
                    />
                  </label>
                </div>

                {/* Banner & Logo image pickers */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px]">
                    <span className="truncate text-slate-600">
                      Banner: {customFields.headerBannerImageId ? customFields.headerBannerImageId : 'None'}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          setShowHeaderImagePicker((v) => (v === 'banner' ? null : 'banner'))
                        }
                        className="rounded border border-slate-200 bg-white px-2 py-0.5 font-medium text-slate-700 hover:bg-slate-100"
                      >
                        {showHeaderImagePicker === 'banner' ? 'Close' : 'Pick'}
                      </button>
                      {customFields.headerBannerImageId && (
                        <button
                          type="button"
                          onClick={() => updateCustomHeader('headerBannerImageId', '')}
                          className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-red-600 hover:bg-red-50"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px]">
                    <span className="truncate text-slate-600">
                      Logo: {customFields.headerLogoImageId ? customFields.headerLogoImageId : 'None'}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          setShowHeaderImagePicker((v) => (v === 'logo' ? null : 'logo'))
                        }
                        className="rounded border border-slate-200 bg-white px-2 py-0.5 font-medium text-slate-700 hover:bg-slate-100"
                      >
                        {showHeaderImagePicker === 'logo' ? 'Close' : 'Pick'}
                      </button>
                      {customFields.headerLogoImageId && (
                        <button
                          type="button"
                          onClick={() => updateCustomHeader('headerLogoImageId', '')}
                          className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-red-600 hover:bg-red-50"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {showHeaderImagePicker && (
                  <div className="rounded-md border border-slate-200 bg-slate-50 p-2">
                    <EmailImageLibrary
                      compact
                      kind={showHeaderImagePicker}
                      selectedId={
                        showHeaderImagePicker === 'banner'
                          ? customFields.headerBannerImageId
                          : customFields.headerLogoImageId
                      }
                      onSelect={(img) => {
                        updateCustomHeader(
                          showHeaderImagePicker === 'banner'
                            ? 'headerBannerImageId'
                            : 'headerLogoImageId',
                          img.id
                        );
                        setShowHeaderImagePicker(null);
                      }}
                    />
                  </div>
                )}

                <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-700">
                  <input
                    type="checkbox"
                    checked={Boolean(customFields.showHeaderName)}
                    onChange={(e) => updateCustomHeader('showHeaderName', e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-sky-600"
                  />
                  <span>Show organisation name in header</span>
                </label>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="text"
                    value={customFields.headerName || ''}
                    onChange={(e) => updateCustomHeader('headerName', e.target.value)}
                    placeholder="Header name"
                    className="w-full rounded border border-slate-200 px-2 py-1 text-xs"
                  />
                  <input
                    type="text"
                    value={customFields.headerTagline || ''}
                    onChange={(e) => updateCustomHeader('headerTagline', e.target.value)}
                    placeholder="Header tagline"
                    className="w-full rounded border border-slate-200 px-2 py-1 text-xs"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2">
                  <input
                    type="text"
                    value={saveThemeName}
                    onChange={(e) => setSaveThemeName(e.target.value)}
                    placeholder="New theme name..."
                    className="min-w-[160px] flex-1 rounded border border-slate-200 px-2 py-1 text-xs"
                  />
                  <button
                    type="button"
                    disabled={savingTheme}
                    onClick={handleSaveAsTheme}
                    className="inline-flex items-center gap-1 rounded border border-slate-300 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                  >
                    {savingTheme && <Loader2 className="h-3 w-3 animate-spin" />}
                    Save as theme
                  </button>
                </div>
                {saveThemeMsg && (
                  <p
                    className={`text-[11px] ${
                      saveThemeMsg.type === 'success' ? 'text-emerald-700' : 'text-red-600'
                    }`}
                  >
                    {saveThemeMsg.text}
                  </p>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {Boolean(spec.includeFooter) && (() => {
        const footerBase = getFooterBaseFields();
        const customFooter = {
          ...footerBase,
          ...currentFooterConfig.custom,
          socialLinks: {
            ...emptySocialLinks(),
            ...(footerBase.socialLinks || {}),
            ...(currentFooterConfig.custom.socialLinks || {}),
          },
        };
        const footerStyleVal: EmailThemeFooterStyle =
          customFooter.footerStyle && customFooter.footerStyle !== 'hidden'
            ? customFooter.footerStyle
            : 'beige';
        return (
          <div className="space-y-3 rounded-lg border border-slate-200 bg-white p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700">Card Footer</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => updateFooterConfig({ ...currentFooterConfig, mode: 'default' })}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    currentFooterConfig.mode === 'default'
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  Default footer
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateFooterConfig({
                      mode: 'custom',
                      custom:
                        Object.keys(currentFooterConfig.custom).length > 0
                          ? { ...footerBase, ...currentFooterConfig.custom }
                          : footerBase,
                    })
                  }
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    currentFooterConfig.mode === 'custom'
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  Customise
                </button>
              </div>
            </div>

            {currentFooterConfig.mode === 'default' ? (
              <p className="text-[11px] text-slate-500">
                Uses the selected theme&apos;s footer (warm beige if the theme hides its footer).
              </p>
            ) : (
              <div className="space-y-2.5 border-t border-slate-100 pt-2.5">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <label className="space-y-1 text-[11px] text-slate-600">
                    <span>Footer style</span>
                    <select
                      value={footerStyleVal}
                      onChange={(e) =>
                        updateCustomFooter('footerStyle', e.target.value as EmailThemeFooterStyle)
                      }
                      className="w-full rounded border border-slate-200 bg-white px-1.5 py-1 text-xs"
                    >
                      <option value="light">Light</option>
                      <option value="match_header">Match Header</option>
                      <option value="beige">Warm Beige</option>
                    </select>
                  </label>

                  <label className="space-y-1 text-[11px] text-slate-600">
                    <span>Background</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="color"
                        value={customFooter.footerBg || '#F3EFE9'}
                        onChange={(e) => updateCustomFooter('footerBg', e.target.value)}
                        className="h-7 w-8 shrink-0 cursor-pointer rounded border border-slate-200"
                      />
                      <input
                        type="text"
                        value={customFooter.footerBg || '#F3EFE9'}
                        onChange={(e) => updateCustomFooter('footerBg', e.target.value)}
                        className="min-w-0 flex-1 rounded border border-slate-200 px-1.5 py-1 font-mono text-[11px]"
                      />
                    </div>
                  </label>

                  <label className="space-y-1 text-[11px] text-slate-600">
                    <span>Text color</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="color"
                        value={customFooter.footerTextColor || '#5C5346'}
                        onChange={(e) => updateCustomFooter('footerTextColor', e.target.value)}
                        className="h-7 w-8 shrink-0 cursor-pointer rounded border border-slate-200"
                      />
                      <input
                        type="text"
                        value={customFooter.footerTextColor || '#5C5346'}
                        onChange={(e) => updateCustomFooter('footerTextColor', e.target.value)}
                        className="min-w-0 flex-1 rounded border border-slate-200 px-1.5 py-1 font-mono text-[11px]"
                      />
                    </div>
                  </label>
                </div>

                {/* Footer image picker */}
                <div className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px]">
                  <span className="truncate text-slate-600">
                    Footer image: {customFooter.footerImageId ? customFooter.footerImageId : 'None'}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setShowFooterImagePicker((v) => !v)}
                      className="rounded border border-slate-200 bg-white px-2 py-0.5 font-medium text-slate-700 hover:bg-slate-100"
                    >
                      {showFooterImagePicker ? 'Close' : 'Pick'}
                    </button>
                    {customFooter.footerImageId && (
                      <button
                        type="button"
                        onClick={() => updateCustomFooter('footerImageId', '')}
                        className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-red-600 hover:bg-red-50"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>

                {showFooterImagePicker && (
                  <div className="rounded-md border border-slate-200 bg-slate-50 p-2">
                    <EmailImageLibrary
                      compact
                      kind="footer"
                      selectedId={customFooter.footerImageId}
                      onSelect={(img) => {
                        updateCustomFooter('footerImageId', img.id);
                        setShowFooterImagePicker(false);
                      }}
                    />
                  </div>
                )}

                <textarea
                  rows={2}
                  value={customFooter.footerText || ''}
                  onChange={(e) => updateCustomFooter('footerText', e.target.value)}
                  placeholder="Footer note (leave blank to clear)"
                  className="w-full rounded border border-slate-200 px-2 py-1 text-xs"
                />

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="text"
                    value={customFooter.copyrightLine || ''}
                    onChange={(e) => updateCustomFooter('copyrightLine', e.target.value)}
                    placeholder="Copyright line (leave blank to clear)"
                    className="w-full rounded border border-slate-200 px-2 py-1 text-xs"
                  />
                  <input
                    type="text"
                    value={customFooter.postalAddress || ''}
                    onChange={(e) => updateCustomFooter('postalAddress', e.target.value)}
                    placeholder="Postal address (leave blank to clear)"
                    className="w-full rounded border border-slate-200 px-2 py-1 text-xs"
                  />
                </div>

                <input
                  type="url"
                  value={customFooter.mapUrl || ''}
                  onChange={(e) => updateCustomFooter('mapUrl', e.target.value)}
                  placeholder="Map link URL (https://..., leave blank to clear)"
                  className="w-full rounded border border-slate-200 px-2 py-1 text-xs"
                />

                <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-700">
                  <input
                    type="checkbox"
                    checked={Boolean(customFooter.showSocialIcons)}
                    onChange={(e) => updateCustomFooter('showSocialIcons', e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-sky-600"
                  />
                  <span>Show social links</span>
                </label>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {SOCIAL_LINK_FIELDS.map(({ key, label, placeholder }) => (
                    <label key={key} className="space-y-0.5 text-[11px] text-slate-600">
                      <span>{label}</span>
                      <input
                        type="url"
                        value={customFooter.socialLinks?.[key] || ''}
                        onChange={(e) => updateCustomFooterSocial(key, e.target.value)}
                        placeholder={placeholder}
                        className="w-full rounded border border-slate-200 px-2 py-1 text-xs"
                      />
                    </label>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2">
                  <input
                    type="text"
                    value={saveThemeName}
                    onChange={(e) => setSaveThemeName(e.target.value)}
                    placeholder="New theme name..."
                    className="min-w-[160px] flex-1 rounded border border-slate-200 px-2 py-1 text-xs"
                  />
                  <button
                    type="button"
                    disabled={savingTheme}
                    onClick={handleSaveAsTheme}
                    className="inline-flex items-center gap-1 rounded border border-slate-300 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                  >
                    {savingTheme && <Loader2 className="h-3 w-3 animate-spin" />}
                    Save as theme
                  </button>
                </div>
                {saveThemeMsg && (
                  <p
                    className={`text-[11px] ${
                      saveThemeMsg.type === 'success' ? 'text-emerald-700' : 'text-red-600'
                    }`}
                  >
                    {saveThemeMsg.text}
                  </p>
                )}
              </div>
            )}
          </div>
        );
      })()}

      <p className="text-[11px] text-slate-500">
        Greeting cards omit automated-mail and ownership lines by default and flatten image + text into a single PNG/JPG before sending.
      </p>

      <div className={`grid gap-4 ${compact ? 'grid-cols-1' : 'grid-cols-1 lg:grid-cols-2'}`}>
        {/* Left column: Controls */}
        <div className="space-y-3">
          {/* Background / Card Image */}
          <div className="space-y-2 rounded-lg border border-slate-200 bg-white p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <ImageIcon className="h-3.5 w-3.5 text-slate-400" />
                {spec.mode === 'image_only' ? 'Card Image' : 'Background Image (optional)'}
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={(e) => handleUploadLocal(e.target.files?.[0])}
                />
                <button
                  type="button"
                  onClick={() => setShowLibrary((v) => !v)}
                  className="rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                >
                  {showLibrary ? 'Hide Library' : 'Choose from Library'}
                </button>
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Upload className="h-3 w-3" /> Upload
                </button>
                {hasImage && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedImageName('');
                      updateSpec({ backgroundImageId: undefined, backgroundImageDataUrl: undefined });
                    }}
                    className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                    title="Clear image"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            {hasImage && currentThumbSrc && (
              <div className="flex items-center gap-2.5 rounded-md border border-slate-100 bg-slate-50 p-2">
                <img
                  src={currentThumbSrc}
                  alt="Selected card background"
                  className="h-12 w-12 rounded border border-slate-200 object-cover"
                />
                <span className="truncate text-xs text-slate-600">
                  {selectedImageName || spec.backgroundImageId || 'Uploaded image'}
                </span>
              </div>
            )}

            {showLibrary && (
              <div className="rounded-md border border-slate-200 bg-slate-50 p-2">
                <EmailImageLibrary
                  compact
                  selectedId={spec.backgroundImageId}
                  onSelect={(img) => {
                    setSelectedImageName(img.name);
                    updateSpec({ backgroundImageId: img.id, backgroundImageDataUrl: undefined });
                    setShowLibrary(false);
                  }}
                />
              </div>
            )}
          </div>

          {/* Text content (background_text mode) */}
          {spec.mode === 'background_text' && (
            <div className="space-y-2.5 rounded-lg border border-slate-200 bg-white p-3">
              <div className="text-xs font-semibold text-slate-700">Card Text</div>
              <input
                type="text"
                value={spec.title || ''}
                onChange={(e) => updateSpec({ title: e.target.value })}
                placeholder="Headline (e.g. Season's Greetings!)"
                className="w-full rounded-md border border-slate-200 px-2.5 py-1.5 text-xs focus:border-sky-500 focus:outline-none"
              />
              <textarea
                rows={3}
                value={spec.body || ''}
                onChange={(e) => updateSpec({ body: e.target.value })}
                placeholder="Message body (supports multiple lines)..."
                className="w-full rounded-md border border-slate-200 px-2.5 py-1.5 text-xs focus:border-sky-500 focus:outline-none"
              />
              <input
                type="text"
                value={spec.signature || ''}
                onChange={(e) => updateSpec({ signature: e.target.value })}
                placeholder="Signature (optional, e.g. — Team LEADS)"
                className="w-full rounded-md border border-slate-200 px-2.5 py-1.5 text-xs focus:border-sky-500 focus:outline-none"
              />

              <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-4">
                <label className="space-y-1 text-[11px] text-slate-600">
                  <span>Background</span>
                  <input
                    type="color"
                    value={spec.backgroundColor || '#0f172a'}
                    onChange={(e) => updateSpec({ backgroundColor: e.target.value })}
                    className="h-7 w-full cursor-pointer rounded border border-slate-200"
                  />
                </label>
                <label className="space-y-1 text-[11px] text-slate-600">
                  <span>Title color</span>
                  <input
                    type="color"
                    value={spec.titleColor || '#ffffff'}
                    onChange={(e) => updateSpec({ titleColor: e.target.value })}
                    className="h-7 w-full cursor-pointer rounded border border-slate-200"
                  />
                </label>
                <label className="space-y-1 text-[11px] text-slate-600">
                  <span>Text color</span>
                  <input
                    type="color"
                    value={spec.textColor || '#f8fafc'}
                    onChange={(e) => updateSpec({ textColor: e.target.value })}
                    className="h-7 w-full cursor-pointer rounded border border-slate-200"
                  />
                </label>
                <label className="space-y-1 text-[11px] text-slate-600">
                  <span>Button bg</span>
                  <input
                    type="color"
                    value={spec.buttonBg || '#0284c7'}
                    onChange={(e) => updateSpec({ buttonBg: e.target.value })}
                    className="h-7 w-full cursor-pointer rounded border border-slate-200"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <label className="space-y-1 text-[11px] text-slate-600">
                  <span>Align</span>
                  <select
                    value={spec.textAlign || 'center'}
                    onChange={(e) => updateSpec({ textAlign: e.target.value as GreetingCardTextAlign })}
                    className="w-full rounded border border-slate-200 bg-white px-1.5 py-1 text-xs"
                  >
                    <option value="left">Left</option>
                    <option value="center">Center</option>
                    <option value="right">Right</option>
                  </select>
                </label>
                <label className="space-y-1 text-[11px] text-slate-600">
                  <span>Vertical</span>
                  <select
                    value={spec.verticalAlign || 'center'}
                    onChange={(e) => updateSpec({ verticalAlign: e.target.value as GreetingCardVerticalAlign })}
                    className="w-full rounded border border-slate-200 bg-white px-1.5 py-1 text-xs"
                  >
                    <option value="top">Top</option>
                    <option value="center">Center</option>
                    <option value="bottom">Bottom</option>
                  </select>
                </label>
                <label className="space-y-1 text-[11px] text-slate-600">
                  <span>Font px</span>
                  <input
                    type="number"
                    min={11}
                    max={36}
                    value={spec.fontSize ?? 16}
                    onChange={(e) => updateSpec({ fontSize: Number(e.target.value) })}
                    className="w-full rounded border border-slate-200 px-1.5 py-1 text-xs"
                  />
                </label>
                <label className="space-y-1 text-[11px] text-slate-600">
                  <span>Button text</span>
                  <input
                    type="color"
                    value={spec.buttonTextColor || '#ffffff'}
                    onChange={(e) => updateSpec({ buttonTextColor: e.target.value })}
                    className="h-7 w-full cursor-pointer rounded border border-slate-200"
                  />
                </label>
              </div>

              <label className="block space-y-1 text-[11px] text-slate-600">
                <div className="flex justify-between">
                  <span>Overlay opacity</span>
                  <span>{Math.round((spec.overlayOpacity ?? 0.35) * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={0.95}
                  step={0.05}
                  value={spec.overlayOpacity ?? 0.35}
                  onChange={(e) => updateSpec({ overlayOpacity: Number(e.target.value) })}
                  className="w-full"
                />
              </label>
            </div>
          )}

          {/* Output options */}
          <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-200 bg-white p-3 sm:grid-cols-4">
            <label className="space-y-1 text-[11px] text-slate-600">
              <span>Width px</span>
              <input
                type="number"
                min={320}
                max={1200}
                value={spec.width ?? 580}
                onChange={(e) => updateSpec({ width: Number(e.target.value) })}
                className="w-full rounded border border-slate-200 px-1.5 py-1 text-xs"
              />
            </label>
            <label className="space-y-1 text-[11px] text-slate-600">
              <span>Height px</span>
              <input
                type="number"
                min={200}
                max={2000}
                disabled={spec.mode === 'image_only' && hasImage}
                value={spec.height ?? 720}
                onChange={(e) => updateSpec({ height: Number(e.target.value) })}
                className="w-full rounded border border-slate-200 px-1.5 py-1 text-xs disabled:bg-slate-100"
              />
            </label>
            <label className="space-y-1 text-[11px] text-slate-600">
              <span>Format</span>
              <select
                value={spec.format || 'png'}
                onChange={(e) => updateSpec({ format: e.target.value as GreetingCardFormat })}
                className="w-full rounded border border-slate-200 bg-white px-1.5 py-1 text-xs"
              >
                <option value="png">PNG</option>
                <option value="jpeg">JPG</option>
              </select>
            </label>
            <label className="space-y-1 text-[11px] text-slate-600">
              <span>Alt text</span>
              <input
                type="text"
                value={spec.altText || ''}
                onChange={(e) => updateSpec({ altText: e.target.value })}
                placeholder="Greeting Card"
                className="w-full rounded border border-slate-200 px-1.5 py-1 text-xs"
              />
            </label>
          </div>

          {/* Clickable Links */}
          <div className="space-y-2 rounded-lg border border-slate-200 bg-white p-3">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <Link2 className="h-3.5 w-3.5 text-slate-400" />
                Clickable Links ({links.length})
              </span>
              <button
                type="button"
                onClick={handleAddLink}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                <Plus className="h-3 w-3" /> Add link
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              1 link makes the whole card clickable; 2+ links slice the card into clickable bands.
            </p>

            {links.map((link, idx) => (
              <div key={idx} className="space-y-1.5 rounded-md border border-slate-100 bg-slate-50 p-2">
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={link.label}
                    onChange={(e) => handleUpdateLink(idx, { label: e.target.value })}
                    placeholder="Button label (optional)"
                    className="w-1/3 rounded border border-slate-200 bg-white px-2 py-1 text-xs"
                  />
                  <input
                    type="url"
                    value={link.url}
                    onChange={(e) => handleUpdateLink(idx, { url: e.target.value })}
                    placeholder="https://example.com"
                    className="min-w-0 flex-1 rounded border border-slate-200 bg-white px-2 py-1 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveLink(idx)}
                    className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                    title="Remove link"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
                {distinctLinkCount >= 2 && (
                  <div className="flex items-center gap-2 text-[11px] text-slate-600">
                    <span>Slice band:</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      placeholder="Start %"
                      value={link.yStartRatio !== undefined ? Math.round(link.yStartRatio * 100) : ''}
                      onChange={(e) =>
                        handleUpdateLink(idx, {
                          yStartRatio: e.target.value === '' ? undefined : Math.min(100, Math.max(0, Number(e.target.value))) / 100,
                        })
                      }
                      className="w-20 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px]"
                    />
                    <span>to</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      placeholder="End %"
                      value={link.yEndRatio !== undefined ? Math.round(link.yEndRatio * 100) : ''}
                      onChange={(e) =>
                        handleUpdateLink(idx, {
                          yEndRatio: e.target.value === '' ? undefined : Math.min(100, Math.max(0, Number(e.target.value))) / 100,
                        })
                      }
                      className="w-20 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px]"
                    />
                    <span className="text-slate-400">(auto-split if blank)</span>
                  </div>
                )}
              </div>
            ))}
          </div>

          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={flattening}
              onClick={handleFlatten}
              className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {flattening ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Layers className="h-3.5 w-3.5" />}
              Flatten & Preview
            </button>
            {preview && onApply && (
              <button
                type="button"
                onClick={() => onApply(preview)}
                className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-700"
              >
                <Check className="h-3.5 w-3.5" />
                Use This Card
              </button>
            )}
          </div>
        </div>

        {/* Right column: Flattened preview */}
        <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-700">
              Flattened Preview
              {preview && (
                <span className="ml-2 font-normal text-slate-500">
                  {preview.width}×{preview.height}px · {preview.slices.length}{' '}
                  {preview.slices.length === 1 ? 'image' : 'slices'}
                </span>
              )}
            </span>
            {preview && (
              <button
                type="button"
                onClick={() => setShowHtml((v) => !v)}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100"
              >
                <Code2 className="h-3 w-3" /> {showHtml ? 'Visual' : 'HTML'}
              </button>
            )}
          </div>

          {!preview ? (
            <div className="flex min-h-[260px] flex-col items-center justify-center rounded-md border border-dashed border-slate-300 bg-white px-6 text-center text-xs text-slate-500">
              <Layers className="mb-2 h-6 w-6 text-slate-300" />
              Click <strong>Flatten & Preview</strong> to render the exact PNG/JPG sent to email clients.
            </div>
          ) : showHtml ? (
            <pre className="max-h-[480px] overflow-auto rounded-md border border-slate-200 bg-slate-900 p-3 text-[11px] text-slate-100">
              {preview.html}
            </pre>
          ) : (
            <div className="space-y-2">
              <div className="mx-auto overflow-hidden rounded-md border border-slate-200 bg-white shadow-sm" style={{ maxWidth: preview.width }}>
                {preview.slices.map((s, idx) => (
                  <div key={s.cid} className="relative">
                    <img
                      src={`data:${s.contentType};base64,${s.contentBase64}`}
                      alt={s.label || preview.altText}
                      className="block w-full"
                    />
                    {(preview.slices.length > 1 || s.url) && (
                      <div className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-slate-900/75 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm">
                        {preview.slices.length > 1 ? `Slice ${idx + 1}/${preview.slices.length} · ${s.height}px` : 'Full-card link'}
                        {s.url ? ` → ${s.url}` : ''}
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {preview.slices.some((s) => s.url) && (
                <div className="flex flex-wrap justify-center gap-x-3 gap-y-1 text-[11px] text-sky-700">
                  {preview.slices
                    .filter((s) => s.url)
                    .map((s) => (
                      <a
                        key={s.cid}
                        href={s.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline"
                      >
                        {s.label || s.url}
                      </a>
                    ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default GreetingCardComposer;
