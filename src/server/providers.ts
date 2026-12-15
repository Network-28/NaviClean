import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CatalogProviderId, TrackFile } from "../shared/types.js";
import { qualityScore } from "./audio-metadata.js";
import { execute } from "./db.js";
import { buildDuplicateKey } from "./matching.js";
import type { PrivateSettings } from "./settings.js";
import { sha1 } from "./utils.js";

/**
 * Media plumbing shared by every download source: yt-dlp invocation, the global YouTube
 * pacing queue, staging directories and Opus/MP3 normalization. Tag and artwork writing is in
 * provider-tagging.ts, and source URL validation in provider-urls.ts.
 */

/** Spotify-shaped track description, kept for TrackKeep-compatible tagging. */
export type CatalogProviderTrack = {
  album: string;
  albumId: string;
  albumArtist: string;
  albumImageUrl: string | null;
  albumReleaseDate: string;
  albumReleaseYear: number | null;
  albumTracksTotal: number;
  albumType: string;
  artists: string[];
  discNumber: number;
  durationMs: number;
  id: string;
  isrc: string | null;
  name: string;
  spotifyUrl: string;
  trackNumber: number;
};

export type YtDlpSearchEntry = {
  channel?: string;
  duration?: number;
  id?: string;
  title?: string;
  uploader?: string;
  url?: string;
  view_count?: number;
  webpage_url?: string;
};

type YtDlpSearchResult = {
  entries?: YtDlpSearchEntry[];
};

type ExecFileError = Error & {
  code?: number | string;
  stderr?: Buffer | string;
  stdout?: Buffer | string;
};

/** Opus and MP3 are what NaviClean encodes to; FLAC is kept as-is when a source already has it. */
export type ProviderDownloadFormat = "opus" | "mp3" | "flac";

export type ProviderDownloadQuality = 160 | 192 | 256 | 320;

type ProviderDownloadProfile = {
  bitrate: number;
  codec: string;
  container: string;
  extension: ".opus" | ".mp3" | ".flac";
  format: ProviderDownloadFormat;
  lossless: boolean;
  /** The encoding cap in kbps; null for lossless files, which are never re-encoded. */
  quality: ProviderDownloadQuality | null;
  qualityScore: number;
};

export type StagedAudioEncoding = {
  bitRate: number | null;
  codecName: string;
  durationSeconds: number | null;
};

export const execFileAsync = promisify(execFile);

const defaultProviderSearchTimeoutMs = 20_000;

const defaultProviderDownloadTimeoutMs = 600_000;

const youtubeDownloadSpacingMs = 10_000;

const youtubeDownloadBatchSize = 5;

const youtubeDownloadBatchCooldownMs = 120_000;

const stagingRootSegments = [".naviclean", "tmp", "provider-downloads"];

const defaultYtDlpJsRuntime = "node";

let youtubeDownloadQueue: Promise<void> = Promise.resolve();

let youtubeDownloadsSinceCooldown = 0;

let lastYoutubeDownloadFinishedAt = 0;

export function providerDownloadProfile(
  settings: PrivateSettings,
  format: ProviderDownloadFormat = "opus"
): ProviderDownloadProfile {
  if (format === "flac") {
    // Typical CD-quality FLAC; the next scan replaces these estimates with the file's real values.
    return {
      bitrate: 900_000,
      codec: "FLAC",
      container: "FLAC",
      extension: ".flac",
      format,
      lossless: true,
      quality: null,
      qualityScore: qualityScore(".flac", 900_000, 16, true)
    };
  }
  const quality = format === "opus"
    ? settings.catalog.providers.opusQuality
    : settings.catalog.providers.mp3FallbackQuality;
  return {
    bitrate: quality * 1000,
    codec: format === "opus" ? "Opus" : "MP3",
    container: format === "opus" ? "Ogg Opus" : "MPEG",
    extension: format === "opus" ? ".opus" : ".mp3",
    format,
    lossless: false,
    quality,
    qualityScore: format === "opus" ? 900 + quality / 10 : 700 + quality / 10
  };
}

export async function runYtDlpSearch(searchUrl: string) {
  const timeoutMs = Number(process.env.NAVICLEAN_PROVIDER_SEARCH_TIMEOUT_MS);
  let stdout: Buffer | string;

  try {
    ({ stdout } = await execFileAsync(
      "yt-dlp",
      [
        "--dump-single-json",
        "--flat-playlist",
        "--skip-download",
        "--no-warnings",
        "--quiet",
        ...ytDlpJsRuntimeArgs(),
        "--socket-timeout",
        "8",
        searchUrl
      ],
      {
        maxBuffer: 1024 * 1024 * 4,
        timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultProviderSearchTimeoutMs
      }
    ));
  } catch (error) {
    throw new Error(formatYtDlpError(error, "YouTube search failed."), { cause: error });
  }

  return JSON.parse(stdout.toString()) as YtDlpSearchResult;
}

export async function runYtDlp({
  downloadUrl,
  format,
  outputTemplate,
  quality
}: {
  downloadUrl: string;
  format: ProviderDownloadFormat;
  outputTemplate: string;
  quality: ProviderDownloadQuality;
}) {
  const timeoutMs = Number(process.env.NAVICLEAN_PROVIDER_DOWNLOAD_TIMEOUT_MS);
  let stdout: Buffer | string;

  try {
    ({ stdout } = await execFileAsync(
      "yt-dlp",
      providerYtDlpArgs({ downloadUrl, format, outputTemplate, quality }),
      {
        maxBuffer: 1024 * 1024 * 2,
        timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultProviderDownloadTimeoutMs
      }
    ));
  } catch (error) {
    throw new Error(formatYtDlpError(error, "Provider download failed.", downloadUrl), { cause: error });
  }

  return stdout.toString();
}

export function providerYtDlpArgs({
  downloadUrl,
  format,
  outputTemplate,
  quality
}: {
  downloadUrl: string;
  format: ProviderDownloadFormat;
  outputTemplate: string;
  quality: ProviderDownloadQuality;
}) {
  return [
    "--no-playlist", "--no-overwrites", "--restrict-filenames", "--extract-audio",
    "--audio-format", format, "--audio-quality", `${quality}K`,
    "--format", `bestaudio[abr<=${quality}]/bestaudio/best`,
    ...ytDlpJsRuntimeArgs(),
    "--sleep-requests", "2", "--sleep-interval", "5", "--max-sleep-interval", "10",
    // Report the selected source stream so quality floors judge the original, not our re-encode.
    "--print", `video:${sourceInfoPrefix}%(acodec)s|%(abr)s`,
    "--print", "after_move:filepath", "--output", outputTemplate, downloadUrl
  ];
}

const sourceInfoPrefix = "NCSOURCE|";

/** Codec and bitrate of the stream yt-dlp selected, parsed from its --print output. */
export function parseYtDlpSourceInfo(stdout: string) {
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith(sourceInfoPrefix));
  if (!line) {
    return { codec: null, bitrateKbps: null };
  }
  const [, codec, abr] = line.split("|");
  const bitrate = Number(abr);
  return {
    codec: codec && codec !== "NA" && codec !== "none" ? codec : null,
    bitrateKbps: Number.isFinite(bitrate) && bitrate > 0 ? Math.round(bitrate) : null
  };
}

export async function normalizeStagedAudioFile({
  format,
  quality,
  stagedPath
}: {
  format: ProviderDownloadFormat;
  quality: ProviderDownloadQuality;
  stagedPath: string;
}) {
  if (!(await shouldNormalizeStagedAudioFile({ format, quality, stagedPath }))) {
    return stagedPath;
  }

  const parsed = path.parse(stagedPath);
  const targetPath = path.join(parsed.dir, `${parsed.name}.naviclean-normalized.${format}`);
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-i", stagedPath, "-map", "0:a:0", "-vn", "-map_metadata", "-1",
        "-codec:a", format === "opus" ? "libopus" : "libmp3lame",
        "-b:a", `${quality}k`,
        ...(format === "mp3" ? ["-id3v2_version", "3"] : []),
        targetPath
      ],
      { maxBuffer: 1024 * 1024 * 2, timeout: 60_000 }
    );
  } catch (error) {
    throw new Error(`Provider audio normalization failed: ${formatFfmpegError(error)}`, { cause: error });
  }

  await fs.rm(stagedPath, { force: true }).catch(() => undefined);
  return targetPath;
}

export async function shouldNormalizeStagedAudioFile({
  format,
  quality,
  stagedPath
}: {
  format: ProviderDownloadFormat;
  quality: ProviderDownloadQuality;
  stagedPath: string;
}) {
  if (path.extname(stagedPath).toLowerCase() !== `.${format}`) {
    return true;
  }

  const encoding = await probeStagedAudioEncoding(stagedPath).catch(() => null);
  if (!encoding || encoding.codecName !== format) {
    return true;
  }
  return encoding.bitRate ? encoding.bitRate > quality * 1000 * 1.25 : false;
}

export async function probeStagedAudioEncoding(filePath: string): Promise<StagedAudioEncoding> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { maxBuffer: 1024 * 1024, timeout: 30_000 }
  );
  const probe = JSON.parse(stdout.toString()) as {
    format?: { bit_rate?: string; duration?: string };
    streams?: Array<{ bit_rate?: string; codec_name?: string; codec_type?: string; duration?: string }>;
  };
  const audio = probe.streams?.find((stream) => stream.codec_type === "audio");
  const bitrate = Number(audio?.bit_rate ?? probe.format?.bit_rate);
  const duration = Number(audio?.duration ?? probe.format?.duration);
  return {
    bitRate: Number.isFinite(bitrate) && bitrate > 0 ? bitrate : null,
    codecName: audio?.codec_name?.toLowerCase() ?? "",
    durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null
  };
}

export async function withProviderFormatFallback<T>(
  settings: PrivateSettings,
  attempt: (format: ProviderDownloadFormat) => Promise<T>
) {
  try {
    return await attempt("opus");
  } catch (opusError) {
    if (!settings.catalog.providers.mp3FallbackEnabled || !isProviderFormatFailure(opusError)) {
      throw opusError;
    }
    try {
      return await attempt("mp3");
    } catch (mp3Error) {
      throw new Error(`Provider download failed as Opus and MP3 fallback. Opus: ${errorMessage(opusError)} MP3: ${errorMessage(mp3Error)}`, { cause: mp3Error });
    }
  }
}

function isProviderFormatFailure(error: unknown) {
  const message = errorMessage(error).toLowerCase();
  return [
    "audio conversion failed", "could not write header", "encoder", "ffmpeg",
    "invalid audio format", "libopus", "postprocessing", "requested audio format",
    "unsupported codec", "provider audio normalization failed"
  ].some((needle) => message.includes(needle));
}

export function providerTrackToTrackFile(settings: PrivateSettings, track: CatalogProviderTrack): TrackFile {
  const root = path.resolve(settings.naming.libraryPath);
  const duration = Math.round(track.durationMs / 1000);
  const profile = providerDownloadProfile(settings);

  return {
    absolutePath: path.join(root, ".naviclean", "planned", `${track.id}${profile.extension}`),
    album: track.album,
    albumArtist: track.albumArtist,
    albumType: track.albumType,
    bitrate: profile.bitrate,
    bitsPerSample: null,
    codec: profile.codec,
    container: profile.container,
    discNumber: track.discNumber,
    discTotal: null,
    duplicateKey: buildDuplicateKey({
      album: track.album,
      albumType: track.albumType,
      artist: track.albumArtist,
      discNumber: track.discNumber,
      duration,
      title: track.name,
      trackNumber: track.trackNumber,
      year: track.albumReleaseYear
    }),
    duration,
    extension: profile.extension,
    id: sha1(`spotify:${track.id}`),
    isrc: track.isrc,
    issues: [],
    lossless: false,
    mtimeMs: 0,
    qualityScore: profile.qualityScore,
    relativePath: `.naviclean/planned/${track.id}${profile.extension}`,
    sampleRate: null,
    size: 0,
    targetPath: "",
    targetRelativePath: "",
    title: track.name,
    trackNumber: track.trackNumber,
    trackTotal: track.albumTracksTotal,
    year: track.albumReleaseYear,
    artist: track.artists.join(", ") || track.albumArtist,
    targetSource: "spotify",
    metadataConfidence: "spotify",
    identification: {
      status: "user-confirmed",
      source: "spotify",
      message: "Spotify metadata was selected for this provider download.",
      spotifyTrackId: track.id,
      spotifyAlbumId: track.albumId
    }
  };
}

export async function createDownloadStagingDirectory(libraryPath: string) {
  const stagingRoot = path.join(libraryPath, ...stagingRootSegments);
  const stagingDirectory = path.join(stagingRoot, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  await fs.mkdir(stagingDirectory, {
    recursive: true
  });

  return stagingDirectory;
}

export async function nextAvailableFilePath(filePath: string) {
  const parsedPath = path.parse(filePath);

  for (let count = 0; count < 1000; count += 1) {
    const candidatePath =
      count === 0 ? filePath : path.join(parsedPath.dir, `${parsedPath.name} (${count + 1})${parsedPath.ext}`);

    if (!(await canAccess(candidatePath, constants.F_OK))) {
      return candidatePath;
    }
  }

  throw new Error("Could not find an available destination filename.");
}

export async function matchingOutputPaths(directory: string, fileBase: string) {
  const extensions = ["mp3", "m4a", "opus", "webm", "flac"];
  const paths = new Set<string>();

  await Promise.all(
    extensions.map(async (extension) => {
      const filePath = path.join(directory, `${fileBase}.${extension}`);

      if (await canAccess(filePath, constants.F_OK)) {
        paths.add(filePath);
      }
    })
  );

  return paths;
}

export async function findDownloadedPath({
  beforePaths,
  format,
  outputTemplate,
  stdout,
  targetDirectory
}: {
  beforePaths: Set<string>;
  format: ProviderDownloadFormat;
  outputTemplate: string;
  stdout: string;
  targetDirectory: string;
}) {
  const printedPaths = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => path.resolve(line));

  for (const printedPath of printedPaths.reverse()) {
    if (isPathInside(printedPath, targetDirectory)) {
      return printedPath;
    }
  }

  const expectedOutputPath = path.resolve(outputTemplate.replace("%(ext)s", format));

  if (!beforePaths.has(expectedOutputPath) && (await canAccess(expectedOutputPath, constants.F_OK))) {
    return expectedOutputPath;
  }

  throw new Error("The provider download finished but no output file was found.");
}

export function recordDownloadProvenance(entry: {
  album: string;
  artists: string[];
  bytesWritten: number;
  destinationPath: string;
  format: ProviderDownloadFormat;
  providerId: CatalogProviderId;
  quality: ProviderDownloadQuality | null;
  relativePath: string;
  sourceUrl: string;
  trackKey: string;
  trackName: string;
}) {
  const now = new Date().toISOString();
  execute("INSERT INTO download_log (data, created_at) VALUES (?, ?)", JSON.stringify({ ...entry, confirmedAt: now }), now);
}

function ytDlpJsRuntimeArgs() {
  const configuredRuntime = process.env.NAVICLEAN_YTDLP_JS_RUNTIME?.trim();
  const runtime =
    configuredRuntime === "none" ? "" : configuredRuntime || defaultYtDlpJsRuntime;

  return runtime ? ["--js-runtimes", runtime] : [];
}

export async function commandAvailable(command: string, args = ["--version"]) {
  try {
    await execFileAsync(command, args, { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

function formatYtDlpError(error: unknown, fallbackMessage: string, sourceUrl?: string) {
  const execError = error as ExecFileError;
  const output = [
    bufferishToString(execError.stderr),
    bufferishToString(execError.stdout),
    error instanceof Error ? error.message : ""
  ]
    .filter(Boolean)
    .join("\n");
  const normalizedOutput = output.toLowerCase();
  const sourceHost = sourceUrl ? safeHostname(sourceUrl) : "";
  const diagnosticLines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(isYtDlpDiagnosticLine);
  const lastErrorLine = [...diagnosticLines]
    .reverse()
    .find((line) => /^error:/i.test(line) || /^warning:/i.test(line));
  const lastDiagnosticLine = lastErrorLine ?? diagnosticLines.at(-1);
  const exitCode =
    execError.code && execError.code !== "ETIMEDOUT" ? `yt-dlp exit code: ${execError.code}.` : "";
  const youtubeExtractorFailed =
    sourceHost.includes("youtube") ||
    sourceHost.includes("youtu.be") ||
    normalizedOutput.includes("[youtube]");

  if (
    youtubeExtractorFailed &&
    (normalizedOutput.includes("precondition check failed") ||
      normalizedOutput.includes("signature extraction failed") ||
      normalizedOutput.includes("n challenge") ||
      normalizedOutput.includes("only images are available") ||
      normalizedOutput.includes("requested format is not available"))
  ) {
    return [
      "YouTube did not expose a downloadable audio stream for that result.",
      "Pull or rebuild the latest NaviClean image so yt-dlp and the Node challenge runtime are current.",
      "If this specific video still fails, choose a JioSaavn candidate or another YouTube result.",
      lastDiagnosticLine ? `yt-dlp reported: ${formatYtDlpDiagnosticLine(lastDiagnosticLine)}` : ""
    ]
      .filter(Boolean)
      .join(" ");
  }

  if (execError.code === "ETIMEDOUT") {
    return fallbackMessage.toLowerCase().includes("search")
      ? "The provider search timed out. Try again, or use another provider result if one is available."
      : "The provider download timed out. Try again or choose another source.";
  }

  if (execError.code === "ENOENT") {
    return "yt-dlp is not installed or not on PATH. Use the Docker image, or install yt-dlp.";
  }

  return [
    fallbackMessage,
    exitCode,
    lastDiagnosticLine ? `yt-dlp output: ${formatYtDlpDiagnosticLine(lastDiagnosticLine)}` : ""
  ]
    .filter(Boolean)
    .join(" ");
}

export function formatFfmpegError(error: unknown) {
  const execError = error as ExecFileError;
  const output = [
    bufferishToString(execError.stderr),
    bufferishToString(execError.stdout),
    error instanceof Error ? error.message : ""
  ].filter(Boolean).join("\n");
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse()
    .find((line) => /error|failed|invalid|unable/i.test(line))
    ?? (error instanceof Error ? error.message : "ffmpeg failed");
}

function isYtDlpDiagnosticLine(line: string) {
  return (
    Boolean(line) &&
    !/^\[download\]\s+\d+(?:\.\d+)?%/i.test(line) &&
    !/^\[download\]\s+(destination|has already been downloaded)/i.test(line)
  );
}

function formatYtDlpDiagnosticLine(line: string) {
  const stripped = stripYtDlpPrefix(line).replace(/\s+/g, " ").trim();

  return stripped.length > 360 ? `${stripped.slice(0, 357)}...` : stripped;
}

function bufferishToString(value: Buffer | string | undefined) {
  return typeof value === "string" ? value : value?.toString() ?? "";
}

function safeHostname(value: string) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function stripYtDlpPrefix(value: string) {
  return value.replace(/^(error|warning):\s*/i, "");
}

async function canAccess(filePath: string, mode: number) {
  try {
    await fs.access(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

function isPathInside(child: string, parent: string) {
  const relativePath = path.relative(path.resolve(parent), path.resolve(child));
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Provider action failed.";
}

export function youtubeDownloadDelayMs({
  downloadsSinceCooldown,
  lastFinishedAt,
  now
}: {
  downloadsSinceCooldown: number;
  lastFinishedAt: number;
  now: number;
}) {
  if (!lastFinishedAt) {
    return 0;
  }

  const requiredDelay = downloadsSinceCooldown >= youtubeDownloadBatchSize
    ? youtubeDownloadBatchCooldownMs
    : youtubeDownloadSpacingMs;
  return Math.max(0, requiredDelay - (now - lastFinishedAt));
}

/** Serializes YouTube downloads globally: 10 s between tracks and a 2 min pause after every 5. */
export async function runQueuedYoutubeDownload<T>(operation: () => Promise<T>) {
  const queued = youtubeDownloadQueue.then(async () => {
    const cooldownDue = youtubeDownloadsSinceCooldown >= youtubeDownloadBatchSize;
    const waitMs = youtubeDownloadDelayMs({
      downloadsSinceCooldown: youtubeDownloadsSinceCooldown,
      lastFinishedAt: lastYoutubeDownloadFinishedAt,
      now: Date.now()
    });

    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    if (cooldownDue) {
      youtubeDownloadsSinceCooldown = 0;
    }

    try {
      return await operation();
    } finally {
      youtubeDownloadsSinceCooldown += 1;
      lastYoutubeDownloadFinishedAt = Date.now();
    }
  });

  youtubeDownloadQueue = queued.then(() => undefined, () => undefined);
  return queued;
}
