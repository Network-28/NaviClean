import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  NavidromeMetadataDiagnosticCode,
  OrganizeApplyResult,
  OrganizeCollision,
  OrganizeCollisionCandidate,
  OrganizePlan,
  OrganizePlanItem,
  OrganizeTrashResult,
  OrganizeTrashSelection,
  TrackFile
} from "../shared/types.js";
import { AudioMetadataCache, isLosslessFormat, qualityScore, readAudioMetadata } from "./audio-metadata.js";
import { createRecycleSession, moveFileNoOverwrite, pathExists, TargetExistsError } from "./file-ops.js";
import { identificationNeedsReview } from "./identification-status.js";
import { duplicateKeyForTrack } from "./matching.js";
import { snapshotCanonicalTags, writeCanonicalTags, type TagSnapshot } from "./canonical-tags.js";
import { analyzeOrganizeChange } from "./organize-changes.js";
import type { PrivateSettings } from "./settings.js";
import { isTrackKeepManaged, normalizeTrackKeepManagedBy } from "./trackkeep.js";
import { isInsidePath, mapWithConcurrency, sha1, toPosixRelative } from "./utils.js";

const unknownReleaseYear = "Unknown Year";
// Control characters are not allowed in file names.
// eslint-disable-next-line no-control-regex
const controlCharacters = /[\u0000-\u001f]/g;
const combiningMarks = /[\u0300-\u036f]/g;
const reservedWindowsNames = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const unsafePathReplacements: Array<[string, string]> = [
  ["\\", "+"],
  ["/", "+"],
  ["<", ""],
  [">", ""],
  ["?", "!"],
  ["*", "-"],
  ["|", ""],
  ["\"", ""]
];
const organizePlanIoConcurrency = 24;

type PlannedOrganizeItem = {
  item: OrganizePlanItem;
  target: ReturnType<typeof targetForTrack>;
  targetKey: string;
  track: TrackFile;
};

export function targetForTrack(track: TrackFile, settings: PrivateSettings) {
  const extension = track.extension.startsWith(".") ? track.extension : `.${track.extension}`;
  return targetForRelativePath(settings, standardRelativePath(track, extension));
}

function targetForRelativePath(settings: PrivateSettings, targetRelativePath: string) {
  const root = path.resolve(settings.naming.libraryPath);
  const target = path.resolve(root, ...targetRelativePath.split("/").filter(Boolean));

  if (!isInsidePath(root, target)) {
    return {
      targetPath: root,
      targetRelativePath: "",
      outsideLibrary: true
    };
  }

  return {
    targetPath: target,
    targetRelativePath: toPosixRelative(root, target),
    outsideLibrary: false
  };
}

export async function buildOrganizePlan(tracks: TrackFile[], settings: PrivateSettings): Promise<OrganizePlan> {
  const plannedItems: PlannedOrganizeItem[] = tracks.map((track) => {
    const target = targetForTrack(track, settings);
    const item: OrganizePlanItem = {
      id: track.id,
      sourcePath: track.absolutePath,
      targetPath: target.targetPath,
      sourceRelativePath: track.relativePath,
      targetRelativePath: target.targetRelativePath,
      targetSource: track.targetSource ?? "naviclean",
      navidromeEnrichment: track.navidromeEnrichment,
      managedBy: normalizeTrackKeepManagedBy(track.managedBy),
      organizeSkippedAt: track.organizeSkippedAt,
      metadataConfidence: track.metadataConfidence,
      metadataSuggestion: track.metadataSuggestion,
      identification: track.identification,
      artist: track.artist,
      albumArtist: track.albumArtist,
      album: track.album,
      title: track.title,
      trackNumber: track.trackNumber,
      year: track.year,
      status: "ready",
      message: "Ready"
    };

    return {
      item,
      target,
      targetKey: path.resolve(target.targetPath),
      track
    };
  });
  const tracksBySourcePath = new Map(tracks.map((track) => [path.resolve(track.absolutePath), track]));
  const plannedItemsByTargetPath = new Map<string, PlannedOrganizeItem[]>();

  for (const planned of plannedItems) {
    if (isTrackKeepManaged(planned.track.managedBy) || planned.track.organizeSkippedAt) {
      continue;
    }

    const targetGroup = plannedItemsByTargetPath.get(planned.targetKey) || [];
    targetGroup.push(planned);
    plannedItemsByTargetPath.set(planned.targetKey, targetGroup);
  }

  // Uncatalogued files already at a target are read for their quality; cached for the next preview.
  const metadataCache = new AudioMetadataCache();
  const items = await mapWithConcurrency(plannedItems, organizePlanIoConcurrency, async (planned) => {
    const { item, target, targetKey, track } = planned;
    const targetGroup = plannedItemsByTargetPath.get(targetKey) || [];
    const sourceStatus = await sourcePathStatus(track.absolutePath);
    const trackKeepManaged = isTrackKeepManaged(track.managedBy);
    const organizationSkipped = Boolean(track.organizeSkippedAt);
    const sourceMatchesTarget = path.resolve(track.absolutePath) === path.resolve(target.targetPath);
    const targetStat = !trackKeepManaged && !organizationSkipped && !target.outsideLibrary && !sourceMatchesTarget
      ? await statIfExists(target.targetPath)
      : null;
    const collision = !trackKeepManaged && !organizationSkipped
      ? await buildCollision(track, target, targetGroup, tracksBySourcePath.get(targetKey), targetStat, metadataCache)
      : undefined;

    if (collision) {
      item.collision = collision;
    }

    if (sourceStatus === "missing") {
      item.status = "missing-source";
      item.message = "Source file is missing";
    } else if (sourceStatus === "unreadable") {
      item.status = "missing-source";
      item.message = "Source file is unreadable";
    } else if (organizationSkipped) {
      item.status = "skipped";
      item.message = "Skipped by user";
    } else if (trackKeepManaged) {
      item.status = "same";
      item.message = "Managed by TrackKeep";
    } else if (target.outsideLibrary) {
      item.status = "outside-library";
      item.message = "Target leaves library root";
    } else if (identificationNeedsReview(track, settings)) {
      item.status = "metadata-review";
      item.message = track.identification?.message || "Track identity needs confirmation";
    } else if (track.metadataConfidence === "path-suggestion") {
      item.status = "metadata-review";
      item.message = "Path-derived artist or album needs confirmation";
    } else if (sourceMatchesTarget) {
      item.status = "same";
      item.message = "Already organized";
    } else if (collision?.duplicateKeyMatches) {
      item.status = "duplicate-target";
      item.message = "Target is shared by duplicate candidates";
    } else if (targetStat && path.resolve(track.absolutePath) !== path.resolve(target.targetPath)) {
      item.status = "conflict";
      item.message = "Target already exists";
    } else if (targetGroup.length > 1) {
      item.status = "conflict";
      item.message = "Multiple tracks resolve to this target";
    }

    if (!trackKeepManaged && !organizationSkipped) {
      Object.assign(item, analyzeOrganizeChange(track, item.sourceRelativePath, item.targetRelativePath));
    }

    return item;
  });
  metadataCache.flush();

  return {
    items,
    fingerprint: organizePlanFingerprint(items),
    warnings: navidromePlanWarnings(tracks),
    summary: {
      ready: items.filter((item) => item.status === "ready").length,
      same: items.filter((item) => item.status === "same").length,
      duplicateTargets: items.filter((item) => item.status === "duplicate-target").length,
      conflicts: items.filter((item) => item.status === "conflict" || item.status === "outside-library").length,
      metadataReview: items.filter((item) => item.status === "metadata-review").length,
      missing: items.filter((item) => item.status === "missing-source").length,
      skipped: items.filter((item) => Boolean(item.organizeSkippedAt)).length
    }
  };
}

/**
 * Identifies exactly which moves Apply would perform. The client sends it back with Apply so the
 * server can refuse to act on a plan that changed after the user reviewed it.
 */
export function organizePlanFingerprint(items: OrganizePlanItem[]) {
  const readyMoves = items
    .filter((item) => item.status === "ready")
    .map((item) => [item.id, path.resolve(item.sourcePath), path.resolve(item.targetPath)])
    .sort((left, right) => left[0].localeCompare(right[0]));

  return sha1(JSON.stringify(readyMoves));
}

function navidromePlanWarnings(tracks: TrackFile[]) {
  const warnings: string[] = [];
  const diagnostics = tracks.map((track) => track.navidromeEnrichment).filter(Boolean);

  if (diagnostics.length === 0) {
    return warnings;
  }

  const matched = diagnostics.filter((diagnostic) => diagnostic?.code === "matched").length;

  warnings.push(
    `Navidrome index: ${matched.toLocaleString()} matched / ${tracks.length.toLocaleString()} files in the last scan.`
  );

  for (const code of navidromePlanWarningOrder) {
    const count = diagnostics.filter((diagnostic) => diagnostic?.code === code).length;

    if (count > 0) {
      warnings.push(navidromePlanWarning(code, count));
    }
  }

  return warnings;
}

const navidromePlanWarningOrder: NavidromeMetadataDiagnosticCode[] = [
  "settings-missing",
  "api-request-failed",
  "zero-tracks",
  "spotify-confirmed",
  "identity-confirmed",
  "no-api-match",
  "possible-stale-scan",
  "track-no-usable-path",
  "path-outside-library-root"
];

function navidromePlanWarning(code: NavidromeMetadataDiagnosticCode, count: number) {
  const formattedCount = count.toLocaleString();

  if (code === "settings-missing") {
    return `Navidrome index: ${formattedCount} files were not compared because Navidrome credentials/settings were missing.`;
  }

  if (code === "api-request-failed") {
    return `Navidrome index: ${formattedCount} files were not compared because the Navidrome API request failed.`;
  }

  if (code === "zero-tracks") {
    return `Navidrome index: ${formattedCount} files were not compared because Navidrome returned zero tracks.`;
  }

  if (code === "spotify-confirmed") {
    return `Navidrome metadata: ${formattedCount} files did not match Navidrome and retained user-confirmed Spotify metadata; no action is required.`;
  }

  if (code === "identity-confirmed") {
    return `Navidrome metadata: ${formattedCount} files did not match Navidrome and retained confirmed identity metadata; no action is required.`;
  }

  if (code === "possible-stale-scan") {
    return `Navidrome metadata: ${formattedCount} organized files did not match any API record by path or metadata+size. If they were recently moved, rescan Navidrome; otherwise inspect match details for metadata/path differences and review them under Navidrome unmatched.`;
  }

  if (code === "track-no-usable-path") {
    return `Navidrome metadata: ${formattedCount} indexed tracks had no usable API path.`;
  }

  if (code === "path-outside-library-root") {
    return `Navidrome metadata: ${formattedCount} indexed tracks pointed outside the configured library root.`;
  }

  return `Navidrome metadata: ${formattedCount} local files did not match any API record by absolute path, relative path, filename+size, metadata key, or metadata+size. Review them under Navidrome unmatched.`;
}

async function buildCollision(
  track: TrackFile,
  target: ReturnType<typeof targetForTrack>,
  targetGroup: PlannedOrganizeItem[],
  existingTargetTrack: TrackFile | undefined,
  targetStat: Stats | null,
  metadataCache: AudioMetadataCache
): Promise<OrganizeCollision | undefined> {
  const hasTargetCollision = Boolean(targetStat) && path.resolve(track.absolutePath) !== path.resolve(target.targetPath);
  const hasPlannedCollision = targetGroup.length > 1;

  if (!hasTargetCollision && !hasPlannedCollision) {
    return undefined;
  }

  const candidates = new Map<string, OrganizeCollisionCandidate>();

  for (const planned of targetGroup) {
    const role = planned.track.id === track.id ? "source" : "same-target";
    candidates.set(trackIdentity(planned.track), trackToCollisionCandidate(planned.track, role));
  }

  if (existingTargetTrack) {
    candidates.set(trackIdentity(existingTargetTrack), trackToCollisionCandidate(existingTargetTrack, "existing-target"));
  } else if (targetStat && target.targetRelativePath) {
    const fileCandidate = await fileToCollisionCandidate(target, targetStat, metadataCache);
    candidates.set(fileCandidate.id, fileCandidate);
  }

  if (candidates.size < 2) {
    return undefined;
  }

  const candidateList = Array.from(candidates.values());
  const duplicateKeys = new Set(candidateList.map((candidate) => candidate.duplicateKey).filter(Boolean));
  const duplicateKeyMatches =
    duplicateKeys.size === 1 &&
    candidateList.every((candidate) => Boolean(candidate.trackId) && candidate.duplicateKey === duplicateKeyForTrack(track));

  return {
    duplicateKeyMatches,
    candidates: candidateList.sort(compareCollisionCandidates)
  };
}

function trackIdentity(track: TrackFile) {
  return `${track.id}:${path.resolve(track.absolutePath)}`;
}

function trackToCollisionCandidate(track: TrackFile, role: OrganizeCollisionCandidate["role"]): OrganizeCollisionCandidate {
  return {
    id: `track:${track.id}`,
    trackId: track.id,
    role,
    absolutePath: track.absolutePath,
    relativePath: track.relativePath,
    targetRelativePath: track.targetRelativePath,
    artist: track.artist,
    albumArtist: track.albumArtist,
    album: track.album,
    albumType: track.albumType,
    title: track.title,
    extension: track.extension,
    size: track.size,
    duration: track.duration,
    bitrate: track.bitrate,
    sampleRate: track.sampleRate,
    bitsPerSample: track.bitsPerSample,
    codec: track.codec,
    container: track.container,
    lossless: track.lossless,
    qualityScore: track.qualityScore,
    duplicateKey: duplicateKeyForTrack(track)
  };
}

async function fileToCollisionCandidate(
  target: ReturnType<typeof targetForTrack>,
  stat: Stats,
  metadataCache: AudioMetadataCache
): Promise<OrganizeCollisionCandidate> {
  const parsed = path.parse(target.targetPath);
  const extension = parsed.ext.toLowerCase();
  // The scan has not catalogued this file, so read its format to rank it against the source.
  // An unreadable file keeps a null score, and the page then suggests nothing to remove.
  // A parse that found no bitrate or duration did not find audio, so it says nothing about quality.
  const format = await readAudioMetadata(target.targetPath, { size: stat.size, mtimeMs: stat.mtimeMs }, metadataCache)
    .then((metadata) => (metadata.format.bitrate || metadata.format.duration ? metadata.format : null))
    .catch(() => null);
  const bitrate = typeof format?.bitrate === "number" ? Math.round(format.bitrate) : null;
  const bitsPerSample = format?.bitsPerSample ?? null;
  const lossless = format ? isLosslessFormat(extension, format) : false;

  return {
    id: `file:${target.targetRelativePath}`,
    trackId: null,
    role: "existing-target",
    absolutePath: target.targetPath,
    relativePath: target.targetRelativePath,
    targetRelativePath: target.targetRelativePath,
    artist: "",
    albumArtist: "",
    album: "",
    albumType: "",
    title: parsed.name,
    extension: parsed.ext,
    size: stat.size,
    duration: format?.duration ?? null,
    bitrate,
    sampleRate: format?.sampleRate ?? null,
    bitsPerSample,
    codec: format?.codec ?? null,
    container: format?.container ?? null,
    lossless,
    qualityScore: format ? qualityScore(extension, bitrate, bitsPerSample, lossless) : null,
    duplicateKey: ""
  };
}

function compareCollisionCandidates(left: OrganizeCollisionCandidate, right: OrganizeCollisionCandidate) {
  const roleOrder: Record<OrganizeCollisionCandidate["role"], number> = {
    source: 0,
    "existing-target": 1,
    "same-target": 2
  };
  const roleDifference = roleOrder[left.role] - roleOrder[right.role];

  if (roleDifference !== 0) {
    return roleDifference;
  }

  if ((right.qualityScore ?? -1) !== (left.qualityScore ?? -1)) {
    return (right.qualityScore ?? -1) - (left.qualityScore ?? -1);
  }

  return (right.size ?? 0) - (left.size ?? 0);
}

/** A completed move and the tags it replaced; what an undo needs to reverse it. */
export type OrganizeJournalEntry = {
  sourcePath: string;
  targetPath: string;
  appliedSize: number;
  tags: TagSnapshot;
};

export async function applyOrganizePlan(
  plan: OrganizePlan,
  tracks: TrackFile[] = [],
  journal?: (entry: OrganizeJournalEntry) => void,
  onProgress?: (processed: number) => void,
  signal?: AbortSignal
): Promise<OrganizeApplyResult> {
  const result: OrganizeApplyResult = {
    moved: 0,
    skipped: 0,
    errors: [],
    items: []
  };
  const tracksById = new Map(tracks.map((track) => [track.id, track]));

  for (const item of plan.items) {
    // Stop between files, never inside one: the files already moved are recorded by the caller,
    // and the rest stay where they are for the next apply.
    if (signal?.aborted) {
      result.errors.push(
        `Stopped after ${result.moved.toLocaleString()} moved file(s) because NaviClean was shutting down. Apply again to finish.`
      );
      break;
    }

    if (item.status !== "ready") {
      result.skipped += 1;
      result.items.push({ ...item, applied: false });
      continue;
    }

    try {
      // Check before retagging so a blocked move never leaves the source rewritten in place.
      // moveFileNoOverwrite still refuses if something appears at the target in between.
      if (await pathExists(item.targetPath)) {
        throw new TargetExistsError(item.targetPath);
      }

      const track = tracksById.get(item.id);
      let tags: TagSnapshot = { values: {} };
      if (track) {
        // Without a record of the old tags the move could not be undone, so it is not made.
        tags = await snapshotCanonicalTags(item.sourcePath, track).catch((error: Error) => {
          throw new Error(`Could not record the current tags for undo; nothing was changed. ${error.message}`);
        });
        await writeCanonicalTags(item.sourcePath, track);
      }
      await fs.mkdir(path.dirname(item.targetPath), { recursive: true });
      await moveFileNoOverwrite(item.sourcePath, item.targetPath);
      journal?.({
        sourcePath: item.sourcePath,
        targetPath: item.targetPath,
        appliedSize: (await fs.stat(item.targetPath)).size,
        tags
      });
      result.moved += 1;
      result.items.push({ ...item, applied: true });
    } catch (error) {
      result.errors.push(`${item.sourceRelativePath}: ${(error as Error).message}`);
      result.items.push({ ...item, applied: false });
    }
    onProgress?.(result.items.length);
  }

  return result;
}

export async function trashOrganizeCandidate(
  settings: PrivateSettings,
  tracks: TrackFile[],
  itemId: string,
  candidateId: string
): Promise<OrganizeTrashResult & { tracks: TrackFile[] }> {
  return trashOrganizeCandidates(settings, tracks, [{ itemId, candidateId }]);
}

export async function trashOrganizeCandidates(
  settings: PrivateSettings,
  tracks: TrackFile[],
  selections: OrganizeTrashSelection[]
): Promise<OrganizeTrashResult & { tracks: TrackFile[] }> {
  if (selections.length === 0) {
    throw new Error("At least one organize blocker selection is required.");
  }

  const plan = await buildOrganizePlan(tracks, settings);
  const selectedCandidates = new Map<string, OrganizeCollisionCandidate>();

  for (const selection of selections) {
    const item = plan.items.find((candidateItem) => candidateItem.id === selection.itemId);
    const candidate = item?.collision?.candidates.find(
      (collisionCandidate) => collisionCandidate.id === selection.candidateId
    );

    if (!item || !candidate) {
      throw new Error("One or more organize blockers are no longer valid. Refresh the preview and try again.");
    }

    selectedCandidates.set(path.resolve(candidate.absolutePath), candidate);
  }

  const session = createRecycleSession(settings);
  const removedTrackIds = new Set<string>();
  const removedPaths = new Set<string>();
  const errors: string[] = [];
  let trashed = 0;

  for (const candidate of selectedCandidates.values()) {
    const sourcePath = path.resolve(candidate.absolutePath);

    if (!isInsidePath(session.libraryRoot, sourcePath)) {
      errors.push(`${candidate.relativePath}: only files inside the configured library can be recycled from organize`);
      continue;
    }

    if (!(await pathExists(sourcePath))) {
      errors.push(`${candidate.relativePath}: already missing. Scan or refresh before continuing`);
      continue;
    }

    try {
      await session.recycle(sourcePath, candidate.relativePath);
      trashed += 1;
      removedPaths.add(sourcePath);

      if (candidate.trackId) {
        removedTrackIds.add(candidate.trackId);
      }
    } catch (error) {
      errors.push(`${candidate.relativePath}: ${(error as Error).message}`);
    }
  }

  const nextTracks = tracks.filter((track) => {
    if (removedTrackIds.has(track.id)) {
      return false;
    }

    if (removedPaths.has(path.resolve(track.absolutePath))) {
      removedTrackIds.add(track.id);
      return false;
    }

    return true;
  });

  return {
    trashed,
    removedTrackIds: Array.from(removedTrackIds),
    errors,
    tracks: nextTracks,
    plan: await buildOrganizePlan(nextTracks, settings)
  };
}

export function trackNeedsMove(track: TrackFile) {
  return !isTrackKeepManaged(track.managedBy) && !track.organizeSkippedAt && path.resolve(track.absolutePath) !== path.resolve(track.targetPath);
}

/**
 * Renders the fixed library layout:
 * `{Album Artist}/{Album Artist} - {Album} ({Year})/{Album Artist} - {Album} ({Year}) - {track:00} - {Title}`,
 * using `{disc:00}-{track:00}` in place of the track number for discs after the first.
 */
function standardRelativePath(track: TrackFile, extension: string) {
  const albumArtist = pathTokenValue(track.albumArtist || track.artist || "Unknown Artist");
  const album = pathTokenValue(track.album || "Unknown Album");
  const title = pathTokenValue(track.title || "Unknown Track");
  const release = `${albumArtist} - ${album} (${releaseYear(track)})`;
  const trackNumber = padTwo(track.trackNumber ?? 0);
  const slot = typeof track.discNumber === "number" && track.discNumber > 1
    ? `${padTwo(track.discNumber)}-${trackNumber}`
    : trackNumber;
  const segments = [albumArtist, release, `${release} - ${slot} - ${title}`]
    .map((segment) => sanitizePathSegment(collapseSeparators(segment)))
    .filter(Boolean);
  const filename = segments.pop() || "Unknown Track";
  return path.posix.join(...segments, `${filename}${extension}`);
}

function padTwo(value: number) {
  return String(value).padStart(2, "0");
}

function pathTokenValue(value: string) {
  return value.replace(/[/]+/g, " ").replace(/\s+/g, " ").trim();
}

function collapseSeparators(value: string) {
  let segment = value;
  let previous = "";

  while (segment !== previous) {
    previous = segment;
    segment = segment.replace(/\s+-\s+-\s+/g, " - ");
  }

  return segment
    .replace(/^\s*-\s+/, "")
    .replace(/\s+-\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizePathSegment(value: string) {
  let segment = value.normalize("NFKD").replace(combiningMarks, "").replace(/\s+/g, " ").trim();
  segment = segment.replaceAll(": ", " - ").replaceAll(":", "-");

  for (const [unsafe, replacement] of unsafePathReplacements) {
    segment = segment.replaceAll(unsafe, replacement);
  }

  segment = segment.replace(controlCharacters, "").replace(/\s+/g, " ").replace(/\.+$/g, "").trim();
  segment = collapseSeparators(segment);

  if (!segment || segment === "." || segment === "..") {
    return "";
  }

  if (reservedWindowsNames.test(segment)) {
    segment = `_${segment}`;
  }

  return segment.slice(0, 180).trim();
}

function releaseYear(track: TrackFile) {
  const year = namingYear(track);
  return year ? String(year) : unknownReleaseYear;
}

/** The year in a standard album folder name, e.g. `Artist - Album (2023)`, or null. */
export function currentFolderYear(relativePath: string) {
  const folder = path.posix.basename(path.posix.dirname(relativePath.replace(/\\/g, "/")));
  const year = Number(folder.match(/\((\d{4})\)$/)?.[1]);
  return Number.isInteger(year) && year > 0 ? year : null;
}

/**
 * The year used in folder names. The first-release year wins over the specific release's date,
 * so a reissue or compilation date does not rename an album. When the current folder already shows
 * either of the track's years, that year is kept: both are defensible, and renaming would be churn.
 */
export function namingYear(track: Pick<TrackFile, "relativePath" | "year" | "originalYear">) {
  const folderYear = currentFolderYear(track.relativePath);
  if (folderYear && (folderYear === track.year || folderYear === track.originalYear)) {
    return folderYear;
  }
  return track.originalYear ?? track.year ?? null;
}

async function sourcePathStatus(filePath: string): Promise<"readable" | "missing" | "unreadable"> {
  try {
    await fs.access(filePath, constants.R_OK);
    return "readable";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

async function statIfExists(filePath: string) {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }

    throw error;
  }
}
