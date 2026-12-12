import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { backupsDirectory, createBackup, listBackups, pruneBackups } from "../src/server/backup.js";
import { kvGet, kvSet } from "../src/server/db.js";
import { loadSettings } from "../src/server/settings.js";

test("a backup is a working copy of the database and settings", async () => {
  await loadSettings();
  kvSet("backup-test", { value: 42 });

  const backup = await createBackup();
  const directory = path.join(backupsDirectory(), backup.name);

  const copy = new DatabaseSync(path.join(directory, "naviclean.db"), { readOnly: true });
  try {
    const row = copy.prepare("SELECT value FROM kv WHERE key = ?").get("backup-test") as { value: string } | undefined;
    assert.deepEqual(JSON.parse(String(row?.value)), { value: 42 });
  } finally {
    copy.close();
  }
  assert.ok(JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8")).naming);
  assert.equal((await fs.stat(path.join(directory, "naviclean.db"))).mode & 0o777, 0o600);
  assert.equal(kvGet<{ value: number }>("backup-test")?.value, 42, "the live database is untouched");
});

test("old backups and interrupted ones are pruned", async () => {
  for (let index = 0; index < 3; index += 1) {
    await createBackup();
  }
  await fs.mkdir(path.join(backupsDirectory(), "2020-01-01T00-00-00Z.partial"), { recursive: true });

  await pruneBackups(2);

  const remaining = await listBackups();
  assert.equal(remaining.length, 2);
  assert.ok(remaining[0].name > remaining[1].name, "newest first");
  assert.deepEqual(
    (await fs.readdir(backupsDirectory())).filter((name) => name.endsWith(".partial")),
    []
  );
});
