'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Image as ImageIcon,
  Loader2,
  Monitor,
  Palette,
  Plus,
  RotateCcw,
  Save,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import { authHeaders } from '@/lib/local-data';
import {
  DEFAULT_EMAIL_THEME_CONFIG,
  ORIGINAL_THEME_ID,
  SAFE_EMAIL_FONT_STACKS,
  getBuiltInThemes,
  isBuiltInThemeId,
  type EmailTheme,
  type EmailThemeAlignment,
  type EmailThemeConfig,
  type EmailThemeFooterStyle,
  type EmailThemeHeaderStyle,
  type EmailThemeSocialLinks,
} from '@/lib/email-themes';
import type { EmailCategory } from '@/lib/email-service';
import { getEmailImageUrl, type EmailImage } from '@/lib/email-images';
import { EmailImageLibrary } from '@/components/email-image-library';
import { ThemePreview } from '@/components/theme-preview';

const EMAIL_CATEGORIES: ReadonlyArray<{ key: EmailCategory; label: string }> = [
  { key: 'AUTH_OTP', label: 'Auth OTP' },
  { key: 'ANNOUNCEMENT', label: 'Announcement' },
  { key: 'TASK_ASSIGNMENT', label: 'Task Assignment' },
  { key: 'TASK_DEADLINE_REMINDER', label: 'Task Deadline Reminder' },
  { key: 'EVENT_ROSTER', label: 'Event Roster' },
  { key: 'SYSTEM', label: 'System' },
  { key: 'DIRECT_MESSAGE', label: 'Direct Message' },
  { key: 'GUEST_INVITE', label: 'Guest Invite' },
  { key: 'ACCOUNT_ACTIVATION', label: 'Account Activation' },
  { key: 'BIRTHDAY', label: 'Birthday' },
  { key: 'EVENT_REPORT_APPROVAL', label: 'Event Report Approval' },
  { key: 'DESIGN_APPROVAL', label: 'Design Approval' },
  { key: 'APPROVAL_REQUEST', label: 'Approval Request' },
  { key: 'EVENT_PASS', label: 'Event Pass' },
  { key: 'EVENT_INVITATION', label: 'Event Invitation' },
  { key: 'PROCUREMENT_DECISION', label: 'Procurement Decision' },
  { key: 'GROUP_POLICY_GRANT', label: 'Group Policy Grant' },
  { key: 'PROPOSAL', label: 'Proposal' },
  { key: 'CERTIFICATE', label: 'Certificate' },
];

type EditorSection = 'frame' | 'typography' | 'header' | 'title' | 'footer';
type ImagePickerTarget = null | 'logo' | 'banner' | 'footer';

const SOCIAL_FIELDS: ReadonlyArray<{ key: keyof EmailThemeSocialLinks; label: string; placeholder: string }> = [
  { key: 'website', label: 'Website', placeholder: 'https://example.org' },
  { key: 'linkedin', label: 'LinkedIn', placeholder: 'https://linkedin.com/...' },
  { key: 'facebook', label: 'Facebook', placeholder: 'https://facebook.com/...' },
  { key: 'instagram', label: 'Instagram', placeholder: 'https://instagram.com/...' },
  { key: 'twitter', label: 'Twitter / X', placeholder: 'https://x.com/...' },
  { key: 'youtube', label: 'YouTube', placeholder: 'https://youtube.com/...' },
];

function cloneTheme(t: EmailTheme): EmailTheme {
  return { ...t, socialLinks: { ...(t.socialLinks || {}) } };
}

function ColorInput({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const swatchValue = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value) ? value : '#000000';
  return (
    <label className="space-y-1 block">
      <span className="text-[11px] font-medium text-theme-text-secondary block">{label}</span>
      <div className="flex items-center gap-2">
        <input
          type="color"
          disabled={disabled}
          value={swatchValue.length === 4 ? `#${swatchValue[1]}${swatchValue[1]}${swatchValue[2]}${swatchValue[2]}${swatchValue[3]}${swatchValue[3]}` : swatchValue}
          onChange={(e) => onChange(e.target.value)}
          className="h-8 w-9 rounded-lg border border-theme-card-border bg-transparent cursor-pointer disabled:opacity-50 shrink-0"
        />
        <input
          type="text"
          disabled={disabled}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-full px-2.5 py-1.5 bg-theme-background/40 border border-theme-card-border rounded-lg text-xs font-mono text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
        />
      </div>
    </label>
  );
}

function NumberInput({
  label,
  value,
  min,
  max,
  suffix = 'px',
  onChange,
  disabled,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  suffix?: string;
  onChange: (v: number) => void;
  disabled?: boolean;
}) {
  return (
    <label className="space-y-1 block">
      <span className="text-[11px] font-medium text-theme-text-secondary block">
        {label} ({value}{suffix})
      </span>
      <div className="flex items-center gap-2">
        <input
          type="range"
          min={min}
          max={max}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(Number(e.target.value))}
          className="w-full accent-sky-500 disabled:opacity-50"
        />
        <input
          type="number"
          min={min}
          max={max}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(Math.min(max, Math.max(min, Number(e.target.value) || min)))}
          className="w-16 px-2 py-1 bg-theme-background/40 border border-theme-card-border rounded-lg text-xs text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
        />
      </div>
    </label>
  );
}

export function ThemeDesigner() {
  const [themes, setThemes] = useState<EmailTheme[]>(() => getBuiltInThemes());
  const [config, setConfig] = useState<EmailThemeConfig>(DEFAULT_EMAIL_THEME_CONFIG);
  const [selectedId, setSelectedId] = useState<string>(ORIGINAL_THEME_ID);
  const [draft, setDraft] = useState<EmailTheme>(() => cloneTheme(getBuiltInThemes()[0]));
  const [activeSection, setActiveSection] = useState<EditorSection>('frame');
  const [previewDesktop, setPreviewDesktop] = useState(true);
  const [imagePickerTarget, setImagePickerTarget] = useState<ImagePickerTarget>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [saveAsName, setSaveAsName] = useState('');
  const [showSaveAs, setShowSaveAs] = useState(false);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const flash = (type: 'success' | 'error', text: string) => {
    setNotice({ type, text });
    setTimeout(() => setNotice(null), 4500);
  };

  const loadThemes = useCallback(async (keepId?: string) => {
    setLoading(true);
    try {
      const res = await fetch('/api/email/themes', { headers: authHeaders(), cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to load themes.');
      const nextThemes: EmailTheme[] = Array.isArray(data.themes) ? data.themes : getBuiltInThemes();
      const nextConfig: EmailThemeConfig = data.config || DEFAULT_EMAIL_THEME_CONFIG;
      setThemes(nextThemes);
      setConfig(nextConfig);

      const targetId = keepId || nextConfig.defaultThemeId || ORIGINAL_THEME_ID;
      const found = nextThemes.find((t) => t.id === targetId) || nextThemes[0];
      if (found) {
        setSelectedId(found.id);
        setDraft(cloneTheme(found));
      }
    } catch (err: any) {
      flash('error', err?.message || 'Failed to load themes.');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadImageUrls = useCallback(async () => {
    try {
      const res = await fetch('/api/email/images', { headers: authHeaders(), cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !Array.isArray(data.images)) return;
      const map: Record<string, string> = {};
      for (const img of data.images as Array<EmailImage & { url?: string }>) {
        if (img?.id && img.url) map[img.id] = img.url;
      }
      setImageUrls(map);
    } catch {
      /* ignore preview URL map fetch errors */
    }
  }, []);

  useEffect(() => {
    loadThemes();
    loadImageUrls();
  }, [loadThemes, loadImageUrls]);

  const isBuiltIn = isBuiltInThemeId(draft.id) || Boolean(draft.builtIn);

  const updateDraft = <K extends keyof EmailTheme>(key: K, value: EmailTheme[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const updateSocial = (key: keyof EmailThemeSocialLinks, value: string) => {
    setDraft((prev) => ({
      ...prev,
      socialLinks: { ...(prev.socialLinks || {}), [key]: value },
    }));
  };

  const selectTheme = (theme: EmailTheme) => {
    setSelectedId(theme.id);
    setDraft(cloneTheme(theme));
    setShowSaveAs(false);
  };

  const saveThemePayload = async (themePayload: EmailTheme, asNew: boolean) => {
    setSaving(true);
    try {
      const payload = asNew
        ? { ...themePayload, id: undefined, builtIn: false, isOriginal: false }
        : themePayload;
      const res = await fetch('/api/email/themes', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ theme: payload }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not save theme.');
      setThemes(data.themes || themes);
      if (data.config) setConfig(data.config);
      if (data.theme) {
        setSelectedId(data.theme.id);
        setDraft(cloneTheme(data.theme));
      }
      setShowSaveAs(false);
      setSaveAsName('');
      flash('success', asNew ? `Created theme "${data.theme?.name}".` : `Saved "${data.theme?.name}".`);
    } catch (err: any) {
      flash('error', err?.message || 'Could not save theme.');
    } finally {
      setSaving(false);
    }
  };

  const handleDuplicate = async (source: EmailTheme) => {
    const copy: EmailTheme = {
      ...cloneTheme(source),
      id: '',
      name: `${source.name} (Copy)`.slice(0, 80),
      builtIn: false,
      isOriginal: false,
    };
    await saveThemePayload(copy, true);
  };

  const handleCreateNew = async () => {
    const original = themes.find((t) => t.id === ORIGINAL_THEME_ID) || getBuiltInThemes()[0];
    const fresh: EmailTheme = {
      ...cloneTheme(original),
      id: '',
      name: 'New Custom Theme',
      description: 'Custom look-only email template.',
      builtIn: false,
      isOriginal: false,
    };
    await saveThemePayload(fresh, true);
  };

  const handleDeleteTheme = async (theme: EmailTheme) => {
    if (isBuiltInThemeId(theme.id)) return;
    if (!window.confirm(`Delete custom theme "${theme.name}"? Any category using it will revert to the original theme.`)) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/email/themes?id=${encodeURIComponent(theme.id)}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Delete failed.');
      const nextThemes: EmailTheme[] = data.themes || getBuiltInThemes();
      setThemes(nextThemes);
      if (data.config) setConfig(data.config);
      if (selectedId === theme.id) {
        const fallback = nextThemes[0] || getBuiltInThemes()[0];
        setSelectedId(fallback.id);
        setDraft(cloneTheme(fallback));
      }
      flash('success', `Deleted theme "${theme.name}".`);
    } catch (err: any) {
      flash('error', err?.message || 'Delete failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreOriginal = async () => {
    if (!window.confirm('Restore the original ERP theme as the default and clear all per-category theme overrides?')) return;
    setSavingConfig(true);
    try {
      const res = await fetch('/api/email/themes', {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'restore_original' }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not restore original default.');
      setConfig(data.config || DEFAULT_EMAIL_THEME_CONFIG);
      if (Array.isArray(data.themes)) setThemes(data.themes);
      const original = (data.themes || themes).find((t: EmailTheme) => t.id === ORIGINAL_THEME_ID);
      if (original) selectTheme(original);
      flash('success', 'Original ERP theme restored as default.');
    } catch (err: any) {
      flash('error', err?.message || 'Could not restore original default.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      const res = await fetch('/api/email/themes', {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ config }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not save default assignments.');
      setConfig(data.config || config);
      flash('success', 'Default and per-category theme assignments saved.');
    } catch (err: any) {
      flash('error', err?.message || 'Could not save default assignments.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSelectImage = (img: EmailImage & { url?: string }) => {
    if (img.url) {
      setImageUrls((prev) => ({ ...prev, [img.id]: img.url! }));
    }
    if (imagePickerTarget === 'logo') updateDraft('headerLogoImageId', img.id);
    if (imagePickerTarget === 'banner') updateDraft('headerBannerImageId', img.id);
    if (imagePickerTarget === 'footer') updateDraft('footerImageId', img.id);
    setImagePickerTarget(null);
    loadImageUrls();
  };

  const builtIns = useMemo(() => themes.filter((t) => t.builtIn), [themes]);
  const customs = useMemo(() => themes.filter((t) => !t.builtIn), [themes]);

  const sectionTabs: Array<{ id: EditorSection; label: string }> = [
    { id: 'frame', label: 'Frame' },
    { id: 'typography', label: 'Typography' },
    { id: 'header', label: 'Header' },
    { id: 'title', label: 'Title & Badge' },
    { id: 'footer', label: 'Footer' },
  ];

  const renderImageField = (
    label: string,
    target: 'logo' | 'banner' | 'footer',
    imageId?: string
  ) => (
    <div className="space-y-1.5">
      <span className="text-[11px] font-medium text-theme-text-secondary block">{label}</span>
      <div className="flex items-center gap-2">
        <div className="h-10 w-16 rounded-lg border border-theme-card-border bg-theme-background/40 flex items-center justify-center overflow-hidden shrink-0">
          {imageId ? (
            <img src={imageUrls[imageId] || getEmailImageUrl(imageId)} alt={label} className="max-h-full max-w-full object-contain" />
          ) : (
            <ImageIcon className="h-4 w-4 text-theme-text-secondary opacity-50" />
          )}
        </div>
        <button
          type="button"
          disabled={isBuiltIn}
          onClick={() => setImagePickerTarget(target)}
          className="px-2.5 py-1.5 bg-theme-border/20 hover:bg-theme-border/35 text-theme-text-primary rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-50"
        >
          {imageId ? 'Change' : 'Pick Image'}
        </button>
        {imageId && !isBuiltIn && (
          <button
            type="button"
            onClick={() => {
              if (target === 'logo') updateDraft('headerLogoImageId', '');
              if (target === 'banner') updateDraft('headerBannerImageId', '');
              if (target === 'footer') updateDraft('footerImageId', '');
            }}
            className="px-2 py-1.5 text-danger hover:bg-danger/10 rounded-lg text-xs cursor-pointer"
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      {notice && (
        <div
          className={`p-3.5 rounded-2xl text-xs font-semibold border ${
            notice.type === 'success'
              ? 'bg-success/15 border-success/30 text-theme-text-primary'
              : 'bg-danger/15 border-danger/30 text-theme-text-primary'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* Template Library Gallery */}
      <div className="glass-panel p-6 rounded-3xl border border-theme-card-border space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-theme-text-primary flex items-center gap-2">
              <Palette className="h-4 w-4 text-accent" />
              Email Theme Library
            </h3>
            <p className="text-xs text-theme-text-secondary">
              Themes store appearance only (colors, fonts, headers, footers) — never email body or subject text.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={handleRestoreOriginal}
              disabled={savingConfig}
              className="px-3 py-1.5 bg-amber-500/15 hover:bg-amber-500/25 text-amber-400 border border-amber-500/30 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Restore Original Default
            </button>
            <button
              type="button"
              onClick={handleCreateNew}
              disabled={saving}
              className="px-3 py-1.5 bg-accent hover:bg-primary-light text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              New Theme
            </button>
          </div>
        </div>

        {loading ? (
          <div className="flex items-center gap-2 text-xs text-theme-text-secondary py-6">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading themes...
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {[...builtIns, ...customs].map((t) => {
              const active = selectedId === t.id;
              const isDefault = config.defaultThemeId === t.id;
              return (
                <div
                  key={t.id}
                  onClick={() => selectTheme(t)}
                  className={`p-3 rounded-2xl border transition-all cursor-pointer space-y-2.5 ${
                    active
                      ? 'border-accent bg-accent/10 ring-1 ring-accent/30'
                      : 'border-theme-card-border bg-theme-background/30 hover:border-accent/50'
                  }`}
                >
                  {/* Color swatch bar */}
                  <div className="h-9 rounded-xl overflow-hidden flex border border-theme-border/30">
                    <div className="flex-1" style={{ background: t.pageBg }} title="Page bg" />
                    <div className="flex-1" style={{ background: t.headerBg }} title="Header bg" />
                    <div className="flex-1" style={{ background: t.accentColor }} title="Accent" />
                    <div className="flex-1" style={{ background: t.footerBg }} title="Footer bg" />
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-bold text-theme-text-primary truncate">{t.name}</span>
                      {t.isOriginal && (
                        <span className="px-1.5 py-0.5 text-[9px] font-bold rounded bg-accent/15 text-accent">Original</span>
                      )}
                      {t.builtIn && !t.isOriginal && (
                        <span className="px-1.5 py-0.5 text-[9px] font-bold rounded bg-theme-border/30 text-theme-text-secondary">Built-in</span>
                      )}
                      {isDefault && (
                        <span className="px-1.5 py-0.5 text-[9px] font-bold rounded bg-success/15 text-success inline-flex items-center gap-0.5">
                          <Check className="h-2.5 w-2.5" /> Default
                        </span>
                      )}
                    </div>
                    {t.description && (
                      <p className="text-[10px] text-theme-text-secondary line-clamp-2">{t.description}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 pt-1" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={() => handleDuplicate(t)}
                      disabled={saving}
                      className="px-2 py-1 rounded-lg bg-theme-border/20 hover:bg-theme-border/35 text-[10px] font-semibold text-theme-text-primary inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <Copy className="h-3 w-3" /> Clone
                    </button>
                    {!t.builtIn && (
                      <button
                        type="button"
                        onClick={() => handleDeleteTheme(t)}
                        disabled={saving}
                        className="px-2 py-1 rounded-lg text-[10px] font-semibold text-danger hover:bg-danger/10 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" /> Delete
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Editor + Live Preview */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="xl:col-span-5 glass-panel p-5 rounded-3xl border border-theme-card-border space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-theme-border/20 pb-3">
            <div className="min-w-0">
              <h4 className="text-sm font-bold text-theme-text-primary truncate">{draft.name}</h4>
              <p className="text-[11px] text-theme-text-secondary">
                {isBuiltIn ? 'Built-in theme (read-only). Clone it to customize.' : 'Custom theme — edit fields and save.'}
              </p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {isBuiltIn ? (
                <button
                  type="button"
                  onClick={() => handleDuplicate(draft)}
                  disabled={saving}
                  className="px-3 py-1.5 bg-accent hover:bg-primary-light text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Copy className="h-3.5 w-3.5" /> Duplicate to Edit
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setShowSaveAs((v) => !v)}
                    className="px-2.5 py-1.5 bg-theme-border/20 hover:bg-theme-border/35 text-theme-text-primary rounded-xl text-xs font-semibold cursor-pointer"
                  >
                    Save As…
                  </button>
                  <button
                    type="button"
                    onClick={() => saveThemePayload(draft, false)}
                    disabled={saving}
                    className="px-3 py-1.5 bg-accent hover:bg-primary-light text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    Save
                  </button>
                </>
              )}
            </div>
          </div>

          {showSaveAs && (
            <div className="flex items-center gap-2 p-2.5 rounded-xl bg-theme-background/40 border border-theme-card-border">
              <input
                type="text"
                value={saveAsName}
                onChange={(e) => setSaveAsName(e.target.value)}
                placeholder="New template name..."
                className="flex-1 px-2.5 py-1.5 bg-theme-background/60 border border-theme-card-border rounded-lg text-xs text-theme-text-primary focus:outline-none focus:border-accent"
              />
              <button
                type="button"
                disabled={saving || !saveAsName.trim()}
                onClick={() => saveThemePayload({ ...draft, name: saveAsName.trim() }, true)}
                className="px-3 py-1.5 bg-accent text-white rounded-lg text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                Create
              </button>
            </div>
          )}

          {/* Section Switcher */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {sectionTabs.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setActiveSection(s.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold cursor-pointer transition-all ${
                  activeSection === s.id
                    ? 'bg-accent text-white'
                    : 'bg-theme-border/15 text-theme-text-secondary hover:bg-theme-border/30'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>

          {/* Section Controls */}
          <div className="space-y-3.5 text-xs pt-1 max-h-[560px] overflow-y-auto pr-1">
            {activeSection === 'frame' && (
              <>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Theme Name</span>
                  <input
                    type="text"
                    disabled={isBuiltIn}
                    value={draft.name}
                    onChange={(e) => updateDraft('name', e.target.value)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Description</span>
                  <input
                    type="text"
                    disabled={isBuiltIn}
                    value={draft.description || ''}
                    onChange={(e) => updateDraft('description', e.target.value)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <ColorInput label="Page Background" value={draft.pageBg} onChange={(v) => updateDraft('pageBg', v)} disabled={isBuiltIn} />
                  <ColorInput label="Card Background" value={draft.cardBg} onChange={(v) => updateDraft('cardBg', v)} disabled={isBuiltIn} />
                  <ColorInput label="Card Border Color" value={draft.cardBorderColor} onChange={(v) => updateDraft('cardBorderColor', v)} disabled={isBuiltIn} />
                </div>
                <NumberInput label="Card Border Width" value={draft.cardBorderWidth} min={0} max={8} onChange={(v) => updateDraft('cardBorderWidth', v)} disabled={isBuiltIn} />
                <NumberInput label="Card Corner Radius" value={draft.cardRadius} min={0} max={32} onChange={(v) => updateDraft('cardRadius', v)} disabled={isBuiltIn} />
                <NumberInput label="Card Max Width" value={draft.maxWidth} min={400} max={900} onChange={(v) => updateDraft('maxWidth', v)} disabled={isBuiltIn} />
                <NumberInput label="Body Padding" value={draft.bodyPadding} min={0} max={64} onChange={(v) => updateDraft('bodyPadding', v)} disabled={isBuiltIn} />
              </>
            )}

            {activeSection === 'typography' && (
              <>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Email-Safe Font Stack</span>
                  <select
                    disabled={isBuiltIn}
                    value={draft.fontFamily}
                    onChange={(e) => updateDraft('fontFamily', e.target.value)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  >
                    {SAFE_EMAIL_FONT_STACKS.map((f) => (
                      <option key={f.value} value={f.value}>{f.label}</option>
                    ))}
                  </select>
                </label>
                <NumberInput label="Base Font Size" value={draft.fontSize} min={11} max={22} onChange={(v) => updateDraft('fontSize', v)} disabled={isBuiltIn} />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <ColorInput label="Body Text Color" value={draft.textColor} onChange={(v) => updateDraft('textColor', v)} disabled={isBuiltIn} />
                  <ColorInput label="Heading Color" value={draft.headingColor} onChange={(v) => updateDraft('headingColor', v)} disabled={isBuiltIn} />
                  <ColorInput label="Link Color" value={draft.linkColor} onChange={(v) => updateDraft('linkColor', v)} disabled={isBuiltIn} />
                  <ColorInput label="Accent Color" value={draft.accentColor} onChange={(v) => updateDraft('accentColor', v)} disabled={isBuiltIn} />
                </div>
                <label className="flex items-center gap-2 text-xs text-theme-text-primary cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    disabled={isBuiltIn}
                    checked={Boolean(draft.plainMessageStyle)}
                    onChange={(e) => updateDraft('plainMessageStyle', e.target.checked)}
                  />
                  Plain message style (minimal decoration, no hero heading/badge)
                </label>
              </>
            )}

            {activeSection === 'header' && (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1 block">
                    <span className="text-[11px] font-medium text-theme-text-secondary block">Header Style</span>
                    <select
                      disabled={isBuiltIn}
                      value={draft.headerStyle}
                      onChange={(e) => updateDraft('headerStyle', e.target.value as EmailThemeHeaderStyle)}
                      className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                    >
                      <option value="branded">Branded</option>
                      <option value="banner">Full-width Banner</option>
                      <option value="minimal">Minimal</option>
                      <option value="hidden">Hidden</option>
                    </select>
                  </label>
                  <label className="space-y-1 block">
                    <span className="text-[11px] font-medium text-theme-text-secondary block">Alignment</span>
                    <select
                      disabled={isBuiltIn}
                      value={draft.headerAlignment}
                      onChange={(e) => updateDraft('headerAlignment', e.target.value as EmailThemeAlignment)}
                      className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                    >
                      <option value="left">Left</option>
                      <option value="center">Center</option>
                      <option value="right">Right</option>
                    </select>
                  </label>
                </div>
                <ColorInput label="Header Background" value={draft.headerBg} onChange={(v) => updateDraft('headerBg', v)} disabled={isBuiltIn} />
                {renderImageField('Header Logo', 'logo', draft.headerLogoImageId)}
                <NumberInput label="Logo Size" value={draft.headerLogoSize} min={16} max={240} onChange={(v) => updateDraft('headerLogoSize', v)} disabled={isBuiltIn} />
                {renderImageField('Header Banner', 'banner', draft.headerBannerImageId)}
                <label className="flex items-center gap-2 text-xs text-theme-text-primary cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isBuiltIn}
                    checked={Boolean(draft.showHeaderName)}
                    onChange={(e) => updateDraft('showHeaderName', e.target.checked)}
                  />
                  Show organisation name & tagline in header
                </label>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Header Name</span>
                  <input
                    type="text"
                    disabled={isBuiltIn}
                    value={draft.headerName}
                    onChange={(e) => updateDraft('headerName', e.target.value)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Header Tagline</span>
                  <input
                    type="text"
                    disabled={isBuiltIn}
                    value={draft.headerTagline}
                    onChange={(e) => updateDraft('headerTagline', e.target.value)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                </label>
              </>
            )}

            {activeSection === 'title' && (
              <>
                <label className="flex items-center gap-2 text-xs text-theme-text-primary cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isBuiltIn}
                    checked={Boolean(draft.showTitleBar)}
                    onChange={(e) => updateDraft('showTitleBar', e.target.checked)}
                  />
                  Show colored title bar beneath header
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <ColorInput label="Title Bar Background" value={draft.titleBarBg} onChange={(v) => updateDraft('titleBarBg', v)} disabled={isBuiltIn} />
                  <ColorInput label="Title Bar Text" value={draft.titleBarTextColor} onChange={(v) => updateDraft('titleBarTextColor', v)} disabled={isBuiltIn} />
                  <ColorInput label="Bottom Border Color" value={draft.titleBarBorderBottomColor} onChange={(v) => updateDraft('titleBarBorderBottomColor', v)} disabled={isBuiltIn} />
                </div>
                <NumberInput label="Bottom Border Width" value={draft.titleBarBorderBottomWidth} min={0} max={12} onChange={(v) => updateDraft('titleBarBorderBottomWidth', v)} disabled={isBuiltIn} />
                <label className="flex items-center gap-2 text-xs text-theme-text-primary cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    disabled={isBuiltIn}
                    checked={Boolean(draft.showBadge)}
                    onChange={(e) => updateDraft('showBadge', e.target.checked)}
                  />
                  Show category badge inside email body
                </label>
              </>
            )}

            {activeSection === 'footer' && (
              <>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Footer Style</span>
                  <select
                    disabled={isBuiltIn}
                    value={draft.footerStyle}
                    onChange={(e) => updateDraft('footerStyle', e.target.value as EmailThemeFooterStyle)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  >
                    <option value="light">Light</option>
                    <option value="match_header">Match Header</option>
                    <option value="beige">Warm Beige</option>
                    <option value="hidden">Hidden</option>
                  </select>
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <ColorInput label="Footer Background" value={draft.footerBg} onChange={(v) => updateDraft('footerBg', v)} disabled={isBuiltIn} />
                  <ColorInput label="Footer Text Color" value={draft.footerTextColor} onChange={(v) => updateDraft('footerTextColor', v)} disabled={isBuiltIn} />
                </div>
                {renderImageField('Footer Image', 'footer', draft.footerImageId)}
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Footer Note</span>
                  <textarea
                    rows={2}
                    disabled={isBuiltIn}
                    value={draft.footerText}
                    onChange={(e) => updateDraft('footerText', e.target.value)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Copyright Line</span>
                  <input
                    type="text"
                    disabled={isBuiltIn}
                    value={draft.copyrightLine}
                    onChange={(e) => updateDraft('copyrightLine', e.target.value)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Postal Address</span>
                  <input
                    type="text"
                    disabled={isBuiltIn}
                    value={draft.postalAddress}
                    onChange={(e) => updateDraft('postalAddress', e.target.value)}
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                </label>
                <label className="space-y-1 block">
                  <span className="text-[11px] font-medium text-theme-text-secondary block">Map URL (links postal address)</span>
                  <input
                    type="url"
                    disabled={isBuiltIn}
                    value={draft.mapUrl}
                    onChange={(e) => updateDraft('mapUrl', e.target.value)}
                    placeholder="https://maps.google.com/..."
                    className="w-full px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                </label>

                <div className="pt-2 border-t border-theme-border/20 space-y-2">
                  <label className="flex items-center gap-2 text-xs text-theme-text-primary cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={isBuiltIn}
                      checked={Boolean(draft.showSocialIcons)}
                      onChange={(e) => updateDraft('showSocialIcons', e.target.checked)}
                    />
                    Show social links row
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {SOCIAL_FIELDS.map((s) => (
                      <label key={s.key} className="space-y-0.5 block">
                        <span className="text-[10px] font-medium text-theme-text-secondary block">{s.label}</span>
                        <input
                          type="url"
                          disabled={isBuiltIn}
                          value={draft.socialLinks?.[s.key] || ''}
                          onChange={(e) => updateSocial(s.key, e.target.value)}
                          placeholder={s.placeholder}
                          className="w-full px-2.5 py-1.5 bg-theme-background/40 border border-theme-card-border rounded-lg text-[11px] text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                        />
                      </label>
                    ))}
                  </div>
                </div>

                <div className="pt-2 border-t border-theme-border/20 space-y-2">
                  <label className="flex items-center gap-2 text-xs text-theme-text-primary cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={isBuiltIn}
                      checked={Boolean(draft.showAutomatedNotice)}
                      onChange={(e) => updateDraft('showAutomatedNotice', e.target.checked)}
                    />
                    Show automated notice
                  </label>
                  <input
                    type="text"
                    disabled={isBuiltIn}
                    value={draft.automatedNoticeText || ''}
                    onChange={(e) => updateDraft('automatedNoticeText', e.target.value)}
                    placeholder="This is an automated operational notice..."
                    className="w-full px-3 py-1.5 bg-theme-background/40 border border-theme-card-border rounded-lg text-[11px] text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                  <label className="flex items-center gap-2 text-xs text-theme-text-primary cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      disabled={isBuiltIn}
                      checked={Boolean(draft.showOwnershipLine)}
                      onChange={(e) => updateDraft('showOwnershipLine', e.target.checked)}
                    />
                    Show ownership line
                  </label>
                  <input
                    type="text"
                    disabled={isBuiltIn}
                    value={draft.ownershipLineText || ''}
                    onChange={(e) => updateDraft('ownershipLineText', e.target.value)}
                    placeholder="Ownership / licensing notice..."
                    className="w-full px-3 py-1.5 bg-theme-background/40 border border-theme-card-border rounded-lg text-[11px] text-theme-text-primary focus:outline-none focus:border-accent disabled:opacity-60"
                  />
                  <label className="flex items-center gap-2 text-xs text-theme-text-primary cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      disabled={isBuiltIn}
                      checked={Boolean(draft.cardFooterEnabled)}
                      onChange={(e) => updateDraft('cardFooterEnabled', e.target.checked)}
                    />
                    Greeting card default: enable footer
                  </label>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Live Preview */}
        <div className="xl:col-span-7 glass-panel p-5 rounded-3xl border border-theme-card-border space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-bold text-theme-text-primary">Live Email Preview</h4>
            <div className="flex items-center gap-1 rounded-xl bg-theme-border/20 p-1">
              <button
                type="button"
                onClick={() => setPreviewDesktop(true)}
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1 cursor-pointer ${
                  previewDesktop ? 'bg-accent text-white' : 'text-theme-text-secondary'
                }`}
              >
                <Monitor className="h-3.5 w-3.5" /> Desktop
              </button>
              <button
                type="button"
                onClick={() => setPreviewDesktop(false)}
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1 cursor-pointer ${
                  !previewDesktop ? 'bg-accent text-white' : 'text-theme-text-secondary'
                }`}
              >
                <Smartphone className="h-3.5 w-3.5" /> Mobile
              </button>
            </div>
          </div>
          <ThemePreview theme={draft} desktop={previewDesktop} imageUrls={imageUrls} />
        </div>
      </div>

      {/* Default & Per-Category Assignments */}
      <div className="glass-panel p-6 rounded-3xl border border-theme-card-border space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-bold text-theme-text-primary">Default Theme & Per-Category Assignments</h3>
            <p className="text-xs text-theme-text-secondary">
              Choose the global default theme and optionally override the theme used for each email category.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleRestoreOriginal}
              disabled={savingConfig}
              className="px-3 py-2 bg-amber-500/15 hover:bg-amber-500/25 text-amber-400 border border-amber-500/30 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Restore Original
            </button>
            <button
              type="button"
              onClick={handleSaveConfig}
              disabled={savingConfig}
              className="px-4 py-2 bg-accent hover:bg-primary-light text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {savingConfig ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              Save Assignments
            </button>
          </div>
        </div>

        <label className="flex flex-col sm:flex-row sm:items-center gap-2 text-xs max-w-md">
          <span className="font-semibold text-theme-text-primary whitespace-nowrap">Global Default Theme:</span>
          <select
            value={config.defaultThemeId}
            onChange={(e) => setConfig((prev) => ({ ...prev, defaultThemeId: e.target.value }))}
            className="flex-1 px-3 py-2 bg-theme-background/40 border border-theme-card-border rounded-xl text-theme-text-primary focus:outline-none focus:border-accent"
          >
            {themes.map((t) => (
              <option key={t.id} value={t.id}>{t.name}{t.isOriginal ? ' (Original)' : ''}</option>
            ))}
          </select>
        </label>

        <div className="overflow-x-auto rounded-2xl border border-theme-border/20">
          <table className="w-full text-left text-xs text-theme-text-primary">
            <thead className="bg-theme-border/15 text-[11px] uppercase tracking-wider text-theme-text-secondary border-b border-theme-border/20">
              <tr>
                <th className="p-3 font-bold">Email Category</th>
                <th className="p-3 font-bold">Assigned Theme</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-theme-border/15">
              {EMAIL_CATEGORIES.map(({ key, label }) => (
                <tr key={key} className="hover:bg-theme-border/10">
                  <td className="p-3 font-medium">
                    {label} <span className="text-[10px] font-mono text-theme-text-secondary ml-1">({key})</span>
                  </td>
                  <td className="p-3">
                    <select
                      value={config.categoryThemes?.[key] || ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        setConfig((prev) => {
                          const next = { ...(prev.categoryThemes || {}) };
                          if (!val) delete next[key];
                          else next[key] = val;
                          return { ...prev, categoryThemes: next };
                        });
                      }}
                      className="w-full max-w-xs px-2.5 py-1.5 bg-theme-background/40 border border-theme-card-border rounded-lg text-xs text-theme-text-primary focus:outline-none focus:border-accent"
                    >
                      <option value="">Inherit Global Default</option>
                      {themes.map((t) => (
                        <option key={t.id} value={t.id}>{t.name}</option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Image Picker Modal */}
      {imagePickerTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="glass-panel w-full max-w-2xl rounded-3xl p-6 space-y-4 border border-white/15 shadow-2xl">
            <div className="flex items-center justify-between border-b border-theme-border/20 pb-3">
              <h3 className="text-sm font-bold text-theme-text-primary">
                Select {imagePickerTarget.charAt(0).toUpperCase() + imagePickerTarget.slice(1)} Image
              </h3>
              <button
                type="button"
                onClick={() => setImagePickerTarget(null)}
                className="h-8 w-8 flex items-center justify-center rounded-lg hover:bg-theme-border/30 text-theme-text-secondary cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <EmailImageLibrary
              kind={imagePickerTarget}
              selectedId={
                imagePickerTarget === 'logo'
                  ? draft.headerLogoImageId
                  : imagePickerTarget === 'banner'
                  ? draft.headerBannerImageId
                  : draft.footerImageId
              }
              onSelect={handleSelectImage}
              compact
            />
          </div>
        </div>
      )}
    </div>
  );
}

export default ThemeDesigner;
