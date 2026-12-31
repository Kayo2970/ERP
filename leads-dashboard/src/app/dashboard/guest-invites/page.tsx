'use client';

import { beginTask } from '@/lib/background-tasks';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BookUser,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Code2,
  Eye,
  FileText,
  Loader2,
  Mail,
  Monitor,
  Palette,
  Paperclip,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Square,
  Type,
  Users,
  X,
} from 'lucide-react';
import { logAuditEvent, getGuests, getMembers, Guest as DirectoryGuest, Member, authHeaders } from '@/lib/local-data';
import { canManageGuestInvites } from '@/lib/permissions';
import { EmptyState } from '@/components/ui/empty-state';
import { EmailHtmlPreview } from '@/components/email-html-preview';
import { EmailBackgroundPicker, DEFAULT_BACKGROUND_PICK, backgroundChoiceFor, type EmailBackgroundPick } from '@/components/email-background-picker';
import { ComposedAttachment, filesToAttachments, formatBytes, buildAttachmentNoticeLine, MAX_TOTAL_ATTACHMENT_BYTES } from '@/lib/email-attachments';
import { MailMergeGrid } from '@/components/mail-merge-grid';
import { MailMergeRichEditor, type MailMergeRichEditorHandle } from '@/components/mail-merge-rich-editor';
import { applyMailMerge, findUnknownPlaceholders, htmlToPlainText, isValidEmail, plainTextToHtml } from '@/lib/mail-merge';
import { filterMembers, getMemberFilterOptions } from '@/lib/member-filters';
import { SAFE_EMAIL_FONT_STACKS, type EmailTheme, type EmailThemeFooterStyle, type EmailThemeHeaderStyle } from '@/lib/email-themes';
import {
  GreetingCardComposer,
  buildCardFooterOverrides,
  buildCardHeaderOverrides,
  getDefaultCardFooterConfig,
  getDefaultCardHeaderConfig,
  type CardFooterConfig,
  type CardHeaderConfig,
} from '@/components/greeting-card-composer';

type ComposeMode = 'rich' | 'plain' | 'html' | 'card';
type PreviewRenderMode = 'rendered' | 'plaintext';
type PreviewViewport = 'desktop' | 'mobile';
type SendMode = 'now' | 'later';

interface AppliedGreetingCard {
  html: string;
  previewHtml: string;
  plainText: string;
  includeFooter: boolean;
  slices: Array<{ cid: string; filename: string; contentType: string; contentBase64: string }>;
}

const DRAFT_STORAGE_KEY = 'erp:mail-merge-draft:v1';
const DEFAULT_COLUMNS = ['name', 'email'];
const makeBlankRow = (cols: string[]) => Object.fromEntries(cols.map((c) => [c, '']));

interface MailMergeDraft {
  columns: string[];
  rows: Record<string, string>[];
  subject: string;
  body: string;
  composeMode: ComposeMode;
  badgeOption: string;
  customBadgeText: string;
  bgPick: EmailBackgroundPick;
  sendMode: SendMode;
  sendAt: string;
  paceMode?: 'gap' | 'finish_by';
  paceGapSeconds?: number;
  paceFinishBy?: string;
  unsubscribeFooter: boolean;
  batchName?: string;
  selectedThemeId?: string;
  themeOverrides?: Partial<EmailTheme>;
  cardHeaderConfig?: CardHeaderConfig;
  cardFooterConfig?: CardFooterConfig;
  savedAt: number;
}

export default function GuestInvitesPage() {
  const [user, setUser] = useState<any>(null);
  const [userHydrated, setUserHydrated] = useState(false);

  const [columns, setColumns] = useState<string[]>(DEFAULT_COLUMNS);
  const [rows, setRows] = useState<Record<string, string>[]>([makeBlankRow(DEFAULT_COLUMNS)]);

  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [composeMode, setComposeMode] = useState<ComposeMode>('rich');
  const [viewTab, setViewTab] = useState<'edit' | 'preview'>('edit');

  // Preview controls
  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewRenderMode, setPreviewRenderMode] = useState<PreviewRenderMode>('rendered');
  const [previewViewport, setPreviewViewport] = useState<PreviewViewport>('desktop');

  // Sending options & confirmation
  const [sendMode, setSendMode] = useState<SendMode>('now');
  const [sendAt, setSendAt] = useState('');
  const [paceMode, setPaceMode] = useState<'gap' | 'finish_by'>('gap');
  const [paceGapSeconds, setPaceGapSeconds] = useState<number>(2);
  const [paceFinishBy, setPaceFinishBy] = useState<string>('');
  const [unsubscribeFooter, setUnsubscribeFooter] = useState(false);
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);

  const [isSending, setIsSending] = useState(false);
  const [sendProgress, setSendProgress] = useState({ sent: 0, failed: 0, total: 0 });
  const [resultMsg, setResultMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Draft state
  const [hasSavedDraft, setHasSavedDraft] = useState(false);
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const draftLoadedRef = useRef(false);

  const subjectInputRef = useRef<HTMLInputElement>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);
  const richEditorRef = useRef<MailMergeRichEditorHandle>(null);

  // Guest Directory / Members Directory picker
  const [directoryGuests, setDirectoryGuests] = useState<DirectoryGuest[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [pickerTab, setPickerTab] = useState<'guests' | 'members'>('guests');
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerSelectedIds, setPickerSelectedIds] = useState<Set<string>>(new Set());
  const [memberDivision, setMemberDivision] = useState('ALL');
  const [memberCampus, setMemberCampus] = useState('ALL');
  const [memberDepartment, setMemberDepartment] = useState('ALL');
  const [memberProgram, setMemberProgram] = useState('ALL');
  const [memberStatus, setMemberStatus] = useState('ALL');

  const [badgeOption, setBadgeOption] = useState<string>('NONE');
  const [customBadgeText, setCustomBadgeText] = useState<string>('');
  const [bgPick, setBgPick] = useState<EmailBackgroundPick>(DEFAULT_BACKGROUND_PICK);

  const [attachments, setAttachments] = useState<ComposedAttachment[]>([]);
  const [isProcessingAttachments, setIsProcessingAttachments] = useState(false);
  const [attachmentError, setAttachmentError] = useState('');

  // Batch name, themes & one-time overrides, greeting card mode
  const [batchName, setBatchName] = useState('');
  const [themes, setThemes] = useState<EmailTheme[]>([]);
  const [selectedThemeId, setSelectedThemeId] = useState('');
  const [themeOverrides, setThemeOverrides] = useState<Partial<EmailTheme>>({});
  const [showOverrides, setShowOverrides] = useState(false);
  const [cardSpec, setCardSpec] = useState<any>(undefined);
  const [appliedCard, setAppliedCard] = useState<AppliedGreetingCard | null>(null);
  const [cardHeaderConfig, setCardHeaderConfig] = useState<CardHeaderConfig>(() =>
    getDefaultCardHeaderConfig()
  );
  const [cardFooterConfig, setCardFooterConfig] = useState<CardFooterConfig>(() =>
    getDefaultCardFooterConfig()
  );

  const buildEffectiveCardOverrides = (includeFooter: boolean): Partial<EmailTheme> => ({
    ...themeOverrides,
    ...buildCardHeaderOverrides(cardHeaderConfig),
    ...buildCardFooterOverrides(includeFooter, cardFooterConfig, themeOverrides.footerStyle),
    showAutomatedNotice: false,
    showOwnershipLine: false,
  });

  const refreshThemes = () => {
    fetch('/api/email/themes', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.themes)) setThemes(data.themes);
      })
      .catch(() => {});
  };

  const updateOverride = <K extends keyof EmailTheme>(key: K, value: EmailTheme[K] | undefined) => {
    setThemeOverrides((prev) => {
      const next = { ...prev };
      if (value === undefined || value === '') delete next[key];
      else next[key] = value;
      return next;
    });
  };
  const overrideCount = Object.keys(themeOverrides).length;

  useEffect(() => {
    const savedUser = localStorage.getItem('user');
    if (savedUser) {
      try {
        setUser(JSON.parse(savedUser));
      } catch (e) {
        console.error(e);
      }
    }
    setUserHydrated(true);

    // Restore mail-merge draft if present
    try {
      const rawDraft = localStorage.getItem(DRAFT_STORAGE_KEY);
      if (rawDraft) {
        const parsed = JSON.parse(rawDraft) as Partial<MailMergeDraft>;
        if (Array.isArray(parsed.columns) && parsed.columns.length > 0) setColumns(parsed.columns);
        if (Array.isArray(parsed.rows) && parsed.rows.length > 0) setRows(parsed.rows);
        if (typeof parsed.subject === 'string') setSubject(parsed.subject);
        if (typeof parsed.body === 'string') setBody(parsed.body);
        if (parsed.composeMode === 'rich' || parsed.composeMode === 'plain' || parsed.composeMode === 'html' || parsed.composeMode === 'card') {
          setComposeMode(parsed.composeMode);
        }
        if (typeof parsed.badgeOption === 'string') setBadgeOption(parsed.badgeOption);
        if (typeof parsed.customBadgeText === 'string') setCustomBadgeText(parsed.customBadgeText);
        if (parsed.bgPick) setBgPick(parsed.bgPick);
        if (parsed.sendMode === 'now' || parsed.sendMode === 'later') setSendMode(parsed.sendMode);
        if (typeof parsed.sendAt === 'string') setSendAt(parsed.sendAt);
        if (parsed.paceMode === 'gap' || parsed.paceMode === 'finish_by') setPaceMode(parsed.paceMode);
        if (typeof parsed.paceGapSeconds === 'number' && Number.isFinite(parsed.paceGapSeconds)) {
          setPaceGapSeconds(Math.max(2, Math.round(parsed.paceGapSeconds)));
        }
        if (typeof parsed.paceFinishBy === 'string') setPaceFinishBy(parsed.paceFinishBy);
        if (typeof parsed.unsubscribeFooter === 'boolean') setUnsubscribeFooter(parsed.unsubscribeFooter);
        if (typeof parsed.batchName === 'string') setBatchName(parsed.batchName);
        if (typeof parsed.selectedThemeId === 'string') setSelectedThemeId(parsed.selectedThemeId);
        if (parsed.themeOverrides && typeof parsed.themeOverrides === 'object') setThemeOverrides(parsed.themeOverrides);
        if (parsed.cardHeaderConfig && typeof parsed.cardHeaderConfig === 'object') {
          const base = getDefaultCardHeaderConfig();
          setCardHeaderConfig({
            enabled: Boolean(parsed.cardHeaderConfig.enabled),
            mode: parsed.cardHeaderConfig.mode === 'custom' ? 'custom' : 'default',
            custom:
              parsed.cardHeaderConfig.custom && typeof parsed.cardHeaderConfig.custom === 'object'
                ? { ...base.custom, ...parsed.cardHeaderConfig.custom }
                : base.custom,
          });
        }
        if (parsed.cardFooterConfig && typeof parsed.cardFooterConfig === 'object') {
          setCardFooterConfig({
            mode: parsed.cardFooterConfig.mode === 'custom' ? 'custom' : 'default',
            custom:
              parsed.cardFooterConfig.custom && typeof parsed.cardFooterConfig.custom === 'object'
                ? parsed.cardFooterConfig.custom
                : {},
          });
        }
        if (typeof parsed.savedAt === 'number') setDraftSavedAt(parsed.savedAt);
        setHasSavedDraft(true);
      }
    } catch (e) {
      console.error('Failed to restore mail merge draft:', e);
    } finally {
      draftLoadedRef.current = true;
    }

    const refreshDirectory = () => {
      setDirectoryGuests(getGuests());
      setMembers(getMembers());
    };
    refreshDirectory();
    refreshThemes();
    window.addEventListener('leads-data-sync', refreshDirectory);
    window.addEventListener('storage', refreshDirectory);
    return () => {
      window.removeEventListener('leads-data-sync', refreshDirectory);
      window.removeEventListener('storage', refreshDirectory);
    };
  }, []);

  // Auto-save draft to localStorage (debounced)
  useEffect(() => {
    if (!draftLoadedRef.current) return;
    const hasContent =
      subject.trim() !== '' ||
      body.trim() !== '' ||
      rows.some((r) => columns.some((c) => (r[c] ?? '').trim() !== ''));

    const timer = setTimeout(() => {
      if (!hasContent && !hasSavedDraft) return;
      try {
        const now = Date.now();
        const draft: MailMergeDraft = {
          columns,
          rows,
          subject,
          body,
          composeMode,
          badgeOption,
          customBadgeText,
          bgPick,
          sendMode,
          sendAt,
          paceMode,
          paceGapSeconds,
          paceFinishBy,
          unsubscribeFooter,
          batchName,
          selectedThemeId,
          themeOverrides,
          cardHeaderConfig,
          cardFooterConfig,
          savedAt: now,
        };
        localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
        setHasSavedDraft(true);
        setDraftSavedAt(now);
      } catch (e) {
        console.error('Failed to save mail merge draft:', e);
      }
    }, 400);

    return () => clearTimeout(timer);
  }, [
    columns,
    rows,
    subject,
    body,
    composeMode,
    badgeOption,
    customBadgeText,
    bgPick,
    sendMode,
    sendAt,
    paceMode,
    paceGapSeconds,
    paceFinishBy,
    unsubscribeFooter,
    batchName,
    selectedThemeId,
    themeOverrides,
    cardHeaderConfig,
    cardFooterConfig,
    hasSavedDraft,
  ]);

  const handleDiscardDraft = () => {
    try {
      localStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    setColumns(DEFAULT_COLUMNS);
    setRows([makeBlankRow(DEFAULT_COLUMNS)]);
    setSubject('');
    setBody('');
    setComposeMode('rich');
    setBadgeOption('NONE');
    setCustomBadgeText('');
    setBgPick(DEFAULT_BACKGROUND_PICK);
    setSendMode('now');
    setSendAt('');
    setPaceMode('gap');
    setPaceGapSeconds(2);
    setPaceFinishBy('');
    setUnsubscribeFooter(false);
    setBatchName('');
    setSelectedThemeId('');
    setThemeOverrides({});
    setCardSpec(undefined);
    setAppliedCard(null);
    setCardHeaderConfig(getDefaultCardHeaderConfig());
    setCardFooterConfig(getDefaultCardFooterConfig());
    setAttachments([]);
    setAttachmentError('');
    setHasSavedDraft(false);
    setDraftSavedAt(null);
    setResultMsg({ type: 'success', text: 'Draft discarded.' });
  };

  const validRecipients = useMemo(
    () => rows.filter((r) => isValidEmail(r.email ?? '')),
    [rows]
  );

  const invalidRowsCount = useMemo(
    () => rows.filter((r) => (r.email ?? '').trim() !== '' && !isValidEmail(r.email ?? '')).length,
    [rows]
  );

  const unknownPlaceholders = useMemo(
    () => findUnknownPlaceholders(`${subject} ${body}`, columns),
    [subject, body, columns]
  );

  // Keep previewIndex clamped to validRecipients bounds
  const safePreviewIndex = validRecipients.length > 0 ? Math.min(previewIndex, validRecipients.length - 1) : 0;
  const previewRecipient = validRecipients[safePreviewIndex];

  // Directory picker filtering
  const eligibleDirectoryGuests = directoryGuests.filter((g) => isValidEmail(g.email || ''));
  const eligibleMembers = members.filter((m) => m.status !== 'Terminated' && isValidEmail(m.email || ''));

  const filteredDirectoryGuests = eligibleDirectoryGuests.filter((g) => {
    const q = pickerSearch.toLowerCase();
    if (!q) return true;
    return (
      g.name.toLowerCase().includes(q) ||
      (g.organization || '').toLowerCase().includes(q) ||
      (g.email || '').toLowerCase().includes(q)
    );
  });

  const memberFilterOptions = useMemo(
    () => getMemberFilterOptions(eligibleMembers),
    [eligibleMembers]
  );

  const filteredMembers = useMemo(
    () =>
      filterMembers(eligibleMembers, {
        search: pickerSearch,
        division: memberDivision,
        campus: memberCampus,
        department: memberDepartment,
        program: memberProgram,
        status: memberStatus,
      }),
    [eligibleMembers, pickerSearch, memberDivision, memberCampus, memberDepartment, memberProgram, memberStatus]
  );

  const hasActiveMemberFilters =
    memberDivision !== 'ALL' ||
    memberCampus !== 'ALL' ||
    memberDepartment !== 'ALL' ||
    memberProgram !== 'ALL' ||
    memberStatus !== 'ALL';

  const clearMemberFilters = () => {
    setMemberDivision('ALL');
    setMemberCampus('ALL');
    setMemberDepartment('ALL');
    setMemberProgram('ALL');
    setMemberStatus('ALL');
  };

  const openPicker = (tab: 'guests' | 'members' = 'guests') => {
    setPickerSearch('');
    setPickerTab(tab);
    setPickerSelectedIds(new Set());
    setIsPickerOpen(true);
  };

  const togglePickerSelection = (key: string) => {
    setPickerSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const existingEmailSet = useMemo(
    () => new Set(rows.map((r) => (r.email || '').trim().toLowerCase()).filter(Boolean)),
    [rows]
  );

  const handleAddFromDirectory = () => {
    const selectedGuests = eligibleDirectoryGuests.filter((g) => pickerSelectedIds.has(`guests:${g.id}`));
    const selectedMembers = eligibleMembers.filter((m) => pickerSelectedIds.has(`members:${m.id}`));

    const newRowsRaw: Record<string, string>[] = [];
    const seen = new Set(existingEmailSet);

    for (const g of selectedGuests) {
      const email = (g.email || '').trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      newRowsRaw.push({
        name: g.name,
        email,
        ...(g.organization ? { organization: g.organization } : {}),
        ...(g.designation ? { role: g.designation } : {}),
      });
    }

    for (const m of selectedMembers) {
      const email = (m.email || '').trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      newRowsRaw.push({
        name: m.name,
        email,
        ...(m.division ? { division: m.division } : {}),
        ...(m.role ? { role: m.role } : {}),
        ...(m.memberCampus ? { campus: m.memberCampus } : {}),
      });
    }

    if (newRowsRaw.length > 0) {
      const extraCols = new Set(columns);
      for (const r of newRowsRaw) {
        for (const k of Object.keys(r)) extraCols.add(k);
      }
      const nextCols = Array.from(extraCols);
      const nonEmptyExisting = rows.filter((r) => nextCols.some((c) => (r[c] ?? '').trim() !== ''));
      const normalizedAdded = newRowsRaw.map((r) => ({ ...makeBlankRow(nextCols), ...r }));
      const normalizedExisting = nonEmptyExisting.map((r) => ({ ...makeBlankRow(nextCols), ...r }));

      setColumns(nextCols);
      setRows([...normalizedExisting, ...normalizedAdded]);

      const parts = [
        selectedGuests.length > 0 ? `${selectedGuests.length} from Guest Directory` : '',
        selectedMembers.length > 0 ? `${selectedMembers.length} from LEADS Members` : '',
      ]
        .filter(Boolean)
        .join(' and ');
      setResultMsg({ type: 'success', text: `Added ${newRowsRaw.length} recipient(s) — ${parts}.` });
    }
    setIsPickerOpen(false);
  };

  // Compose mode switching with clean plain <-> HTML conversion
  const handleComposeModeChange = (nextMode: ComposeMode) => {
    if (nextMode === composeMode) return;
    if (nextMode !== 'card' && composeMode !== 'card') {
      if (composeMode === 'plain' && (nextMode === 'rich' || nextMode === 'html')) {
        setBody((prev) => plainTextToHtml(prev));
      } else if ((composeMode === 'rich' || composeMode === 'html') && nextMode === 'plain') {
        setBody((prev) => htmlToPlainText(prev));
      }
    }
    setComposeMode(nextMode);
  };

  const insertTokenIntoInput = (
    el: HTMLInputElement | HTMLTextAreaElement | null,
    currentValue: string,
    setter: (v: string) => void,
    token: string
  ) => {
    if (!el) {
      setter(currentValue ? `${currentValue} ${token}` : token);
      return;
    }
    const start = el.selectionStart ?? currentValue.length;
    const end = el.selectionEnd ?? currentValue.length;
    const next = currentValue.slice(0, start) + token + currentValue.slice(end);
    setter(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + token.length;
      el.setSelectionRange(pos, pos);
    });
  };

  // Attachments
  const handleAttachFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setAttachmentError('');
    setIsProcessingAttachments(true);
    try {
      const files = Array.from(fileList);
      const existingBytes = attachments.reduce((sum, a) => sum + a.size, 0);
      const incomingBytes = files.reduce((sum, f) => sum + f.size, 0);
      if (existingBytes + incomingBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        setAttachmentError(
          `Total attachment size can't exceed ${formatBytes(MAX_TOTAL_ATTACHMENT_BYTES)} — most SMTP servers (including Outlook) reject larger messages, and this attaches the same file(s) to every recipient's email.`
        );
        return;
      }
      const newAttachments = await filesToAttachments(files);
      setAttachments((prev) => [...prev, ...newAttachments]);
    } catch (err: any) {
      setAttachmentError(err?.message || 'Failed to read one or more files.');
    } finally {
      setIsProcessingAttachments(false);
    }
  };

  const handleRemoveAttachment = (filename: string) => {
    setAttachments((prev) => prev.filter((a) => a.filename !== filename));
  };

  const handleInsertAttachmentNote = () => {
    if (attachments.length === 0) return;
    const line = buildAttachmentNoticeLine(attachments.map((a) => a.filename));
    if (composeMode === 'rich') {
      richEditorRef.current?.insertText(line);
    } else if (composeMode === 'html') {
      setBody((prev) => (prev.trim() ? `${prev}<p>${line}</p>` : `<p>${line}</p>`));
    } else {
      setBody((prev) => (prev.trim() ? `${prev}\n\n${line}` : line));
    }
  };

  const resolveBadgeText = (): string | undefined => {
    if (badgeOption === 'INVITATION') return '🎉 Official Invitation';
    if (badgeOption === 'ANNOUNCEMENT') return '📢 Official Announcement';
    if (badgeOption === 'ACTION_REQUIRED') return '📌 Action Required';
    if (badgeOption === 'IMPORTANT') return '⚠️ Important Notice';
    if (badgeOption === 'CUSTOM') return customBadgeText.trim() || undefined;
    return undefined;
  };

  const bodyPlainEquivalent = useMemo(
    () => (composeMode === 'plain' ? body : htmlToPlainText(body)),
    [body, composeMode]
  );

  const isCardMode = composeMode === 'card';
  const scheduleValid = sendMode === 'now' || (Boolean(sendAt) && !Number.isNaN(Date.parse(sendAt)) && Date.parse(sendAt) > Date.now());

  // Sending pace calculations (default 2s gap, minimum 2s; hidden for 1 recipient)
  const MIN_PACE_GAP_SEC = 2;
  const BUFFER_DEFAULT_MS = 10 * 60 * 1000;
  const recipientCount = validRecipients.length;
  const paceStartMs =
    sendMode === 'later' && sendAt && !Number.isNaN(Date.parse(sendAt))
      ? Date.parse(sendAt)
      : Date.now() + BUFFER_DEFAULT_MS;
  const earliestFinishMs = recipientCount > 1 ? paceStartMs + (recipientCount - 1) * MIN_PACE_GAP_SEC * 1000 : paceStartMs;
  const parsedFinishMs = paceFinishBy ? Date.parse(paceFinishBy) : NaN;
  const effectiveGapSec =
    recipientCount <= 1
      ? 0
      : paceMode === 'gap'
        ? Math.max(MIN_PACE_GAP_SEC, Number.isFinite(paceGapSeconds) ? paceGapSeconds : MIN_PACE_GAP_SEC)
        : Number.isFinite(parsedFinishMs)
          ? (parsedFinishMs - paceStartMs) / (recipientCount - 1) / 1000
          : NaN;
  const paceValid =
    recipientCount <= 1 ||
    (paceMode === 'gap'
      ? Number.isFinite(paceGapSeconds) && paceGapSeconds >= MIN_PACE_GAP_SEC
      : Number.isFinite(effectiveGapSec) && effectiveGapSec >= MIN_PACE_GAP_SEC);
  const paceFinishMs =
    recipientCount <= 1
      ? paceStartMs
      : paceMode === 'gap'
        ? paceStartMs + (recipientCount - 1) * effectiveGapSec * 1000
        : parsedFinishMs;

  const canSend =
    !isSending &&
    validRecipients.length > 0 &&
    subject.trim().length > 0 &&
    (isCardMode ? appliedCard !== null : body.trim().length > 0 || bodyPlainEquivalent.trim().length > 0) &&
    scheduleValid &&
    paceValid;

  const handleConfirmSend = async () => {
    setIsConfirmOpen(false);
    if (!canSend) return;

    setIsSending(true);
    setResultMsg(null);
    setSendProgress({ sent: 0, failed: 0, total: validRecipients.length });

    let sent = 0;
    let failed = 0;
    const isScheduled = sendMode === 'later' && sendAt;
    const startMs = isScheduled ? Date.parse(sendAt) : Date.now() + BUFFER_DEFAULT_MS;
    const gapMs = validRecipients.length > 1 ? Math.max(2000, Math.round(effectiveGapSec * 1000)) : 0;
    const sendAtIso = isScheduled ? new Date(sendAt).toISOString() : undefined;
    const task = beginTask({
      label: `${isScheduled ? 'Scheduling' : 'Queuing'} ${validRecipients.length} guest invite${validRecipients.length === 1 ? '' : 's'}`,
      total: validRecipients.length,
    });

    const resolvedBadgeText = resolveBadgeText();
    const baseAttachments = attachments.map(({ filename, contentBase64, contentType }) => ({
      filename,
      contentBase64,
      contentType,
    }));
    const useCard = composeMode === 'card' && appliedCard !== null;
    const sharedAttachments = useCard
      ? [
          ...baseAttachments,
          ...appliedCard.slices.map(({ filename, contentBase64, contentType, cid }) => ({
            filename,
            contentBase64,
            contentType,
            cid,
          })),
        ]
      : baseAttachments;
    const bodyIsHtml = useCard || composeMode !== 'plain';
    const effectiveOverrides: Partial<EmailTheme> | undefined = useCard
      ? buildEffectiveCardOverrides(appliedCard.includeFooter)
      : overrideCount > 0
        ? themeOverrides
        : undefined;
    const trimmedBatchName = batchName.trim();

    const batchRecipients = validRecipients.map((recipient, i) => {
      const mergedSubject = applyMailMerge(subject, recipient);
      const mergedBody = useCard ? appliedCard.html : applyMailMerge(body, recipient);
      const mergedPlain = useCard
        ? appliedCard.plainText || 'Greeting card'
        : bodyIsHtml
          ? htmlToPlainText(mergedBody) || mergedBody
          : mergedBody;
      return {
        to: recipient.email.trim(),
        subject: mergedSubject,
        bodyText: mergedPlain,
        ...(bodyIsHtml ? { bodyHtml: mergedBody } : {}),
        sendAt: new Date(startMs + i * gapMs).toISOString(),
      };
    });

    try {
      const res = await fetch('/api/email/send', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          scope: 'BATCH',
          recipients: batchRecipients,
          sharedAttachments,
          gapMs,
          category: 'GUEST_INVITE',
          badgeText: resolvedBadgeText,
          background: backgroundChoiceFor(bgPick),
          ...(bodyIsHtml ? { bodyIsHtml: true } : {}),
          ...(selectedThemeId ? { themeId: selectedThemeId } : {}),
          ...(effectiveOverrides ? { themeOverrides: effectiveOverrides } : {}),
          ...(useCard ? { isGreetingCard: true } : {}),
          ...(trimmedBatchName ? { batchName: trimmedBatchName } : {}),
          ...(sendAtIso ? { sendAt: sendAtIso } : {}),
          unsubscribeFooter,
        }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        sent = typeof data.count === 'number' ? data.count : batchRecipients.length;
        failed = Math.max(0, batchRecipients.length - sent);
      } else {
        failed = batchRecipients.length;
      }
    } catch {
      failed = batchRecipients.length;
    }

    setSendProgress({ sent, failed, total: validRecipients.length });
    task.progress(sent + failed, `${sent} ${isScheduled ? 'scheduled' : 'queued'}${failed ? `, ${failed} failed` : ''}`);

    setIsSending(false);
    const verb = isScheduled ? 'scheduled' : 'queued';
    task.finish(
      failed === 0
        ? `All ${sent} invite${sent === 1 ? '' : 's'} ${verb}.`
        : `${sent} ${verb}, ${failed} failed — see Email Management > Outbox.`,
      { warn: failed > 0 }
    );
    logAuditEvent(
      'GUEST_INVITES_SENT',
      user?.name || 'Centre Head',
      `${isScheduled ? 'Scheduled' : 'Queued'} ${sent} mail-merge email(s) (${failed} failed) — subject: "${subject.trim()}"`,
      user?.email
    );
    setResultMsg(
      failed === 0
        ? { type: 'success', text: `All ${sent} invite(s) ${verb} successfully (paced ${gapMs ? `${(gapMs / 1000).toFixed(1)}s apart` : 'single mail'}).` }
        : { type: 'error', text: `${sent} ${verb}, ${failed} failed. Check Email Management > Outbox for details.` }
    );
  };

  if (!userHydrated) return null;

  if (!canManageGuestInvites(user)) {
    return (
      <div className="p-6 md:p-8">
        <EmptyState
          icon={ShieldAlert}
          title="Centre Head Access Required"
          description="Sending mail merge campaigns is limited to the Centre Head, or a member granted Mail Merge access via Group Policies."
        />
      </div>
    );
  }

  const mergedPreviewSubject = previewRecipient ? applyMailMerge(subject, previewRecipient) : subject;
  const mergedPreviewBody = previewRecipient ? applyMailMerge(body, previewRecipient) : body;
  const mergedPreviewPlain =
    composeMode === 'card'
      ? appliedCard?.plainText || '(apply a greeting card first)'
      : composeMode === 'plain'
        ? mergedPreviewBody
        : htmlToPlainText(mergedPreviewBody);

  // Visible selectable picker items for Select All (never touches filtered-out/hidden entries)
  const visiblePickerKeys =
    pickerTab === 'guests'
      ? filteredDirectoryGuests
          .filter((g) => !existingEmailSet.has((g.email || '').trim().toLowerCase()))
          .map((g) => `guests:${g.id}`)
      : filteredMembers
          .filter((m) => !existingEmailSet.has((m.email || '').trim().toLowerCase()))
          .map((m) => `members:${m.id}`);
  const allVisibleSelected =
    visiblePickerKeys.length > 0 && visiblePickerKeys.every((k) => pickerSelectedIds.has(k));
  const toggleSelectAllVisible = () => {
    setPickerSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        visiblePickerKeys.forEach((k) => next.delete(k));
      } else {
        visiblePickerKeys.forEach((k) => next.add(k));
      }
      return next;
    });
  };

  return (
    <div className="p-6 md:p-8 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-theme-text-primary flex items-center gap-2">
            <Send className="h-5 w-5 text-accent" />
            Mail Merge
          </h1>
          <p className="text-xs text-theme-text-secondary">
            Compose one message and personalize it for each recipient using{' '}
            <code className="px-1 py-0.5 bg-theme-border/30 rounded text-[11px]">{'{{name}}'}</code> or any custom column — import CSV/TSV, paste from Excel/Sheets, or pick from the Directory.
          </p>
        </div>

        {(hasSavedDraft || subject.trim() || body.trim()) && (
          <div className="flex items-center gap-2 text-[11px] text-theme-text-secondary">
            {draftSavedAt && (
              <span>Draft saved {new Date(draftSavedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            )}
            <button
              type="button"
              onClick={handleDiscardDraft}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-danger/30 bg-danger/10 text-danger font-semibold hover:bg-danger/20 transition-all cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              Discard Draft
            </button>
          </div>
        )}
      </div>

      {resultMsg && (
        <div
          className={`flex items-center gap-3 p-4 rounded-2xl text-xs animate-in fade-in duration-300 ${
            resultMsg.type === 'success'
              ? 'bg-success/15 border border-success/20 text-theme-text-primary'
              : 'bg-danger/15 border border-danger/20 text-theme-text-primary'
          }`}
        >
          {resultMsg.type === 'success' ? (
            <CheckCircle2 className="h-5 w-5 text-success shrink-0" />
          ) : (
            <AlertCircle className="h-5 w-5 text-danger shrink-0" />
          )}
          <span>{resultMsg.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Recipients Panel */}
        <div className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-theme-text-primary flex items-center gap-2">
              <Users className="h-4 w-4 text-accent" />
              Recipients ({validRecipients.length} valid)
            </h2>
            {invalidRowsCount > 0 && (
              <span className="text-[11px] font-medium text-danger">
                {invalidRowsCount} row{invalidRowsCount === 1 ? '' : 's'} with invalid email
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => openPicker('guests')}
              className="flex items-center justify-center gap-1.5 px-3.5 py-2 bg-accent/15 hover:bg-accent/25 border border-accent/30 text-accent text-xs font-semibold rounded-xl transition-all cursor-pointer"
            >
              <BookUser className="h-3.5 w-3.5" />
              Guest Directory{eligibleDirectoryGuests.length > 0 ? ` (${eligibleDirectoryGuests.length})` : ''}
            </button>
            <button
              type="button"
              onClick={() => openPicker('members')}
              className="flex items-center justify-center gap-1.5 px-3.5 py-2 bg-accent/15 hover:bg-accent/25 border border-accent/30 text-accent text-xs font-semibold rounded-xl transition-all cursor-pointer"
            >
              <Users className="h-3.5 w-3.5" />
              LEADS Members{eligibleMembers.length > 0 ? ` (${eligibleMembers.length})` : ''}
            </button>
          </div>

          <MailMergeGrid
            columns={columns}
            rows={rows}
            onColumnsChange={setColumns}
            onRowsChange={setRows}
            onNotify={setResultMsg}
            allowQuickChips
          />
        </div>

        {/* Template Composer & Preview Panel */}
        <div className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-theme-text-primary flex items-center gap-2">
              <Mail className="h-4 w-4 text-accent" />
              Invitation Template
            </h2>
            <div className="flex items-center gap-1 bg-theme-border/20 rounded-xl p-1">
              <button
                type="button"
                onClick={() => setViewTab('edit')}
                className={`px-2.5 py-1 text-[11px] font-semibold rounded-lg transition-all cursor-pointer flex items-center gap-1 ${
                  viewTab === 'edit' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                }`}
              >
                <Code2 className="h-3 w-3" /> Edit
              </button>
              <button
                type="button"
                onClick={() => setViewTab('preview')}
                disabled={validRecipients.length === 0}
                className={`px-2.5 py-1 text-[11px] font-semibold rounded-lg transition-all cursor-pointer flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed ${
                  viewTab === 'preview' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                }`}
              >
                <Eye className="h-3 w-3" /> Preview
              </button>
            </div>
          </div>

          {unknownPlaceholders.length > 0 && (
            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-theme-text-primary">
              <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold">Unknown placeholder{unknownPlaceholders.length === 1 ? '' : 's'}:</span>{' '}
                {unknownPlaceholders.map((p) => `{{${p}}}`).join(', ')}.{' '}
                <span className="text-theme-text-secondary">
                  Add matching column{unknownPlaceholders.length === 1 ? '' : 's'} in the grid or fix the spelling so they get replaced.
                </span>
              </div>
            </div>
          )}

          {viewTab === 'edit' ? (
            <>
              <div className="space-y-1.5">
                <label className="block text-[11px] font-medium text-theme-text-secondary">Header Tag / Badge Style</label>
                <select
                  value={badgeOption}
                  onChange={(e) => setBadgeOption(e.target.value)}
                  className="w-full px-3 py-2 bg-theme-background/30 border border-theme-card-border rounded-xl text-xs text-theme-text-primary focus:outline-none focus:border-accent"
                >
                  <option value="NONE">None (Clean Corporate Email - Recommended)</option>
                  <option value="INVITATION">🎉 Official Invitation</option>
                  <option value="ANNOUNCEMENT">📢 Official Announcement</option>
                  <option value="ACTION_REQUIRED">📌 Action Required</option>
                  <option value="IMPORTANT">⚠️ Important Notice</option>
                  <option value="CUSTOM">Custom Tag...</option>
                </select>
                {badgeOption === 'CUSTOM' && (
                  <input
                    type="text"
                    value={customBadgeText}
                    onChange={(e) => setCustomBadgeText(e.target.value)}
                    placeholder="Enter custom badge text (e.g. 🎓 Guest Invite)"
                    className="w-full px-3 py-1.5 bg-theme-background/30 border border-theme-card-border rounded-xl text-xs text-theme-text-primary focus:outline-none focus:border-accent mt-1"
                  />
                )}
              </div>

              <EmailBackgroundPicker value={bgPick} onChange={setBgPick} disabled={isSending} />

              {/* Theme selector & one-time overrides */}
              <div className="space-y-2 rounded-2xl border border-theme-card-border bg-theme-background/30 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex items-center gap-1.5 text-[11px] font-semibold text-theme-text-primary">
                    <Palette className="h-3.5 w-3.5 text-accent" />
                    Email Theme
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowOverrides((v) => !v)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-0.5 text-[10px] font-semibold text-theme-text-secondary hover:text-theme-text-primary"
                  >
                    One-time overrides{overrideCount > 0 ? ` (${overrideCount})` : ''}
                    {showOverrides ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  </button>
                </div>

                <select
                  value={selectedThemeId}
                  onChange={(e) => setSelectedThemeId(e.target.value)}
                  className="w-full rounded-xl border border-theme-card-border bg-theme-background/50 px-3 py-2 text-xs text-theme-text-primary focus:border-accent focus:outline-none"
                >
                  <option value="">Default for category</option>
                  {themes.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}{t.builtIn ? ' (Built-in)' : ''}
                    </option>
                  ))}
                </select>

                {showOverrides && (
                  <div className="space-y-2.5 border-t border-theme-border/20 pt-2.5 text-[11px]">
                    <p className="text-[10px] text-theme-text-secondary">
                      Applies only to this send — saved theme defaults are never changed.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {!isCardMode && (
                        <label className="space-y-1">
                          <span className="text-theme-text-secondary">Header style</span>
                          <select
                            value={themeOverrides.headerStyle ?? ''}
                            onChange={(e) =>
                              updateOverride('headerStyle', (e.target.value || undefined) as EmailThemeHeaderStyle | undefined)
                            }
                            className="w-full rounded-lg border border-theme-card-border bg-theme-background/60 px-2 py-1 text-[11px] text-theme-text-primary"
                          >
                            <option value="">Theme default</option>
                            <option value="branded">Branded</option>
                            <option value="banner">Banner</option>
                            <option value="minimal">Minimal</option>
                            <option value="hidden">Hidden</option>
                          </select>
                        </label>
                      )}
                      {!isCardMode && (
                        <label className="space-y-1">
                          <span className="text-theme-text-secondary">Footer style</span>
                          <select
                            value={themeOverrides.footerStyle ?? ''}
                            onChange={(e) =>
                              updateOverride('footerStyle', (e.target.value || undefined) as EmailThemeFooterStyle | undefined)
                            }
                            className="w-full rounded-lg border border-theme-card-border bg-theme-background/60 px-2 py-1 text-[11px] text-theme-text-primary"
                          >
                            <option value="">Theme default</option>
                            <option value="light">Light</option>
                            <option value="match_header">Match header</option>
                            <option value="beige">Beige</option>
                            <option value="hidden">Hidden</option>
                          </select>
                        </label>
                      )}
                      <label className="space-y-1">
                        <span className="text-theme-text-secondary">Title bar color</span>
                        <input
                          type="color"
                          value={themeOverrides.titleBarBg ?? '#0f172a'}
                          onChange={(e) => updateOverride('titleBarBg', e.target.value)}
                          className="h-7 w-full cursor-pointer rounded-lg border border-theme-card-border bg-transparent"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-theme-text-secondary">Accent color</span>
                        <input
                          type="color"
                          value={themeOverrides.accentColor ?? '#38bdf8'}
                          onChange={(e) => updateOverride('accentColor', e.target.value)}
                          className="h-7 w-full cursor-pointer rounded-lg border border-theme-card-border bg-transparent"
                        />
                      </label>
                      <label className="col-span-2 space-y-1">
                        <span className="text-theme-text-secondary">Font</span>
                        <select
                          value={themeOverrides.fontFamily ?? ''}
                          onChange={(e) => updateOverride('fontFamily', e.target.value || undefined)}
                          className="w-full rounded-lg border border-theme-card-border bg-theme-background/60 px-2 py-1 text-[11px] text-theme-text-primary"
                        >
                          <option value="">Theme default</option>
                          {SAFE_EMAIL_FONT_STACKS.map((f) => (
                            <option key={f.value} value={f.value}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="text-theme-text-secondary">Font size (px)</span>
                        <input
                          type="number"
                          min={11}
                          max={22}
                          value={themeOverrides.fontSize ?? ''}
                          placeholder="Default"
                          onChange={(e) => updateOverride('fontSize', e.target.value ? Number(e.target.value) : undefined)}
                          className="w-full rounded-lg border border-theme-card-border bg-theme-background/60 px-2 py-1 text-[11px] text-theme-text-primary"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-theme-text-secondary">Max width (px)</span>
                        <input
                          type="number"
                          min={400}
                          max={900}
                          value={themeOverrides.maxWidth ?? ''}
                          placeholder="Default"
                          onChange={(e) => updateOverride('maxWidth', e.target.value ? Number(e.target.value) : undefined)}
                          className="w-full rounded-lg border border-theme-card-border bg-theme-background/60 px-2 py-1 text-[11px] text-theme-text-primary"
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap gap-3 pt-1">
                      <label className="flex cursor-pointer items-center gap-1.5 text-theme-text-secondary">
                        <input
                          type="checkbox"
                          checked={themeOverrides.plainMessageStyle ?? false}
                          onChange={(e) => updateOverride('plainMessageStyle', e.target.checked)}
                          className="accent-accent"
                        />
                        Plain message style
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5 text-theme-text-secondary">
                        <input
                          type="checkbox"
                          checked={themeOverrides.showAutomatedNotice ?? true}
                          onChange={(e) => updateOverride('showAutomatedNotice', e.target.checked)}
                          className="accent-accent"
                        />
                        Automated notice
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5 text-theme-text-secondary">
                        <input
                          type="checkbox"
                          checked={themeOverrides.showOwnershipLine ?? true}
                          onChange={(e) => updateOverride('showOwnershipLine', e.target.checked)}
                          className="accent-accent"
                        />
                        Ownership line
                      </label>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => setThemeOverrides({})}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-theme-card-border px-2 py-1 text-[10px] font-semibold text-theme-text-secondary hover:text-theme-text-primary"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Reset overrides
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Subject with clickable {{column}} chips */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <label className="block text-[11px] font-medium text-theme-text-secondary">Subject</label>
                  <div className="flex flex-wrap items-center gap-1">
                    {columns.map((col) => (
                      <button
                        key={`subj-${col}`}
                        type="button"
                        onClick={() => insertTokenIntoInput(subjectInputRef.current, subject, setSubject, `{{${col}}}`)}
                        className="px-1.5 py-0.5 bg-accent/15 text-accent border border-accent/30 rounded-md font-mono text-[10px] font-semibold hover:bg-accent/25 transition-all cursor-pointer"
                        title={`Insert {{${col}}} into subject`}
                      >
                        {`{{${col}}}`}
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  ref={subjectInputRef}
                  type="text"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="You're invited, {{name}}!"
                  className="w-full px-3 py-2 bg-theme-background/30 border border-theme-card-border rounded-xl text-xs text-theme-text-primary focus:outline-none focus:border-accent"
                />
              </div>

              {/* Message with 3 Compose Modes */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <label className="block text-[11px] font-medium text-theme-text-secondary">Message</label>
                    <div className="inline-flex items-center gap-0.5 bg-theme-border/20 rounded-lg p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => handleComposeModeChange('rich')}
                        className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer flex items-center gap-1 transition-all ${
                          composeMode === 'rich' ? 'bg-accent text-white' : 'text-theme-text-secondary hover:text-theme-text-primary'
                        }`}
                      >
                        <Type className="h-3 w-3" /> Rich
                      </button>
                      <button
                        type="button"
                        onClick={() => handleComposeModeChange('plain')}
                        className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer flex items-center gap-1 transition-all ${
                          composeMode === 'plain' ? 'bg-accent text-white' : 'text-theme-text-secondary hover:text-theme-text-primary'
                        }`}
                      >
                        <FileText className="h-3 w-3" /> Plain
                      </button>
                      <button
                        type="button"
                        onClick={() => handleComposeModeChange('html')}
                        className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer flex items-center gap-1 transition-all ${
                          composeMode === 'html' ? 'bg-accent text-white' : 'text-theme-text-secondary hover:text-theme-text-primary'
                        }`}
                      >
                        <Code2 className="h-3 w-3" /> HTML
                      </button>
                      <button
                        type="button"
                        onClick={() => handleComposeModeChange('card')}
                        className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer flex items-center gap-1 transition-all ${
                          composeMode === 'card' ? 'bg-accent text-white' : 'text-theme-text-secondary hover:text-theme-text-primary'
                        }`}
                      >
                        <Sparkles className="h-3 w-3" /> Greeting Card
                      </button>
                    </div>
                  </div>

                  {attachments.length > 0 && composeMode !== 'card' && (
                    <button
                      type="button"
                      onClick={handleInsertAttachmentNote}
                      className="px-2 py-0.5 bg-accent/15 text-accent border border-accent/30 rounded-md text-[10px] font-semibold hover:bg-accent/25 transition-all cursor-pointer"
                      title="Insert a 'Please find attached...' line naming the current attachments"
                    >
                      + Attachment Note
                    </button>
                  )}
                </div>

                {composeMode === 'card' ? (
                  <div className="space-y-2.5">
                    {appliedCard && (
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-success/30 bg-success/10 px-3 py-2 text-xs text-theme-text-primary">
                        <span className="flex items-center gap-1.5 font-medium">
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
                          Greeting card applied ({appliedCard.slices.length} inline slice{appliedCard.slices.length === 1 ? '' : 's'})
                        </span>
                        <button
                          type="button"
                          onClick={() => setViewTab('preview')}
                          disabled={validRecipients.length === 0}
                          className="cursor-pointer rounded-lg bg-accent px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-40"
                        >
                          Preview
                        </button>
                      </div>
                    )}
                    <GreetingCardComposer
                      compact
                      value={cardSpec}
                      onChange={(nextSpec) => {
                        setCardSpec(nextSpec);
                        setAppliedCard((prev) =>
                          prev ? { ...prev, includeFooter: Boolean(nextSpec.includeFooter) } : prev
                        );
                      }}
                      headerConfig={cardHeaderConfig}
                      onHeaderConfigChange={setCardHeaderConfig}
                      footerConfig={cardFooterConfig}
                      onFooterConfigChange={setCardFooterConfig}
                      baseThemeForSave={themes.find((t) => t.id === selectedThemeId)}
                      onThemeSaved={() => refreshThemes()}
                      onApply={(res) => {
                        setCardSpec(res.spec);
                        setAppliedCard({
                          html: res.html,
                          previewHtml: res.previewHtml,
                          plainText: res.plainText,
                          includeFooter: res.includeFooter,
                          slices: res.slices,
                        });
                        setResultMsg({ type: 'success', text: 'Greeting card ready! Preview it or send when ready.' });
                      }}
                    />
                  </div>
                ) : composeMode === 'rich' ? (
                  <MailMergeRichEditor
                    ref={richEditorRef}
                    value={body}
                    onChange={setBody}
                    mergeColumns={columns}
                    placeholder="Dear {{name}}, you are cordially invited to..."
                  />
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-theme-card-border bg-theme-background/30 text-[11px]">
                      <span className="font-semibold text-theme-text-secondary">Insert variable:</span>
                      {columns.map((col) => (
                        <button
                          key={`body-${col}`}
                          type="button"
                          onClick={() => insertTokenIntoInput(bodyTextareaRef.current, body, setBody, `{{${col}}}`)}
                          className="cursor-pointer rounded-md border border-accent/30 bg-accent/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-accent transition hover:bg-accent/25"
                        >
                          {`{{${col}}}`}
                        </button>
                      ))}
                    </div>
                    <textarea
                      ref={bodyTextareaRef}
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                      placeholder={
                        composeMode === 'html'
                          ? '<p>Dear {{name}},</p>\n<p>You are cordially invited to...</p>'
                          : 'Dear {{name}},\n\nYou are cordially invited to...'
                      }
                      rows={11}
                      className={`w-full px-3 py-2 bg-theme-background/30 border border-theme-card-border rounded-xl text-xs text-theme-text-primary focus:outline-none focus:border-accent ${
                        composeMode === 'html' ? 'font-mono' : ''
                      }`}
                    />
                  </div>
                )}
              </div>

              {/* Attachments */}
              <div className="space-y-1.5">
                <label className="text-[11px] font-medium text-theme-text-secondary flex items-center gap-1.5">
                  <Paperclip className="h-3.5 w-3.5" />
                  Attachments (optional — same file(s) sent to every recipient)
                </label>
                <label className="flex items-center justify-center gap-2 px-3 py-2.5 bg-theme-background/30 border border-dashed border-theme-card-border rounded-xl text-xs text-theme-text-secondary cursor-pointer hover:border-accent hover:text-accent transition-all">
                  {isProcessingAttachments ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Paperclip className="h-3.5 w-3.5" />}
                  <span className="font-medium">Click to attach file(s) (max {formatBytes(MAX_TOTAL_ATTACHMENT_BYTES)} total)</span>
                  <input
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      handleAttachFiles(e.target.files);
                      e.target.value = '';
                    }}
                    disabled={isProcessingAttachments}
                  />
                </label>
                {attachmentError && <p className="text-[11px] text-danger">{attachmentError}</p>}
                {attachments.length > 0 && (
                  <div className="space-y-1.5">
                    {attachments.map((a) => (
                      <div
                        key={a.filename}
                        className="flex items-center justify-between gap-2 px-3 py-2 bg-theme-background/30 border border-theme-border/20 rounded-xl text-xs"
                      >
                        <div className="min-w-0 flex items-center gap-2">
                          <Paperclip className="h-3.5 w-3.5 text-theme-text-secondary shrink-0" />
                          <span className="font-semibold text-theme-text-primary truncate">{a.filename}</span>
                          <span className="text-theme-text-secondary shrink-0">({formatBytes(a.size)})</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemoveAttachment(a.filename)}
                          className="p-1 text-danger hover:bg-danger/10 rounded-lg transition-all cursor-pointer shrink-0"
                          title="Remove attachment"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Sending Options */}
              <div className="p-3.5 rounded-2xl border border-theme-card-border bg-theme-background/30 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-theme-text-primary flex items-center gap-1.5">
                    <Clock className="h-3.5 w-3.5 text-accent" />
                    Delivery Timing
                  </span>
                  <div className="inline-flex items-center gap-1 bg-theme-border/20 rounded-lg p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSendMode('now')}
                      className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition-all ${
                        sendMode === 'now' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                      }`}
                    >
                      Send Immediately
                    </button>
                    <button
                      type="button"
                      onClick={() => setSendMode('later')}
                      className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition-all ${
                        sendMode === 'later' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                      }`}
                    >
                      Schedule for Later
                    </button>
                  </div>
                </div>

                {sendMode === 'later' && (
                  <div className="space-y-1">
                    <input
                      type="datetime-local"
                      value={sendAt}
                      onChange={(e) => setSendAt(e.target.value)}
                      className="w-full px-3 py-2 bg-theme-background/50 border border-theme-card-border rounded-xl text-xs text-theme-text-primary focus:outline-none focus:border-accent"
                    />
                    {!scheduleValid && (
                      <p className="text-[11px] text-danger">Choose a valid future date and time.</p>
                    )}
                  </div>
                )}

                {recipientCount > 1 && (
                  <div className="space-y-2 pt-2 border-t border-theme-border/20">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-theme-text-primary">Sending pace</span>
                      <div className="inline-flex items-center gap-1 bg-theme-border/20 rounded-lg p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setPaceMode('gap')}
                          className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer ${
                            paceMode === 'gap' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                          }`}
                        >
                          Set the gap
                        </button>
                        <button
                          type="button"
                          onClick={() => setPaceMode('finish_by')}
                          className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer ${
                            paceMode === 'finish_by' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                          }`}
                        >
                          Finish by
                        </button>
                      </div>
                    </div>

                    {paceMode === 'gap' ? (
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <input
                            type="number"
                            min={MIN_PACE_GAP_SEC}
                            step={1}
                            value={paceGapSeconds}
                            onChange={(e) => setPaceGapSeconds(Number(e.target.value))}
                            className="w-24 px-2.5 py-1.5 bg-theme-background/50 border border-theme-card-border rounded-xl text-xs text-theme-text-primary focus:outline-none focus:border-accent"
                          />
                          <span className="text-[11px] text-theme-text-secondary">seconds between mails (min 2s)</span>
                        </div>
                        {paceValid ? (
                          <p className="text-[11px] text-theme-text-secondary">
                            All {recipientCount} mails will be sent by{' '}
                            <strong className="text-theme-text-primary">{new Date(paceFinishMs).toLocaleString()}</strong>
                          </p>
                        ) : (
                          <p className="text-[11px] text-danger">Gap must be at least {MIN_PACE_GAP_SEC} seconds.</p>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <input
                          type="datetime-local"
                          value={paceFinishBy}
                          onChange={(e) => setPaceFinishBy(e.target.value)}
                          className="w-full px-3 py-2 bg-theme-background/50 border border-theme-card-border rounded-xl text-xs text-theme-text-primary focus:outline-none focus:border-accent"
                        />
                        {paceValid ? (
                          <p className="text-[11px] text-theme-text-secondary">
                            Computed gap: <strong className="text-theme-text-primary">{effectiveGapSec.toFixed(1)}s</strong> between mails.
                          </p>
                        ) : (
                          <p className="text-[11px] text-danger">
                            Earliest valid finish time is{' '}
                            <strong>{new Date(earliestFinishMs).toLocaleString()}</strong> (2s minimum gap).
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-theme-text-secondary">Batch name (optional)</span>
                  <input
                    type="text"
                    value={batchName}
                    onChange={(e) => setBatchName(e.target.value)}
                    placeholder="e.g. New Year 2027 - Alumni"
                    className="w-full px-3 py-2 bg-theme-background/50 border border-theme-card-border rounded-xl text-xs text-theme-text-primary focus:outline-none focus:border-accent"
                  />
                </label>

                <label className="flex items-center gap-2 text-xs text-theme-text-secondary cursor-pointer select-none pt-1 border-t border-theme-border/20">
                  <input
                    type="checkbox"
                    checked={unsubscribeFooter}
                    onChange={(e) => setUnsubscribeFooter(e.target.checked)}
                    className="rounded border-theme-card-border accent-accent cursor-pointer"
                  />
                  <span>Include optional List-Unsubscribe header &amp; footer</span>
                </label>
              </div>
            </>
          ) : (
            /* Live Preview Panel */
            <div className="space-y-3">
              {/* Recipient Stepper + Toggles */}
              <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-theme-background/30 border border-theme-border/20">
                <div className="flex items-center gap-1.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setPreviewIndex((i) => Math.max(0, i - 1))}
                    disabled={safePreviewIndex <= 0}
                    aria-label="Previous recipient"
                    className="p-1 rounded-lg border border-theme-card-border hover:bg-theme-border/30 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="font-mono text-[11px] font-semibold px-1.5 text-theme-text-primary">
                    {validRecipients.length > 0 ? `${safePreviewIndex + 1} / ${validRecipients.length}` : '0 / 0'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPreviewIndex((i) => Math.min(validRecipients.length - 1, i + 1))}
                    disabled={safePreviewIndex >= validRecipients.length - 1}
                    aria-label="Next recipient"
                    className="p-1 rounded-lg border border-theme-card-border hover:bg-theme-border/30 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                  {previewRecipient && (
                    <span className="text-[11px] text-theme-text-secondary truncate max-w-[180px] ml-1">
                      <strong>{previewRecipient.name || '(no name)'}</strong> ({previewRecipient.email})
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <div className="inline-flex bg-theme-border/20 rounded-lg p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setPreviewRenderMode('rendered')}
                      className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer ${
                        previewRenderMode === 'rendered' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                      }`}
                    >
                      Rendered
                    </button>
                    <button
                      type="button"
                      onClick={() => setPreviewRenderMode('plaintext')}
                      className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer ${
                        previewRenderMode === 'plaintext' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                      }`}
                    >
                      Plain text
                    </button>
                  </div>

                  {previewRenderMode === 'rendered' && (
                    <div className="inline-flex bg-theme-border/20 rounded-lg p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setPreviewViewport('desktop')}
                        title="Desktop viewport"
                        className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer flex items-center gap-1 ${
                          previewViewport === 'desktop' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                        }`}
                      >
                        <Monitor className="h-3 w-3" /> Desktop
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewViewport('mobile')}
                        title="Mobile 375px viewport"
                        className={`px-2 py-0.5 rounded-md font-semibold cursor-pointer flex items-center gap-1 ${
                          previewViewport === 'mobile' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                        }`}
                      >
                        <Smartphone className="h-3 w-3" /> Mobile
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="px-3.5 py-2 bg-theme-background/30 border border-theme-border/20 rounded-xl text-xs">
                <span className="text-[9px] text-theme-text-secondary uppercase font-bold mr-2">Subject</span>
                <span className="font-bold text-theme-text-primary">{mergedPreviewSubject || '(no subject)'}</span>
              </div>

              {previewRenderMode === 'rendered' ? (
                <div className={previewViewport === 'mobile' ? 'flex justify-center bg-theme-background/20 rounded-2xl p-3 border border-theme-border/20' : ''}>
                  <div className={previewViewport === 'mobile' ? 'w-[375px] max-w-full' : 'w-full'}>
                    <EmailHtmlPreview
                      title="Guest invite preview"
                      subject={mergedPreviewSubject}
                      bodyText={mergedPreviewPlain}
                      bodyHtml={
                        composeMode === 'card'
                          ? appliedCard?.previewHtml
                          : composeMode !== 'plain'
                            ? mergedPreviewBody
                            : undefined
                      }
                      bodyIsHtml={composeMode !== 'plain'}
                      isGreetingCard={composeMode === 'card' && appliedCard !== null}
                      category="GUEST_INVITE"
                      badgeText={resolveBadgeText()}
                      background={backgroundChoiceFor(bgPick)}
                      themeId={selectedThemeId || undefined}
                      themeOverrides={
                        composeMode === 'card' && appliedCard
                          ? buildEffectiveCardOverrides(appliedCard.includeFooter)
                          : overrideCount > 0
                            ? themeOverrides
                            : undefined
                      }
                      className="w-full h-[460px] rounded-2xl border border-theme-border/30 bg-slate-200"
                    />
                  </div>
                </div>
              ) : (
                <pre className="w-full min-h-[260px] max-h-[460px] overflow-auto p-4 rounded-2xl border border-theme-border/30 bg-theme-background/40 text-xs text-theme-text-primary whitespace-pre-wrap font-mono leading-relaxed">
                  {mergedPreviewPlain || '(empty message)'}
                  {unsubscribeFooter ? '\n\n---\nTo unsubscribe from future mailings, reply with "UNSUBSCRIBE".' : ''}
                </pre>
              )}

              {attachments.length > 0 && (
                <p className="text-[10px] text-theme-text-secondary">
                  Attached: {attachments.map((a) => a.filename).join(', ')}
                </p>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => setIsConfirmOpen(true)}
            disabled={!canSend}
            className="w-full flex items-center justify-center gap-2 py-3 bg-accent hover:bg-primary-light disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold rounded-xl transition-all shadow-md shadow-accent/15 cursor-pointer text-xs"
          >
            {isSending ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {sendMode === 'later' ? 'Scheduling' : 'Sending'} {sendProgress.sent + sendProgress.failed} / {sendProgress.total}...
              </>
            ) : (
              <>
                {sendMode === 'later' ? <Clock className="h-4 w-4" /> : <Send className="h-4 w-4" />}
                {sendMode === 'later' ? 'Schedule' : 'Send'} to {validRecipients.length} Recipient{validRecipients.length === 1 ? '' : 's'}
              </>
            )}
          </button>
        </div>
      </div>

      {/* Send Confirmation Modal */}
      {isConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4 animate-in fade-in duration-200">
          <div className="glass-panel w-full max-w-md rounded-3xl p-6 space-y-4 border border-white/15 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-theme-text-primary flex items-center gap-2">
                <Send className="h-4 w-4 text-accent" />
                Confirm {sendMode === 'later' ? 'Scheduled Campaign' : 'Mail Merge Send'}
              </h2>
              <button
                type="button"
                onClick={() => setIsConfirmOpen(false)}
                className="h-8 w-8 flex items-center justify-center rounded-lg hover:bg-theme-border/30 text-theme-text-secondary cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-2 rounded-2xl bg-theme-background/40 border border-theme-border/20 p-4 text-xs">
              <div className="flex justify-between gap-2">
                <span className="text-theme-text-secondary">Recipients:</span>
                <span className="font-bold text-theme-text-primary">{validRecipients.length} valid</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-theme-text-secondary">Subject (1st):</span>
                <span className="font-semibold text-theme-text-primary truncate max-w-[240px]">
                  {mergedPreviewSubject || '(no subject)'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-theme-text-secondary">Format:</span>
                <span className="font-semibold text-theme-text-primary uppercase">{composeMode}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-theme-text-secondary">Delivery:</span>
                <span className="font-semibold text-theme-text-primary">
                  {sendMode === 'later' && sendAt ? `Scheduled (${new Date(sendAt).toLocaleString()})` : 'Immediately (after buffer)'}
                </span>
              </div>
              {recipientCount > 1 && (
                <>
                  <div className="flex justify-between gap-2">
                    <span className="text-theme-text-secondary">Start:</span>
                    <span className="font-semibold text-theme-text-primary">{new Date(paceStartMs).toLocaleString()}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-theme-text-secondary">Finish:</span>
                    <span className="font-semibold text-theme-text-primary">
                      {Number.isFinite(paceFinishMs) ? new Date(paceFinishMs).toLocaleString() : '—'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-theme-text-secondary">Gap:</span>
                    <span className="font-semibold text-theme-text-primary">
                      {Number.isFinite(effectiveGapSec) ? `${effectiveGapSec.toFixed(1)}s` : '—'}
                    </span>
                  </div>
                </>
              )}
              <div className="flex justify-between gap-2">
                <span className="text-theme-text-secondary">Attachments:</span>
                <span className="font-semibold text-theme-text-primary">{attachments.length} file(s)</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-theme-text-secondary">List-Unsubscribe:</span>
                <span className="font-semibold text-theme-text-primary">{unsubscribeFooter ? 'Enabled' : 'Disabled'}</span>
              </div>
            </div>

            {(invalidRowsCount > 0 || unknownPlaceholders.length > 0) && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[11px] text-theme-text-primary space-y-1">
                {invalidRowsCount > 0 && <p>• {invalidRowsCount} row(s) without valid email will be skipped.</p>}
                {unknownPlaceholders.length > 0 && (
                  <p>• Unresolved placeholders: {unknownPlaceholders.map((p) => `{{${p}}}`).join(', ')}</p>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setIsConfirmOpen(false)}
                className="px-4 py-2 rounded-xl border border-theme-card-border text-xs font-semibold text-theme-text-secondary hover:text-theme-text-primary cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmSend}
                className="px-4 py-2 rounded-xl bg-accent hover:bg-primary-light text-white text-xs font-semibold cursor-pointer flex items-center gap-1.5"
              >
                {sendMode === 'later' ? <Clock className="h-3.5 w-3.5" /> : <Send className="h-3.5 w-3.5" />}
                Confirm &amp; {sendMode === 'later' ? 'Schedule' : 'Send'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Guest Directory Picker Modal */}
      {isPickerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4 animate-in fade-in duration-200">
          <div className="glass-panel w-full max-w-lg rounded-3xl p-6 flex flex-col space-y-4 relative border border-white/15 shadow-2xl max-h-[85vh]">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-theme-text-primary flex items-center gap-2">
                <BookUser className="h-4.5 w-4.5 text-accent" />
                Add People
              </h2>
              <button
                type="button"
                onClick={() => setIsPickerOpen(false)}
                className="h-8 w-8 flex items-center justify-center rounded-lg hover:bg-theme-border/30 text-theme-text-secondary hover:text-theme-text-primary transition-all cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex items-center gap-1 bg-theme-border/20 rounded-xl p-1">
              <button
                type="button"
                onClick={() => setPickerTab('guests')}
                className={`flex-1 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg transition-all cursor-pointer ${
                  pickerTab === 'guests' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                }`}
              >
                Guest Directory{eligibleDirectoryGuests.length > 0 ? ` (${eligibleDirectoryGuests.length})` : ''}
              </button>
              <button
                type="button"
                onClick={() => setPickerTab('members')}
                className={`flex-1 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg transition-all cursor-pointer ${
                  pickerTab === 'members' ? 'bg-accent text-white' : 'text-theme-text-secondary'
                }`}
              >
                LEADS Members{eligibleMembers.length > 0 ? ` (${eligibleMembers.length})` : ''}
              </button>
            </div>

            <div className="flex items-center gap-2 px-3 py-2 bg-theme-background/30 border border-theme-card-border rounded-xl">
              <Search className="h-4 w-4 text-theme-text-secondary shrink-0" />
              <input
                type="text"
                value={pickerSearch}
                onChange={(e) => setPickerSearch(e.target.value)}
                placeholder={
                  pickerTab === 'guests'
                    ? 'Search by name, organization, or email...'
                    : 'Search by name, role/department, or email...'
                }
                className="w-full bg-transparent border-0 focus:outline-none focus:ring-0 text-xs text-theme-text-primary placeholder-theme-text-secondary"
              />
            </div>

            {pickerTab === 'members' && (
              <div className="space-y-2">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  <select
                    value={memberDivision}
                    onChange={(e) => setMemberDivision(e.target.value)}
                    aria-label="Filter by division"
                    className="rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-1.5 text-[11px] text-theme-text-primary"
                  >
                    <option value="ALL">All divisions</option>
                    {memberFilterOptions.divisions.map((d) => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                  <select
                    value={memberCampus}
                    onChange={(e) => setMemberCampus(e.target.value)}
                    aria-label="Filter by campus"
                    className="rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-1.5 text-[11px] text-theme-text-primary"
                  >
                    <option value="ALL">All campuses</option>
                    {memberFilterOptions.campuses.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                  <select
                    value={memberDepartment}
                    onChange={(e) => setMemberDepartment(e.target.value)}
                    aria-label="Filter by department"
                    className="rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-1.5 text-[11px] text-theme-text-primary"
                  >
                    <option value="ALL">All departments</option>
                    {memberFilterOptions.departments.map((d) => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                  <select
                    value={memberProgram}
                    onChange={(e) => setMemberProgram(e.target.value)}
                    aria-label="Filter by program"
                    className="rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-1.5 text-[11px] text-theme-text-primary"
                  >
                    <option value="ALL">All programs</option>
                    {memberFilterOptions.programs.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                  <select
                    value={memberStatus}
                    onChange={(e) => setMemberStatus(e.target.value)}
                    aria-label="Filter by status"
                    className="rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-1.5 text-[11px] text-theme-text-primary"
                  >
                    <option value="ALL">All statuses</option>
                    {memberFilterOptions.statuses.map((s) => (
                      <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>
                    ))}
                  </select>
                  {hasActiveMemberFilters && (
                    <button
                      type="button"
                      onClick={clearMemberFilters}
                      className="rounded-lg border border-danger/30 bg-danger/10 px-2 py-1.5 text-[11px] font-semibold text-danger hover:bg-danger/20 cursor-pointer"
                    >
                      Clear filters
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-theme-text-secondary">
              <span>
                Showing{' '}
                <strong className="text-theme-text-primary">
                  {pickerTab === 'guests' ? filteredDirectoryGuests.length : filteredMembers.length}
                </strong>{' '}
                matching {pickerTab === 'guests' ? 'guest' : 'member'}
                {(pickerTab === 'guests' ? filteredDirectoryGuests.length : filteredMembers.length) === 1 ? '' : 's'}
                {visiblePickerKeys.length > 0 && ` (${visiblePickerKeys.length} selectable)`}
              </span>
              {visiblePickerKeys.length > 0 && (
                <button
                  type="button"
                  onClick={toggleSelectAllVisible}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-accent/30 bg-accent/15 px-2.5 py-1 text-[11px] font-semibold text-accent transition hover:bg-accent/25"
                >
                  {allVisibleSelected ? (
                    <>
                      <Square className="h-3.5 w-3.5" /> Deselect all
                    </>
                  ) : (
                    <>
                      <CheckSquare className="h-3.5 w-3.5" /> Select all ({visiblePickerKeys.length})
                    </>
                  )}
                </button>
              )}
            </div>

            <div className="flex-1 overflow-y-auto space-y-1.5 min-h-[12rem]">
              {pickerTab === 'guests' ? (
                eligibleDirectoryGuests.length === 0 ? (
                  <p className="text-xs text-theme-text-secondary py-8 text-center">
                    No Guest Directory entries with an email address on file yet.
                  </p>
                ) : filteredDirectoryGuests.length === 0 ? (
                  <p className="text-xs text-theme-text-secondary py-8 text-center">No matches for your search.</p>
                ) : (
                  filteredDirectoryGuests.map((g) => {
                    const key = `guests:${g.id}`;
                    const isSelected = pickerSelectedIds.has(key);
                    const alreadyAdded = existingEmailSet.has((g.email || '').trim().toLowerCase());
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={alreadyAdded}
                        onClick={() => togglePickerSelection(key)}
                        className={`w-full flex items-center gap-2.5 text-left px-3 py-2.5 rounded-xl text-xs transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                          isSelected
                            ? 'bg-accent/10 border border-accent/40'
                            : 'bg-theme-background/30 border border-theme-border/20 hover:bg-theme-border/20'
                        }`}
                      >
                        {isSelected ? (
                          <CheckSquare className="h-4 w-4 text-accent shrink-0" />
                        ) : (
                          <Square className="h-4 w-4 text-theme-text-secondary/60 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <span className="font-semibold text-theme-text-primary block truncate">
                            {g.name}
                            {g.organization ? ` — ${g.organization}` : ''}
                          </span>
                          <span className="text-theme-text-secondary block truncate">
                            {g.email}
                            {alreadyAdded ? ' (already in list)' : ''}
                          </span>
                        </div>
                      </button>
                    );
                  })
                )
              ) : eligibleMembers.length === 0 ? (
                <p className="text-xs text-theme-text-secondary py-8 text-center">
                  No Members Directory entries with an email address on file yet.
                </p>
              ) : filteredMembers.length === 0 ? (
                <p className="text-xs text-theme-text-secondary py-8 text-center">No matches for your search.</p>
              ) : (
                filteredMembers.map((m) => {
                  const key = `members:${m.id}`;
                  const isSelected = pickerSelectedIds.has(key);
                  const alreadyAdded = existingEmailSet.has((m.email || '').trim().toLowerCase());
                  return (
                    <button
                      key={key}
                      type="button"
                      disabled={alreadyAdded}
                      onClick={() => togglePickerSelection(key)}
                      className={`w-full flex items-center gap-2.5 text-left px-3 py-2.5 rounded-xl text-xs transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        isSelected
                          ? 'bg-accent/10 border border-accent/40'
                          : 'bg-theme-background/30 border border-theme-border/20 hover:bg-theme-border/20'
                      }`}
                    >
                      {isSelected ? (
                        <CheckSquare className="h-4 w-4 text-accent shrink-0" />
                      ) : (
                        <Square className="h-4 w-4 text-theme-text-secondary/60 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <span className="font-semibold text-theme-text-primary block truncate">
                          {m.name}
                          {m.role ? ` — ${m.role}` : ''}
                        </span>
                        <span className="text-theme-text-secondary block truncate">
                          {m.email}
                          {alreadyAdded ? ' (already in list)' : ''}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <button
              type="button"
              onClick={handleAddFromDirectory}
              disabled={pickerSelectedIds.size === 0}
              className="w-full py-3 bg-accent hover:bg-primary-light disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold rounded-xl transition-all shadow-md shadow-accent/15 cursor-pointer text-xs"
            >
              Add {pickerSelectedIds.size > 0 ? `${pickerSelectedIds.size} Selected` : 'Selected'} Guest
              {pickerSelectedIds.size === 1 ? '' : 's'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
