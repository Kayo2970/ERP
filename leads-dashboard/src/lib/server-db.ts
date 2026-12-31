/**
 * server-db.ts — Shared server-side file-based database helper.
 *
 * Each collection lives in its own file under data/ (data/members.json,
 * data/events.json, ...) rather than one shared database.json — a write to
 * one collection no longer requires reading and rewriting every other
 * collection, and unrelated collections never block each other's writes
 * (each has its own async mutex). The files stay "interconnected" the same
 * way real relational tables do: by referencing each other's ids (tasks
 * reference eventId/assigneeId, ratings reference targetId, reimbursements
 * reference eventId, etc.) — the connections are in the data, not in a
 * shared physical file.
 *
 * A one-time, idempotent migration splits any pre-existing single-file
 * data/database.json into these per-collection files on first read after
 * upgrading, and retires (never deletes) the old file to data/database.json.migrated
 * as a safety net.
 */
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { deleteStoredFile, saveBase64File } from './file-storage';
import { encryptData, decryptData, isEncryptedPayload } from './encryption';
import {
  initialEvents,
  initialTasks,
  initialRatings,
  initialReimbursements,
  initialAnnouncements,
  initialForms,
  initialFormTemplates,
  initialSubmissions,
  initialDesigns,
  initialGroupPolicies,
  initialAccessLevelSettings,
  initialSystemSettings,
  initialGuests,
  initialBudgets,
  initialIncomeSources,
  initialProcurementRequests,
  FEEDBACK_FORM_TEMPLATE_ID,
  isFacultyMember,
  isSocialMediaTeamMember,
  isSocialMediaPostTask,
} from './local-data';

const DATA_DIR = path.join(process.cwd(), 'data');
const LEGACY_DB_PATH = path.join(DATA_DIR, 'database.json');
const RETIRED_LEGACY_DB_PATH = path.join(DATA_DIR, 'database.json.migrated');
const META_PATH = path.join(DATA_DIR, '_meta.json');

export interface DbSchema {
  members: any[];
  events: any[];
  tasks: any[];
  ratings: any[];
  reimbursements: any[];
  announcements: any[];
  proposals: any[];
  forms: any[];
  formTemplates: any[];
  submissions: any[];
  designs: any[];
  groupPolicies: any[];
  accessLevelSettings: any[];
  systemSettings: any[];
  auditLogs: any[];
  emails: any[];
  passwordResets: any[];
  emailChanges: any[];
  accountActivations: any[];
  emailSettings: any[];
  emailThemes: any[];
  emailThemeDefaults: any[];
  emailImages: any[];
  emailQueue: any[];
  emailAttachments: any[];
  deletedEventIds: any[];
  guests: any[];
  budgets: any[];
  incomeSources: any[];
  eventReports: any[];
  event_passes: any[];
  certificates: any[];
  certificateSchedules: any[];
  passEmailSchedules: any[];
  approvalRequests: any[];
  procurementRequests: any[];
  // One row per (memberId, date) a birthday email was actually sent for —
  // see src/lib/birthday-scheduler.ts. Purely an idempotency guard so a
  // PM2 restart near midnight (or two scheduler ticks landing on the same
  // day) can never double-send the same member's birthday email.
  birthdayEmailLog: any[];
  // Server-side auth sessions — one row per issued login token (see
  // src/lib/session.ts). Only the SHA-256 hash of the token is stored, never
  // the token itself, so a leaked/backed-up sessions.json can't be replayed
  // directly. This is what makes "sign out" and "revoke this device" real:
  // deleting a row here invalidates that token immediately, server-side.
  sessions: any[];
  // Single-row collection (one document, id 'default') holding Apple/Google
  // Wallet issuer credentials for the Digital Visiting Card feature — see
  // src/lib/wallet/*-config.ts. Stored here (encrypted at rest, same as
  // emailSettings' SMTP password) rather than only in env vars so a Super
  // User can paste them in from Settings without a redeploy.
  walletSettings: any[];
  lastUpdated?: string;
}

const EMPTY_DB: DbSchema = {
  members: [],
  events: [],
  tasks: [],
  ratings: [],
  reimbursements: [],
  announcements: [],
  proposals: [],
  forms: [],
  formTemplates: [],
  submissions: [],
  designs: [],
  groupPolicies: [],
  accessLevelSettings: [],
  systemSettings: [],
  auditLogs: [],
  emails: [],
  passwordResets: [],
  emailChanges: [],
  accountActivations: [],
  emailSettings: [],
  emailThemes: [],
  emailThemeDefaults: [],
  emailImages: [],
  emailQueue: [],
  emailAttachments: [],
  deletedEventIds: [],
  guests: [],
  budgets: [],
  incomeSources: [],
  eventReports: [],
  event_passes: [],
  certificates: [],
  certificateSchedules: [],
  passEmailSchedules: [],
  approvalRequests: [],
  procurementRequests: [],
  birthdayEmailLog: [],
  sessions: [],
  walletSettings: [],
};

const SEED_DB: DbSchema = {
  // Deliberately NOT seeded from local-data.ts's initialMembers — that fake
  // faculty roster shared one known default password across every account.
  // A fresh deploy now starts with zero members; run `npm run setup`
  // (scripts/setup-superuser.mjs) once before first start to create the one
  // real Super User account interactively (email + a password you choose).
  // Everyone else gets added through the app afterward.
  members: [],
  events: initialEvents,
  tasks: initialTasks,
  ratings: initialRatings,
  reimbursements: initialReimbursements,
  announcements: initialAnnouncements,
  proposals: [],
  forms: initialForms,
  formTemplates: initialFormTemplates,
  submissions: initialSubmissions,
  designs: initialDesigns,
  groupPolicies: initialGroupPolicies,
  accessLevelSettings: initialAccessLevelSettings,
  systemSettings: initialSystemSettings,
  auditLogs: [],
  emails: [],
  passwordResets: [],
  emailChanges: [],
  accountActivations: [],
  emailSettings: [
    {
      id: 'default',
      provider: 'gmail',
      smtpHost: 'smtp.gmail.com',
      smtpPort: 587,
      secure: false,
      authUser: 'leads@msruas.ac.in',
      authPass: '',
      fromName: 'LEADS Next Gen Centre',
      fromEmail: 'leads@msruas.ac.in',
      replyTo: 'leads@msruas.ac.in',
      updatedAt: new Date().toISOString()
    }
  ],
  emailThemes: [],
  emailThemeDefaults: [],
  emailImages: [],
  emailQueue: [],
  emailAttachments: [],
  deletedEventIds: [],
  guests: initialGuests,
  budgets: initialBudgets,
  incomeSources: initialIncomeSources,
  eventReports: [],
  event_passes: [],
  certificates: [],
  certificateSchedules: [],
  passEmailSchedules: [],
  approvalRequests: [],
  procurementRequests: initialProcurementRequests,
  birthdayEmailLog: [],
  sessions: [],
  walletSettings: [],
};

const COLLECTION_KEYS = Object.keys(EMPTY_DB) as (keyof DbSchema)[];

function collectionPath(key: keyof DbSchema): string {
  return path.join(DATA_DIR, `${String(key)}.json`);
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * One-time, idempotent split of the legacy single-file database.json into
 * per-collection files. Cached in module scope so concurrent calls (e.g.
 * several requests landing at once on first boot after upgrading) all await
 * the same migration instead of racing each other. Safe to call on every
 * boot — a no-op once migration has happened (ENOENT on the legacy path).
 */
let migrationPromise: Promise<void> | null = null;
function ensureMigrated(): Promise<void> {
  if (!migrationPromise) {
    migrationPromise = (async () => {
      let legacy: Partial<DbSchema>;
      try {
        const raw = await fs.readFile(LEGACY_DB_PATH, 'utf-8');
        legacy = JSON.parse(raw);
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          console.error('[server-db] Legacy database.json read failed during migration check:', err);
        }
        return; // no legacy file (or unreadable) — nothing to migrate
      }

      await fs.mkdir(DATA_DIR, { recursive: true });
      for (const key of COLLECTION_KEYS) {
        const target = collectionPath(key);
        if (await fileExists(target)) continue; // already migrated (or created independently) — never overwrite
        const value = Array.isArray(legacy[key]) ? legacy[key] : (EMPTY_DB[key] as any[]);
        await fs.writeFile(target, JSON.stringify(value, null, 2), 'utf-8');
      }

      // Retire, never delete, the legacy file — undeletable safety net if migration
      // logic ever has a bug. Idempotent: if a retired copy already exists (a prior
      // partial run), leave both alone rather than overwriting the earlier snapshot.
      if (!(await fileExists(RETIRED_LEGACY_DB_PATH))) {
        try {
          await fs.rename(LEGACY_DB_PATH, RETIRED_LEGACY_DB_PATH);
        } catch (err) {
          console.error('[server-db] Failed to retire legacy database.json after migration:', err);
        }
      }
    })();
  }
  return migrationPromise;
}

/**
 * 30-Day Storage Retention Cleanup Helper:
 * Checks design items past 30 days, marks them as expired, and purges the stored
 * file — both the legacy inline base64 payload (if the record predates the
 * disk-backed storage migration) and, for newer records, the actual file on disk
 * referenced by storageKey.
 */
function processDesignRetention(designs: any[]): any[] {
  if (!Array.isArray(designs)) return [];
  const nowMs = Date.now();

  return designs.map(item => {
    if (!item.expiresAt) return item;
    const expiresMs = new Date(item.expiresAt).getTime();
    if (nowMs > expiresMs) {
      if (!item.isExpired && item.storageKey) {
        // Best-effort, not awaited — this function stays synchronous and never
        // blocks a read waiting on a delete that only needs to happen once.
        deleteStoredFile(item.storageKey).catch(() => {});
      }
      return {
        ...item,
        isExpired: true,
        fileData: undefined, // Purge legacy inline payload after 30 days
        fileUrl: undefined,
        storageKey: undefined,
      };
    }
    return item;
  });
}

/**
 * One-time, idempotent migration of any legacy inline-base64 file payloads
 * (designs.json's fileData, reimbursements.json's receiptFiles[].dataUrl /
 * receiptData) out to real files under data/uploads/, rewriting the JSON
 * records to reference them via storageKey/url instead. Safe to run on every
 * boot — a record that's already migrated has no dataUrl/fileData left to act
 * on, so it's skipped. Cached in module scope like ensureMigrated().
 */
let fileMigrationPromise: Promise<void> | null = null;
function ensureFilesMigrated(): Promise<void> {
  if (!fileMigrationPromise) {
    fileMigrationPromise = (async () => {
      await migrateDesignFilesToDisk();
      await migrateReimbursementFilesToDisk();
    })();
  }
  return fileMigrationPromise;
}

/**
 * One-off correction: an instance already running before local-data.ts's
 * seed was corrected may still have Dr. Subhadeep Mukherjee's old email
 * baked into its members.json — the seed only applies on first boot, and
 * an already-existing collection file is never overwritten. Runs once per
 * boot, only touches the record if the stale address is still present, and
 * is a permanent no-op afterward.
 */
let subhadeepEmailFixPromise: Promise<void> | null = null;
function ensureSubhadeepEmailFixed(): Promise<void> {
  if (!subhadeepEmailFixPromise) {
    subhadeepEmailFixPromise = (async () => {
      const STALE_EMAIL = 'subhadeep.mukherjee@msruas.ac.in';
      const CORRECT_EMAIL = 'subhadeepmukherjee.ms.mc@msruas.ac.in';
      try {
        const raw = await fs.readFile(collectionPath('members'), 'utf-8');
        const members = JSON.parse(raw);
        if (!Array.isArray(members)) return;
        let changed = false;
        const updated = members.map((m: any) => {
          if (m?.email?.toLowerCase() === STALE_EMAIL) {
            changed = true;
            return { ...m, email: CORRECT_EMAIL };
          }
          return m;
        });
        if (changed) {
          await fs.writeFile(collectionPath('members'), JSON.stringify(updated, null, 2), 'utf-8');
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          console.error('[server-db] Subhadeep email correction check failed:', err);
        }
      }
    })();
  }
  return subhadeepEmailFixPromise;
}

/**
 * One-off correction: an instance already running before local-data.ts's
 * seed was corrected may still have Dr. Pallabi Mund's and Dr. Ajay R's old
 * emails baked into its members.json — same situation as the Subhadeep fix
 * above. Runs once per boot, only touches a record if its stale address is
 * still present, and is a permanent no-op afterward.
 */
let staleEmailFixPromise: Promise<void> | null = null;
function ensureStaleEmailsFixed(): Promise<void> {
  if (!staleEmailFixPromise) {
    staleEmailFixPromise = (async () => {
      const CORRECTIONS: Record<string, string> = {
        'pallabi.mund@msruas.ac.in': 'pallabimund.ms.mc@msruas.ac.in',
        'ajay.r@msruas.ac.in': 'ajay.ca.mc@msruas.ac.in',
      };
      try {
        const raw = await fs.readFile(collectionPath('members'), 'utf-8');
        const members = JSON.parse(raw);
        if (!Array.isArray(members)) return;
        let changed = false;
        const updated = members.map((m: any) => {
          const correct = CORRECTIONS[m?.email?.toLowerCase()];
          if (correct) {
            changed = true;
            return { ...m, email: correct };
          }
          return m;
        });
        if (changed) {
          await fs.writeFile(collectionPath('members'), JSON.stringify(updated, null, 2), 'utf-8');
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          console.error('[server-db] Stale email correction check failed:', err);
        }
      }
    })();
  }
  return staleEmailFixPromise;
}

const REMOVED_SEED_MEMBER_IDS = new Set([
  'm5', 'm6', 'm8', 'm13', 'm14', 'm15', 'm16', 'm17', 'm18', 'm19',
  'm20', 'm21', 'm22', 'm23', 'm24', 'm25', 'm26', 'm27', 'm28', 'm29',
  'm30', 'm31', 'm32', 'm33', 'm34', 'm35'
]);

let productionRosterPrunePromise: Promise<void> | null = null;
function ensureProductionRosterPruned(): Promise<void> {
  if (!productionRosterPrunePromise) {
    productionRosterPrunePromise = (async () => {
      try {
        const raw = await fs.readFile(collectionPath('members'), 'utf-8');
        const parsed = JSON.parse(raw);
        let jsonContent: any = parsed;
        if (isEncryptedPayload(parsed)) {
          try {
            jsonContent = JSON.parse(decryptData(parsed));
          } catch {
            return;
          }
        }
        if (!Array.isArray(jsonContent)) return;

        let changed = false;
        const updated = jsonContent
          .filter((m: any) => !REMOVED_SEED_MEMBER_IDS.has(m?.id))
          .map((m: any) => {
            if (['m2', 'm3', 'm4', 'm7', 'm10', 'm11', 'm12'].includes(m?.id)) {
              if (m.division !== 'Faculty') {
                changed = true;
                return { ...m, division: 'Faculty' };
              }
            }
            return m;
          });

        if (updated.length < jsonContent.length) {
          changed = true;
        }

        if (changed) {
          await writeCollectionFile('members', updated);
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          console.error('[server-db] Production roster prune check failed:', err);
        }
      }
    })();
  }
  return productionRosterPrunePromise;
}

/**
 * One-time, idempotent cleanup: deleting a form used to leave its
 * submissions behind forever (fixed going forward — DELETE /api/forms/[id]
 * now cascades), but that fix only stops NEW orphans from being created —
 * any database that already had a form deleted before that shipped is
 * still carrying old orphaned submissions, which can even resurface under
 * a brand-new form later built on the same slug (submissions are matched
 * by slug as a fallback for records predating a reliable formId). Prunes
 * any submission whose formId AND slug both fail to match a currently
 * existing form. Runs once per boot; a permanent no-op once there's
 * nothing left to prune.
 */
let orphanedSubmissionsPrunePromise: Promise<void> | null = null;
function ensureOrphanedSubmissionsPruned(): Promise<void> {
  if (!orphanedSubmissionsPrunePromise) {
    orphanedSubmissionsPrunePromise = (async () => {
      try {
        const readJsonArray = async (key: keyof DbSchema): Promise<any[] | null> => {
          const raw = await fs.readFile(collectionPath(key), 'utf-8');
          const parsed = JSON.parse(raw);
          let content: any = parsed;
          if (isEncryptedPayload(parsed)) {
            try {
              content = JSON.parse(decryptData(parsed));
            } catch {
              return null;
            }
          }
          return Array.isArray(content) ? content : null;
        };

        const forms = await readJsonArray('forms');
        if (!forms) return; // no forms file yet, or undecryptable — nothing safe to prune against

        const validFormIds = new Set(forms.map((f: any) => f?.id).filter(Boolean));
        const validSlugs = new Set(forms.map((f: any) => f?.slug).filter(Boolean));

        const submissions = await readJsonArray('submissions');
        if (!submissions) return;

        const pruned = submissions.filter((s: any) => validFormIds.has(s?.formId) || validSlugs.has(s?.slug));
        if (pruned.length !== submissions.length) {
          await writeCollectionFile('submissions', pruned);
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          console.error('[server-db] Orphaned submissions prune check failed:', err);
        }
      }
    })();
  }
  return orphanedSubmissionsPrunePromise;
}

/**
 * One-time, idempotent recalculation: committee/group task evaluations are
 * submitted once against a placeholder targetId/targetName (the committee's
 * name, or a generated "N students: ..." string — see addRating/
 * propagateCommitteeRating/propagateGroupRating in local-data.ts), then
 * fanned out into a real row per student. Before RatingItem.isGroupPlaceholder
 * existed, that placeholder row was never marked, so it showed up everywhere
 * as if the committee/group itself were a rated individual — inflating the
 * org-wide baseline and appearing as a phantom "student" in Reports/Ratings.
 * This retroactively flags every already-stored placeholder row so existing
 * data benefits from the same fix without anyone having to touch it by hand.
 * A row is identified as a placeholder if its task is a committee/group task
 * AND its targetId isn't one of that committee's/group's real member ids —
 * i.e. it's the original bookkeeping row, not one of the fanned-out copies.
 * Runs once per boot; a permanent no-op once every existing placeholder is
 * already flagged.
 */
let groupPlaceholderRatingsRecalcPromise: Promise<void> | null = null;
function ensureGroupPlaceholderRatingsRecalculated(): Promise<void> {
  if (!groupPlaceholderRatingsRecalcPromise) {
    groupPlaceholderRatingsRecalcPromise = (async () => {
      try {
        const readJsonArray = async (key: keyof DbSchema): Promise<any[] | null> => {
          const raw = await fs.readFile(collectionPath(key), 'utf-8');
          const parsed = JSON.parse(raw);
          let content: any = parsed;
          if (isEncryptedPayload(parsed)) {
            try {
              content = JSON.parse(decryptData(parsed));
            } catch {
              return null;
            }
          }
          return Array.isArray(content) ? content : null;
        };

        const ratings = await readJsonArray('ratings');
        if (!ratings || ratings.length === 0) return;
        const tasks = await readJsonArray('tasks');
        const events = await readJsonArray('events');
        if (!tasks) return;

        let changed = false;
        const recalculated = ratings.map((r: any) => {
          if (r?.isGroupPlaceholder) return r; // already flagged, no-op

          const task = tasks.find((t: any) => t?.id === r?.taskId);
          if (!task) return r;

          const isCommitteeTask = task.assigneeType === 'committee' || !!task.eventCommitteeId;
          const isGroupTask = task.assigneeType === 'group';
          if (!isCommitteeTask && !isGroupTask) return r;

          let realMemberIds: string[] = [];
          if (isCommitteeTask && events) {
            const event = events.find((e: any) => e?.id === task.eventId || e?.title === task.event);
            const committee = (event?.committees || []).find(
              (c: any) => c?.id === task.eventCommitteeId || c?.name?.toLowerCase() === task.assignee?.toLowerCase()
            );
            realMemberIds = committee?.memberIds || [];
          } else if (isGroupTask) {
            realMemberIds = task.assigneeIds || [];
          }

          // A row whose targetId IS one of the real members is a genuine
          // fanned-out per-student rating — leave it exactly as is. A row
          // that isn't (the original bookkeeping row, keyed by the
          // committee/group's own placeholder string) gets flagged.
          if (realMemberIds.includes(r.targetId)) return r;

          changed = true;
          return { ...r, isGroupPlaceholder: true };
        });

        if (changed) await writeCollectionFile('ratings', recalculated);
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          console.error('[server-db] Group-placeholder ratings recalculation failed:', err);
        }
      }
    })();
  }
  return groupPlaceholderRatingsRecalcPromise;
}

/**
 * One-time, idempotent seed: the built-in Feedback Form Template only
 * auto-appears via SEED_DB on a brand-new formTemplates.json (first boot
 * for that specific collection). Any database that already existed before
 * this template shipped needs it inserted directly — same shape as the
 * other one-off corrections above. Runs once per boot; a permanent no-op
 * once the template id is present.
 */
let feedbackFormTemplateSeedPromise: Promise<void> | null = null;
function ensureFeedbackFormTemplateSeeded(): Promise<void> {
  if (!feedbackFormTemplateSeedPromise) {
    feedbackFormTemplateSeedPromise = (async () => {
      const builtIn = SEED_DB.formTemplates.find((t: any) => t.id === FEEDBACK_FORM_TEMPLATE_ID);
      if (!builtIn) return;
      try {
        const raw = await fs.readFile(collectionPath('formTemplates'), 'utf-8');
        const parsed = JSON.parse(raw);
        let jsonContent: any = parsed;
        if (isEncryptedPayload(parsed)) {
          try {
            jsonContent = JSON.parse(decryptData(parsed));
          } catch {
            return;
          }
        }
        if (!Array.isArray(jsonContent)) return;
        const existingIdx = jsonContent.findIndex((t: any) => t?.id === FEEDBACK_FORM_TEMPLATE_ID);
        if (existingIdx === -1) {
          await writeCollectionFile('formTemplates', [builtIn, ...jsonContent]);
          return;
        }
        // An admin edited (customized) or deleted this built-in from Manage Templates — never overwrite that.
        if (jsonContent[existingIdx]?.customized || jsonContent[existingIdx]?.deleted) return;

        // Already present, but this is a built-in/managed template (not
        // something an admin hand-edits) — a database seeded before a
        // field-definition change shipped (e.g. "Type of Event" becoming a
        // multiselect) would otherwise keep serving its stale copy forever,
        // since the ENOENT first-boot seed path only ever runs once. Keep
        // it in sync with the current code-defined version whenever the
        // fields differ.
        if (JSON.stringify(jsonContent[existingIdx]?.fields) !== JSON.stringify(builtIn.fields)) {
          const updated = [...jsonContent];
          updated[existingIdx] = { ...updated[existingIdx], fields: builtIn.fields };
          await writeCollectionFile('formTemplates', updated);
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          console.error('[server-db] Feedback Form Template seed check failed:', err);
        }
        // ENOENT: no file yet — readCollectionFile's first-boot seed path handles it.
      }
    })();
  }
  return feedbackFormTemplateSeedPromise;
}

// Workflow types the schedulers (holiday-scheduler.ts / event-social-scheduler.ts)
// recreate deterministically for an event on every boot/weekly/daily catch-up
// run. Keep in sync with AUTO_RECREATED_WORKFLOWS in
// src/app/api/tasks/[id]/route.ts — only these task types (plus deterministic
// task_event_*/task_holiday_* ids) are eligible for the eventId-based purge
// below.
const AUTO_RECREATED_WORKFLOWS = new Set([
  'holiday_social_approval',
  'holiday_design_social',
  'event_social_post',
  'event_poster_request',
  'event_report_request',
  'event_report_assignment',
  'procurement',
]);

let holidaysAndRatingsCleanedPromise: Promise<void> | null = null;
function ensureHolidaysAndRatingsCleaned(): Promise<void> {
  if (!holidaysAndRatingsCleanedPromise) {
    holidaysAndRatingsCleanedPromise = (async () => {
      try {
        const readJsonArray = async (key: keyof DbSchema): Promise<any[] | null> => {
          const raw = await fs.readFile(collectionPath(key), 'utf-8');
          const parsed = JSON.parse(raw);
          let content: any = parsed;
          if (isEncryptedPayload(parsed)) {
            try {
              content = JSON.parse(decryptData(parsed));
            } catch {
              return null;
            }
          }
          return Array.isArray(content) ? content : null;
        };

        const events = await readJsonArray('events');
        const tasks = await readJsonArray('tasks');
        const members = await readJsonArray('members');
        const ratings = await readJsonArray('ratings');

        const normalizeHoliday = (t: string) => (t || '').replace(/\s*\([^)]*\)/g, '').trim().toLowerCase();

        // 1. Deduplicate holidays in events
        const discardedHolidayIds = new Set<string>();
        if (events && events.length > 0) {
          let eventsChanged = false;
          const seenHolidays = new Map<string, any>();
          for (const ev of events) {
            const isHoliday = ev.isHoliday || ev.type === 'Holiday' || ev.category === 'Holiday' || ev.id?.startsWith('holiday_');
            const evDate = ev.startDate || ev.date;
            if (isHoliday && evDate) {
              const norm = normalizeHoliday(ev.title);
              const key = `${evDate}_${norm}`;
              if (seenHolidays.has(key)) {
                const existing = seenHolidays.get(key);
                const hasParens = /\([^)]*\)/.test(ev.title || '');
                const existingHasParens = /\([^)]*\)/.test(existing.title || '');
                if (existingHasParens && !hasParens) {
                  discardedHolidayIds.add(existing.id);
                  if (existing.socialTaskDismissed) ev.socialTaskDismissed = true;
                  if (existing.posterTaskDismissed) ev.posterTaskDismissed = true;
                  if (existing.dismissedAutoTaskTypes) ev.dismissedAutoTaskTypes = existing.dismissedAutoTaskTypes;
                  seenHolidays.set(key, ev);
                } else {
                  discardedHolidayIds.add(ev.id);
                  if (ev.socialTaskDismissed) existing.socialTaskDismissed = true;
                  if (ev.posterTaskDismissed) existing.posterTaskDismissed = true;
                  if (ev.dismissedAutoTaskTypes) existing.dismissedAutoTaskTypes = ev.dismissedAutoTaskTypes;
                }
                eventsChanged = true;
              } else {
                seenHolidays.set(key, ev);
              }
            }
          }
          if (eventsChanged) {
            const cleanedEvents = events.filter((ev: any) => !discardedHolidayIds.has(ev.id));
            await writeCollectionFile('events', cleanedEvents);
          }
        }

        // Synchronize systemSettings dismissedAutoTaskIds
        const systemSettingsList = await readJsonArray('systemSettings');
        const settings = systemSettingsList?.[0] || { id: 'default', lockdownEnabled: false };
        const dismissed = new Set<string>(settings.dismissedAutoTaskIds || []);
        let settingsChanged = false;
        for (const hid of discardedHolidayIds) {
          if (!dismissed.has(hid)) {
            dismissed.add(hid);
            settingsChanged = true;
          }
        }
        if (!dismissed.has('task_holiday_approval_holiday_2026-09-04_janmashtami-smarta')) {
          dismissed.add('task_holiday_approval_holiday_2026-09-04_janmashtami-smarta');
          dismissed.add('holiday_2026-09-04_janmashtami-smarta');
          settingsChanged = true;
        }
        if (settingsChanged) {
          await writeCollectionFile('systemSettings', [{ ...settings, dismissedAutoTaskIds: Array.from(dismissed) }]);
        }

        // 2. Deduplicate holiday approval tasks and remove orphaned holiday tasks
        let currentTasks: any[] = tasks || [];
        if (tasks && tasks.length > 0) {
          let tasksChanged = false;
          const seenApprovalTasks = new Map<string, any>();
          const cleanedTasks: any[] = [];

          // Only scheduler-generated tasks are ever purged by an eventId/holiday
          // match here — a manually created task (e.g. a Design Portal brief
          // with a Canva link, taskCategory 'design') that merely references
          // the same eventId must survive even though it has never been
          // submitted. Without this guard, deleting one auto-generated task
          // for an event (or deduplicating a holiday) would wipe out every
          // other, unrelated task tied to that event on the next boot.
          const isAutoRecreatedWorkflow = (task: any) =>
            (task.workflowType && AUTO_RECREATED_WORKFLOWS.has(task.workflowType)) ||
            (typeof task.id === 'string' && (task.id.startsWith('task_event_') || task.id.startsWith('task_holiday_')));

          const completedAutoEventIds = new Set(
            tasks
              .filter((x: any) => (x.workflowType === 'event_social_post' || x.workflowType === 'holiday_design_social') && x.status === 'Completed' && x.eventId)
              .map((x: any) => x.eventId)
          );

          for (const t of tasks) {
            if (t.id === 'task_holiday_approval_holiday_2026-09-04_janmashtami-smarta' || dismissed.has(t.id)) {
              tasksChanged = true;
              continue;
            }
            if (isAutoRecreatedWorkflow(t) && (discardedHolidayIds.has(t.eventId) || (t.eventId && dismissed.has(t.eventId)))) {
              tasksChanged = true;
              continue;
            }

            // Auto-generated tasks must ONLY exist after the day the event is done, never before it.
            // 1. Purge all auto-generated poster request tasks (pre-event auto tasks must not exist).
            if (t.workflowType === 'event_poster_request' || (typeof t.id === 'string' && t.id.startsWith('task_event_poster_'))) {
              tasksChanged = true;
              continue;
            }

            // 2. For auto-generated event social tasks, purge if the event has not completed yet.
            if (t.workflowType === 'event_social_post' || (typeof t.id === 'string' && t.id.startsWith('task_event_social_'))) {
              const event = events?.find((e: any) => e.id === t.eventId);
              if (event) {
                const now = new Date();
                const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                const eventEnd = (typeof event.endDate === 'string' && event.endDate.trim()) || (typeof event.startDate === 'string' && event.startDate.trim());
                if (!eventEnd || eventEnd >= todayStr || event.datesTBD) {
                  tasksChanged = true;
                  continue;
                }
              }
            }

            // 3. For already completed auto-generated tasks, purge duplicate design portal tasks
            if (t.eventId && completedAutoEventIds.has(t.eventId)) {
              if (typeof t.title === 'string' && t.title.startsWith('Design Approved:')) {
                tasksChanged = true;
                continue;
              }
              if (t.workflowType === 'design_caption_draft' || t.workflowType === 'design_caption_review' || t.workflowType === 'design_social_posting') {
                tasksChanged = true;
                continue;
              }
            }

            const isApproval = t.workflowType === 'holiday_social_approval' || (t.title && t.title.toLowerCase().includes('holiday social media post approval'));
            if (isApproval) {
              const dateMatch = t.id?.match(/\d{4}-\d{2}-\d{2}/) || (t.deadline ? [t.deadline] : null);
              const norm = normalizeHoliday(t.title || t.event || '');
              const key = `${dateMatch ? dateMatch[0] : ''}_${norm}`;
              if (seenApprovalTasks.has(key)) {
                tasksChanged = true;
                continue;
              }
              seenApprovalTasks.set(key, t);
            }

            cleanedTasks.push(t);
          }

          if (tasksChanged) {
            currentTasks = cleanedTasks;
            await writeCollectionFile('tasks', cleanedTasks);
          }
        }

        // 3. Prune ratings:
        // Direct correlation check: if there is not any task, then it makes no sense that there would be a rating for said task!
        // Every rating must directly correlate to an existing task in tasks collection.
        // Also prune ratings where target is faculty, or social media tasks where target is not in social media team.
        if (ratings && ratings.length > 0) {
          const memberList = members || [];
          const memberMap = new Map<string, any>(memberList.map((m: any) => [m.id, m]));
          const taskMap = new Map<string, any>(currentTasks.map((t: any) => [t.id, t]));

          const cleanedRatings = ratings.filter((r: any) => {
            // Direct correlation check: a rating must directly correlate to an existing task
            if (!r.taskId || !taskMap.has(r.taskId)) return false;

            const m = memberMap.get(r.targetId);
            if (m && isFacultyMember(m)) return false;
            if (/prof\.|professor|faculty/i.test(r.targetName || '')) return false;

            const t = taskMap.get(r.taskId);
            if (t) {
              if (
                t.workflowType === 'holiday_social_approval' ||
                t.workflowType === 'procurement' ||
                t.isProcurement ||
                t.procurementId ||
                /\[procurement\]|procure items/i.test(t.title || '') ||
                /\[procurement\]|procure items/i.test(r.taskTitle || '')
              ) {
                return false;
              }
              if (isSocialMediaPostTask(t)) {
                if (!m || !isSocialMediaTeamMember(m)) return false;
              }
            }
            return true;
          });

          if (cleanedRatings.length !== ratings.length) {
            await writeCollectionFile('ratings', cleanedRatings);
          }
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          console.error('[server-db] Holiday and rating cleanup check failed:', err);
        }
      }
    })();
  }
  return holidaysAndRatingsCleanedPromise;
}

async function migrateDesignFilesToDisk(): Promise<void> {
  let designs: any[];
  try {
    designs = JSON.parse(await fs.readFile(collectionPath('designs'), 'utf-8'));
  } catch {
    return; // no file yet — nothing to migrate
  }
  if (!Array.isArray(designs)) return;

  let changed = false;
  for (const item of designs) {
    if (typeof item.fileData === 'string' && item.fileData.startsWith('data:')) {
      try {
        const stored = await saveBase64File('designs', item.id, 0, item.fileName || 'file', item.fileData);
        item.fileUrl = stored.url;
        item.storageKey = stored.storageKey;
        delete item.fileData;
        changed = true;
      } catch (err) {
        console.error('[server-db] Failed to migrate design file to disk for', item.id, err);
      }
    }
  }
  if (changed) await writeCollectionFile('designs', designs);
}

async function migrateReimbursementFilesToDisk(): Promise<void> {
  let items: any[];
  try {
    items = JSON.parse(await fs.readFile(collectionPath('reimbursements'), 'utf-8'));
  } catch {
    return;
  }
  if (!Array.isArray(items)) return;

  let changed = false;
  for (const item of items) {
    const files = Array.isArray(item.receiptFiles) ? item.receiptFiles : [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (f && typeof f.dataUrl === 'string' && f.dataUrl.startsWith('data:')) {
        try {
          const stored = await saveBase64File('reimbursements', item.id, i, f.name || 'file', f.dataUrl);
          f.url = stored.url;
          f.storageKey = stored.storageKey;
          delete f.dataUrl;
          changed = true;
        } catch (err) {
          console.error('[server-db] Failed to migrate receipt file to disk for', item.id, i, err);
        }
      }
    }
    // Legacy single-file shape predating receiptFiles[] entirely.
    if (files.length === 0 && typeof item.receiptData === 'string' && item.receiptData.startsWith('data:')) {
      try {
        const stored = await saveBase64File('reimbursements', item.id, 0, item.receiptUrl || 'receipt.pdf', item.receiptData);
        item.receiptFiles = [{ name: item.receiptUrl || 'receipt.pdf', url: stored.url, storageKey: stored.storageKey }];
        delete item.receiptData;
        changed = true;
      } catch (err) {
        console.error('[server-db] Failed to migrate legacy receipt for', item.id, err);
      }
    }
  }
  if (changed) await writeCollectionFile('reimbursements', items);
}

async function readCollectionFile<T = any>(key: keyof DbSchema): Promise<T[]> {
  await ensureMigrated();
  await ensureFilesMigrated();
  await ensureSubhadeepEmailFixed();
  await ensureStaleEmailsFixed();
  await ensureProductionRosterPruned();
  await ensureOrphanedSubmissionsPruned();
  await ensureGroupPlaceholderRatingsRecalculated();
  await ensureFeedbackFormTemplateSeeded();
  await ensureHolidaysAndRatingsCleaned();
  try {
    const raw = await fs.readFile(collectionPath(key), 'utf-8');
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr: any) {
      // "Unexpected non-whitespace character after JSON at position N" = a complete,
      // valid payload followed by leftover bytes (two overlapping writes). Keep the
      // valid prefix, back up the damaged file, and rewrite it cleanly.
      const m = /after JSON at position (\d+)/.exec(String(parseErr?.message ?? ''));
      if (!m) throw parseErr;
      parsed = JSON.parse(raw.slice(0, Number(m[1])));
      if (!isEncryptedPayload(parsed)) throw parseErr;
      try {
        decryptData(parsed); // only repair when the surviving prefix is itself intact
        const backup = `${collectionPath(key)}.corrupt-${Date.now()}`;
        await fs.writeFile(backup, raw, 'utf-8');
        const fixed = `${collectionPath(key)}.${process.pid}.repair.tmp`;
        await fs.writeFile(fixed, JSON.stringify(parsed), 'utf-8');
        await fs.rename(fixed, collectionPath(key));
        console.warn(`[server-db] Repaired "${String(key)}" (trailing data removed). Original saved to ${backup}`);
      } catch (repairErr) {
        console.error(`[server-db] Could not repair "${String(key)}":`, repairErr);
        throw parseErr;
      }
    }
    let jsonContent: any = parsed;

    if (isEncryptedPayload(parsed)) {
      try {
        const decryptedText = decryptData(parsed);
        jsonContent = JSON.parse(decryptedText);
      } catch (decErr) {
        console.error(`[server-db] Decryption failed for collection "${String(key)}":`, decErr);
        // Never treat an undecryptable file as "empty" — that empty array can
        // flow straight into mutateCollection's write-back and permanently
        // overwrite the real (still-intact-on-disk) data with just the new
        // mutation. Surface the failure instead so the caller sees an error
        // rather than silent data loss.
        throw new Error(`[server-db] Collection "${String(key)}" could not be decrypted — refusing to treat it as empty.`);
      }
    }

    let arr: any[] = Array.isArray(jsonContent) ? jsonContent : ((EMPTY_DB[key] as any[]) ?? []);
    if (key === 'designs') arr = processDesignRetention(arr);
    return arr as T[];
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      // A corrupted/unparsable file, a transient disk error, etc. Same
      // reasoning as above: returning EMPTY_DB here used to make a
      // transient read failure look like a genuinely empty collection,
      // and mutateCollection would then happily persist that emptiness,
      // wiping out real data on the very next write. Log loudly and
      // rethrow so the failure surfaces as an error instead of silent
      // data loss.
      console.error(`[server-db] Failed to read collection "${String(key)}":`, err);
      throw err;
    }
    // First boot for this specific collection: seed it from local-data.ts's initial* export.
    const seeded = ((SEED_DB[key] as any[]) ?? []) as T[];
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const encryptedPayload = encryptData(JSON.stringify(seeded));
      await fs.writeFile(collectionPath(key), JSON.stringify(encryptedPayload, null, 2), 'utf-8');
    } catch (writeErr) {
      console.error(`[server-db] First-boot seed write failed for "${String(key)}":`, writeErr);
    }
    return seeded;
  }
}

async function writeCollectionFile<T = any>(key: keyof DbSchema, data: T[]): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const jsonString = JSON.stringify(data);
  const encryptedPayload = encryptData(jsonString);
  // Write to a temp file then rename: rename is atomic, so a reader (or a crash mid-write)
  // can never see a half-written or doubled-up file.
  const target = collectionPath(key);
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(encryptedPayload), 'utf-8');
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

/** Best-effort shared freshness marker — nothing depends on this for correctness. */
async function touchMeta(): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(META_PATH, JSON.stringify({ lastUpdated: new Date().toISOString() }, null, 2), 'utf-8');
  } catch (err) {
    console.error('[server-db] Failed to update _meta.json:', err);
  }
}

/**
 * Lightweight version fingerprint (ETag) across the given collection files
 * based strictly on file mtime + size — no file reads or decrypts.
 */
export async function getSyncVersion(keys: readonly (keyof DbSchema)[]): Promise<string> {
  const parts = await Promise.all(
    keys.map(async (key) => {
      try {
        const st = await fs.stat(collectionPath(key));
        return `${String(key)}:${Math.floor(st.mtimeMs)}:${st.size}`;
      } catch {
        return `${String(key)}:0:0`;
      }
    })
  );
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 20);
}

/**
 * Moves every budget line linked to an event to the event's new start date
 * (and YYYY-MM month) without requiring the caller to hold budget rights.
 * Used when an event's date changes.
 */
export async function moveEventBudgetsToDate(
  eventId: string,
  newStartDate: string,
  eventName?: string
): Promise<number> {
  if (!eventId || !newStartDate || newStartDate.length < 7) return 0;
  const newMonth = newStartDate.slice(0, 7);
  const nameLower = eventName ? eventName.trim().toLowerCase() : '';
  const today = new Date().toISOString().split('T')[0];
  let moved = 0;

  await mutateCollection('budgets', (current) =>
    current.map((b: any) => {
      const matches =
        b?.eventId === eventId ||
        (!b?.eventId && nameLower && b?.type === 'event' && String(b?.eventName || '').trim().toLowerCase() === nameLower);
      if (!matches) return b;
      moved++;
      return {
        ...b,
        month: newMonth,
        eventDate: newStartDate,
        updatedAt: today,
      };
    })
  );
  return moved;
}

/** Read every collection and assemble the full DbSchema shape (used by the /api/data aggregate poll). */
export async function readDb(keys?: readonly (keyof DbSchema)[]): Promise<DbSchema> {
  const wanted = keys ? COLLECTION_KEYS.filter(k => keys.includes(k)) : COLLECTION_KEYS;
  const entries = await Promise.all(
    wanted.map(async key => [key, await readCollectionFile(key)] as const)
  );
  const db = Object.fromEntries(entries) as unknown as DbSchema;
  try {
    const metaRaw = await fs.readFile(META_PATH, 'utf-8');
    db.lastUpdated = JSON.parse(metaRaw)?.lastUpdated;
  } catch {
    // no meta file yet — fine, lastUpdated stays undefined
  }
  return db;
}

/**
 * Read a single collection from its own file.
 */
export async function readCollection<T = any>(key: keyof DbSchema): Promise<T[]> {
  return readCollectionFile<T>(key);
}

// Per-collection write locks — a write to "tasks" never waits on a concurrent
// write to "members" or any other unrelated collection.
// Stored on globalThis: Next.js bundles this module separately per route/instrumentation
// chunk, and a module-level Map would give each copy its own lock — letting two writers hit
// the same file at once and corrupt it.
const globalForDb = globalThis as unknown as { __leadsWriteLocks?: Map<keyof DbSchema, Promise<void>> };
const writeLocks: Map<keyof DbSchema, Promise<void>> = (globalForDb.__leadsWriteLocks ??= new Map());

/**
 * Apply a mutation to a single collection and write only that collection's file.
 * The mutator receives the current array and returns the updated array.
 * Locked per-collection so concurrent calls to the SAME collection queue up
 * safely, while calls to different collections proceed independently.
 */
/**
 * Server-side bookkeeping for tasks, whichever route or scheduler wrote them: a task the server has not seen before gets
 * `assignedAt` (so the "assigned on" date is the real creation moment), and a task that just became Completed gets
 * `completedAt` (cleared again if it is reopened). Existing tasks are never back-dated.
 */
function stampTaskTimes(before: any[], after: any[]): any[] {
  const prev = new Map((before || []).map(t => [t?.id, t]));
  const now = new Date().toISOString();
  return (after || []).map(t => {
    if (!t || typeof t !== 'object') return t;
    const old = prev.get(t.id);
    let next = t;
    if (!old && !t.assignedAt) next = { ...next, assignedAt: now };
    if (t.status === 'Completed' && (!old || old.status !== 'Completed') && !t.completedAt) next = { ...next, completedAt: now };
    if (t.status !== 'Completed' && old?.status === 'Completed' && t.completedAt) {
      const { completedAt: _drop, ...rest } = next;
      next = rest;
    }
    return next;
  });
}

export async function mutateCollection<T = any>(
  key: keyof DbSchema,
  mutator: (current: T[]) => T[]
): Promise<T[]> {
  const previousLock = writeLocks.get(key) ?? Promise.resolve();
  let result: T[] = [];
  let mutationError: unknown = null;

  const thisLock = previousLock.then(async () => {
    try {
      const current = await readCollectionFile<T>(key);
      let updated = mutator(current);
      if (key === 'tasks') updated = stampTaskTimes(current as any[], updated as any[]) as unknown as T[];
      await writeCollectionFile(key, updated);
      result = updated;
    } catch (err) {
      mutationError = err;
    }
  });

  writeLocks.set(key, thisLock);
  await thisLock;
  touchMeta(); // best-effort, not awaited — never blocks or fails a mutation
  if (mutationError) throw mutationError;
  return result;
}

/**
 * Appends an audit log entry unless the acting or subject user is a Super User (tier 1).
 * Super User activity is intentionally omitted from the audit trail.
 */
export async function appendAuditLogServer(
  entry: Record<string, any>,
  actorOrSubject?: { tier?: number; email?: string; name?: string } | null
): Promise<boolean> {
  if (actorOrSubject?.tier === 1) return false;
  if (actorOrSubject && (actorOrSubject.email || actorOrSubject.name)) {
    const members = await readCollection<any>('members');
    const emailLower = actorOrSubject.email ? String(actorOrSubject.email).toLowerCase() : '';
    const matched = members.find(
      (m: any) =>
        (emailLower && m.email?.toLowerCase() === emailLower) ||
        (!emailLower && actorOrSubject.name && m.name === actorOrSubject.name)
    );
    if (matched?.tier === 1) return false;
  }
  await mutateCollection('auditLogs', (current) => [entry, ...(current || [])].slice(0, 1000));
  return true;
}
