/**
 * Storage audit: sizes per upload category, files on disk that no record references
 * (orphans), unknown folders (never touched), trash management, and leftover
 * pre-restore snapshots. Used by /api/admin/storage.
 */
import fs from 'fs/promises';
import path from 'path';
import { readDb } from '@/lib/server-db';

const DEFAULT_DATA_DIR = path.join(process.cwd(), 'data');

export const KNOWN_UPLOAD_CATEGORIES = new Set([
  'designs',
  'event-reports',
  'form-images',
  'guests',
  'members',
  'card-link-icons',
  'proposals',
  'reimbursements',
  'tasks',
  'email-attachments',
  'email-backgrounds',
  'email-backgrounds-blurred',
  'email-images',
  'certificate-templates',
  'certificate-thumbs',
  'pass-themes',
]);

export interface StorageFileInfo {
  key: string;
  bytes: number;
  modifiedAt: string;
}

export interface StorageReport {
  totalBytes: number;
  fileCount: number;
  categories: Array<{ category: string; bytes: number; files: number; unknown?: boolean }>;
  orphanBytes: number;
  orphans: StorageFileInfo[];
  orphansByFolder: Record<string, StorageFileInfo[]>;
  unknownCategories: string[];
  trashFolders: Array<{ name: string; bytes: number; fileCount: number }>;
  preRestoreSnapshots: Array<{ name: string; bytes: number }>;
  largest: StorageFileInfo[];
}

export interface StoragePaths {
  dataDir?: string;
  uploadsDir?: string;
}

function resolvePaths(paths?: StoragePaths) {
  const dataDir = paths?.dataDir || DEFAULT_DATA_DIR;
  const uploadsDir = paths?.uploadsDir || path.join(dataDir, 'uploads');
  return { dataDir, uploadsDir };
}

async function walk(dir: string, base = dir): Promise<StorageFileInfo[]> {
  let entries: import('fs').Dirent[] = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: StorageFileInfo[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(full, base)));
    else if (e.isFile()) {
      const st = await fs.stat(full);
      out.push({
        key: path.relative(base, full).split(path.sep).join('/'),
        bytes: st.size,
        modifiedAt: st.mtime.toISOString(),
      });
    }
  }
  return out;
}

async function dirSize(dir: string): Promise<number> {
  return (await walk(dir)).reduce((n, f) => n + f.bytes, 0);
}

/**
 * Every storage key referenced anywhere in the database:
 * - `*storageKey` string fields
 * - `attachmentKeys` string arrays (emails, emailQueue, emailAttachments, etc.)
 * - `key` fields inside attachment/file records
 * - `/api/files/<key>` URLs embedded inside strings
 */
export function collectReferencedKeys(node: unknown, keys: Set<string>, field = ''): void {
  if (typeof node === 'string') {
    if (!node) return;
    if (/storagekey$/i.test(field) || field === 'attachmentKeys') {
      keys.add(node);
    }
    const idx = node.indexOf('/api/files/');
    if (idx >= 0) {
      const raw = node.slice(idx + '/api/files/'.length).split(/[?"'&\s<>]/)[0];
      try {
        keys.add(decodeURIComponent(raw));
      } catch {
        keys.add(raw);
      }
    }
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((n) => collectReferencedKeys(n, keys, field));
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'key' && typeof v === 'string' && v.includes('/')) {
        keys.add(v);
      }
      collectReferencedKeys(v, keys, k);
    }
  }
}

/**
 * Extract the owning event ID from a certificate-templates path:
 * `<eventId>/...` or `<eventId>__<typeId>/...` (matching certificate.ts typeOwner).
 */
export function extractEventIdFromCertTemplateKey(key: string): string | null {
  const m = key.match(/^certificate-templates\/([^/]+)\//);
  if (!m) return null;
  const owner = m[1];
  const splitIdx = owner.indexOf('__');
  return splitIdx > 0 ? owner.slice(0, splitIdx) : owner;
}

/**
 * Pure report builder (used by buildStorageReport and runnable unit tests).
 * Strictly throws nothing unless caller's DB load failed.
 */
export async function computeStorageReport(
  files: StorageFileInfo[],
  db: Record<string, any>,
  options: { uploadsDir: string; nowMs?: number }
): Promise<Omit<StorageReport, 'trashFolders' | 'preRestoreSnapshots'>> {
  const referenced = new Set<string>();
  collectReferencedKeys(db, referenced);

  // Explicitly ensure emails, emailQueue, and emailAttachments attachmentKeys are protected
  for (const colName of ['emails', 'emailQueue', 'emailAttachments']) {
    const col = Array.isArray(db[colName]) ? db[colName] : [];
    for (const row of col) {
      if (!row || typeof row !== 'object') continue;
      if (Array.isArray(row.attachmentKeys)) {
        for (const k of row.attachmentKeys) {
          if (typeof k === 'string' && k) referenced.add(k);
        }
      }
      if (typeof row.storageKey === 'string' && row.storageKey) {
        referenced.add(row.storageKey);
      }
      if (Array.isArray(row.attachments)) {
        for (const a of row.attachments) {
          if (typeof a === 'string' && a) referenced.add(a);
          else if (a?.storageKey) referenced.add(a.storageKey);
          else if (a?.key) referenced.add(a.key);
        }
      }
    }
  }

  const eventIds = new Set<string>(
    (Array.isArray(db.events) ? db.events : []).map((e: any) => e?.id).filter(Boolean)
  );

  // Collect registration/recipient IDs for certificate thumbnails
  const knownRecipientIds = new Set<string>();
  for (const colName of ['eventRegistrations', 'registrations', 'passRegistrations']) {
    const col = Array.isArray(db[colName]) ? db[colName] : [];
    for (const r of col) {
      if (r?.id) knownRecipientIds.add(String(r.id));
    }
  }

  const hasAnyEmailBackground = files.some((f) => f.key.startsWith('email-backgrounds/'));

  // Path-based protections: certificate-templates, certificate-thumbs, pass-themes, blurred backgrounds
  for (const f of files) {
    // 1. certificate-templates/<eventId> or <eventId>__<typeId>/...
    if (f.key.startsWith('certificate-templates/')) {
      const evId = extractEventIdFromCertTemplateKey(f.key);
      if (evId && eventIds.has(evId)) {
        referenced.add(f.key);
      }
      continue;
    }

    // 2. certificate-thumbs/<recipientId>/...
    const thumbMatch = f.key.match(/^certificate-thumbs\/([^/]+)\//);
    if (thumbMatch) {
      if (knownRecipientIds.has(thumbMatch[1]) || eventIds.has(thumbMatch[1])) {
        referenced.add(f.key);
      }
      continue;
    }

    // 3. email-backgrounds-blurred/... (derived cache while email-backgrounds exist)
    if (f.key.startsWith('email-backgrounds-blurred/') && hasAnyEmailBackground) {
      referenced.add(f.key);
      continue;
    }

    // 4. pass-themes/<eventId>/9__theme.json + its referenced artwork
    const m = f.key.match(/^pass-themes\/([^/]+)\/9__theme\.json$/);
    if (m && eventIds.has(m[1])) {
      referenced.add(f.key);
      try {
        const theme = JSON.parse(await fs.readFile(path.join(options.uploadsDir, f.key), 'utf8'));
        if (theme.backgroundKey) referenced.add(theme.backgroundKey);
        if (theme.walletBackgroundKey) referenced.add(theme.walletBackgroundKey);
        if (theme.emailArtworkKey) referenced.add(theme.emailArtworkKey);
        if (theme.logoKey) referenced.add(theme.logoKey);
      } catch {
        /* unreadable theme file — keep theme.json itself protected */
      }
    }
  }

  const byCategory = new Map<string, { bytes: number; files: number; unknown: boolean }>();
  const unknownSet = new Set<string>();
  for (const f of files) {
    const cat = f.key.split('/')[0] || 'other';
    const isUnknown = !KNOWN_UPLOAD_CATEGORIES.has(cat);
    if (isUnknown) unknownSet.add(cat);
    const cur = byCategory.get(cat) || { bytes: 0, files: 0, unknown: isUnknown };
    cur.bytes += f.bytes;
    cur.files += 1;
    byCategory.set(cat, cur);
  }

  // Files uploaded in the last hour may belong to an unsaved form — never call those orphans.
  // Files in unrecognized ("unknown") folders are NEVER flagged as orphans and NEVER deleted.
  const nowMs = options.nowMs ?? Date.now();
  const grace = nowMs - 60 * 60 * 1000;
  const orphans = files
    .filter((f) => {
      const cat = f.key.split('/')[0] || 'other';
      if (!KNOWN_UPLOAD_CATEGORIES.has(cat)) return false;
      return !referenced.has(f.key) && new Date(f.modifiedAt).getTime() < grace;
    })
    .sort((a, b) => b.bytes - a.bytes);

  const orphansByFolder: Record<string, StorageFileInfo[]> = {};
  for (const o of orphans) {
    const folder = o.key.split('/')[0] || 'other';
    if (!orphansByFolder[folder]) orphansByFolder[folder] = [];
    orphansByFolder[folder].push(o);
  }

  return {
    totalBytes: files.reduce((n, f) => n + f.bytes, 0),
    fileCount: files.length,
    categories: Array.from(byCategory.entries())
      .map(([category, v]) => ({ category, ...v }))
      .sort((a, b) => b.bytes - a.bytes),
    orphanBytes: orphans.reduce((n, f) => n + f.bytes, 0),
    orphans,
    orphansByFolder,
    unknownCategories: Array.from(unknownSet).sort(),
    largest: [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 10),
  };
}

export async function listTrashFolders(paths?: StoragePaths): Promise<StorageReport['trashFolders']> {
  const { dataDir } = resolvePaths(paths);
  try {
    const entries = await fs.readdir(dataDir, { withFileTypes: true });
    const trashes = entries.filter((e) => e.isDirectory() && e.name.startsWith('trash-'));
    return Promise.all(
      trashes.map(async (e) => {
        const walked = await walk(path.join(dataDir, e.name));
        return {
          name: e.name,
          bytes: walked.reduce((n, f) => n + f.bytes, 0),
          fileCount: walked.length,
        };
      })
    );
  } catch {
    return [];
  }
}

export async function buildStorageReport(paths?: StoragePaths): Promise<StorageReport> {
  const { uploadsDir } = resolvePaths(paths);
  // If ANY collection fails to read or decrypt, readDb() throws — propagate so caller
  // displays an error and deletes nothing.
  const db = await readDb();
  if (!db || typeof db !== 'object') {
    throw new Error('Could not read database collections. Refusing to classify orphans.');
  }
  const files = await walk(uploadsDir);
  const core = await computeStorageReport(files, db, { uploadsDir });
  const trashFolders = await listTrashFolders(paths);

  let preRestore: StorageReport['preRestoreSnapshots'] = [];
  try {
    const siblings = await fs.readdir(process.cwd());
    preRestore = await Promise.all(
      siblings
        .filter((n) => n.startsWith('data.pre-restore-'))
        .map(async (name) => ({ name, bytes: await dirSize(path.join(process.cwd(), name)) }))
    );
  } catch {
    /* none */
  }

  return {
    ...core,
    trashFolders,
    preRestoreSnapshots: preRestore,
  };
}

/**
 * Move every orphaned file to `data/trash-<YYYY-MM-DD>/` (instead of deleting outright)
 * so moved files can be restored. Refuses to run if building the report fails.
 */
export async function moveOrphansToTrash(
  paths?: StoragePaths,
  options?: { dbOverride?: Record<string, any>; nowMs?: number }
): Promise<{ moved: number; bytes: number; trashFolder: string }> {
  const { dataDir, uploadsDir } = resolvePaths(paths);
  const db = options?.dbOverride ?? (await readDb());
  if (!db || typeof db !== 'object') {
    throw new Error('Could not read database collections. Nothing was moved or deleted.');
  }
  const files = await walk(uploadsDir);
  const core = await computeStorageReport(files, db, { uploadsDir, nowMs: options?.nowMs });

  const stamp = new Date().toISOString().slice(0, 10);
  const trashFolderName = `trash-${stamp}`;
  const trashRoot = path.join(dataDir, trashFolderName);

  let moved = 0;
  let bytes = 0;
  for (const f of core.orphans) {
    const src = path.join(uploadsDir, f.key);
    const dest = path.join(trashRoot, f.key);
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(src, dest);
      moved += 1;
      bytes += f.bytes;
    } catch {
      /* already moved/gone */
    }
  }
  if (moved > 0) {
    await pruneEmptyDirs(uploadsDir, true);
  }
  return { moved, bytes, trashFolder: trashFolderName };
}

/** Backward-compatible export name used by /api/admin/storage. */
export const deleteOrphans = moveOrphansToTrash;

/**
 * Restore all files from a `data/trash-<date>/` folder back into `data/uploads/`.
 */
export async function restoreTrash(
  trashFolderName: string,
  paths?: StoragePaths
): Promise<{ restored: number; bytes: number }> {
  if (!/^trash-\d{4}-\d{2}-\d{2}$/.test(trashFolderName)) {
    throw new Error('Invalid trash folder name.');
  }
  const { dataDir, uploadsDir } = resolvePaths(paths);
  const trashRoot = path.join(dataDir, trashFolderName);
  const files = await walk(trashRoot);

  let restored = 0;
  let bytes = 0;
  for (const f of files) {
    const src = path.join(trashRoot, f.key);
    const dest = path.join(uploadsDir, f.key);
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(src, dest);
      restored += 1;
      bytes += f.bytes;
    } catch {
      /* skip if missing */
    }
  }
  await pruneEmptyDirs(trashRoot, false);
  return { restored, bytes };
}

async function pruneEmptyDirs(dir: string, isRoot = false): Promise<boolean> {
  let entries: import('fs').Dirent[] = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  let empty = true;
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!(await pruneEmptyDirs(path.join(dir, e.name)))) empty = false;
    } else empty = false;
  }
  if (empty && !isRoot) {
    await fs.rmdir(dir).catch(() => {});
    return true;
  }
  return empty && isRoot ? true : empty;
}

/** Remove old pre-restore snapshots (data.pre-restore-*). */
export async function deletePreRestoreSnapshots(): Promise<number> {
  let n = 0;
  for (const name of await fs.readdir(process.cwd())) {
    if (name.startsWith('data.pre-restore-')) {
      await fs.rm(path.join(process.cwd(), name), { recursive: true, force: true });
      n += 1;
    }
  }
  return n;
}
