/**
 * Runnable check for storage-report.ts orphan protection and trash-move behavior:
 *   node src/lib/__tests__/storage-report.test.mjs
 *
 * Verifies that for files all over 1 hour old:
 * 1. A queued mail attachment (emailQueue.attachmentKeys) is KEPT.
 * 2. Certificate templates (default & typed) for existing events are KEPT.
 * 3. Files in an unrecognized ("unknown") folder are KEPT and reported as unknown.
 * 4. ONLY the real orphan is moved to trash-<YYYY-MM-DD>/.
 * 5. restoreTrash() restores the moved orphan cleanly.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/lib/server-db') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export async function readDb(){ throw new Error("mock readDb should not be called directly"); }',
      };
    }
    return nextResolve(specifier, context);
  },
});

const { computeStorageReport, moveOrphansToTrash, restoreTrash } = await import('../storage-report.ts');

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'leads-storage-test-'));
const dataDir = path.join(tmpRoot, 'data');
const uploadsDir = path.join(dataDir, 'uploads');

async function writeOldFile(relKey, content = 'test-bytes') {
  const full = path.join(uploadsDir, relKey);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await fs.utimes(full, twoHoursAgo, twoHoursAgo);
  return full;
}

try {
  const queuedAttachment = 'email-attachments/q-1/0__invite.pdf';
  const certDefault = 'certificate-templates/evt-1/0__background.jpg';
  const certTyped = 'certificate-templates/evt-1__vip/1__template.json';
  const unknownFile = 'mystery-folder/item.bin';
  const realOrphan = 'designs/old-unused/0__poster.png';

  const paths = {
    queuedAttachment: await writeOldFile(queuedAttachment, 'pdf'),
    certDefault: await writeOldFile(certDefault, 'jpg'),
    certTyped: await writeOldFile(certTyped, '{}'),
    unknownFile: await writeOldFile(unknownFile, 'bin'),
    realOrphan: await writeOldFile(realOrphan, 'png'),
  };

  const db = {
    events: [{ id: 'evt-1', name: 'Annual Summit' }],
    emailQueue: [
      { id: 'q-1', status: 'pending', attachmentKeys: [queuedAttachment] },
    ],
    emails: [],
    emailAttachments: [],
    designs: [],
  };

  const nowMs = Date.now();
  const moveResult = await moveOrphansToTrash({ dataDir, uploadsDir }, { dbOverride: db, nowMs });

  assert.equal(moveResult.moved, 1, `Expected exactly 1 file moved, got ${moveResult.moved}`);
  assert.match(moveResult.trashFolder, /^trash-\d{4}-\d{2}-\d{2}$/);

  const exists = async (p) => fs.access(p).then(() => true, () => false);
  assert.equal(await exists(paths.queuedAttachment), true, 'Queued mail attachment must be kept');
  assert.equal(await exists(paths.certDefault), true, 'Default certificate template must be kept');
  assert.equal(await exists(paths.certTyped), true, 'Typed certificate template must be kept');
  assert.equal(await exists(paths.unknownFile), true, 'Unknown folder file must be kept');
  assert.equal(await exists(paths.realOrphan), false, 'Real orphan must be moved to trash');

  const trashedOrphan = path.join(dataDir, moveResult.trashFolder, realOrphan);
  assert.equal(await exists(trashedOrphan), true, 'Real orphan must exist in trash folder');

  // Verify unknown folder is reported
  const report = await computeStorageReport(
    [{ key: unknownFile, bytes: 3, modifiedAt: new Date(nowMs - 7200_000).toISOString() }],
    db,
    { uploadsDir, nowMs }
  );
  assert.deepEqual(report.unknownCategories, ['mystery-folder']);
  assert.equal(report.orphans.length, 0, 'Unknown folder file must never be listed as orphan');

  // Verify restoreTrash puts the file back
  const restored = await restoreTrash(moveResult.trashFolder, { dataDir, uploadsDir });
  assert.equal(restored.restored, 1, 'Expected 1 file restored from trash');
  assert.equal(await exists(paths.realOrphan), true, 'Restored orphan must be back in uploads');

  console.log('PASS: storage-report safety test (queued attachment, cert templates, unknown folder kept; only real orphan moved & restored)');
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
