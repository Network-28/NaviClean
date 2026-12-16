import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { CatalogProviderCandidate } from "../../shared/types.js";
import type { DownloadSource, FetchedAudio } from "../engine/sources.js";
import { isShuttingDown } from "../shutdown-signal.js";
import { SlskdError, type SlskdClient, type SlskdTransfer } from "./client.js";
import { soulseekCandidates, soulseekSearchText } from "./candidates.js";
import { beginSoulseekFetch, soulseekClient, soulseekInstalled, soulseekPaths } from "./daemon.js";

/** Search and download timings. Exported for tests, which shorten them. */
export const soulseekTimings = {
  searchTimeoutMs: 12_000,
  pollIntervalMs: 1_000,
  /** How long a peer may keep the file queued before another candidate is tried. */
  queueTimeoutMs: 4 * 60_000,
  /** How long a started transfer may go without progress. */
  stallTimeoutMs: 90_000,
  maxDownloadMs: 30 * 60_000
};

export const soulseekSource: DownloadSource = {
  id: "soulseek",
  label: "Soulseek",
  async checkAvailability() {
    if (!(await soulseekInstalled())) {
      return { available: false, message: "Not part of this install. The Soulseek client ships in the NaviClean Docker image." };
    }
    const client = soulseekClient();
    if (!client) {
      return { available: false, message: "Off. Turn it on under Soulseek; it shares your library while it's on." };
    }
    try {
      const state = await client.application();
      return state.server?.isLoggedIn
        ? { available: true, message: "Searches other Soulseek users' shares. Keeps FLAC as FLAC." }
        : { available: false, message: "Connecting to the Soulseek network." };
    } catch {
      return { available: false, message: "The Soulseek client is starting." };
    }
  },
  async search(track, limit) {
    const client = requireClient();
    const id = randomUUID();
    await withBusyRetry(() =>
      client.startSearch({
        id,
        searchText: soulseekSearchText(track),
        searchTimeout: soulseekTimings.searchTimeoutMs,
        responseLimit: 100,
        fileLimit: 2000,
        filterResponses: true,
        minimumResponseFileCount: 1
      })
    );

    try {
      const deadline = Date.now() + soulseekTimings.searchTimeoutMs + 8_000;
      while (Date.now() < deadline) {
        const search = await client.search(id);
        if (search.isComplete || /Completed/i.test(search.state ?? "")) {
          break;
        }
        await delay(soulseekTimings.pollIntervalMs);
      }
      const responses = await client.searchResponses(id);
      return soulseekCandidates(track, Array.isArray(responses) ? responses : [], limit);
    } finally {
      await client.deleteSearch(id).catch(() => undefined);
    }
  },
  fetch: (candidate, options) => fetchFromSoulseek(candidate, options)
};

/**
 * Downloads a candidate through slskd and moves it into NaviClean's staging folder. Whatever
 * happens, slskd's copy and its transfer record are removed afterwards, so nothing collects in
 * a downloads folder; the engine then verifies, tags, and files the staged copy.
 */
export async function fetchFromSoulseek(
  candidate: CatalogProviderCandidate,
  { stagingDirectory, fileBase }: { stagingDirectory: string; fileBase: string }
): Promise<FetchedAudio> {
  const source = candidate.soulseek;
  if (!source) {
    throw new Error("This Soulseek result is missing its file details. Search again.");
  }
  const client = requireClient();
  const endFetch = beginSoulseekFetch();
  let transfer: SlskdTransfer | null = null;

  try {
    const queued = await withBusyRetry(() => client.enqueueDownload(source.username, { filename: source.filename, size: source.size }));
    transfer = queued?.enqueued?.[0] ?? null;
    if (!transfer?.id) {
      throw new Error(`${source.username} would not send the file; they may be offline.`);
    }

    transfer = await waitForTransfer(client, transfer);
    if (!/Succeeded/i.test(transfer.state)) {
      throw new Error(`Soulseek transfer from ${source.username} ended as "${transfer.state}"${transfer.exception ? `: ${transfer.exception}` : ""}.`);
    }

    const downloaded = await findDownloadedFile(source.filename, source.size);
    if (!downloaded) {
      throw new Error("The Soulseek client finished the download but the file could not be found.");
    }
    const extension = path.extname(downloaded).toLowerCase();
    const stagedPath = path.join(stagingDirectory, `${fileBase}${extension}`);
    await moveFile(downloaded, stagedPath);
    await removeEmptyParents(path.dirname(downloaded), soulseekPaths().downloads);

    const format = extension === ".flac" ? "flac" : extension === ".mp3" ? "mp3" : undefined;
    return {
      stagedPath,
      sourceCodec: candidate.audio?.format ?? (format ?? null),
      sourceBitrateKbps: candidate.audio?.lossless ? null : (candidate.audio?.bitrateKbps ?? null),
      keepFormat: format
    };
  } finally {
    if (transfer?.id) {
      await client.removeDownload(source.username, transfer.id).catch(() => undefined);
      await removePartialFiles(source.filename);
    }
    endFetch();
  }
}

async function waitForTransfer(client: SlskdClient, initial: SlskdTransfer) {
  const started = Date.now();
  let transfer = initial;
  let lastProgressAt = Date.now();
  let lastBytes = 0;

  while (true) {
    if (isShuttingDown()) {
      throw new Error("NaviClean is stopping; the Soulseek download will be retried after the restart.");
    }
    try {
      transfer = await client.download(transfer.username, transfer.id);
    } catch (error) {
      if (!(error instanceof SlskdError) || error.status !== 404) {
        throw error;
      }
      throw new Error("The Soulseek client lost track of the download.", { cause: error });
    }
    if (/Completed/i.test(transfer.state)) {
      return transfer;
    }

    const now = Date.now();
    if ((transfer.bytesTransferred ?? 0) > lastBytes) {
      lastBytes = transfer.bytesTransferred;
      lastProgressAt = now;
    }
    const inProgress = /InProgress|Initializing/i.test(transfer.state) || lastBytes > 0;
    if (!inProgress && now - started > soulseekTimings.queueTimeoutMs) {
      const position = transfer.placeInQueue ? ` (position ${transfer.placeInQueue} in their queue)` : "";
      throw new Error(`${transfer.username} kept the file queued for too long${position}.`);
    }
    if (inProgress && now - lastProgressAt > soulseekTimings.stallTimeoutMs) {
      throw new Error(`The download from ${transfer.username} stalled.`);
    }
    if (now - started > soulseekTimings.maxDownloadMs) {
      throw new Error(`The download from ${transfer.username} took too long.`);
    }
    await delay(soulseekTimings.pollIntervalMs);
  }
}

/** slskd keeps the remote file name; collisions get a suffix, so the size confirms which file is ours. */
async function findDownloadedFile(remoteFilename: string, size: number) {
  const wanted = remoteBaseName(remoteFilename);
  const wantedStem = path.parse(wanted).name.toLowerCase();
  const wantedExtension = path.extname(wanted).toLowerCase();
  let best: { file: string; mtimeMs: number; exact: boolean } | null = null;

  for await (const file of walk(soulseekPaths().downloads)) {
    const name = path.basename(file);
    if (path.extname(name).toLowerCase() !== wantedExtension) {
      continue;
    }
    const stats = await fs.stat(file).catch(() => null);
    if (!stats || stats.size !== size) {
      continue;
    }
    const exact = name === wanted || path.parse(name).name.toLowerCase().startsWith(wantedStem);
    if (!best || (exact && !best.exact) || (exact === best.exact && stats.mtimeMs > best.mtimeMs)) {
      best = { file, mtimeMs: stats.mtimeMs, exact };
    }
  }
  return best?.file ?? null;
}

async function removePartialFiles(remoteFilename: string) {
  const wanted = remoteBaseName(remoteFilename);
  for await (const file of walk(soulseekPaths().incomplete)) {
    if (path.basename(file) === wanted) {
      await fs.rm(file, { force: true }).catch(() => undefined);
      await removeEmptyParents(path.dirname(file), soulseekPaths().incomplete);
    }
  }
}

function remoteBaseName(remoteFilename: string) {
  return remoteFilename.split(/[\\/]/).filter(Boolean).at(-1) ?? remoteFilename;
}

async function* walk(directory: string): AsyncGenerator<string> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (entry.isFile()) {
      yield full;
    }
  }
}

async function moveFile(from: string, to: string) {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
      throw error;
    }
    await fs.copyFile(from, to);
    await fs.rm(from, { force: true });
  }
}

async function removeEmptyParents(directory: string, root: string) {
  let current = path.resolve(directory);
  const stop = path.resolve(root);
  while (current.startsWith(`${stop}${path.sep}`)) {
    try {
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

function requireClient() {
  const client = soulseekClient();
  if (!client) {
    throw new Error("Soulseek is off or still starting.");
  }
  return client;
}

/** slskd accepts one search or enqueue request at a time and answers 429 to the rest. */
async function withBusyRetry<T>(operation: () => Promise<T>) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof SlskdError) || error.status !== 429 || attempt >= 20) {
        throw error;
      }
      await delay(500 + attempt * 250);
    }
  }
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

