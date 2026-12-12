import fs from "node:fs/promises";
import path from "node:path";
import type { BackupSummary, BackupsView } from "../shared/types.js";
import { getDb } from "./db.js";
import { getDataDir } from "./settings.js";

const dayMs = 24 * 60 * 60 * 1000;
const firstBackupDelayMs = 2 * 60 * 1000;
const defaultKeep = 7;
const partialSuffix = ".partial";
let timer: NodeJS.Timeout | null = null;
let running: Promise<BackupSummary> | null = null;

/** How many backups to keep; `NAVICLEAN_BACKUP_KEEP=0` turns daily backups off. */
export function backupKeepCount() {
  const value = Number.parseInt(process.env.NAVICLEAN_BACKUP_KEEP || "", 10);
  return Number.isFinite(value) && value >= 0 ? value : defaultKeep;
}

export function backupsDirectory() {
  return path.join(getDataDir(), "backups");
}

/**
 * Writes a consistent copy of the database (SQLite's VACUUM INTO works while NaviClean is running)
 * and settings.json into backups/<timestamp>/, then removes the oldest beyond the keep count.
 * Backups hold the same saved passwords and keys as /data, so they are readable only by NaviClean's user.
 */
export function createBackup(): Promise<BackupSummary> {
  // One at a time: a manual backup during the scheduled one waits for it and makes its own.
  const next = (running ?? Promise.resolve()).catch(() => undefined).then(writeBackup);
  running = next;
  return next.finally(() => {
    if (running === next) {
      running = null;
    }
  });
}

async function writeBackup(): Promise<BackupSummary> {
  const root = backupsDirectory();
  const name = uniqueName(await existingNames(root));
  const partial = path.join(root, name + partialSuffix);
  await fs.mkdir(partial, { recursive: true, mode: 0o700 });

  try {
    const databaseCopy = path.join(partial, "naviclean.db");
    getDb().exec(`VACUUM INTO '${databaseCopy.replaceAll("'", "''")}'`);
    await fs.chmod(databaseCopy, 0o600);
    const settingsCopy = path.join(partial, "settings.json");
    try {
      await fs.copyFile(path.join(getDataDir(), "settings.json"), settingsCopy);
      await fs.chmod(settingsCopy, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    await fs.rename(partial, path.join(root, name));
  } catch (error) {
    await fs.rm(partial, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  await pruneBackups(Math.max(1, backupKeepCount()));
  const summary = (await listBackups()).find((backup) => backup.name === name);
  if (!summary) {
    throw new Error("The backup was written but could not be found afterwards.");
  }
  return summary;
}

export async function listBackups(): Promise<BackupSummary[]> {
  const root = backupsDirectory();
  const names = await existingNames(root);
  const backups = await Promise.all(
    names.map(async (name): Promise<BackupSummary | null> => {
      const directory = path.join(root, name);
      const database = await fs.stat(path.join(directory, "naviclean.db")).catch(() => null);
      if (!database) {
        return null;
      }
      const settings = await fs.stat(path.join(directory, "settings.json")).catch(() => null);
      return {
        name,
        createdAt: database.mtime.toISOString(),
        sizeBytes: database.size + (settings?.size ?? 0)
      };
    })
  );
  return backups.filter((backup): backup is BackupSummary => backup !== null).sort((a, b) => b.name.localeCompare(a.name));
}

export async function backupsView(): Promise<BackupsView> {
  return { directory: backupsDirectory(), keep: backupKeepCount(), backups: await listBackups() };
}

export async function pruneBackups(keep: number) {
  const root = backupsDirectory();
  const entries = await fs.readdir(root).catch(() => [] as string[]);
  // Partial folders are left by a backup that was interrupted; they are never restorable.
  await Promise.all(
    entries.filter((name) => name.endsWith(partialSuffix) && !running).map((name) => fs.rm(path.join(root, name), { recursive: true, force: true }))
  );
  const backups = await listBackups();
  await Promise.all(backups.slice(keep).map((backup) => fs.rm(path.join(root, backup.name), { recursive: true, force: true })));
}

/** Backs up once a day: two minutes after start if the newest backup is over a day old, then daily. */
export function scheduleBackups() {
  stopBackups();
  if (backupKeepCount() === 0) {
    return;
  }

  const run = () => {
    void createBackup()
      .then((backup) => console.log(`Backed up the database to ${path.join(backupsDirectory(), backup.name)}`))
      .catch((error: Error) => console.error("Database backup failed:", error.message));
  };

  void listBackups()
    .then((backups) => {
      const newest = backups[0] ? Date.parse(backups[0].createdAt) : 0;
      const dueIn = Math.max(firstBackupDelayMs, newest + dayMs - Date.now());
      timer = setTimeout(() => {
        run();
        timer = setInterval(run, dayMs);
        timer.unref();
      }, dueIn);
      timer.unref();
    })
    .catch((error: Error) => console.error("Could not schedule database backups:", error.message));
}

export function stopBackups() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

async function existingNames(root: string) {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && !entry.name.endsWith(partialSuffix)).map((entry) => entry.name);
}

function uniqueName(existing: string[]) {
  const base = new Date().toISOString().replace(/\.\d+Z$/, "Z").replaceAll(":", "-");
  let name = base;
  for (let index = 2; existing.includes(name); index += 1) {
    name = `${base}-${index}`;
  }
  return name;
}
