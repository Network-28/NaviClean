import fs from "node:fs/promises";
import path from "node:path";
import type { IAudioMetadata } from "music-metadata";
import type { Dirent } from "node:fs";
import type { ScanStatus, TrackFile } from "../shared/types.js";
import {
  AudioMetadataCache,
  isLosslessFormat,
  musicBrainzIdsFromMetadata,
  qualityScore,
  readAudioMetadata,
  type AudioMetadata
} from "./audio-metadata.js";
import { saveCatalog } from "./catalog.js";
import { identifyTracks } from "./identification.js";
import { pathReviewIssue, withIdentity } from "./identity.js";
import {
  loadMetadataOverrides,
  loadSkipDecisions,
  pruneTrackDecisions,
  skipDecisionFor,
  validMetadataOverride,
  type MetadataOverride
} from "./track-decisions.js";
import type { PrivateSettings } from "./settings.js";
import { hasTrackKeepIdentityTags, readTrackKeepIdentity } from "./trackkeep.js";
import { isNaviCleanWorkingFile, recycleStaleWorkingFiles } from "./working-files.js";
import {
  cleanDisplayValue,
  repairUtf16MojibakeText,
  sha1,
  titleFromFilename,
  toPosixRelative
} from "./utils.js";
import { compareWithNavidromeIndex } from "./scan-navidrome.js";
import {
  inferMetadataFromPath,
  isUnknownMetadataValue,
  knownMetadataValue,
  normalizeAlbumType,
  parseYear,
  structuredPathIdentityReasonForTags
} from "./scan-path-metadata.js";

export { hasTrackKeepIdentityTags };

export type ProgressHandler = (status: Partial<ScanStatus>) => void;

type ParsedCommonTags = IAudioMetadata["common"];

export class ScanCancelledError extends Error {
  constructor() {
    super("The scan was cancelled. Files read so far are cached, so the next scan resumes quickly.");
  }
}

export type ScanOptions = {
  signal?: AbortSignal;
};

const metadataReadConcurrency = 8;

export async function scanLibrary(settings: PrivateSettings, onProgress?: ProgressHandler, options: ScanOptions = {}) {
  const root = path.resolve(settings.naming.libraryPath);
  const extensions = new Set(settings.scan.extensions.map((extension) => extension.toLowerCase()));
  const recycleRoot = path.resolve(settings.naming.recycleBinPath);
  const throwIfCancelled = () => {
    if (options.signal?.aborted) {
      throw new ScanCancelledError();
    }
  };
  onProgress?.({ phase: "discovering", processedFiles: 0, totalFiles: 0 });
  const { files, workingFiles } = await collectAudioFiles(root, extensions, recycleRoot, onProgress);
  throwIfCancelled();
  const readResults = new Array<TrackFile | null>(files.length).fill(null);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (workingFiles.length > 0) {
    // The scan holds the library lock, so no tag write is running; the age check is a second guard.
    const leftovers = await recycleStaleWorkingFiles(settings, workingFiles);
    if (leftovers.recycled.length > 0) {
      warnings.push(
        `Moved ${leftovers.recycled.length} leftover NaviClean temporary ${leftovers.recycled.length === 1 ? "file" : "files"} from an interrupted tag write or conversion to the recycle bin.`
      );
    }
    warnings.push(...leftovers.errors.map((error) => `Could not recycle a leftover temporary file: ${error}`));
  }
  const decisions = { overrides: await loadMetadataOverrides(), skips: loadSkipDecisions() };
  const metadataCache = new AudioMetadataCache();

  onProgress?.({ phase: "metadata", processedFiles: 0, totalFiles: files.length, cachedFiles: 0 });
  let processedFiles = 0;
  let audioFiles = 0;
  let nextFile = 0;

  const readWorker = async () => {
    while (nextFile < files.length && !options.signal?.aborted) {
      const index = nextFile++;
      const filePath = files[index];

      try {
        readResults[index] = await readTrack(filePath, root, settings, decisions, metadataCache);
        audioFiles += 1;
      } catch (error) {
        errors.push(`${toPosixRelative(root, filePath)}: ${(error as Error).message}`);
        if (errors.length > 100) {
          errors.shift();
        }
      }

      onProgress?.({
        processedFiles: ++processedFiles,
        audioFiles,
        cachedFiles: metadataCache.hits,
        errors
      });
    }
  };

  try {
    await Promise.all(
      Array.from({ length: Math.min(metadataReadConcurrency, Math.max(1, files.length)) }, () => readWorker())
    );
  } finally {
    // Keep whatever was read, even when cancelled, so an interrupted scan resumes from the cache.
    metadataCache.flush();
  }
  throwIfCancelled();

  const tracks = readResults.filter((track): track is TrackFile => Boolean(track));
  if (metadataCache.hits > 0) {
    warnings.push(
      `Library scan: reused cached tags for ${metadataCache.hits.toLocaleString()} unchanged files and read ${metadataCache.misses.toLocaleString()} new or changed files.`
    );
  }

  onProgress?.({ phase: "identifying", processedFiles: 0, totalFiles: tracks.length });
  const identified = await identifyTracks(
    settings,
    tracks,
    (processedFiles) => onProgress?.({ processedFiles }),
    options.signal,
    (phase, totalFiles) => onProgress?.({ phase, processedFiles: 0, totalFiles })
  );
  throwIfCancelled();
  warnings.push(...identified.warnings);
  onProgress?.({ phase: "navidrome", processedFiles: 0, totalFiles: tracks.length });
  const navidromeCompared = await compareWithNavidromeIndex(settings, identified.tracks, onProgress);
  throwIfCancelled();

  for (const warning of navidromeCompared.warnings) {
    warnings.push(warning);
  }

  onProgress?.({ phase: "saving", processedFiles: tracks.length, totalFiles: tracks.length });
  await saveCatalog(navidromeCompared.tracks);
  pruneTrackDecisions(files);
  return { tracks: navidromeCompared.tracks, errors, warnings };
}

async function collectAudioFiles(root: string, extensions: Set<string>, recycleRoot: string, onProgress?: ProgressHandler) {
  const files: string[] = [];
  const workingFiles: string[] = [];
  const stack = [root];
  let scannedFiles = 0;

  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: Dirent[];

    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch (error) {
      throw new Error(`Unable to read ${current}: ${(error as Error).message}`, { cause: error });
    }

    for (const entry of entries) {
      const absolute = path.join(current, entry.name);

      if (entry.isDirectory()) {
        if (
          path.resolve(absolute) === recycleRoot ||
          entry.name === ".naviclean" ||
          entry.name === ".naviclean-trash"
        ) {
          continue;
        }
        stack.push(absolute);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      scannedFiles += 1;
      if (extensions.has(path.extname(entry.name).toLowerCase())) {
        (isNaviCleanWorkingFile(entry.name) ? workingFiles : files).push(absolute);
      }

      if (scannedFiles % 50 === 0) {
        onProgress?.({ scannedFiles });
      }
    }
  }

  onProgress?.({ scannedFiles });
  return { files, workingFiles };
}

async function readTrack(
  filePath: string,
  root: string,
  settings: PrivateSettings,
  decisions: { overrides: Map<string, MetadataOverride>; skips: Map<string, string> },
  metadataCache?: AudioMetadataCache
): Promise<TrackFile> {
  const stat = await fs.stat(filePath);
  const metadataOverride = validMetadataOverride(decisions.overrides, filePath, stat.size);
  const extension = path.extname(filePath).toLowerCase();
  const relativePath = toPosixRelative(root, filePath);
  const inferred = inferMetadataFromPath(relativePath);
  const issues: string[] = [];
  let metadata: AudioMetadata | null = null;

  try {
    metadata = await readAudioMetadata(filePath, { size: stat.size, mtimeMs: stat.mtimeMs }, metadataCache);
  } catch (error) {
    issues.push(`Metadata read failed: ${(error as Error).message}`);
  }

  const common = metadata?.common as ParsedCommonTags | undefined;
  const commonRecord = common as Record<string, unknown> | undefined;
  const musicbrainz = metadataOverride?.source === "musicbrainz"
    ? metadataOverride.musicbrainz ?? musicBrainzIdsFromMetadata(metadata)
    : musicBrainzIdsFromMetadata(metadata);
  const format = metadata?.format;
  const trackKeepIdentity = readTrackKeepIdentity({
    common: metadata?.common as Record<string, unknown> | undefined,
    native: metadata?.native
  });
  const commonArtist = knownMetadataValue(common?.artist) || knownMetadataValue(common?.artists?.[0]);
  const commonAlbumArtist = knownMetadataValue(common?.albumartist);
  const commonAlbum = knownMetadataValue(common?.album);
  const commonTitle = knownMetadataValue(common?.title);
  const commonTrackNumber = common?.track?.no || null;
  const metadataYear = typeof common?.year === "number" && Number.isFinite(common.year) ? common.year : null;
  const commonYear = metadataYear ?? parseYear(firstCommonString(commonRecord, ["date", "originaldate", "releasedate"]));
  const commonOriginalYear = typeof common?.originalyear === "number" && Number.isFinite(common.originalyear)
    ? common.originalyear
    : parseYear(firstCommonString(commonRecord, ["originaldate"]));
  const hasPlaceholderIdentityTag = [common?.artist, common?.artists?.[0], common?.albumartist, common?.album].some(
    isUnknownMetadataValue
  );
  const structuredPathIdentityReason = trackKeepIdentity ? null : structuredPathIdentityReasonForTags(inferred, {
    album: commonAlbum,
    albumArtist: commonAlbumArtist || commonArtist,
    artist: commonArtist,
    hasPlaceholderIdentityTag,
    title: commonTitle,
    trackNumber: commonTrackNumber,
    year: commonYear,
    originalYear: commonOriginalYear
  });

  if (!metadataOverride && structuredPathIdentityReason === "placeholder-tags") {
    issues.push("Embedded metadata used unknown placeholders; used structured path metadata");
  } else if (!metadataOverride && structuredPathIdentityReason === "conflicting-tags") {
    issues.push("Embedded metadata conflicted with structured path; used structured path metadata");
  }

  const useStructuredPathIdentity = Boolean(structuredPathIdentityReason);
  const pathIdentityNeedsReview = Boolean(
    !metadataOverride &&
    (structuredPathIdentityReason || ((!commonArtist || !commonAlbum) && (inferred.artist || inferred.album)))
  );
  if (pathIdentityNeedsReview) {
    issues.push(pathReviewIssue);
  }
  const inferredArtist = cleanDisplayText(
    (useStructuredPathIdentity ? inferred.artist : commonArtist || inferred.artist),
    "Unknown Artist",
    "artist",
    issues
  );
  const artist = metadataOverride?.metadata.artist ?? inferredArtist;
  const inferredAlbumArtist = cleanDisplayText(
    (useStructuredPathIdentity
      ? inferred.albumArtist || inferred.artist
      : commonAlbumArtist || commonArtist || inferred.albumArtist || inferred.artist),
    artist,
    "album artist",
    issues
  );
  const albumArtist = metadataOverride?.metadata.albumArtist ?? inferredAlbumArtist;
  const inferredAlbum = cleanDisplayText(
    (useStructuredPathIdentity ? inferred.album : commonAlbum || inferred.album),
    "Unknown Album",
    "album",
    issues
  );
  const album = metadataOverride?.metadata.album ?? inferredAlbum;
  const inferredTitle = cleanDisplayText(
    (useStructuredPathIdentity ? inferred.title : commonTitle || inferred.title),
    titleFromFilename(filePath),
    "title",
    issues
  );
  const title = metadataOverride?.metadata.title ?? inferredTitle;
  const inferredTrackNumber = (useStructuredPathIdentity ? inferred.trackNumber : commonTrackNumber || inferred.trackNumber) || null;
  const trackNumber = metadataOverride?.metadata.trackNumber ?? inferredTrackNumber;
  const trackTotal = metadataOverride?.metadata.trackTotal ?? common?.track?.of ?? null;
  const inferredDiscNumber = common?.disk?.no || inferred.discNumber || null;
  const discNumber = metadataOverride?.metadata.discNumber ?? inferredDiscNumber;
  const discTotal = metadataOverride?.metadata.discTotal ?? common?.disk?.of ?? null;
  const inferredYear = (useStructuredPathIdentity ? inferred.year : commonYear ?? inferred.year) ?? null;
  const year = metadataOverride?.metadata.year ?? inferredYear;
  // A confirmed decision owns the year entirely, so a stale `originaldate` tag cannot override it.
  const originalYear = metadataOverride
    ? metadataOverride.metadata.originalYear ?? null
    : useStructuredPathIdentity ? null : commonOriginalYear;
  const inferredAlbumType = normalizeAlbumType(firstCommonString(commonRecord, ["albumtype", "releasetype", "release_type"]) || inferred.albumType, trackTotal);
  const albumType = metadataOverride?.metadata.albumType ?? inferredAlbumType;
  const duration = typeof format?.duration === "number" ? format.duration : null;
  const isrc = metadataOverride?.metadata.isrc ?? common?.isrc?.[0] ?? null;
  const bitrate = typeof format?.bitrate === "number" ? Math.round(format.bitrate) : null;
  const sampleRate = typeof format?.sampleRate === "number" ? format.sampleRate : null;
  const bitsPerSample = typeof format?.bitsPerSample === "number" ? format.bitsPerSample : null;
  const codec = cleanNullable(format?.codec);
  const container = cleanNullable(format?.container);
  const lossless = isLosslessFormat(extension, format);
  const managedBy = trackKeepIdentity ? "trackkeep" : undefined;

  if (artist === "Unknown Artist") {
    issues.push("Missing artist");
  }
  if (album === "Unknown Album") {
    issues.push("Missing album");
  }
  if (!trackNumber) {
    issues.push("Missing track number");
  }

  const partialTrack = {
    id: fileId(filePath, stat.size, stat.mtimeMs),
    absolutePath: filePath,
    relativePath,
    extension,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    artist,
    albumArtist,
    album,
    albumType,
    title,
    trackNumber,
    trackTotal,
    discNumber,
    discTotal,
    year,
    originalYear,
    duration,
    isrc,
    bitrate,
    sampleRate,
    bitsPerSample,
    codec,
    container,
    lossless,
    duplicateKey: "",
    qualityScore: qualityScore(extension, bitrate, bitsPerSample, lossless),
    targetPath: "",
    targetRelativePath: "",
    targetSource: metadataOverride?.source === "spotify" || metadataOverride?.source === "musicbrainz"
      ? metadataOverride.source
      : undefined,
    metadataConfidence: metadataOverride?.source ?? (pathIdentityNeedsReview ? "path-suggestion" : "embedded"),
    metadataSuggestion: pathIdentityNeedsReview
      ? {
          artist: inferred.artist ?? null,
          albumArtist: inferred.albumArtist ?? inferred.artist ?? null,
          album: inferred.album ?? null,
          title: inferred.title ?? null,
          trackNumber: inferred.trackNumber ?? null,
          discNumber: inferred.discNumber ?? null,
          year: inferred.year ?? null
        }
      : undefined,
    identification: trackKeepIdentity
      ? {
          status: "trackkeep-confirmed" as const,
          source: "trackkeep" as const,
          message: "TrackKeep identity tags are authoritative.",
          spotifyTrackId: trackKeepIdentity.trackId ?? undefined,
          spotifyAlbumId: trackKeepIdentity.albumId ?? undefined
        }
      : metadataOverride
        ? {
            status: "user-confirmed" as const,
            source: metadataOverride.source === "spotify"
              ? "spotify" as const
              : metadataOverride.source === "musicbrainz"
                ? "musicbrainz" as const
                : "local-path" as const,
            message: "Restored metadata previously confirmed by the user.",
            recordingId: metadataOverride.musicbrainz?.recordingId,
            releaseId: metadataOverride.musicbrainz?.releaseId,
            releaseGroupId: metadataOverride.musicbrainz?.releaseGroupId
          }
        : undefined,
    managedBy,
    musicbrainz,
    organizeSkippedAt: skipDecisionFor(decisions.skips, filePath),
    issues
  } satisfies TrackFile;

  return withIdentity(partialTrack, settings);
}

function fileId(filePath: string, size: number, mtimeMs: number) {
  return sha1(`${filePath}:${size}:${Math.round(mtimeMs)}`);
}

function cleanNullable(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cleanDisplayText(value: unknown, fallback: string, field: string, issues: string[]) {
  const displayValue = cleanDisplayValue(value, fallback);
  const repaired = repairUtf16MojibakeText(displayValue);

  if (repaired && repaired !== displayValue) {
    issues.push(`Repaired corrupted text encoding in ${field}`);
    return repaired;
  }

  return displayValue;
}

function firstCommonString(common: Record<string, unknown> | undefined, keys: string[]) {
  for (const key of keys) {
    const value = common?.[key];

    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }

    if (Array.isArray(value)) {
      const first = value.find((item) => typeof item === "string" && item.trim());
      if (typeof first === "string") {
        return first.trim();
      }
    }
  }

  return undefined;
}
