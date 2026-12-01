// Automatic DB backup: on startup and every few hours, if the newest snapshot is
// older than BACKUP_INTERVAL_HOURS, write a fresh one with SQLite's online
// backup API (safe while the bridge keeps writing in WAL mode) and prune to the
// newest BACKUP_KEEP files. User-curated text files (aliases, watchlist) are
// copied alongside. Best-effort: failures are recorded and surfaced in /health,
// never thrown — a full disk must not take the bridge down.
//
// Point BACKUP_DIR at a different disk / synced folder: a backup on the same
// drive as data/ doesn't survive the drive dying.
import fs from 'node:fs';
import path from 'node:path';
import { backupDatabase } from './store.js';

const cfg = {
  enabled: process.env.BACKUP_ENABLED !== 'false',
  dir: path.resolve(process.env.BACKUP_DIR || path.join('data', 'backups')),
  keep: Math.max(1, Number(process.env.BACKUP_KEEP ?? 14)),
  intervalMs: Math.max(1, Number(process.env.BACKUP_INTERVAL_HOURS ?? 24)) * 3600_000,
};
const CHECK_EVERY_MS = 60 * 60 * 1000;
const EXTRA_FILES = ['contacts_aliases.txt', 'watchlist.txt'];

let state = { lastBackupAt: null, lastFile: null, error: null, running: false };

const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

// Snapshots are folders named backup-<stamp>; the stamp sorts chronologically.
function listSnapshots() {
  if (!fs.existsSync(cfg.dir)) return [];
  return fs.readdirSync(cfg.dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^backup-\d{8}-\d{6}$/.test(e.name))
    .map((e) => e.name)
    .sort();
}

function newestSnapshotTime() {
  const last = listSnapshots().at(-1);
  if (!last) return null;
  try { return fs.statSync(path.join(cfg.dir, last, 'messages.db')).mtimeMs; } catch { return null; }
}

export async function runBackup() {
  if (state.running) return state;
  state.running = true;
  try {
    const target = path.join(cfg.dir, `backup-${stamp()}`);
    fs.mkdirSync(target, { recursive: true });
    await backupDatabase(path.join(target, 'messages.db'));
    for (const f of EXTRA_FILES) {
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(target, f));
    }
    for (const old of listSnapshots().slice(0, -cfg.keep)) {
      fs.rmSync(path.join(cfg.dir, old), { recursive: true, force: true });
    }
    state = { ...state, lastBackupAt: Date.now(), lastFile: target, error: null };
    console.log(`  backup:      saved ${target}`);
  } catch (e) {
    state = { ...state, error: String(e?.message || e) };
    console.warn(`  backup:      failed (${state.error})`);
  } finally {
    state.running = false;
  }
  return state;
}

async function maybeBackup() {
  const last = newestSnapshotTime();
  if (last) state.lastBackupAt ??= last;
  if (!last || Date.now() - last >= cfg.intervalMs) await runBackup();
}

export function getBackupStatus() {
  return { enabled: cfg.enabled, dir: cfg.dir, keep: cfg.keep, intervalHours: cfg.intervalMs / 3600_000, ...state, running: undefined };
}

export function startBackupScheduler() {
  if (!cfg.enabled) return;
  maybeBackup();
  setInterval(maybeBackup, CHECK_EVERY_MS).unref();
}
