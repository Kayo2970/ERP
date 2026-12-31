'use client';

import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Clipboard,
  FileSpreadsheet,
  FileUp,
  Plus,
  RotateCcw,
  Sparkles,
  Tags,
  Trash2,
  X,
} from 'lucide-react';

export interface MailMergeGridProps {
  columns: string[];
  rows: Record<string, string>[];
  onColumnsChange: (columns: string[]) => void;
  onRowsChange: (rows: Record<string, string>[]) => void;
  onNotify?: (notice: { type: 'success' | 'error'; text: string }) => void;
  allowQuickChips?: boolean;
  className?: string;
}

const PROTECTED_COLUMNS = new Set(['name', 'email']);
const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const ANGLE_EMAIL_RE = /^(.*?)<([^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+)>$/;

const SAMPLE_COLUMNS = ['name', 'email', 'company', 'role'];
const SAMPLE_ROWS: Record<string, string>[] = [
  { name: 'Ananya Sharma', email: 'ananya@example.com', company: 'Acme Labs', role: 'Speaker' },
  { name: 'Rahul Verma', email: 'rahul@example.com', company: 'Globex', role: 'Guest' },
];

function isValidEmail(value: string): boolean {
  return EMAIL_RE.test((value || '').trim());
}

function normaliseColumn(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '_');
}

function ensureRequiredColumns(cols: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of cols) {
    const c = normaliseColumn(raw);
    if (c && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  if (!seen.has('email')) out.unshift('email');
  if (!seen.has('name')) out.unshift('name');
  return out;
}

function makeEmptyRow(cols: string[]): Record<string, string> {
  const row: Record<string, string> = {};
  for (const col of cols) row[col] = '';
  return row;
}

function getColumnLetter(colIndex: number): string {
  let temp = colIndex;
  let letter = '';
  while (temp >= 0) {
    letter = String.fromCharCode((temp % 26) + 65) + letter;
    temp = Math.floor(temp / 26) - 1;
  }
  return letter;
}

function escapeCsvField(val: string): string {
  const str = val ?? '';
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function rowsToCsv(columns: string[], rows: Record<string, string>[]): string {
  const header = columns.map(escapeCsvField).join(',');
  const nonEmpty = rows.filter((r) => columns.some((c) => (r[c] ?? '').trim() !== ''));
  const lines = nonEmpty.map((r) => columns.map((c) => escapeCsvField(r[c] ?? '')).join(','));
  return [header, ...lines].join('\n');
}

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== '') || '';
  if (firstLine.includes('\t')) return '\t';
  if (firstLine.includes(';') && !firstLine.includes(',')) return ';';
  return ',';
}

function parseDelimited(text: string, delimiter: string): string[][] {
  const result: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/\r\n?/g, '\n');

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.trim() === '') {
      inQuotes = true;
      field = '';
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      result.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  result.push(row);
  return result.filter((r) => r.some((f) => f !== ''));
}

function splitAngleAddress(row: string[]): string[] {
  if (row.length !== 1) return row;
  const m = ANGLE_EMAIL_RE.exec(row[0].trim());
  return m ? [m[1].trim().replace(/^"|"$/g, ''), m[2].trim()] : row;
}

function parseTabularText(text: string): { columns: string[]; rows: Record<string, string>[] } {
  const trimmed = (text || '').trim();
  if (!trimmed) {
    return { columns: ['name', 'email'], rows: [makeEmptyRow(['name', 'email'])] };
  }

  const delimiter = detectDelimiter(trimmed);
  const rawRows = parseDelimited(trimmed, delimiter).map(splitAngleAddress);
  if (rawRows.length === 0) {
    return { columns: ['name', 'email'], rows: [makeEmptyRow(['name', 'email'])] };
  }

  const first = rawRows[0];
  const hasHeader =
    !first.some(isValidEmail) &&
    first.some((c) => /^(e-?mail|email[ _]?address|mail|name|full[ _]?name)$/i.test(c.trim()));

  let parsedCols: string[];
  let dataRows: string[][];

  if (hasHeader) {
    parsedCols = first.map((c, i) => {
      const norm = normaliseColumn(c);
      if (/^(e-?mail|email_?address|mail)$/.test(norm)) return 'email';
      if (/^(full_?name|recipient_?name)$/.test(norm)) return 'name';
      return norm || `column_${i + 1}`;
    });
    dataRows = rawRows.slice(1);
  } else {
    let emailIdx = first.findIndex(isValidEmail);
    if (emailIdx === -1) emailIdx = first.length > 1 ? 1 : 0;
    let named = false;
    parsedCols = first.map((_, i) => {
      if (i === emailIdx) return 'email';
      if (!named) {
        named = true;
        return 'name';
      }
      return `column_${i + 1}`;
    });
    dataRows = rawRows;
  }

  // Deduplicate parsed column names
  const seen = new Set<string>();
  const uniqueParsedCols = parsedCols.map((col, i) => {
    const base = col || `column_${i + 1}`;
    let candidate = base;
    let n = 2;
    while (seen.has(candidate)) candidate = `${base}_${n++}`;
    seen.add(candidate);
    return candidate;
  });

  const finalCols = ensureRequiredColumns(uniqueParsedCols);
  const records = dataRows.map((raw) => {
    const rec = makeEmptyRow(finalCols);
    uniqueParsedCols.forEach((col, i) => {
      rec[col] = (raw[i] ?? '').trim();
    });
    return rec;
  });

  return {
    columns: finalCols,
    rows: records.length > 0 ? records : [makeEmptyRow(finalCols)],
  };
}

function parseQuickToken(raw: string): { name: string; email: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const angle = ANGLE_EMAIL_RE.exec(trimmed);
  if (angle) {
    return {
      name: angle[1].trim().replace(/^"|"$/g, ''),
      email: angle[2].trim(),
    };
  }
  return { name: '', email: trimmed };
}

export function MailMergeGrid({
  columns,
  rows,
  onColumnsChange,
  onRowsChange,
  onNotify,
  allowQuickChips = true,
  className = '',
}: MailMergeGridProps) {
  const effectiveColumns = useMemo(() => ensureRequiredColumns(columns), [columns]);
  const displayRows = useMemo(
    () => (rows.length > 0 ? rows : [makeEmptyRow(effectiveColumns)]),
    [rows, effectiveColumns]
  );

  const [mode, setMode] = useState<'grid' | 'chips'>('grid');
  const [quickInput, setQuickInput] = useState('');
  const [activeCell, setActiveCell] = useState<{ r: number; c: number } | null>(null);
  const [renamingCol, setRenamingCol] = useState<{ index: number; name: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cellRefs = useRef<Map<string, HTMLInputElement>>(new Map());

  const focusCell = useCallback((r: number, c: number) => {
    setActiveCell({ r, c });
    const el = cellRefs.current.get(`${r}-${c}`);
    if (el) {
      el.focus();
      el.select();
    }
  }, []);

  const handleCellChange = (rIdx: number, col: string, value: string) => {
    const next = displayRows.map((row, idx) => (idx === rIdx ? { ...row, [col]: value } : row));
    onRowsChange(next);
  };

  const addRow = () => {
    const next = [...displayRows, makeEmptyRow(effectiveColumns)];
    onRowsChange(next);
    requestAnimationFrame(() => focusCell(next.length - 1, 0));
  };

  const removeRow = (rIdx: number) => {
    if (displayRows.length <= 1) {
      onRowsChange([makeEmptyRow(effectiveColumns)]);
      return;
    }
    onRowsChange(displayRows.filter((_, idx) => idx !== rIdx));
  };

  const addColumn = () => {
    const defaults = ['company', 'role', 'campus'];
    let candidate = defaults.find((d) => !effectiveColumns.includes(d)) || '';
    if (!candidate) {
      let n = 1;
      while (effectiveColumns.includes(n === 1 ? 'custom' : `custom_${n}`)) n++;
      candidate = n === 1 ? 'custom' : `custom_${n}`;
    }
    const nextCols = [...effectiveColumns, candidate];
    const nextRows = displayRows.map((r) => ({ ...r, [candidate]: r[candidate] ?? '' }));
    onColumnsChange(nextCols);
    onRowsChange(nextRows);
    setRenamingCol({ index: nextCols.length - 1, name: candidate });
  };

  const removeColumn = (colIdx: number) => {
    const target = effectiveColumns[colIdx];
    if (PROTECTED_COLUMNS.has(target)) {
      onNotify?.({ type: 'error', text: `The "${target}" column is required and cannot be removed.` });
      return;
    }
    const nextCols = effectiveColumns.filter((_, idx) => idx !== colIdx);
    const nextRows = displayRows.map((row) => {
      const copy = { ...row };
      delete copy[target];
      return copy;
    });
    onColumnsChange(nextCols);
    onRowsChange(nextRows);
  };

  const commitColumnRename = (colIdx: number, rawName: string) => {
    const oldName = effectiveColumns[colIdx];
    setRenamingCol(null);
    if (PROTECTED_COLUMNS.has(oldName)) return;

    const normalized = normaliseColumn(rawName);
    if (!normalized || normalized === oldName) return;
    if (effectiveColumns.includes(normalized)) {
      onNotify?.({ type: 'error', text: `Column "${normalized}" already exists.` });
      return;
    }

    const nextCols = effectiveColumns.map((c, idx) => (idx === colIdx ? normalized : c));
    const nextRows = displayRows.map((row) => {
      const copy = { ...row };
      copy[normalized] = copy[oldName] ?? '';
      delete copy[oldName];
      return copy;
    });
    onColumnsChange(nextCols);
    onRowsChange(nextRows);
  };

  const handleCellKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, r: number, c: number) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      if (!e.shiftKey) {
        if (c < effectiveColumns.length - 1) focusCell(r, c + 1);
        else if (r < displayRows.length - 1) focusCell(r + 1, 0);
        else addRow();
      } else {
        if (c > 0) focusCell(r, c - 1);
        else if (r > 0) focusCell(r - 1, effectiveColumns.length - 1);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (r < displayRows.length - 1) focusCell(r + 1, c);
      else addRow();
    } else if (e.key === 'ArrowUp' && r > 0) {
      e.preventDefault();
      focusCell(r - 1, c);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (r < displayRows.length - 1) focusCell(r + 1, c);
      else addRow();
    } else if (e.key === 'ArrowLeft' && c > 0) {
      const input = e.currentTarget;
      if (input.selectionStart === 0 && input.selectionEnd === 0) {
        e.preventDefault();
        focusCell(r, c - 1);
      }
    } else if (e.key === 'ArrowRight' && c < effectiveColumns.length - 1) {
      const input = e.currentTarget;
      if (input.selectionStart === input.value.length && input.selectionEnd === input.value.length) {
        e.preventDefault();
        focusCell(r, c + 1);
      }
    }
  };

  const handleCellPaste = (e: React.ClipboardEvent<HTMLInputElement>, startR: number, startC: number) => {
    const text = e.clipboardData.getData('text');
    if (!text || (!text.includes('\t') && !text.includes('\n') && !text.includes(','))) return;

    e.preventDefault();
    const delimiter = detectDelimiter(text);
    const matrix = parseDelimited(text, delimiter);
    if (matrix.length === 0) return;

    const firstRow = matrix[0];
    const isFullTableHeader =
      startR === 0 &&
      startC === 0 &&
      !firstRow.some(isValidEmail) &&
      firstRow.some((t) => /^(e-?mail|email[ _]?address|mail|name)$/i.test(t.trim()));

    if (isFullTableHeader) {
      const parsed = parseTabularText(text);
      onColumnsChange(parsed.columns);
      onRowsChange(parsed.rows);
      onNotify?.({
        type: 'success',
        text: `Imported ${parsed.rows.length} row${parsed.rows.length === 1 ? '' : 's'} with ${parsed.columns.length} columns.`,
      });
      return;
    }

    const neededCols = Math.max(effectiveColumns.length, startC + Math.max(...matrix.map((r) => r.length)));
    const nextCols = [...effectiveColumns];
    while (nextCols.length < neededCols) {
      let idx = nextCols.length + 1;
      while (nextCols.includes(`col_${idx}`)) idx++;
      nextCols.push(`col_${idx}`);
    }

    const neededRows = Math.max(displayRows.length, startR + matrix.length);
    const nextRows = displayRows.map((r) => ({ ...r }));
    while (nextRows.length < neededRows) {
      nextRows.push(makeEmptyRow(nextCols));
    }

    for (let rIdx = 0; rIdx < matrix.length; rIdx++) {
      for (let cIdx = 0; cIdx < matrix[rIdx].length; cIdx++) {
        const colName = nextCols[startC + cIdx];
        nextRows[startR + rIdx][colName] = matrix[rIdx][cIdx];
      }
    }

    if (nextCols.length !== effectiveColumns.length) onColumnsChange(nextCols);
    onRowsChange(nextRows);
    onNotify?.({ type: 'success', text: `Pasted ${matrix.length} row${matrix.length === 1 ? '' : 's'} into grid.` });
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseTabularText(text);
      onColumnsChange(parsed.columns);
      onRowsChange(parsed.rows);
      onNotify?.({
        type: 'success',
        text: `Loaded ${file.name} (${parsed.rows.length} row${parsed.rows.length === 1 ? '' : 's'}).`,
      });
    } catch {
      onNotify?.({ type: 'error', text: `Failed to read ${file.name}.` });
    }
  };

  const copyAsCsv = async () => {
    const csv = rowsToCsv(effectiveColumns, displayRows);
    try {
      await navigator.clipboard.writeText(csv);
      onNotify?.({ type: 'success', text: 'Copied recipient grid as CSV.' });
    } catch {
      onNotify?.({ type: 'error', text: 'Could not access clipboard.' });
    }
  };

  const loadSample = () => {
    const cols = ensureRequiredColumns([...SAMPLE_COLUMNS, ...effectiveColumns.filter((c) => !SAMPLE_COLUMNS.includes(c))]);
    const sample = SAMPLE_ROWS.map((r) => ({ ...makeEmptyRow(cols), ...r }));
    onColumnsChange(cols);
    onRowsChange(sample);
    onNotify?.({ type: 'success', text: 'Loaded sample recipients.' });
  };

  const clearGrid = () => {
    onRowsChange([makeEmptyRow(effectiveColumns)]);
  };

  // Quick Chips helpers synced directly with `rows`
  const chipRows = useMemo(
    () =>
      displayRows
        .map((row, index) => ({ row, index }))
        .filter(({ row }) => (row.email ?? '').trim() !== '' || (row.name ?? '').trim() !== ''),
    [displayRows]
  );

  const appendQuickEntries = (rawText: string) => {
    const parts = rawText
      .split(/[\n\t,;]+/)
      .map(parseQuickToken)
      .filter((item): item is { name: string; email: string } => item !== null);
    if (parts.length === 0) return;

    const existing = displayRows.filter((r) => effectiveColumns.some((c) => (r[c] ?? '').trim() !== ''));
    const added = parts.map((p) => ({
      ...makeEmptyRow(effectiveColumns),
      name: p.name,
      email: p.email,
    }));
    onRowsChange([...existing, ...added]);
  };

  const commitQuickInput = () => {
    if (!quickInput.trim()) return;
    appendQuickEntries(quickInput);
    setQuickInput('');
  };

  const filledRowsCount = displayRows.filter((r) => effectiveColumns.some((c) => (r[c] ?? '').trim() !== '')).length;
  const validRecipientsCount = displayRows.filter((r) => isValidEmail(r.email ?? '')).length;

  return (
    <div className={`glass-panel overflow-hidden rounded-2xl border border-theme-card-border bg-theme-card ${className}`}>
      {/* Header / Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-theme-border bg-theme-background/40 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <FileSpreadsheet className="h-3.5 w-3.5" />
          </div>
          <span className="font-bold text-theme-text-primary">Recipients</span>
          <span className="rounded-full border border-theme-border bg-theme-background/60 px-2 py-0.5 text-[10px] font-medium text-theme-text-secondary">
            {filledRowsCount} row{filledRowsCount === 1 ? '' : 's'} · {effectiveColumns.length} cols
          </span>

          {allowQuickChips && (
            <div
              className="inline-flex rounded-lg border border-theme-border bg-theme-background/60 p-0.5 text-[11px]"
              role="group"
              aria-label="Recipient entry mode"
            >
              <button
                type="button"
                onClick={() => setMode('grid')}
                aria-pressed={mode === 'grid'}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-semibold transition ${
                  mode === 'grid'
                    ? 'bg-accent text-accent-foreground shadow-xs'
                    : 'text-theme-text-secondary hover:text-theme-text-primary'
                }`}
              >
                <FileSpreadsheet className="h-3 w-3" />
                Grid
              </button>
              <button
                type="button"
                onClick={() => setMode('chips')}
                aria-pressed={mode === 'chips'}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-semibold transition ${
                  mode === 'chips'
                    ? 'bg-accent text-accent-foreground shadow-xs'
                    : 'text-theme-text-secondary hover:text-theme-text-primary'
                }`}
              >
                <Tags className="h-3 w-3" />
                Quick Chips
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.tsv,.txt"
            className="hidden"
            onChange={handleFileUpload}
          />
          {mode === 'grid' && (
            <>
              <button
                type="button"
                onClick={addRow}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-1 text-xs font-semibold text-theme-text-primary hover:bg-theme-background transition"
              >
                <Plus className="h-3 w-3 text-success" />
                Add Row
              </button>
              <button
                type="button"
                onClick={addColumn}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-1 text-xs font-semibold text-theme-text-primary hover:bg-theme-background transition"
              >
                <Plus className="h-3 w-3 text-accent" />
                Add Column
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-theme-card-border bg-theme-background/50 px-2 py-1 text-xs font-semibold text-theme-text-primary hover:bg-theme-background transition"
          >
            <FileUp className="h-3 w-3 text-accent" />
            Upload CSV/TSV
          </button>
          <button
            type="button"
            title="Copy as CSV"
            aria-label="Copy as CSV"
            onClick={copyAsCsv}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg border border-theme-card-border bg-theme-background/50 text-theme-text-secondary hover:text-theme-text-primary hover:bg-theme-background transition"
          >
            <Clipboard className="h-3.5 w-3.5" />
          </button>
          {filledRowsCount === 0 ? (
            <button
              type="button"
              onClick={loadSample}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-accent/30 bg-accent/15 px-2 py-1 text-xs font-semibold text-accent hover:bg-accent/25 transition"
            >
              <Sparkles className="h-3 w-3" />
              Load Sample
            </button>
          ) : (
            <button
              type="button"
              title="Clear recipients"
              aria-label="Clear recipients"
              onClick={clearGrid}
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-theme-text-secondary hover:bg-danger/15 hover:text-danger transition"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Body: Grid or Quick Chips */}
      {mode === 'grid' ? (
        <div className="max-h-[420px] overflow-auto">
          <table className="w-full border-collapse text-left text-xs" role="grid" aria-label="Mail merge recipients grid">
            <thead>
              {/* Column letters A, B, C... */}
              <tr className="border-b border-theme-border bg-theme-background/30 text-theme-text-secondary select-none">
                <th scope="col" className="w-10 border-r border-theme-border px-2 py-1 text-center font-mono text-[10px]">
                  #
                </th>
                {effectiveColumns.map((_, colIdx) => (
                  <th
                    key={colIdx}
                    scope="col"
                    className="border-r border-theme-border px-3 py-1 text-center font-mono text-[11px] font-bold"
                  >
                    {getColumnLetter(colIdx)}
                  </th>
                ))}
                <th scope="col" className="w-10 px-2 py-1 text-center text-[10px]">
                  Act
                </th>
              </tr>

              {/* Column names & {{merge}} tokens */}
              <tr className="border-b border-theme-border bg-theme-background/50">
                <th scope="col" className="border-r border-theme-border px-2 py-1.5 text-center text-[10px] text-theme-text-secondary">
                  Col
                </th>
                {effectiveColumns.map((col, colIdx) => {
                  const isProtected = PROTECTED_COLUMNS.has(col);
                  const isRenaming = renamingCol?.index === colIdx;

                  return (
                    <th key={col} scope="col" className="group border-r border-theme-border px-2.5 py-1.5 font-medium">
                      {isRenaming ? (
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            value={renamingCol.name}
                            onChange={(e) => setRenamingCol({ index: colIdx, name: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitColumnRename(colIdx, renamingCol.name);
                              if (e.key === 'Escape') setRenamingCol(null);
                            }}
                            onBlur={() => commitColumnRename(colIdx, renamingCol.name)}
                            autoFocus
                            className="w-full rounded-md border border-accent bg-theme-background px-1.5 py-0.5 font-mono text-xs text-theme-text-primary outline-none"
                          />
                          <button
                            type="button"
                            aria-label="Save column name"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              commitColumnRename(colIdx, renamingCol.name);
                            }}
                            className="cursor-pointer text-success"
                          >
                            <Check className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-1.5">
                          <button
                            type="button"
                            disabled={isProtected}
                            onClick={() => !isProtected && setRenamingCol({ index: colIdx, name: col })}
                            title={isProtected ? `${col} is required` : 'Click to rename column'}
                            className={`flex items-center gap-1.5 text-left ${isProtected ? 'cursor-default' : 'cursor-pointer'}`}
                          >
                            <span
                              className={`rounded px-1.5 py-0.5 font-mono text-xs font-semibold ${
                                isProtected
                                  ? 'bg-accent/15 text-accent'
                                  : 'bg-theme-background/80 text-theme-text-primary border border-theme-border'
                              }`}
                            >
                              {col}
                            </span>
                            <span className="font-mono text-[10px] text-theme-text-secondary">{`{{${col}}}`}</span>
                          </button>
                          {!isProtected && (
                            <button
                              type="button"
                              title={`Delete column ${col}`}
                              aria-label={`Delete column ${col}`}
                              onClick={() => removeColumn(colIdx)}
                              className="cursor-pointer text-theme-text-secondary opacity-0 transition group-hover:opacity-100 hover:text-danger"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      )}
                    </th>
                  );
                })}
                <th scope="col" className="px-2 py-1.5 text-center">
                  <button
                    type="button"
                    title="Add custom column"
                    aria-label="Add custom column"
                    onClick={addColumn}
                    className="cursor-pointer text-theme-text-secondary hover:text-accent transition"
                  >
                    <Plus className="mx-auto h-3.5 w-3.5" />
                  </button>
                </th>
              </tr>
            </thead>

            <tbody className="divide-y divide-theme-border">
              {displayRows.map((row, rIdx) => {
                const rawEmail = (row.email ?? '').trim();
                const emailValid = rawEmail !== '' && isValidEmail(rawEmail);
                const emailInvalid = rawEmail !== '' && !emailValid;

                return (
                  <tr key={rIdx} className="group hover:bg-theme-background/30">
                    <td className="border-r border-theme-border bg-theme-background/30 px-2 py-1 text-center font-mono text-[11px] text-theme-text-secondary select-none">
                      {rIdx + 1}
                    </td>

                    {effectiveColumns.map((col, cIdx) => {
                      const isEmailCol = col === 'email';
                      const cellVal = row[col] ?? '';
                      const isFocused = activeCell?.r === rIdx && activeCell?.c === cIdx;

                      return (
                        <td
                          key={col}
                          role="gridcell"
                          className={`relative border-r border-theme-border p-0 ${
                            isEmailCol && emailInvalid ? 'bg-danger/10' : ''
                          }`}
                        >
                          <input
                            ref={(el) => {
                              const key = `${rIdx}-${cIdx}`;
                              if (el) cellRefs.current.set(key, el);
                              else cellRefs.current.delete(key);
                            }}
                            type="text"
                            value={cellVal}
                            onChange={(e) => handleCellChange(rIdx, col, e.target.value)}
                            onFocus={() => setActiveCell({ r: rIdx, c: cIdx })}
                            onKeyDown={(e) => handleCellKeyDown(e, rIdx, cIdx)}
                            onPaste={(e) => handleCellPaste(e, rIdx, cIdx)}
                            aria-label={`Row ${rIdx + 1}, column ${col}`}
                            placeholder={
                              rIdx === 0
                                ? isEmailCol
                                  ? 'guest@example.com'
                                  : col === 'name'
                                    ? 'Full Name'
                                    : ''
                                : ''
                            }
                            className={`w-full bg-transparent py-1.5 pl-2.5 text-xs text-theme-text-primary outline-none transition placeholder:text-theme-text-secondary/50 ${
                              isEmailCol ? 'pr-7 font-mono text-[11.5px]' : 'pr-2.5'
                            } ${isFocused ? 'bg-accent/10 ring-2 ring-inset ring-accent' : ''}`}
                          />
                          {isEmailCol && emailInvalid && (
                            <span
                              title="Invalid email address"
                              aria-label="Invalid email address"
                              className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-danger"
                            >
                              <AlertCircle className="h-3.5 w-3.5" />
                            </span>
                          )}
                          {isEmailCol && emailValid && (
                            <span
                              title="Valid email address"
                              aria-label="Valid email address"
                              className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-success"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </span>
                          )}
                        </td>
                      );
                    })}

                    <td className="px-1 text-center">
                      <button
                        type="button"
                        title={`Delete row ${rIdx + 1}`}
                        aria-label={`Delete row ${rIdx + 1}`}
                        onClick={() => removeRow(rIdx)}
                        className="cursor-pointer text-theme-text-secondary opacity-0 transition group-hover:opacity-100 hover:text-danger"
                      >
                        <Trash2 className="mx-auto h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="p-3">
          <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-theme-card-border bg-theme-background/40 p-2.5">
            {chipRows.map(({ row, index }) => {
              const email = (row.email ?? '').trim();
              const name = (row.name ?? '').trim();
              const label = name && email ? `${name} <${email}>` : email || name;
              const invalid = email !== '' && !isValidEmail(email);

              return (
                <span
                  key={`${index}-${email}-${name}`}
                  className={`inline-flex max-w-[16rem] items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs ${
                    invalid
                      ? 'border-danger/40 bg-danger/10 text-danger'
                      : 'border-theme-card-border bg-theme-card text-theme-text-primary'
                  }`}
                >
                  {invalid && <AlertCircle className="h-3 w-3 shrink-0" />}
                  <span className="truncate">{label}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${label}`}
                    onClick={() => removeRow(index)}
                    className="cursor-pointer text-theme-text-secondary hover:text-danger"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              );
            })}
            <input
              type="text"
              value={quickInput}
              onChange={(e) => setQuickInput(e.target.value)}
              onBlur={commitQuickInput}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',' || (e.key === 'Tab' && quickInput.trim())) {
                  e.preventDefault();
                  commitQuickInput();
                } else if (e.key === 'Backspace' && !quickInput && chipRows.length > 0) {
                  removeRow(chipRows[chipRows.length - 1].index);
                }
              }}
              onPaste={(e) => {
                const pasted = e.clipboardData.getData('text');
                if (/[\n\t,;]/.test(pasted)) {
                  e.preventDefault();
                  appendQuickEntries(pasted);
                }
              }}
              placeholder="Type email or Name <email>, press Enter or comma…"
              aria-label="Quick add recipients"
              className="min-w-[15rem] flex-1 bg-transparent px-1 py-0.5 text-xs text-theme-text-primary outline-none placeholder:text-theme-text-secondary/60"
            />
          </div>
        </div>
      )}

      {/* Footer Status Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-theme-border bg-theme-background/40 px-3 py-1.5 text-[11px] text-theme-text-secondary">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-success" />
            <strong className="text-theme-text-primary">{validRecipientsCount}</strong> valid recipient
            {validRecipientsCount === 1 ? '' : 's'}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {mode === 'grid'
              ? 'Tab / Enter / Arrows to navigate'
              : 'Press Enter or comma to add chips, Backspace to remove'}
          </span>
        </div>
        <span>Paste directly from Excel or Google Sheets</span>
      </div>
    </div>
  );
}
