import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { parseFile } from "music-metadata";
import type { CatalogProviderCandidate, DownloadJob, DownloadTrack } from "../src/shared/types.js";

const execFileAsync = promisify(execFile);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-soulseek-"));
const library = path.join(root, "music");
const dataDir = path.join(root, "data");
process.env.NAVICLEAN_DATA_DIR = dataDir;
await fs.mkdir(library, { recursive: true });

const { parseSharedPath, soulseekCandidates, searchWords, soulseekCandidateId } = await import("../src/server/soulseek/candidates.js");
const { buildSlskdConfig, soulseekPaths, setSoulseekClientForTests, sweepSoulseekFolders, applySoulseekSettings, stopSoulseek, soulseekStatus, startupFailureReason } =
  await import("../src/server/soulseek/daemon.js");
const { SlskdClient } = await import("../src/server/soulseek/client.js");
const { soulseekSource, soulseekTimings } = await import("../src/server/soulseek/source.js");
const { flattenUploads, uploadTotals } = await import("../src/server/routes/soulseek.js");
const { replaceDownloadSourcesForTests } = await import("../src/server/engine/sources.js");
const { detectLossyCutoff, verifyStagedDownload } = await import("../src/server/engine/verify.js");
const jobs = await import("../src/server/engine/jobs.js");
const settingsModule = await import("../src/server/settings.js");
const { closeDbForTests } = await import("../src/server/db.js");

soulseekTimings.pollIntervalMs = 20;
soulseekTimings.searchTimeoutMs = 200;

const track: DownloadTrack = {
  key: "mb:rec-ss:rg-ss",
  catalog: "musicbrainz",
  title: "Karma Police",
  artists: ["Radiohead"],
  album: "OK Computer",
  albumArtist: "Radiohead",
  albumType: "Album",
  trackNumber: 6,
  discNumber: 1,
  trackTotal: 12,
  discTotal: 1,
  releaseDate: "1997-05-21",
  releaseYear: 1997,
  durationMs: 4_000,
  isrc: null,
  coverUrl: null,
  musicbrainz: {
    recordingId: "8f3471b5-7e6a-48da-86a9-c1c07a0f47ae",
    releaseId: "d2c0b4c5-3ba1-4dc8-a1b6-8f1b8b7d2a11",
    releaseGroupId: "0b4f3c48-3f7b-4a2f-9df1-3c1b6f1d7a55",
    releaseTrackId: "5b0c8f7e-2d1a-4c9b-9e3f-7a6d5c4b3a21"
  }
};

test.after(async () => {
  setSoulseekClientForTests(null);
  await stopSoulseek();
  closeDbForTests();
  await fs.rm(root, { recursive: true, force: true });
});

test("shared paths give artist, album, and title", () => {
  assert.deepEqual(
    pick(parseSharedPath("@@abcde\\Music\\Radiohead\\OK Computer (1997) [FLAC]\\06 - Karma Police.flac")),
    { artist: "Radiohead", album: "OK Computer", title: "Karma Police", extension: "flac" }
  );
  assert.deepEqual(
    pick(parseSharedPath("@@x\\share\\Radiohead - OK Computer (1997)\\CD1\\1-06 Karma Police.mp3")),
    { artist: "Radiohead", album: "OK Computer", title: "Karma Police", extension: "mp3" }
  );
  assert.deepEqual(
    pick(parseSharedPath("@@x\\stuff\\misc\\Radiohead - Karma Police.flac")),
    { artist: "Radiohead", album: "misc", title: "Karma Police", extension: "flac" }
  );
  assert.equal(searchWords("Don't Stop Me Now (feat. Someone) [2011 Remaster]"), "don t stop me now");
});

test("candidates keep FLAC and MP3 only, skip locked files, and prefer lossless from a free peer", () => {
  const responses = [
    peer("slowpeer", false, 40, [
      file("@@a\\Music\\Radiohead\\OK Computer\\06 - Karma Police.flac", 30_000_000, 4, { bitDepth: 16, sampleRate: 44100 })
    ]),
    peer("mp3peer", true, 0, [
      file("@@b\\Music\\Radiohead\\OK Computer\\06 - Karma Police.mp3", 160_000, 4, { bitRate: 320 }),
      file("@@b\\Music\\Radiohead\\OK Computer\\06 - Karma Police.m4a", 160_000, 4, {}),
      file("@@b\\Music\\Radiohead\\OK Computer\\cover.jpg", 1000, 0, {})
    ]),
    peer("fastpeer", true, 0, [
      file("@@c\\Music\\Radiohead\\OK Computer (1997)\\06. Karma Police.flac", 30_000_000, 4, { bitDepth: 16, sampleRate: 44100 }),
      { ...file("@@c\\Music\\Radiohead\\OK Computer\\06 - Karma Police (locked).flac", 30_000_000, 4, {}), isLocked: true }
    ])
  ];

  const candidates = soulseekCandidates(track, responses, 10);
  assert.deepEqual(candidates.map((candidate) => candidate.soulseek?.username), ["fastpeer", "slowpeer", "mp3peer"]);
  const best = candidates[0];
  assert.equal(best.providerId, "soulseek");
  assert.equal(best.audio?.lossless, true);
  assert.equal(best.audio?.bitDepth, 16);
  assert.ok(best.flags?.includes("lossless") && best.flags.includes("free-slot"));
  assert.ok(!best.flags?.includes("artist-channel"));
  assert.ok(best.score.overall >= 80, `scored ${best.score.overall}`);
  assert.equal(best.id, soulseekCandidateId("fastpeer", "@@c\\Music\\Radiohead\\OK Computer (1997)\\06. Karma Police.flac"));
  assert.equal(candidates[2].audio?.bitrateKbps, 320);
});

test("ranking tries a confident lossless match before a confident lossy one, but never a weak one", () => {
  const youtube = rankable("yt", "youtube", 96);
  const flac = rankable("flac", "soulseek", 88, true);
  const weakFlac = rankable("weak", "soulseek", 70, true);
  const ordered = jobs.rankCandidates([youtube, weakFlac, flac], ["youtube", "jiosaavn", "soulseek"], 80);
  assert.deepEqual(ordered.map((candidate) => candidate.id), ["flac", "yt", "weak"]);
});

test("Soulseek stays off until sharing is accepted, and its generated account is kept", async () => {
  const first = await settingsModule.loadSettings();
  const account = settingsModule.soulseekSettings(first);
  assert.equal(account.enabled, false);
  assert.match(account.username, /^naviclean-[0-9a-f]{10}$/);
  assert.ok(account.password.length >= 16 && account.apiKey.length >= 32);
  assert.equal(settingsModule.soulseekActive(first), false);

  const again = settingsModule.soulseekSettings(await settingsModule.loadSettings());
  assert.equal(again.username, account.username);
  assert.equal(again.password, account.password);

  await assert.rejects(() => settingsModule.updateSettings({ soulseek: { enabled: true } }), /Accept that/);
  const on = await settingsModule.updateSettings({ soulseek: { acceptSharing: true, enabled: true, uploadSlots: 99 } });
  assert.equal(settingsModule.soulseekActive(on), true);
  assert.equal(settingsModule.soulseekSettings(on).uploadSlots, 20);
  const view = settingsModule.toSettingsView(on);
  assert.equal(view.soulseek.enabled, true);
  assert.equal("password" in view.soulseek, false);
  assert.equal("apiKey" in view.soulseek, false);

  const off = await settingsModule.updateSettings({ soulseek: { enabled: false } });
  assert.equal(settingsModule.soulseekActive(off), false);
  assert.ok(settingsModule.soulseekSettings(off).sharingAcceptedAt);
});

test("slskd is configured private: loopback API with NaviClean's key, aliased share, no working folders", () => {
  const settings = settingsModule.normalizeSettings({
    naming: { libraryPath: library, recycleBinPath: path.join(library, ".naviclean-trash") } as never,
    soulseek: { enabled: true, sharingAcceptedAt: "2026-12-15T00:00:00.000Z", username: "naviclean-test", password: "secretpassword1", apiKey: "k".repeat(64), uploadSlots: 4, uploadSpeedLimitKiB: 0 }
  });
  const config = buildSlskdConfig(settings, { dataDir, apiPort: 5099, listenPort: 50300 });
  assert.equal(config.headless, true);
  assert.equal(config.web.ip_address, "127.0.0.1");
  assert.equal(config.web.https.disabled, true);
  assert.equal(config.web.authentication.api_keys.naviclean.key, "k".repeat(64));
  assert.notEqual(config.web.authentication.password, "slskd");
  assert.deepEqual(config.shares.directories, [`[Music]${path.resolve(library)}`]);
  const filters = config.shares.filters.map((pattern) => new RegExp(pattern, "i"));
  const shared = (name: string) => !filters.some((filter) => filter.test(name));
  assert.equal(shared(`${library}/Radiohead/OK Computer/06 - Karma Police.flac`), true);
  assert.equal(shared(`${library}/Radiohead/OK Computer/cover.jpg`), true);
  assert.equal(shared(`${library}/.naviclean-trash/old.mp3`), false);
  assert.equal(shared(`${library}/.naviclean/tmp/provider-downloads/x.opus`), false);
  assert.equal(shared(`${library}/notes/passwords.txt`), false);
  // slskd applies the same filters to every folder it walks, so ordinary folders must pass.
  for (const folder of ["Radiohead", "Radiohead/OK Computer", "Dr.Dre/2001", "Various Artists/Now Vol. 2", "Mr.Kitty/Time"]) {
    assert.equal(shared(`${library}/${folder}`), true, folder);
  }
  assert.equal(shared(`${library}/Radiohead/OK Computer/OK Computer.cue`), false);
  assert.equal(shared(`${library}/Radiohead/OK Computer/rip.LOG`), false);
  assert.equal(config.transfers.upload.slots, 4);
  assert.equal("speed_limit" in config.transfers.upload, false);
  assert.equal(config.directories.downloads, soulseekPaths(dataDir).downloads);
  assert.equal(config.soulseek.username, "naviclean-test");
});

test("uploads are flattened and counted for the Sharing page", () => {
  const uploads = flattenUploads([
    {
      username: "alice",
      directories: [{ directory: "Music\\Radiohead\\OK Computer", fileCount: 2, files: [
        transfer("1", "alice", "Completed, Succeeded", 100, 100, "2026-12-15T10:00:00Z"),
        transfer("2", "alice", "InProgress", 100, 40, "2026-12-15T09:00:00Z")
      ] }]
    },
    { username: "bob", directories: [{ directory: "Music\\X", fileCount: 2, files: [
      transfer("3", "bob", "Queued, Locally", 100, 0, "2026-12-15T11:00:00Z"),
      transfer("4", "bob", "Completed, Cancelled", 100, 10, "2026-12-15T08:00:00Z")
    ] }] }
  ]);
  assert.deepEqual(uploads.map((upload) => upload.id), ["2", "3", "1", "4"]);
  assert.deepEqual(uploadTotals(uploads), { active: 1, queued: 1, completed: 1, failed: 1, bytesSent: 150, peers: 2 });
});

test("a FLAC made from a low-bitrate MP3 is caught; a real one passes", async (t) => {
  if (!(await commandAvailable("ffmpeg"))) {
    t.skip("ffmpeg is required");
    return;
  }
  const directory = await fs.mkdtemp(path.join(root, "cutoff-"));
  const real = path.join(directory, "real.flac");
  const mp3 = path.join(directory, "lossy.mp3");
  const fake = path.join(directory, "fake.flac");
  await ffmpeg(["-f", "lavfi", "-i", "anoisesrc=color=pink:duration=6:amplitude=0.3", "-ac", "2", "-ar", "44100", real]);
  await ffmpeg(["-i", real, "-b:a", "128k", mp3]);
  await ffmpeg(["-i", mp3, fake]);

  assert.equal(await detectLossyCutoff(real), null);
  const cutoff = await detectLossyCutoff(fake);
  assert.ok(cutoff !== null && cutoff < 19_000, `cutoff ${cutoff}`);

  const settings = settingsModule.normalizeSettings({ naming: { libraryPath: library, recycleBinPath: path.join(root, "trash") } as never });
  const result = await verifyStagedDownload(settings, { ...track, durationMs: 6_000 }, fake, { codec: "flac", bitrateKbps: null, lossless: true });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? "" : result.reason, "fake-lossless");
});

test("a Soulseek download is searched, fetched, verified, tagged, filed as FLAC, and leaves nothing behind", async (t) => {
  if (!(await commandAvailable("ffmpeg"))) {
    t.skip("ffmpeg is required");
    return;
  }
  const source = path.join(root, "peer-file.flac");
  await ffmpeg(["-f", "lavfi", "-i", "anoisesrc=color=pink:duration=4:amplitude=0.3", "-ac", "2", "-ar", "44100", "-metadata", "title=Wrong Title", "-metadata", "comment=ripped by someone", source]);
  const size = (await fs.stat(source)).size;
  const remote = "@@peer\\Music\\Radiohead\\OK Computer (1997) [FLAC]\\06 - Karma Police.flac";
  const fakeSlskd = await startFakeSlskd({ remote, size, source });
  t.after(() => fakeSlskd.close());
  setSoulseekClientForTests(new SlskdClient(fakeSlskd.url, "test-key"));

  const settings = settingsModule.normalizeSettings({
    naming: { libraryPath: library, recycleBinPath: path.join(root, "trash") } as never,
    engine: { sourcePriority: ["soulseek", "youtube", "jiosaavn"] } as never,
    soulseek: { enabled: true, sharingAcceptedAt: "2026-12-15T00:00:00.000Z" } as never
  });
  jobs.initializeDownloadEngine(async () => settings);
  const restore = replaceDownloadSourcesForTests([soulseekSource]);
  t.after(restore);

  const job = await jobs.createDownloadJob({ title: "OK Computer", subtitle: "", origin: "manual", catalog: "musicbrainz", coverUrl: null, tracks: [track] });
  const finished = await waitForJob(job.id);
  const item = finished.items[0];
  assert.equal(item.status, "completed", JSON.stringify(item.attempts));
  assert.equal(item.relativePath, "Radiohead/Radiohead - OK Computer (1997)/Radiohead - OK Computer (1997) - 06 - Karma Police.flac");

  const filed = path.join(library, ...item.relativePath!.split("/"));
  const { common, format } = await parseFile(filed);
  assert.equal(format.lossless, true);
  assert.equal(common.title, "Karma Police");
  assert.equal(common.album, "OK Computer");
  assert.equal(common.musicbrainz_recordingid, track.musicbrainz!.recordingId);
  assert.equal(common.comment?.some((entry) => String(typeof entry === "string" ? entry : entry.text).includes("ripped by someone")) ?? false, false);

  assert.deepEqual(fakeSlskd.removed, ["transfer-1"]);
  assert.equal(fakeSlskd.searchesDeleted, 1);
  assert.deepEqual(await listFiles(soulseekPaths().downloads), []);
  assert.deepEqual(await listFiles(path.join(library, ".naviclean", "tmp")), []);
});

test("the sweep empties slskd's folders only while no download is running", async () => {
  const paths = soulseekPaths();
  await fs.mkdir(path.join(paths.downloads, "old"), { recursive: true });
  await fs.writeFile(path.join(paths.downloads, "old", "left.mp3"), "x");
  await fs.mkdir(paths.incomplete, { recursive: true });
  await fs.writeFile(path.join(paths.incomplete, "partial.flac"), "x");
  assert.equal(await sweepSoulseekFolders(), true);
  assert.deepEqual(await listFiles(paths.downloads), []);
  assert.deepEqual(await listFiles(paths.incomplete), []);
});

test("NaviClean starts the Soulseek client when turned on and stops it when turned off", async (t) => {
  setSoulseekClientForTests(null);
  const fakeBinary = path.join(root, "fake-slskd.mjs");
  await fs.writeFile(
    fakeBinary,
    `#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
const config = JSON.parse(fs.readFileSync("slskd.yml", "utf8"));
const key = config.web.authentication.api_keys.naviclean.key;
const server = http.createServer((req, res) => {
  if (req.headers["x-api-key"] !== key) { res.statusCode = 401; res.end(); return; }
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ server: { isLoggedIn: true }, shares: { files: 12, directories: 3, scanning: false } }));
});
server.listen(config.web.port, config.web.ip_address);
process.on("SIGTERM", () => { server.close(); process.exit(0); });
`,
    { mode: 0o755 }
  );
  process.env.NAVICLEAN_SLSKD_PATH = fakeBinary;
  process.env.NAVICLEAN_SOULSEEK_API_PORT = String(await freePort());
  t.after(() => {
    delete process.env.NAVICLEAN_SLSKD_PATH;
    delete process.env.NAVICLEAN_SOULSEEK_API_PORT;
  });

  const on = await settingsModule.updateSettings({
    naming: { libraryPath: library },
    soulseek: { acceptSharing: true, enabled: true }
  });
  await applySoulseekSettings(on);
  const status = await soulseekStatus(on);
  assert.equal(status.state, "connected", status.message);
  assert.equal(status.sharedFiles, 12);
  const config = JSON.parse(await fs.readFile(soulseekPaths().configPath, "utf8"));
  assert.equal(config.soulseek.username, settingsModule.soulseekSettings(on).username);

  const off = await settingsModule.updateSettings({ soulseek: { enabled: false } });
  await applySoulseekSettings(off);
  assert.equal((await soulseekStatus(off)).state, "off");
  await assert.rejects(fetch(`http://127.0.0.1:${process.env.NAVICLEAN_SOULSEEK_API_PORT}/api/v0/application`));
});

test("when the Soulseek client refuses to start, the reason it gave is shown", async (t) => {
  setSoulseekClientForTests(null);
  const failing = path.join(root, "failing-slskd.sh");
  // What slskd prints, before exiting with code 0, when a folder it needs is missing.
  await fs.writeFile(
    failing,
    "#!/bin/sh\necho 'Invalid configuration:'\necho '  Web:'\necho \"    The ContentPath field specifies a non-existent directory '/opt/slskd/wwwroot'.\"\nexit 0\n",
    { mode: 0o755 }
  );
  process.env.NAVICLEAN_SLSKD_PATH = failing;
  process.env.NAVICLEAN_SOULSEEK_API_PORT = String(await freePort());
  t.after(async () => {
    delete process.env.NAVICLEAN_SLSKD_PATH;
    delete process.env.NAVICLEAN_SOULSEEK_API_PORT;
    await applySoulseekSettings(await settingsModule.updateSettings({ soulseek: { enabled: false } }));
  });

  const on = await settingsModule.updateSettings({ naming: { libraryPath: library }, soulseek: { acceptSharing: true, enabled: true } });
  await applySoulseekSettings(on);
  const status = await soulseekStatus(on);
  assert.equal(status.state, "error");
  assert.match(status.message, /exit code 0\): invalid configuration\. The ContentPath field specifies a non-existent directory/);

  assert.equal(startupFailureReason(["[12:00:00 INF] Starting", "[12:00:01 ERR] Could not bind port"]), "Could not bind port");
  assert.equal(startupFailureReason([]), null);
});

function pick(value: ReturnType<typeof parseSharedPath>) {
  return { artist: value.artist, album: value.album, title: value.title, extension: value.extension };
}

function peer(username: string, free: boolean, queueLength: number, files: ReturnType<typeof file>[]) {
  return { username, fileCount: files.length, files, hasFreeUploadSlot: free, queueLength, uploadSpeed: free ? 2_000_000 : 50_000 };
}

function file(filename: string, size: number, seconds: number, extra: { bitRate?: number; bitDepth?: number; sampleRate?: number }) {
  const extension = filename.split(".").at(-1) ?? "";
  return { filename, size, length: seconds, extension, isLocked: false, ...extra };
}

function rankable(id: string, providerId: CatalogProviderCandidate["providerId"], score: number, lossless = false): CatalogProviderCandidate {
  return {
    id,
    providerId,
    title: id,
    artists: [],
    url: "",
    verified: false,
    score: { overall: score, titleScore: score, artistScore: score },
    ...(lossless ? { audio: { format: "flac", lossless: true } } : {})
  };
}

function transfer(id: string, username: string, state: string, size: number, bytesTransferred: number, requestedAt: string) {
  return {
    id,
    username,
    direction: "Upload",
    filename: `Music\\Radiohead\\OK Computer\\${id}.flac`,
    size,
    state,
    bytesTransferred,
    averageSpeed: 1000,
    percentComplete: (bytesTransferred / size) * 100,
    requestedAt
  };
}

/** Stands in for slskd's API: one search with one peer, and a download that takes two polls. */
async function startFakeSlskd({ remote, size, source }: { remote: string; size: number; source: string }) {
  const state = { removed: [] as string[], searchesDeleted: 0, polls: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = await new Promise<string>((resolve) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => resolve(data));
    });
    const send = (status: number, value?: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(value === undefined ? "" : JSON.stringify(value));
    };
    const route = `${req.method} ${url.pathname}`;

    if (route === "POST /api/v0/searches") {
      const request = JSON.parse(body) as { id: string; searchText: string };
      assert.equal(request.searchText, "radiohead karma police");
      return send(200, { id: request.id, isComplete: false, state: "InProgress", responseCount: 0, fileCount: 0 });
    }
    if (req.method === "GET" && /^\/api\/v0\/searches\/[^/]+$/.test(url.pathname)) {
      return send(200, { id: "s", isComplete: true, state: "Completed, TimedOut", responseCount: 1, fileCount: 1 });
    }
    if (req.method === "GET" && url.pathname.endsWith("/responses")) {
      return send(200, [peer("peer", true, 0, [file(remote, size, 4, { bitDepth: 16, sampleRate: 44100 })])]);
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/api/v0/searches/")) {
      state.searchesDeleted += 1;
      return send(204);
    }
    if (route === "POST /api/v0/transfers/downloads/peer") {
      const [requested] = JSON.parse(body) as Array<{ filename: string; size: number }>;
      assert.equal(requested.filename, remote);
      assert.equal(requested.size, size);
      return send(201, { enqueued: [transferRecord("Queued, Remotely", 0)], failed: [] });
    }
    if (route === "GET /api/v0/transfers/downloads/peer/transfer-1") {
      state.polls += 1;
      if (state.polls < 2) {
        return send(200, transferRecord("InProgress", size / 2));
      }
      // slskd moves the finished file into downloads/<source folder>/.
      const folder = path.join(soulseekPaths().downloads, "OK Computer (1997) [FLAC]");
      await fs.mkdir(folder, { recursive: true });
      await fs.copyFile(source, path.join(folder, "06 - Karma Police.flac"));
      return send(200, transferRecord("Completed, Succeeded", size));
    }
    if (req.method === "DELETE" && url.pathname === "/api/v0/transfers/downloads/peer/transfer-1") {
      assert.equal(url.searchParams.get("remove"), "true");
      state.removed.push("transfer-1");
      return send(204);
    }
    return send(404, { error: route });
  });

  function transferRecord(stateText: string, bytes: number) {
    return { id: "transfer-1", username: "peer", direction: "Download", filename: remote, size, state: stateText, bytesTransferred: bytes, averageSpeed: 1000, percentComplete: (bytes / size) * 100 };
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    get removed() {
      return state.removed;
    },
    get searchesDeleted() {
      return state.searchesDeleted;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

async function waitForJob(jobId: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = jobs.getDownloadJob(jobId);
    if (job && ["completed", "partial", "failed", "cancelled", "review"].includes(job.status)) {
      return structuredClone(job) as DownloadJob;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Job ${jobId} did not finish: ${JSON.stringify(jobs.getDownloadJob(jobId)?.items.map((item) => [item.status, item.error]))}`);
}

async function listFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(current: string) {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else found.push(path.relative(directory, full));
    }
  }
  await walk(directory);
  return found;
}

async function ffmpeg(args: string[]) {
  await execFileAsync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", ...args]);
}

async function freePort() {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function commandAvailable(command: string) {
  try {
    await execFileAsync(command, ["-version"]);
    return true;
  } catch {
    return false;
  }
}
