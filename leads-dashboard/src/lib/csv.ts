/**
 * csv.ts — shared, quote-aware CSV parsing/serialization so every
 * export/import pair in the app round-trips correctly (a name, role, or
 * address containing a comma or a quote survives being downloaded and then
 * re-uploaded), instead of each page hand-rolling its own `line.split(',')`.
 */

/** Parses one CSV line into fields, respecting double-quoted fields that may
 *  contain commas and escaped ("") quotes. */
export function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

/** Splits full CSV text into non-empty lines, ready for parseCsvLine. */
export function splitCsvLines(text: string): string[] {
  return text.split('\n').filter(l => l.trim() !== '');
}

/** Quotes and escapes a single field for CSV output — always quoted so a
 *  value containing a comma, quote, or newline survives round-tripping. */
export function toCsvField(value: string | number | null | undefined): string {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

/** Joins already-quoted-or-raw field values into one CSV row (fields are
 *  quoted via toCsvField). */
export function toCsvRow(values: (string | number | null | undefined)[]): string {
  return values.map(toCsvField).join(',');
}

/** Triggers a browser download of `content` as a CSV file named `filename`. */
export function downloadCsv(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export interface CertificateCsvRow {
  rowNumber: number;
  name: string;
  email: string;
  organisation: string;
  category: string;
  duplicate: boolean;
  error?: string;
}

/** Builds a sample CSV template for bulk-uploading manual certificate recipients. */
export function buildCertificateSampleCsv(): string {
  const headers = ['Name', 'Email', 'Organisation', 'Category'];
  const sampleRows = [
    toCsvRow(['Aarav Sharma', 'aarav.sharma@example.com', 'MSRUAS FET', 'Student']),
    toCsvRow(['Dr. Meera Nair', 'meera.nair@example.com', 'LEADS Centre', 'Faculty']),
    toCsvRow(['Rohan Verma', '', 'TechCorp', 'Speaker']),
  ];
  return [toCsvRow(headers), ...sampleRows].join('\n');
}

/**
 * Parses a recipient CSV for manual certificates using quote-aware line splitting.
 * Returns either a header-level error or parsed rows with per-row validation and duplicate flags.
 */
export function parseCertificateRecipientsCsv(
  text: string,
  existingEmails: Set<string> = new Set()
): { rows: CertificateCsvRow[]; headerError?: string } {
  const lines = splitCsvLines(text.replace(/^\uFEFF/, ''));
  if (lines.length < 2) {
    return { rows: [], headerError: 'CSV file must include a header row and at least one recipient row.' };
  }

  const headers = parseCsvLine(lines[0]).map(h => h.trim().toLowerCase().replace(/[^a-z]/g, ''));
  const nameIdx = headers.findIndex(h => h === 'name' || h === 'fullname' || h === 'attendeename' || h === 'recipient' || h === 'recipientname' || h === 'studentname' || h === 'participantname' || h.includes('name'));
  if (nameIdx === -1) {
    return { rows: [], headerError: 'Could not find a "Name" column in the CSV header. Download the sample CSV to check the expected columns.' };
  }
  const emailIdx = headers.findIndex(h => h.includes('email') || h === 'mail');
  const orgIdx = headers.findIndex(h => h.includes('org') || h.includes('company') || h.includes('affiliation') || h.includes('department') || h.includes('institution') || h.includes('college'));
  const catIdx = headers.findIndex(h => h.includes('cat') || h.includes('role') || h.includes('type') || h.includes('designation'));

  const seenEmails = new Set<string>();
  const rows: CertificateCsvRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const name = (cols[nameIdx] || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const email = (emailIdx >= 0 ? cols[emailIdx] || '' : '').trim();
    const organisation = (orgIdx >= 0 ? cols[orgIdx] || '' : '').trim().slice(0, 120);
    const category = (catIdx >= 0 ? cols[catIdx] || '' : '').trim().slice(0, 80);

    let error: string | undefined;
    if (!name) error = 'Missing name';
    else if (email && !/^\S+@\S+\.\S+$/.test(email)) error = 'Invalid email address';

    const emailKey = email.toLowerCase();
    const duplicate = !error && !!emailKey && (existingEmails.has(emailKey) || seenEmails.has(emailKey));
    if (!error && emailKey) seenEmails.add(emailKey);

    rows.push({ rowNumber: i + 1, name, email, organisation, category, duplicate, error });
  }

  return { rows };
}
