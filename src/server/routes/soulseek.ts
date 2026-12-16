import { Router } from "express";
import type { SoulseekUpload, SoulseekUploadsView } from "../../shared/types.js";
import { route } from "../http.js";
import { loadSettings, saveSettings } from "../settings.js";
import type { SlskdUserTransfers } from "../soulseek/client.js";
import { applySoulseekSettings, soulseekClient, soulseekStatus } from "../soulseek/daemon.js";

export const soulseekRouter = Router();

soulseekRouter.get("/soulseek/status", route(async (_req, res) => {
  res.json(await soulseekStatus(await loadSettings()));
}));

/** What other Soulseek users are downloading from this library, newest first. */
soulseekRouter.get("/soulseek/uploads", route(async (_req, res) => {
  const settings = await loadSettings();
  const status = await soulseekStatus(settings);
  const client = soulseekClient();
  let uploads: SoulseekUpload[] = [];
  if (client && status.enabled) {
    uploads = flattenUploads(await client.uploads().catch(() => []));
  }
  const view: SoulseekUploadsView = { status, uploads, totals: uploadTotals(uploads) };
  res.json(view);
}));

/**
 * Replaces the Soulseek account with a newly generated one, for when Soulseek refuses the
 * current name. The old account is simply no longer used.
 */
soulseekRouter.post("/soulseek/new-account", route(async (_req, res) => {
  const settings = await loadSettings();
  const next = { ...settings, soulseek: { ...settings.soulseek!, username: "", password: "" } };
  await saveSettings(next);
  const reloaded = await loadSettings();
  await applySoulseekSettings(reloaded);
  res.json(await soulseekStatus(reloaded));
}));

export function flattenUploads(users: SlskdUserTransfers[]): SoulseekUpload[] {
  const uploads: SoulseekUpload[] = [];
  for (const user of Array.isArray(users) ? users : []) {
    for (const directory of user.directories ?? []) {
      for (const file of directory.files ?? []) {
        uploads.push({
          id: file.id,
          username: file.username || user.username,
          filename: file.filename,
          size: file.size ?? 0,
          bytesTransferred: file.bytesTransferred ?? 0,
          percentComplete: Math.round((file.percentComplete ?? 0) * 10) / 10,
          averageSpeed: file.averageSpeed ?? 0,
          state: file.state ?? "",
          requestedAt: file.requestedAt ?? null,
          startedAt: file.startedAt ?? null,
          endedAt: file.endedAt ?? null,
          placeInQueue: file.placeInQueue ?? null
        });
      }
    }
  }
  const rank = (upload: SoulseekUpload) => (/InProgress|Initializing/i.test(upload.state) ? 0 : /Completed/i.test(upload.state) ? 2 : 1);
  return uploads.sort(
    (left, right) => rank(left) - rank(right) || (right.requestedAt ?? "").localeCompare(left.requestedAt ?? "")
  );
}

export function uploadTotals(uploads: SoulseekUpload[]): SoulseekUploadsView["totals"] {
  const totals = { active: 0, queued: 0, completed: 0, failed: 0, bytesSent: 0, peers: new Set(uploads.map((upload) => upload.username)).size };
  for (const upload of uploads) {
    if (/Succeeded/i.test(upload.state)) {
      totals.completed += 1;
    } else if (/Completed/i.test(upload.state)) {
      totals.failed += 1;
    } else if (/InProgress|Initializing/i.test(upload.state)) {
      totals.active += 1;
    } else {
      totals.queued += 1;
    }
    totals.bytesSent += upload.bytesTransferred;
  }
  return totals;
}
