import type { CandidateAudio, CatalogProviderCandidate, DownloadTrack } from "../../shared/types.js";
import { scoreCandidate, type CandidateFacts } from "../engine/scoring.js";
import { sha1 } from "../utils.js";
import type { SlskdFile, SlskdSearchResponse } from "./client.js";

/**
 * Turns Soulseek search responses into scored download candidates. Soulseek results are files
 * in other people's folders, so the title, artist, and album are read from the shared path
 * (".../Artist/Album (2011) [FLAC]/03 - Title.flac"); the length comes from the file itself.
 */

const acceptedFormats = new Set(["flac", "mp3"]);
const maxCandidatesPerPeer = 2;

export function soulseekSearchText(track: DownloadTrack) {
  const artist = track.artists[0] || track.albumArtist;
  return searchWords(`${artist} ${track.title}`);
}

/** Soulseek matches every word against file paths, so punctuation and bracketed extras only hurt. */
export function searchWords(value: string) {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\((?:feat|ft|with|from|remaster|remastered|\d{4})[^)]*\)|\[(?:feat|ft|with|remaster|remastered|\d{4})[^\]]*\]/gi, " ")
    .replace(/\b(?:feat|ft)\.?\s.*$/i, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function soulseekCandidates(track: DownloadTrack, responses: SlskdSearchResponse[], limit: number): CatalogProviderCandidate[] {
  const candidates: CatalogProviderCandidate[] = [];

  responses.forEach((response, rank) => {
    const perPeer: CatalogProviderCandidate[] = [];
    for (const file of response.files ?? []) {
      if (file.isLocked) {
        continue;
      }
      const candidate = candidateFromFile(track, response, file, rank);
      if (candidate) {
        perPeer.push(candidate);
      }
    }
    perPeer.sort(compareSoulseekCandidates);
    candidates.push(...perPeer.slice(0, maxCandidatesPerPeer));
  });

  return candidates.sort(compareSoulseekCandidates).slice(0, limit);
}

/** Best match first; among equally good matches, lossless, then a peer that can send right away. */
export function compareSoulseekCandidates(left: CatalogProviderCandidate, right: CatalogProviderCandidate) {
  const scoreDelta = right.score.overall - left.score.overall;
  if (Math.abs(scoreDelta) > 2) {
    return scoreDelta;
  }
  return (
    Number(right.audio?.lossless ?? false) - Number(left.audio?.lossless ?? false) ||
    Number(right.soulseek?.freeUploadSlot ?? false) - Number(left.soulseek?.freeUploadSlot ?? false) ||
    (left.soulseek?.queueLength ?? 0) - (right.soulseek?.queueLength ?? 0) ||
    (right.audio?.bitrateKbps ?? 0) - (left.audio?.bitrateKbps ?? 0) ||
    (right.soulseek?.uploadSpeed ?? 0) - (left.soulseek?.uploadSpeed ?? 0) ||
    scoreDelta
  );
}

export function soulseekCandidateId(username: string, filename: string) {
  return `soulseek:${sha1(`${username}\n${filename}`).slice(0, 20)}`;
}

function candidateFromFile(track: DownloadTrack, response: SlskdSearchResponse, file: SlskdFile, rank: number) {
  const parsed = parseSharedPath(file.filename);
  const format = (file.extension || parsed.extension).toLowerCase().replace(/^\./, "");
  if (!acceptedFormats.has(format) || !file.size) {
    return null;
  }

  const lossless = format === "flac";
  const durationMs = file.length && file.length > 0 ? file.length * 1000 : undefined;
  const audio: CandidateAudio = { format, lossless };
  const bitrate = file.bitRate || (durationMs ? Math.round((file.size * 8) / (durationMs / 1000) / 1000) : 0);
  if (bitrate > 0) audio.bitrateKbps = bitrate;
  if (file.bitDepth) audio.bitDepth = file.bitDepth;
  if (file.sampleRate) audio.sampleRate = file.sampleRate;

  const facts: CandidateFacts = {
    title: parsed.title,
    artists: parsed.artist ? [parsed.artist] : [],
    album: parsed.album || undefined,
    durationMs,
    rank
  };
  const scored = scoreCandidate(track, facts);
  const score = scored.score;
  // The scorer's channel flags describe YouTube uploaders; for a shared file they only say whether the artist was readable.
  const flags = scored.flags
    .filter((flag) => flag !== "artist-channel")
    .map((flag) => (flag === "third-party" ? "artist-unclear" : flag));
  if (lossless) flags.push("lossless");
  if (response.hasFreeUploadSlot) flags.push("free-slot");

  const candidate: CatalogProviderCandidate = {
    id: soulseekCandidateId(response.username, file.filename),
    providerId: "soulseek",
    title: parsed.title,
    artists: facts.artists,
    channel: response.username,
    url: `slsk://${encodeURIComponent(response.username)}/${encodeURIComponent(file.filename)}`,
    score,
    verified: false,
    flags,
    audio,
    soulseek: {
      username: response.username,
      filename: file.filename,
      size: file.size,
      freeUploadSlot: Boolean(response.hasFreeUploadSlot),
      queueLength: Number(response.queueLength) || 0,
      uploadSpeed: Number(response.uploadSpeed) || 0
    }
  };
  if (facts.album) candidate.album = facts.album;
  if (durationMs) candidate.durationMs = durationMs;
  return candidate;
}

/** Reads artist, album, and title from a shared path such as "@@x\Music\Artist\Album\01 - Title.flac". */
export function parseSharedPath(filename: string) {
  const segments = filename.split(/[\\/]+/).filter(Boolean);
  const base = segments.at(-1) ?? filename;
  const dot = base.lastIndexOf(".");
  const extension = dot > 0 ? base.slice(dot + 1) : "";
  let stem = dot > 0 ? base.slice(0, dot) : base;

  const folders = segments.slice(0, -1);
  // "CD1", "Disc 2" and similar folders sit inside the album folder.
  if (folders.length > 1 && /^(?:cd|dis[ck]|disk)\s*\d+\b/i.test(folders.at(-1) ?? "")) {
    folders.pop();
  }
  const albumFolder = folders.at(-1) ?? "";
  const artistFolder = folders.at(-2) ?? "";

  stem = stem
    .replace(/^\s*(?:\d{1,2}[-.]\s*)?\d{1,3}(?:\s*[-.)_]+\s*|\s+)/, "")
    .replace(/^\s*[a-d]\d{1,2}(?:\s*[-.)_]+\s*|\s+)/i, "")
    .replace(/_/g, " ")
    .trim();

  let artist = "";
  let title = stem;
  const parts = stem.split(/\s+-\s+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    // "Artist - Title" or "Artist - Album - 03 - Title": the artist leads, the title ends it.
    artist = parts[0];
    title = parts.at(-1)!.replace(/^\d{1,3}\s*[-.)]?\s*/, "") || parts.at(-1)!;
  }

  let album = cleanFolderName(albumFolder);
  const albumParts = album.split(/\s+-\s+/);
  if (albumParts.length >= 2) {
    // "Artist - Album (2011)" folders.
    artist ||= albumParts[0].trim();
    album = albumParts.slice(1).join(" - ").trim();
  }
  if (!artist) {
    artist = cleanFolderName(artistFolder);
  }

  return { artist, album, title: title.trim() || stem, extension };
}

function cleanFolderName(value: string) {
  return value
    .replace(/[[({](?:[^\])}]*\b(?:flac|mp3|320|v0|v2|web|cd|vinyl|lossless|16bit|24bit|kbps|khz|\d{4})\b[^\])}]*)[\])}]/gi, " ")
    .replace(/^\s*\d{4}\s*-\s*/, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
