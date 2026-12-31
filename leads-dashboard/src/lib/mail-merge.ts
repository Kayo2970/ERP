/**
 * Shared mail-merge helpers for the browser composer/grid and server email dispatch.
 * Supports dynamic {{column_name}} placeholders, backward-compatible @name / @email
 * tokens, CSV/TSV/2D-paste parsing, and safe plain-text <-> HTML conversions.
 */

export interface MailMergeGridResult {
  columns: string[];
  rows: Record<string, string>[];
  skipped: Array<{ line: number; reason: string }>;
}

const EMAIL_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const PLACEHOLDER_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const LEGACY_TOKEN_RE = /(^|[^\w.%+-])@(name|email)\b(?!\.[a-zA-Z])/gi;

export function isValidEmail(value: string): boolean {
  return EMAIL_RE.test((value || '').trim());
}

export function normaliseColumn(name: string): string {
  return (name || '').trim().toLowerCase().replace(/\s+/g, '_');
}

export function escapeCsvField(val: string): string {
  const str = val ?? '';
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** Splits delimited text into rows of fields, honouring RFC 4180 double-quoted fields. */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const src = (text || '').replace(/\r\n?/g, '\n');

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
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  rows.push(row);
  return rows.filter((r) => r.some((f) => f !== ''));
}

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim() !== '') || '';
  if (firstLine.includes('\t')) return '\t';
  if (firstLine.includes(';') && !firstLine.includes(',')) return ';';
  return ',';
}

/** "Jane Doe <jane@x.com>" -> ["Jane Doe", "jane@x.com"] */
function splitAngleAddress(row: string[]): string[] {
  if (row.length !== 1) return row;
  const m = /^(.*?)<([^<>]+)>$/.exec(row[0]);
  return m ? [m[1].trim().replace(/^"|"$/g, ''), m[2].trim()] : row;
}

const EMAIL_HEADER_RE = /^(e-?mail|email_?address|mail)$/;
const NAME_HEADER_RE = /^(full_?name|recipient_?name|guest_?name|name)$/;

/**
 * Parses CSV, TSV, or spreadsheet 2D-pasted text into dynamic columns + row records.
 * Always ensures `name` and `email` columns exist and records any invalid/duplicate
 * email rows in `skipped` while keeping the parsed rows available for inline editing.
 */
export function parseMailMergeGrid(text: string): MailMergeGridResult {
  const trimmed = (text || '').trim();
  if (!trimmed) {
    return { columns: ['name', 'email'], rows: [], skipped: [] };
  }

  const delimiter = detectDelimiter(trimmed);
  const rawRows = parseDelimited(trimmed, delimiter).map(splitAngleAddress);
  if (rawRows.length === 0) {
    return { columns: ['name', 'email'], rows: [], skipped: [] };
  }

  const first = rawRows[0];
  const hasHeader =
    !first.some(isValidEmail) &&
    first.some((c) => {
      const norm = normaliseColumn(c);
      return EMAIL_HEADER_RE.test(norm) || NAME_HEADER_RE.test(norm);
    });

  let columns: string[];
  let dataRows: string[][];

  if (hasHeader) {
    columns = first.map((c, i) => normaliseColumn(c) || `column_${i + 1}`);
    const emailIdx = columns.findIndex((c) => EMAIL_HEADER_RE.test(c));
    if (emailIdx !== -1) columns[emailIdx] = 'email';
    const nameIdx = columns.findIndex((c) => NAME_HEADER_RE.test(c));
    if (nameIdx !== -1 && !columns.includes('name')) columns[nameIdx] = 'name';
    dataRows = rawRows.slice(1);
  } else {
    let emailIdx = first.findIndex(isValidEmail);
    if (emailIdx === -1) emailIdx = first.length > 1 ? 1 : 0;
    let named = false;
    columns = first.map((_, i) => {
      if (i === emailIdx) return 'email';
      if (!named) {
        named = true;
        return 'name';
      }
      return `column_${i + 1}`;
    });
    dataRows = rawRows;
  }

  // Track each column's index in `raw` (-1 if synthesized because input lacked `name` or `email`).
  const colSourceIdx = new Map<string, number>();
  const seenCols = new Set<string>();
  columns = columns.map((col, i) => {
    const base = col || `column_${i + 1}`;
    let candidate = base;
    let counter = 2;
    while (seenCols.has(candidate)) {
      candidate = `${base}_${counter++}`;
    }
    seenCols.add(candidate);
    colSourceIdx.set(candidate, i);
    return candidate;
  });

  if (!columns.includes('name')) {
    columns.unshift('name');
    colSourceIdx.set('name', -1);
  }
  if (!columns.includes('email')) {
    columns.splice(1, 0, 'email');
    colSourceIdx.set('email', -1);
  }

  const seenEmails = new Set<string>();
  const skipped: Array<{ line: number; reason: string }> = [];
  const rows: Record<string, string>[] = [];

  dataRows.forEach((raw, idx) => {
    const line = idx + (hasHeader ? 2 : 1);
    const record: Record<string, string> = {};
    for (const col of columns) {
      const srcIdx = colSourceIdx.get(col) ?? -1;
      record[col] = (srcIdx >= 0 ? raw[srcIdx] ?? '' : '').trim();
    }

    const email = (record.email || '').trim();
    if (!isValidEmail(email)) {
      skipped.push({
        line,
        reason: email ? `"${email}" is not a valid e-mail address` : 'Missing e-mail address',
      });
    } else if (seenEmails.has(email.toLowerCase())) {
      skipped.push({ line, reason: `${email} is duplicated` });
    } else {
      seenEmails.add(email.toLowerCase());
    }

    rows.push(record);
  });

  return { columns, rows, skipped };
}

/** Converts dynamic columns and rows (arrays or records) into an RFC 4180 CSV string. */
export function gridToCsv(columns: string[], rows: Array<string[] | Record<string, string>>): string {
  const cleanCols = columns.map((c) => normaliseColumn(c) || 'column');
  if (cleanCols.length === 0) return '';

  const nonEmptyRows = rows.filter((r) => {
    if (Array.isArray(r)) return r.some((cell) => (cell ?? '').trim() !== '');
    return cleanCols.some((col, i) => ((r[columns[i]] ?? r[col] ?? '').trim() !== ''));
  });

  const headerLine = cleanCols.map(escapeCsvField).join(',');
  const rowLines = nonEmptyRows.map((r) =>
    cleanCols
      .map((col, i) => {
        const val = Array.isArray(r) ? (r[i] ?? '') : (r[columns[i]] ?? r[col] ?? '');
        return escapeCsvField(val);
      })
      .join(',')
  );

  return [headerLine, ...rowLines].join('\n');
}

function buildNormalizedRowLookup(row: Record<string, string>): Record<string, string> {
  const lookup: Record<string, string> = {};
  for (const [k, v] of Object.entries(row || {})) {
    lookup[normaliseColumn(k)] = v ?? '';
  }
  return lookup;
}

/**
 * Replaces {{column_name}} placeholders and backward-compatible @name / @email
 * tokens using values from `row`. Unknown placeholders are left intact.
 */
export function applyMailMerge(template: string, row: Record<string, string>): string {
  if (!template) return '';
  const lookup = buildNormalizedRowLookup(row);

  const withMustache = template.replace(PLACEHOLDER_RE, (whole, rawName: string) => {
    const key = normaliseColumn(rawName);
    return key in lookup ? lookup[key] : whole;
  });

  return withMustache.replace(LEGACY_TOKEN_RE, (whole, prefix: string, token: string) => {
    const key = token.toLowerCase();
    return key in lookup ? `${prefix}${lookup[key]}` : whole;
  });
}

/** Returns {{placeholder}} names present in `text` that do not exist in `columns`. */
export function findUnknownPlaceholders(text: string, columns: string[]): string[] {
  const known = new Set(columns.map(normaliseColumn));
  const unknown = new Set<string>();
  for (const m of (text || '').matchAll(PLACEHOLDER_RE)) {
    const key = normaliseColumn(m[1]);
    if (!known.has(key)) unknown.add(m[1].trim());
  }
  return Array.from(unknown);
}

const SAFE_IMG_SRC_RE = /^(?:\/api\/email\/images\?|cid:|https?:\/\/|data:image\/(?:png|jpe?g|webp|gif);base64,)/i;
const SAFE_IMG_DIM_RE = /^\d+(?:\.\d+)?(?:px|%)?$|^auto$/i;
const SAFE_STYLE_PROPS = new Set([
  'display',
  'max-width',
  'width',
  'height',
  'margin',
  'margin-left',
  'margin-right',
  'margin-top',
  'margin-bottom',
  'text-align',
  'border',
  'border-radius',
  'vertical-align',
]);

function sanitizeInlineStyle(raw: string): string {
  return raw
    .split(';')
    .map((decl) => decl.trim())
    .filter(Boolean)
    .map((decl) => {
      const idx = decl.indexOf(':');
      if (idx === -1) return '';
      const prop = decl.slice(0, idx).trim().toLowerCase();
      const val = decl.slice(idx + 1).trim();
      if (!SAFE_STYLE_PROPS.has(prop)) return '';
      if (/url\s*\(|expression\s*\(|javascript:/i.test(val)) return '';
      return `${prop}:${val}`;
    })
    .filter(Boolean)
    .join(';');
}

function sanitizeImgTag(tag: string): string {
  const attr = (name: string): string | undefined => {
    const re = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    const m = re.exec(tag);
    return m ? (m[1] ?? m[2] ?? m[3] ?? '').trim() : undefined;
  };
  const src = attr('src');
  if (!src || !SAFE_IMG_SRC_RE.test(src)) return '';
  const parts = [`src="${src.replace(/"/g, '&quot;')}"`];
  const alt = attr('alt');
  if (alt !== undefined) parts.push(`alt="${alt.replace(/"/g, '&quot;')}"`);
  const width = attr('width');
  if (width && SAFE_IMG_DIM_RE.test(width)) parts.push(`width="${width}"`);
  const height = attr('height');
  if (height && SAFE_IMG_DIM_RE.test(height)) parts.push(`height="${height}"`);
  const style = attr('style');
  if (style) {
    const cleanStyle = sanitizeInlineStyle(style);
    if (cleanStyle) parts.push(`style="${cleanStyle.replace(/"/g, '&quot;')}"`);
  }
  return `<img ${parts.join(' ')} />`;
}

/** Strips unsafe active tags/attributes from editor HTML while preserving text-align: justify and safe <img> tags. */
export function sanitizeEditorHtml(html: string): string {
  return (html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/expression\s*\(/gi, '')
    .replace(/<img\b[^>]*>/gi, (match) => sanitizeImgTag(match));
}

function escapeHtmlBasic(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Converts plain text into clean `<p>`/`<br>` HTML paragraphs. */
export function plainTextToHtml(text: string): string {
  const normalized = (text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  return normalized
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtmlBasic(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** Converts HTML into readable plain text. */
export function htmlToPlainText(html: string): string {
  return (html || '')
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<hr\b[^>]*>/gi, '\n---\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
