'use client';

import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Bold,
  Code,
  Image as ImageIcon,
  Italic,
  Link2,
  List,
  ListOrdered,
  Minus,
  Palette,
  Quote,
  Redo2,
  RemoveFormatting,
  Strikethrough,
  Underline,
  Undo2,
  Unlink,
  X,
} from 'lucide-react';
import { EmailImageLibrary, type EmailImageInsertOptions } from '@/components/email-image-library';
import { getEmailImageUrl, type EmailImage } from '@/lib/email-images';
import { sanitizeEditorHtml } from '@/lib/mail-merge';

export interface MailMergeRichEditorHandle {
  insertText: (text: string) => void;
  focus: () => void;
}

export interface MailMergeRichEditorProps {
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  mergeColumns?: string[];
  onInsertPlaceholder?: (token: string) => void;
  className?: string;
}

const COLOR_SWATCHES = [
  { label: 'Default', value: '#0f172a' },
  { label: 'Slate', value: '#475569' },
  { label: 'Accent Blue', value: '#1d64b2' },
  { label: 'Emerald', value: '#15803d' },
  { label: 'Amber', value: '#b45309' },
  { label: 'Rose', value: '#be123c' },
  { label: 'Violet', value: '#7c3aed' },
];

type ActiveFormats = {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  ul: boolean;
  ol: boolean;
  left: boolean;
  center: boolean;
  right: boolean;
  justify: boolean;
};

const EMPTY_ACTIVE: ActiveFormats = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  ul: false,
  ol: false,
  left: false,
  center: false,
  right: false,
  justify: false,
};

/** Strips <style> blocks and delegates active-tag / img sanitization to shared helper. */
function sanitizeHtml(html: string): string {
  return sanitizeEditorHtml((html || '').replace(/<style[\s\S]*?<\/style>/gi, ''));
}

function isHtmlEmpty(html: string): boolean {
  if (/<(img|hr)\b/i.test(html)) return false;
  const text = (html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .trim();
  return text.length === 0;
}

function ToolbarButton({
  active,
  title,
  onClick,
  children,
}: {
  active?: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-xs transition ${
        active
          ? 'bg-accent/15 text-accent ring-1 ring-accent/30'
          : 'text-theme-text-secondary hover:bg-theme-background/70 hover:text-theme-text-primary'
      }`}
    >
      {children}
    </button>
  );
}

export const MailMergeRichEditor = forwardRef<MailMergeRichEditorHandle, MailMergeRichEditorProps>(
  function MailMergeRichEditor(
    { value, onChange, placeholder = 'Write your message…', mergeColumns, onInsertPlaceholder, className = '' },
    ref
  ) {
    const editorRef = useRef<HTMLDivElement>(null);
    const lastHtmlRef = useRef<string>('');
    const savedRangeRef = useRef<Range | null>(null);

    const [active, setActive] = useState<ActiveFormats>(EMPTY_ACTIVE);
    const [blockTag, setBlockTag] = useState('P');
    const [showColors, setShowColors] = useState(false);
    const [linkOpen, setLinkOpen] = useState(false);
    const [linkUrl, setLinkUrl] = useState('https://');
    const [linkText, setLinkText] = useState('');
    const [imagePickerOpen, setImagePickerOpen] = useState(false);

    const saveSelection = useCallback(() => {
      const el = editorRef.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (el.contains(range.commonAncestorContainer)) {
        savedRangeRef.current = range.cloneRange();
      }
    }, []);

    const restoreSelection = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const sel = window.getSelection();
      if (!sel) return;
      if (savedRangeRef.current && el.contains(savedRangeRef.current.commonAncestorContainer)) {
        sel.removeAllRanges();
        sel.addRange(savedRangeRef.current);
      } else {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }, []);

    const emitChange = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      const raw = el.innerHTML;
      const clean = isHtmlEmpty(raw)
        ? ''
        : sanitizeHtml(raw).replace(/^(?:<p><br><\/p>|<br\s*\/?>|\s)+|(?:<p><br><\/p>|<br\s*\/?>|\s)+$/gi, '');
      lastHtmlRef.current = clean;
      onChange(clean);
    }, [onChange]);

    const refreshActive = useCallback(() => {
      const el = editorRef.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return;
      saveSelection();
      try {
        const block = String(document.queryCommandValue('formatBlock') || 'p')
          .toUpperCase()
          .replace(/[<>]/g, '');
        setBlockTag(['H2', 'H3', 'BLOCKQUOTE'].includes(block) ? block : 'P');
        setActive({
          bold: document.queryCommandState('bold'),
          italic: document.queryCommandState('italic'),
          underline: document.queryCommandState('underline'),
          strike: document.queryCommandState('strikeThrough'),
          ul: document.queryCommandState('insertUnorderedList'),
          ol: document.queryCommandState('insertOrderedList'),
          left: document.queryCommandState('justifyLeft'),
          center: document.queryCommandState('justifyCenter'),
          right: document.queryCommandState('justifyRight'),
          justify: document.queryCommandState('justifyFull'),
        });
      } catch {
        // Ignore queryCommandState errors on detached ranges
      }
    }, [saveSelection]);

    useEffect(() => {
      document.addEventListener('selectionchange', refreshActive);
      return () => document.removeEventListener('selectionchange', refreshActive);
    }, [refreshActive]);

    useEffect(() => {
      const el = editorRef.current;
      if (!el || value === lastHtmlRef.current) return;
      lastHtmlRef.current = value;
      el.innerHTML = value ? sanitizeHtml(value) : '';
    }, [value]);

    const exec = useCallback(
      (command: string, commandValue?: string) => {
        restoreSelection();
        try {
          document.execCommand('defaultParagraphSeparator', false, 'p');
          document.execCommand(command, false, commandValue);
        } catch {
          // Ignore unsupported execCommand calls
        }
        emitChange();
        refreshActive();
      },
      [emitChange, refreshActive, restoreSelection]
    );

    const insertHtmlAtCursor = useCallback(
      (html: string) => {
        restoreSelection();
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const template = document.createElement('template');
          template.innerHTML = html;
          const frag = template.content;
          const lastNode = frag.lastChild;
          range.insertNode(frag);
          if (lastNode) {
            const next = document.createRange();
            next.setStartAfter(lastNode);
            next.collapse(true);
            sel.removeAllRanges();
            sel.addRange(next);
            savedRangeRef.current = next.cloneRange();
          }
        } else if (editorRef.current) {
          editorRef.current.insertAdjacentHTML('beforeend', html);
        }
        emitChange();
      },
      [emitChange, restoreSelection]
    );

    const insertPlainAtCursor = useCallback(
      (text: string) => {
        const escaped = text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/\n/g, '<br>');
        insertHtmlAtCursor(escaped);
      },
      [insertHtmlAtCursor]
    );

    useImperativeHandle(
      ref,
      () => ({
        insertText: insertPlainAtCursor,
        focus: () => editorRef.current?.focus(),
      }),
      [insertPlainAtCursor]
    );

    const openLinkPopover = () => {
      saveSelection();
      const sel = window.getSelection();
      setLinkText(sel?.toString() || '');
      setLinkUrl('https://');
      setShowColors(false);
      setLinkOpen((v) => !v);
    };

    const applyLink = () => {
      const url = linkUrl.trim();
      if (!url || url === 'https://') {
        setLinkOpen(false);
        return;
      }
      const safeUrl = /^(https?:|mailto:|tel:)/i.test(url) ? url : `https://${url}`;
      const label = (linkText.trim() || safeUrl)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const escapedHref = safeUrl.replace(/"/g, '&quot;');
      setLinkOpen(false);
      insertHtmlAtCursor(`<a href="${escapedHref}" style="color: #1d64b2; text-decoration: underline;">${label}</a>`);
    };

    const wrapInlineCode = () => {
      restoreSelection();
      const sel = window.getSelection();
      const text = sel?.toString() || 'code';
      const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      insertHtmlAtCursor(
        `<code style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; background: rgba(148,163,184,0.18); padding: 1px 5px; border-radius: 4px;">${escaped}</code>`
      );
    };

    const handleInsertImage = (img: EmailImage, options?: EmailImageInsertOptions) => {
      const align = options?.align || 'center';
      const width = options?.width || '100%';
      const margin =
        align === 'left'
          ? 'margin:8px auto 8px 0;'
          : align === 'right'
            ? 'margin:8px 0 8px auto;'
            : 'margin:8px auto;';
      const safeAlt = (img.name || '').replace(/"/g, '&quot;');
      const src = getEmailImageUrl(img.id);
      setImagePickerOpen(false);
      insertHtmlAtCursor(
        `<img src="${src}" alt="${safeAlt}" style="display:block;max-width:100%;width:${width};height:auto;${margin}" />`
      );
    };

    const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
      const html = e.clipboardData.getData('text/html');
      if (!html) return;
      e.preventDefault();
      insertHtmlAtCursor(sanitizeHtml(html));
    };

    const handlePlaceholderClick = (col: string) => {
      const token = `{{${col}}}`;
      insertPlainAtCursor(token);
      onInsertPlaceholder?.(token);
    };

    const empty = !value;

    return (
      <div className={`glass-panel overflow-hidden rounded-2xl border border-theme-card-border bg-theme-card ${className}`}>
        {/* Formatting Toolbar */}
        <div className="flex flex-wrap items-center gap-0.5 border-b border-theme-border bg-theme-background/40 px-2 py-1.5">
          <ToolbarButton title="Undo (Ctrl+Z)" onClick={() => exec('undo')}>
            <Undo2 className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Redo (Ctrl+Y)" onClick={() => exec('redo')}>
            <Redo2 className="h-3.5 w-3.5" />
          </ToolbarButton>

          <span className="mx-1 h-4 w-px bg-theme-border" />

          <select
            aria-label="Text style"
            value={blockTag}
            onMouseDown={() => saveSelection()}
            onChange={(e) => exec('formatBlock', e.target.value)}
            className="h-7 cursor-pointer rounded-md border border-theme-card-border bg-theme-background/60 px-1.5 text-xs text-theme-text-primary outline-none hover:bg-theme-background"
          >
            <option value="P">Normal</option>
            <option value="H2">Heading</option>
            <option value="H3">Subheading</option>
            <option value="BLOCKQUOTE">Quote</option>
          </select>

          <span className="mx-1 h-4 w-px bg-theme-border" />

          <ToolbarButton title="Bold (Ctrl+B)" active={active.bold} onClick={() => exec('bold')}>
            <Bold className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Italic (Ctrl+I)" active={active.italic} onClick={() => exec('italic')}>
            <Italic className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Underline (Ctrl+U)" active={active.underline} onClick={() => exec('underline')}>
            <Underline className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Strikethrough" active={active.strike} onClick={() => exec('strikeThrough')}>
            <Strikethrough className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Inline code" onClick={wrapInlineCode}>
            <Code className="h-3.5 w-3.5" />
          </ToolbarButton>

          <div className="relative">
            <ToolbarButton
              title="Text color"
              active={showColors}
              onClick={() => {
                saveSelection();
                setLinkOpen(false);
                setShowColors((v) => !v);
              }}
            >
              <Palette className="h-3.5 w-3.5" />
            </ToolbarButton>
            {showColors && (
              <div className="absolute left-0 top-8 z-20 flex items-center gap-1.5 rounded-xl border border-theme-card-border bg-theme-card p-2 shadow-lg backdrop-blur-xl">
                {COLOR_SWATCHES.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    title={c.label}
                    aria-label={`Text color ${c.label}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      exec('foreColor', c.value);
                      setShowColors(false);
                    }}
                    className="h-5 w-5 cursor-pointer rounded-full border border-theme-border transition hover:scale-110"
                    style={{ backgroundColor: c.value }}
                  />
                ))}
              </div>
            )}
          </div>

          <span className="mx-1 h-4 w-px bg-theme-border" />

          <ToolbarButton title="Bulleted list" active={active.ul} onClick={() => exec('insertUnorderedList')}>
            <List className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Numbered list" active={active.ol} onClick={() => exec('insertOrderedList')}>
            <ListOrdered className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton
            title="Block quote"
            active={blockTag === 'BLOCKQUOTE'}
            onClick={() => exec('formatBlock', blockTag === 'BLOCKQUOTE' ? 'P' : 'BLOCKQUOTE')}
          >
            <Quote className="h-3.5 w-3.5" />
          </ToolbarButton>

          <span className="mx-1 h-4 w-px bg-theme-border" />

          <ToolbarButton title="Align left" active={active.left} onClick={() => exec('justifyLeft')}>
            <AlignLeft className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Align center" active={active.center} onClick={() => exec('justifyCenter')}>
            <AlignCenter className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Align right" active={active.right} onClick={() => exec('justifyRight')}>
            <AlignRight className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Justify" active={active.justify} onClick={() => exec('justifyFull')}>
            <AlignJustify className="h-3.5 w-3.5" />
          </ToolbarButton>

          <span className="mx-1 h-4 w-px bg-theme-border" />

          <ToolbarButton title="Insert link" active={linkOpen} onClick={openLinkPopover}>
            <Link2 className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Remove link" onClick={() => exec('unlink')}>
            <Unlink className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton
            title="Insert image from library"
            active={imagePickerOpen}
            onClick={() => {
              saveSelection();
              setLinkOpen(false);
              setShowColors(false);
              setImagePickerOpen(true);
            }}
          >
            <ImageIcon className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton
            title="Insert divider"
            onClick={() =>
              insertHtmlAtCursor('<hr style="border: 0; border-top: 1px solid #cbd5e1; margin: 16px 0;"><p><br></p>')
            }
          >
            <Minus className="h-3.5 w-3.5" />
          </ToolbarButton>
          <ToolbarButton title="Clear formatting" onClick={() => exec('removeFormat')}>
            <RemoveFormatting className="h-3.5 w-3.5" />
          </ToolbarButton>
        </div>

        {/* Link Popover */}
        {linkOpen && (
          <div className="flex flex-wrap items-center gap-2 border-b border-theme-border bg-theme-background/50 px-3 py-2 text-xs">
            <input
              type="text"
              value={linkText}
              onChange={(e) => setLinkText(e.target.value)}
              placeholder="Link text (optional)"
              className="w-36 rounded-lg border border-theme-card-border bg-theme-background/70 px-2.5 py-1 text-xs text-theme-text-primary outline-none focus:border-accent"
            />
            <input
              type="url"
              value={linkUrl}
              onChange={(e) => setLinkUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  applyLink();
                }
                if (e.key === 'Escape') setLinkOpen(false);
              }}
              placeholder="https://example.com"
              autoFocus
              className="min-w-[12rem] flex-1 rounded-lg border border-theme-card-border bg-theme-background/70 px-2.5 py-1 text-xs text-theme-text-primary outline-none focus:border-accent"
            />
            <button
              type="button"
              onClick={applyLink}
              className="cursor-pointer rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-foreground hover:opacity-90"
            >
              Apply
            </button>
            <button
              type="button"
              onClick={() => setLinkOpen(false)}
              className="cursor-pointer rounded-lg border border-theme-card-border px-2 py-1 text-xs text-theme-text-secondary hover:text-theme-text-primary"
            >
              Cancel
            </button>
          </div>
        )}

        {/* Clickable {{column}} placeholder chips */}
        {mergeColumns && mergeColumns.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-theme-border bg-theme-background/30 px-3 py-1.5 text-[11px]">
            <span className="font-semibold text-theme-text-secondary">Insert variable:</span>
            {mergeColumns.map((col) => (
              <button
                key={col}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handlePlaceholderClick(col)}
                className="cursor-pointer rounded-md border border-accent/30 bg-accent/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-accent transition hover:bg-accent/25"
              >
                {`{{${col}}}`}
              </button>
            ))}
          </div>
        )}

        {/* Editable Body */}
        <div className="relative">
          {empty && (
            <div className="pointer-events-none absolute left-3.5 top-3 text-sm text-theme-text-secondary/60">
              {placeholder}
            </div>
          )}
          <div
            ref={editorRef}
            contentEditable
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-label="Message body"
            onInput={emitChange}
            onBlur={() => {
              saveSelection();
              emitChange();
            }}
            onFocus={refreshActive}
            onPaste={handlePaste}
            className="min-h-[240px] max-h-[460px] overflow-y-auto px-3.5 py-3 text-sm leading-relaxed text-theme-text-primary outline-none [&_a]:text-accent [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-theme-border [&_blockquote]:pl-3 [&_blockquote]:text-theme-text-secondary [&_h2]:mt-2 [&_h2]:mb-1 [&_h2]:text-lg [&_h2]:font-bold [&_h3]:mt-2 [&_h3]:mb-1 [&_h3]:text-base [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 [&_ul]:list-disc [&_ul]:pl-5"
          />
        </div>

        {/* Insert Image Library Modal */}
        {imagePickerOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
            <div className="glass-panel max-h-[85vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-3xl border border-white/15 p-6 shadow-2xl">
              <div className="flex items-center justify-between">
                <h3 className="flex items-center gap-2 text-sm font-bold text-theme-text-primary">
                  <ImageIcon className="h-4 w-4 text-accent" />
                  Insert Image
                </h3>
                <button
                  type="button"
                  onClick={() => setImagePickerOpen(false)}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-theme-text-secondary hover:bg-theme-border/30 hover:text-theme-text-primary"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <EmailImageLibrary showInsertOptions onSelect={handleInsertImage} />
            </div>
          </div>
        )}
      </div>
    );
  }
);
