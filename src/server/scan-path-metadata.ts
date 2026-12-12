import path from "node:path";
import { titleSuffixIsNoise } from "./navidrome-matching.js";
import { normalizeForMatch } from "./utils.js";

/**
 * Reads artist, album, year and track numbers from folder and file names (used only as hints),
 * plus the small tag-cleaning helpers the scanner shares with it.
 */

type InferredMetadata = {
  album?: string;
  albumArtist?: string;
  albumType?: string;
  artist?: string;
  discNumber?: number;
  structuredPath?: boolean;
  title?: string;
  trackNumber?: number;
  year?: number;
};

export function inferMetadataFromPath(relativePath: string): InferredMetadata {
  const parsedPath = path.posix.parse(relativePath);
  const folderSegments = parsedPath.dir.split("/").filter(Boolean);
  const folderName = folderSegments.at(-1);
  const parentArtistFolderName = folderSegments.at(-2);
  const structuredFolder = parseStructuredAlbumDirectory(parsedPath.dir);
  const artistAlbumFolder = folderName?.match(/^(?<artist>.+?)\s+-\s+(?<album>.+)$/);
  const rawAlbumArtist =
    structuredFolder?.artist ??
    artistAlbumFolder?.groups?.artist?.trim() ??
    (folderName && parentArtistFolderName ? parentArtistFolderName : undefined);
  const rawAlbum =
    structuredFolder?.album ??
    artistAlbumFolder?.groups?.album?.trim() ??
    (folderName && parentArtistFolderName ? folderName : undefined);
  const albumArtist = knownMetadataValue(rawAlbumArtist);
  const album = knownMetadataValue(rawAlbum);
  const hasFolderIdentity = Boolean((structuredFolder || artistAlbumFolder || (folderName && parentArtistFolderName)) && (albumArtist || album));
  const filename = inferMetadataFromFilename(parsedPath.name, !hasFolderIdentity);
  const structuredFilename = inferStructuredTrackFilename(
    parsedPath.name,
    rawAlbumArtist,
    rawAlbum,
    structuredFolder?.year
  );
  const structuredArtist = knownMetadataValue(structuredFilename.artist);
  const structuredAlbumArtist = knownMetadataValue(structuredFilename.albumArtist || structuredFilename.artist);
  const structuredAlbum = knownMetadataValue(structuredFilename.album);
  const structuredPath = hasCompleteStructuredPathIdentity(structuredFilename);

  return {
    album: album ?? structuredAlbum ?? knownMetadataValue(filename.album),
    albumArtist: albumArtist ?? structuredAlbumArtist ?? knownMetadataValue(filename.artist),
    albumType: structuredFolder?.albumType,
    artist: structuredArtist ?? knownMetadataValue(filename.artist) ?? albumArtist ?? structuredAlbumArtist,
    discNumber: structuredFilename.discNumber ?? filename.discNumber,
    structuredPath,
    title: structuredFilename.title ?? filename.title,
    trackNumber: structuredFilename.trackNumber ?? filename.trackNumber,
    year: structuredFolder?.year ?? structuredFilename.year ?? undefined
  };
}

function hasCompleteStructuredPathIdentity(value: InferredMetadata) {
  return Boolean(value.artist && value.album && value.title && value.trackNumber);
}

export function structuredPathIdentityReasonForTags(
  inferred: InferredMetadata,
  tags: {
    album?: string;
    albumArtist?: string;
    artist?: string;
    hasPlaceholderIdentityTag: boolean;
    title?: string;
    trackNumber: number | null;
    year: number | null;
    originalYear?: number | null;
  }
): StructuredPathIdentityReason | null {
  if (!inferred.structuredPath || !hasCompleteStructuredPathIdentity(inferred)) {
    return null;
  }

  if (!tags.artist || !tags.album) {
    return tags.hasPlaceholderIdentityTag ? "placeholder-tags" : "missing-tags";
  }

  const albumArtist = tags.albumArtist || tags.artist;
  const conflicts = [
    metadataTextDiffers(inferred.albumArtist || inferred.artist || "", albumArtist),
    metadataTextDiffers(inferred.album || "", tags.album),
    Boolean(tags.title && metadataTextDiffers(inferred.title || "", tags.title)),
    Boolean(tags.trackNumber && inferred.trackNumber && tags.trackNumber !== inferred.trackNumber),
    Boolean(tags.year && inferred.year && tags.year !== inferred.year && tags.originalYear !== inferred.year)
  ].filter(Boolean).length;

  if (tags.title && hasMeaningfulPathTitleVersion(inferred.title || "", tags.title, inferred.albumArtist || inferred.artist || albumArtist)) {
    return "conflicting-tags";
  }

  return conflicts >= 3 ? "conflicting-tags" : null;
}

function inferStructuredTrackFilename(
  value: string,
  albumArtist?: string,
  album?: string,
  year?: number | null
): InferredMetadata {
  const parsed = parseStandardTrackFilename(value);

  if (parsed?.artist && parsed.album) {
    const expectedYear = typeof year === "number" ? String(year) : undefined;
    const artistMatches = !albumArtist || samePathToken(parsed.artist, albumArtist);
    const albumMatches = !album || samePathToken(parsed.album, album);
    const yearMatches = !expectedYear || parsed.year === year;

    if (artistMatches && albumMatches && yearMatches) {
      const nested = parseStandardTrackFilename(parsed.title ?? "");

      if (nested && isUnknownMetadataValue(parsed.artist) && isUnknownMetadataValue(parsed.album)) {
        return nested;
      }

      return parsed;
    }
  }

  return {};
}

function parseStandardTrackFilename(value: string): InferredMetadata | null {
  const standardMatch = value.match(
    /^(?<artist>.+?)\s+-\s+(?<album>.+?)\s+\((?<year>\d{4}|Unknown Year)\)\s+-\s+(?:(?<medium>\d{1,2})[-_.](?<mediumTrack>\d{1,3})|(?<track>\d{1,3}))\s+-\s+(?<title>.+)$/
  );

  if (!standardMatch?.groups) {
    return null;
  }

  const artist = standardMatch.groups.artist.trim();

  return {
    album: standardMatch.groups.album.trim(),
    albumArtist: artist,
    artist,
    discNumber: parsePositiveInteger(standardMatch.groups.medium),
    title: standardMatch.groups.title.trim(),
    trackNumber: parsePositiveInteger(standardMatch.groups.mediumTrack || standardMatch.groups.track),
    year: parseYear(standardMatch.groups.year) ?? undefined
  };
}

function inferMetadataFromFilename(value: string, allowIdentityFromName: boolean): InferredMetadata {
  const trackNumbers = inferTrackNumbersFromFileName(value);
  const cleaned = cleanTrackFileName(value);

  if (!allowIdentityFromName) {
    return {
      title: cleaned,
      ...trackNumbers
    };
  }

  const artistAlbumTitleMatch = cleaned.match(/^(?<artist>.+?)\s+-\s+(?<album>.+?)\s+-\s+(?<title>.+)$/);

  if (artistAlbumTitleMatch?.groups) {
    return {
      artist: artistAlbumTitleMatch.groups.artist.trim(),
      album: artistAlbumTitleMatch.groups.album.trim(),
      title: artistAlbumTitleMatch.groups.title.trim(),
      ...trackNumbers
    };
  }

  const artistTitleMatch = cleaned.match(/^(?<artist>.+?)\s+-\s+(?<title>.+)$/);

  if (artistTitleMatch?.groups) {
    return {
      artist: artistTitleMatch.groups.artist.trim(),
      title: artistTitleMatch.groups.title.trim(),
      ...trackNumbers
    };
  }

  return {
    title: cleaned,
    ...trackNumbers
  };
}

function cleanTrackFileName(value: string) {
  return (
    value
      .replace(/^\s*\d{4}\s*[-_. ]+\s*/, "")
      .replace(/^\s*\d{1,2}[-_.]\d{1,2}\s*[-_. ]+\s*/, "")
      .replace(/^\s*\d{1,3}\s*[-_. ]+\s*/, "")
      .replace(/\s+/g, " ")
      .trim() || value
  );
}

function inferTrackNumbersFromFileName(value: string) {
  const combinedDiscTrackMatch = value.match(/^\s*(?<medium>\d{2})(?<track>\d{2})\s*[-_. ]+/);

  if (combinedDiscTrackMatch?.groups) {
    return {
      discNumber: parsePositiveInteger(combinedDiscTrackMatch.groups.medium),
      trackNumber: parsePositiveInteger(combinedDiscTrackMatch.groups.track)
    };
  }

  const multiDiscMatch = value.match(/^\s*(?<medium>\d{1,2})[-_.](?<track>\d{1,2})\s*[-_. ]+/);

  if (multiDiscMatch?.groups) {
    return {
      discNumber: parsePositiveInteger(multiDiscMatch.groups.medium),
      trackNumber: parsePositiveInteger(multiDiscMatch.groups.track)
    };
  }

  const trackMatch = value.match(/^\s*(?<track>\d{1,3})\s*[-_. ]+/);

  return {
    discNumber: undefined,
    trackNumber: parsePositiveInteger(trackMatch?.groups?.track)
  };
}

function parseStructuredAlbumDirectory(relativeDirectory: string) {
  const segments = relativeDirectory.split("/").filter(Boolean);
  const albumFolderName = segments.at(-1);
  const parentArtistFolderName = segments.at(-2);

  if (!albumFolderName || !parentArtistFolderName) {
    return null;
  }

  const prefix = `${parentArtistFolderName} - `;

  if (!albumFolderName.toLowerCase().startsWith(prefix.toLowerCase())) {
    return parseStructuredAlbumFolderWithArtist(albumFolderName, parentArtistFolderName);
  }

  const remainder = albumFolderName.slice(prefix.length);
  const standardMatch = remainder.match(/^(?<album>.+?)\s+\((?<year>\d{4}|Unknown Year)\)$/);

  if (standardMatch?.groups) {
    return {
      album: standardMatch.groups.album.trim(),
      artist: parentArtistFolderName.trim(),
      year: parseYear(standardMatch.groups.year)
    };
  }

  const yearAlbumMatch = remainder.match(/^(?<year>\d{4}|Unknown Year) - (?<album>.+)$/);

  if (yearAlbumMatch?.groups) {
    return {
      album: yearAlbumMatch.groups.album.trim(),
      artist: parentArtistFolderName.trim(),
      year: parseYear(yearAlbumMatch.groups.year)
    };
  }

  const match = remainder.match(/^(?<albumType>.+?) - (?<year>\d{4}|Unknown Year) - (?<album>.+)$/);

  if (!match?.groups) {
    return null;
  }

  return {
    album: match.groups.album.trim(),
    albumType: normalizeAlbumType(match.groups.albumType),
    artist: parentArtistFolderName.trim(),
    year: parseYear(match.groups.year)
  };
}

function parseStructuredAlbumFolderWithArtist(albumFolderName: string, parentArtistFolderName: string) {
  const standardMatch = albumFolderName.match(
    /^(?<artist>.+?)\s+-\s+(?<album>.+?)\s+\((?<year>\d{4}|Unknown Year)\)$/
  );

  if (standardMatch?.groups && samePathToken(standardMatch.groups.artist, parentArtistFolderName)) {
    return {
      album: standardMatch.groups.album.trim(),
      artist: standardMatch.groups.artist.trim(),
      year: parseYear(standardMatch.groups.year)
    };
  }

  const legacyMatch = albumFolderName.match(
    /^(?<artist>.+?)\s+-\s+(?:(?<albumType>.+?)\s+-\s+)?(?<year>\d{4}|Unknown Year)\s+-\s+(?<album>.+)$/
  );

  if (!legacyMatch?.groups || !samePathToken(legacyMatch.groups.artist, parentArtistFolderName)) {
    return null;
  }

  return {
    album: legacyMatch.groups.album.trim(),
    albumType: normalizeAlbumType(legacyMatch.groups.albumType),
    artist: legacyMatch.groups.artist.trim(),
    year: parseYear(legacyMatch.groups.year)
  };
}

function samePathToken(left: string, right: string) {
  return pathTokenKey(left) === pathTokenKey(right);
}

function pathTokenKey(value: string) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

export type StructuredPathIdentityReason = "missing-tags" | "placeholder-tags" | "conflicting-tags";

export function parseYear(value: string | undefined) {
  const match = value?.match(/\b(\d{4})\b/);
  return match ? Number(match[1]) : null;
}

export function parsePositiveInteger(value?: string) {
  if (!value) {
    return undefined;
  }

  const parsed = Number.parseInt(value.split("/")[0], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function normalizeAlbumType(value?: string, trackTotal?: number | null) {
  const albumType = (value || "").trim().toLowerCase();

  if (albumType === "compilation") {
    return "Compilation";
  }

  if (albumType === "single") {
    return typeof trackTotal === "number" && trackTotal >= 4 && trackTotal <= 7 ? "EP" : "Single";
  }

  if (albumType === "ep") {
    return "EP";
  }

  return albumType ? titleCaseAlbumType(albumType) : "";
}

export function knownMetadataValue(value: unknown) {
  return typeof value === "string" && value.trim() && !isUnknownMetadataValue(value) ? value.trim() : undefined;
}

export function isUnknownMetadataValue(value: unknown) {
  if (typeof value !== "string") {
    return false;
  }

  const normalized = normalizeForMatch(value, { removeBracketedText: false })
    .replace(/\b(?:\d{4}|unknown year)\b/g, "")
    .trim();

  return !normalized || normalized === "unknown artist" || normalized === "unknown album" || normalized === "unknown track";
}

export function metadataTextDiffers(left: string, right: string) {
  return normalizeForMatch(left, { removeBracketedText: false }) !== normalizeForMatch(right, { removeBracketedText: false });
}

export function hasMeaningfulPathTitleVersion(pathTitle: string, tagTitle: string, albumArtist: string) {
  const match = pathTitle.match(/^(?<base>.+?)\s+\((?<suffix>[^)]*)\)\s*$/);

  if (!match?.groups) {
    return false;
  }

  return (
    normalizeForMatch(match.groups.base, { removeBracketedText: false }) ===
      normalizeForMatch(tagTitle, { removeBracketedText: false }) &&
    !titleSuffixIsNoise(match.groups.base, match.groups.suffix, albumArtist)
  );
}

function titleCaseAlbumType(value: string) {
  return value
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}
