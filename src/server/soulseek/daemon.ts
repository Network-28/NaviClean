import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { SoulseekStatus } from "../../shared/types.js";
import { getDataDir, soulseekActive, soulseekListenPort, soulseekSettings, type PrivateSettings } from "../settings.js";
import { SlskdClient } from "./client.js";

/**
 * Runs the bundled Soulseek client (slskd) as a child process of NaviClean. It exists only to
 * serve NaviClean: its web UI is off, its API listens on 127.0.0.1 with a key NaviClean made,
 * its configuration is rewritten from NaviClean's settings on every start, and it stops with
 * NaviClean. Downloads land in a private folder that NaviClean empties; finished tracks are
 * moved into the library by the download engine like every other source.
 */

const defaultBinaryPath = "/opt/slskd/slskd";
const readyTimeoutMs = 90_000;
const stopTimeoutMs = 10_000;
const restartDelaysMs = [5_000, 30_000, 120_000, 600_000];
const sweepIntervalMs = 30 * 60 * 1000;
const logLines = 200;
/**
 * Keeps non-music files (notes, playlists, NFOs, archives, video) private. slskd tests share filters
 * against directory paths as well as files, so this must list the extensions to hide: an
 * "everything but audio" pattern matches every folder and hides the whole library.
 */
const privateFileFilter =
  "\\.(?:txt|nfo|log|cue|m3u8?|pls|sfv|md5|ffp|accurip|db|ini|json|xml|csv|pdf|docx?|html?|url|nzb|torrent|zip|rar|7z|tar|gz|sh|exe|bak|tmp|part|lrc|mp4|mkv|avi|mov)$";

type Daemon = {
  process: ChildProcess;
  client: SlskdClient;
  configHash: string;
  exited: Promise<void>;
  stopping: boolean;
};

let daemon: Daemon | null = null;
let lastError: string | null = null;
let restartTimer: NodeJS.Timeout | null = null;
let restartAttempt = 0;
let sweepTimer: NodeJS.Timeout | null = null;
let applying: Promise<void> = Promise.resolve();
let currentSettings: PrivateSettings | null = null;
let activeFetches = 0;
const recentLog: string[] = [];

export function soulseekBinaryPath() {
  return process.env.NAVICLEAN_SLSKD_PATH || defaultBinaryPath;
}

export async function soulseekInstalled() {
  try {
    await fs.access(soulseekBinaryPath(), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function soulseekApiPort() {
  const port = Number.parseInt(process.env.NAVICLEAN_SOULSEEK_API_PORT || "", 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 5030;
}

export function soulseekPaths(dataDir = getDataDir()) {
  const appDir = path.join(dataDir, "soulseek");
  return {
    appDir,
    configPath: path.join(appDir, "slskd.yml"),
    downloads: path.join(appDir, "downloads"),
    incomplete: path.join(appDir, "incomplete")
  };
}

/** slskd's YAML configuration. JSON is valid YAML, so it is written with JSON.stringify. */
export function buildSlskdConfig(settings: PrivateSettings, options: { dataDir?: string; apiPort?: number; listenPort?: number } = {}) {
  const soulseek = soulseekSettings(settings);
  const paths = soulseekPaths(options.dataDir);
  const libraryPath = path.resolve(settings.naming.libraryPath);
  // The web UI is off and the API is bound to loopback; these only replace slskd's well-known defaults.
  const webSecret = createHash("sha256").update(`naviclean-web:${soulseek.apiKey}`).digest("hex");

  return {
    headless: true,
    remote_configuration: false,
    remote_file_management: false,
    instance_name: "naviclean",
    flags: { no_logo: true, no_version_check: true },
    directories: { downloads: paths.downloads, incomplete: paths.incomplete },
    shares: {
      // "[Music]" is what peers see instead of the real path.
      directories: [`[Music]${libraryPath}`],
      // NaviClean's own working files, staging folders, and recycle bin are never shared.
      filters: ["\\.naviclean", privateFileFilter],
      cache: { retention: 360 }
    },
    transfers: {
      upload: {
        slots: soulseek.uploadSlots,
        ...(soulseek.uploadSpeedLimitKiB > 0 ? { speed_limit: soulseek.uploadSpeedLimitKiB } : {})
      },
      download: { slots: 10, retry: { attempts: 2 } }
    },
    retention: {
      search: 60,
      transfers: {
        upload: { succeeded: 10080, errored: 10080, cancelled: 1440, failed: 10080 },
        download: { succeeded: 10, errored: 10, cancelled: 10, failed: 10 }
      },
      files: { complete: 180, incomplete: 360 }
    },
    web: {
      port: options.apiPort ?? soulseekApiPort(),
      ip_address: "127.0.0.1",
      logging: false,
      https: { disabled: true },
      authentication: {
        disabled: false,
        username: `nc-${webSecret.slice(0, 12)}`,
        password: webSecret.slice(12, 44),
        api_keys: {
          naviclean: { key: soulseek.apiKey, role: "administrator", cidr: "127.0.0.1/32,::1/128" }
        }
      }
    },
    soulseek: {
      username: soulseek.username,
      password: soulseek.password,
      description: "Sharing through NaviClean.",
      listen_port: options.listenPort ?? soulseekListenPort()
    },
    logger: { disk: false, no_color: true }
  };
}

/** Starts, restarts, or stops slskd so it matches the settings. Safe to call after every settings save. */
export function applySoulseekSettings(settings: PrivateSettings) {
  currentSettings = settings;
  applying = applying.then(() => reconcile(settings)).catch((error) => {
    lastError = (error as Error).message;
    console.error("Soulseek:", lastError);
  });
  return applying;
}

export async function stopSoulseek() {
  currentSettings = null;
  clearRestartTimer();
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  // Stop first: a start still waiting for the API gives up as soon as its process is gone.
  await stopProcess();
  await applying.catch(() => undefined);
  await stopProcess();
}

let clientOverride: SlskdClient | null = null;

/** The API client, or null while slskd isn't running. */
export function soulseekClient() {
  if (clientOverride) {
    return clientOverride;
  }
  return daemon && !daemon.stopping ? daemon.client : null;
}

/** Test seam: talks to a stand-in slskd API instead of a started process. */
export function setSoulseekClientForTests(client: SlskdClient | null) {
  clientOverride = client;
}

export async function soulseekStatus(settings: PrivateSettings): Promise<SoulseekStatus> {
  const soulseek = soulseekSettings(settings);
  const installed = await soulseekInstalled();
  const base: SoulseekStatus = {
    installed,
    enabled: soulseekActive(settings),
    state: "off",
    message: "",
    username: soulseek.username,
    listenPort: soulseekListenPort(),
    sharedFiles: null,
    sharedDirectories: null,
    scanningShares: false
  };

  if (!installed) {
    return { ...base, state: "unavailable", message: "The Soulseek client is not part of this install. It ships in the NaviClean Docker image." };
  }
  if (!base.enabled) {
    return { ...base, message: "Off. Nothing is searched on or shared with Soulseek." };
  }
  const client = soulseekClient();
  if (!client) {
    return lastError
      ? { ...base, state: "error", message: lastError }
      : { ...base, state: "starting", message: "Starting the Soulseek client." };
  }

  try {
    const state = await client.application();
    const shares = {
      sharedFiles: state.shares?.files ?? null,
      sharedDirectories: state.shares?.directories ?? null,
      scanningShares: Boolean(state.shares?.scanning)
    };
    if (state.server?.isLoggedIn) {
      return { ...base, ...shares, state: "connected", message: `Connected to Soulseek as ${soulseek.username}.` };
    }
    const loginProblem = recentLoginProblem();
    return {
      ...base,
      ...shares,
      state: loginProblem ? "error" : "connecting",
      message: loginProblem ?? "Connecting to the Soulseek network."
    };
  } catch {
    return { ...base, state: "starting", message: "Starting the Soulseek client." };
  }
}

/** Marks a download in progress, so the periodic sweep leaves slskd's folders alone meanwhile. */
export function beginSoulseekFetch() {
  activeFetches += 1;
  let ended = false;
  return () => {
    if (!ended) {
      ended = true;
      activeFetches -= 1;
    }
  };
}

/**
 * Empties slskd's download folders. Every finished track is moved out by the download engine,
 * so anything left here is a failed or abandoned transfer. Skipped while a download runs.
 */
export async function sweepSoulseekFolders(dataDir = getDataDir()) {
  if (activeFetches > 0) {
    return false;
  }
  const paths = soulseekPaths(dataDir);
  for (const directory of [paths.downloads, paths.incomplete]) {
    await emptyDirectory(directory);
  }
  return true;
}

export function soulseekLog() {
  return [...recentLog];
}

async function reconcile(settings: PrivateSettings) {
  if (currentSettings !== settings) {
    // A newer call (or a stop) superseded this one.
    return;
  }
  if (!soulseekActive(settings) || !(await soulseekInstalled())) {
    clearRestartTimer();
    await stopProcess();
    lastError = null;
    return;
  }

  const config = buildSlskdConfig(settings);
  const configHash = createHash("sha256").update(JSON.stringify(config)).digest("hex");
  if (daemon && !daemon.stopping && daemon.configHash === configHash) {
    return;
  }

  await stopProcess();
  await startProcess(settings, config, configHash);
}

async function startProcess(settings: PrivateSettings, config: ReturnType<typeof buildSlskdConfig>, configHash: string) {
  const paths = soulseekPaths();
  await fs.mkdir(paths.appDir, { recursive: true });
  await fs.mkdir(paths.downloads, { recursive: true });
  await fs.mkdir(paths.incomplete, { recursive: true });
  // Nothing in these folders survives a restart: interrupted downloads are searched for again.
  await sweepSoulseekFolders();
  await fs.writeFile(paths.configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  lastError = null;
  recentLog.length = 0;
  const child = spawn(soulseekBinaryPath(), [], {
    cwd: paths.appDir,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: paths.appDir,
      TZ: process.env.TZ ?? "",
      APP_DIR: paths.appDir,
      SLSKD_APP_DIR: paths.appDir,
      DOTNET_BUNDLE_EXTRACT_BASE_DIR: path.join(paths.appDir, ".net"),
      DOTNET_EnableDiagnostics: "0",
      DOTNET_gcServer: "0",
      DOTNET_gcConcurrent: "1",
      DOTNET_GCConserveMemory: "9",
      DOTNET_GCHeapHardLimit: "0x40000000",
      DOTNET_CLI_TELEMETRY_OPTOUT: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const client = new SlskdClient(`http://127.0.0.1:${config.web.port}`, soulseekSettings(settings).apiKey);
  const current: Daemon = {
    process: child,
    client,
    configHash,
    stopping: false,
    exited: new Promise((resolve) => child.once("exit", () => resolve()))
  };
  daemon = current;

  child.stdout?.on("data", (chunk: Buffer) => remember(chunk));
  child.stderr?.on("data", (chunk: Buffer) => remember(chunk));
  child.once("error", (error) => {
    lastError = `The Soulseek client could not start: ${error.message}`;
  });
  child.once("exit", (code, signal) => {
    if (daemon === current) {
      daemon = null;
    }
    if (current.stopping) {
      return;
    }
    const reason = startupFailureReason();
    lastError =
      lastError ??
      `The Soulseek client stopped unexpectedly (${signal ?? `exit code ${code}`})${reason ? `: ${reason}` : "."}`;
    console.error(`Soulseek: ${lastError}`);
    scheduleRestart();
  });

  if (!sweepTimer) {
    sweepTimer = setInterval(() => void sweepSoulseekFolders().catch(() => undefined), sweepIntervalMs);
    sweepTimer.unref();
  }

  await waitForApi(current);
  restartAttempt = 0;
}

async function waitForApi(current: Daemon) {
  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline && daemon === current) {
    try {
      await current.client.application();
      return;
    } catch {
      await delay(1_000);
    }
  }
}

async function stopProcess() {
  const current = daemon;
  if (!current) {
    return;
  }
  current.stopping = true;
  daemon = null;
  current.process.kill("SIGTERM");
  const stopped = await Promise.race([current.exited.then(() => true), delay(stopTimeoutMs).then(() => false)]);
  if (!stopped) {
    current.process.kill("SIGKILL");
    await current.exited;
  }
}

function scheduleRestart() {
  clearRestartTimer();
  const settings = currentSettings;
  if (!settings) {
    return;
  }
  const wait = restartDelaysMs[Math.min(restartAttempt, restartDelaysMs.length - 1)];
  restartAttempt += 1;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (currentSettings) {
      void applySoulseekSettings(currentSettings);
    }
  }, wait);
  restartTimer.unref();
}

function clearRestartTimer() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
}

function remember(chunk: Buffer) {
  for (const line of chunk.toString("utf8").split(/\r?\n/)) {
    if (line.trim()) {
      recentLog.push(line.trimEnd());
      // Warnings, errors, and anything outside slskd's normal log format (such as its
      // "Invalid configuration" report) go to the container log, so failures can be traced.
      if (!/^\[[^\]]*\b(?:INF|DBG|VRB)\]/.test(line.trim())) {
        console.log(`[soulseek] ${line.trimEnd()}`);
      }
    }
  }
  if (recentLog.length > logLines) {
    recentLog.splice(0, recentLog.length - logLines);
  }
}

function recentLoginProblem() {
  for (let index = recentLog.length - 1; index >= 0; index -= 1) {
    const line = recentLog[index];
    if (/logged in|login succeeded|connected to the soulseek server/i.test(line) && !/fail/i.test(line)) {
      return null;
    }
    if (/INVALIDPASS|invalid password/i.test(line)) {
      return "Soulseek refused the account NaviClean created (the name may be taken). Use New account in Settings.";
    }
    if (/INVALIDUSERNAME/i.test(line)) {
      return "Soulseek refused the account name. Use New account in Settings.";
    }
    if (/Failed to (re)?connect/i.test(line)) {
      return `Can't reach the Soulseek server yet; retrying. ${line.replace(/^\[[^\]]*\]\s*/, "")}`;
    }
  }
  return null;
}

/**
 * The client's own explanation when it exits: an "Invalid configuration" block, an unhandled
 * exception, or failing that its last line of output.
 */
export function startupFailureReason(lines = recentLog) {
  const invalid = lines.findIndex((line) => /^Invalid configuration/i.test(line.trim()));
  if (invalid >= 0) {
    const details = lines.slice(invalid + 1, invalid + 6).map((line) => line.trim()).filter((line) => line && !/:$/.test(line));
    return `invalid configuration. ${details.join(" ")}`.trim();
  }
  const exception = lines.find((line) => /Unhandled exception|Exception:/i.test(line));
  if (exception) {
    return exception.trim();
  }
  const last = lines.at(-1)?.replace(/^\[[^\]]*\]\s*/, "").trim();
  return last || null;
}

async function emptyDirectory(directory: string) {
  let entries: string[];
  try {
    entries = await fs.readdir(directory);
  } catch {
    return;
  }
  await Promise.all(entries.map((entry) => fs.rm(path.join(directory, entry), { recursive: true, force: true }).catch(() => undefined)));
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}
