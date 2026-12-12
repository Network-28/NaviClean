import path from "node:path";
import { isConfirmedIdentityStatus } from "../shared/identity.js";
import type { NavidromeMetadataEnrichment, NavidromeMetadataMatchMethod, TrackFile } from "../shared/types.js";
import {
  fetchNavidromeLibraryTracks,
  searchNavidromeLibraryTrackCandidates,
  type NavidromeLibraryTrack
} from "./navidrome.js";
import {
  buildNavidromeMatchIndex,
  findIndexedNavidromeMatch,
  navidromeCandidateMatchMethod,
  navidromeMatchDescription,
  navidromeRelativePathKey,
  type NavidromeTrackMatch
} from "./navidrome-matching.js";
import type { PrivateSettings } from "./settings.js";
import type { ProgressHandler } from "./scanner.js";

/**
 * Compares a scan against Navidrome's index: each file gets a diagnostic saying whether
 * Navidrome has it, how it was matched, and whether NaviClean already holds a confirmed identity.
 */
export async function compareWithNavidromeIndex(settings: PrivateSettings, tracks: TrackFile[], onProgress?: ProgressHandler) {
  const warnings: string[] = [];

  if (!settings.navidrome.baseUrl || !settings.navidrome.username || !settings.navidrome.password) {
    return {
      tracks: tracks.map((track) =>
        withNavidromeDiagnostic(track, {
          status: "skipped",
          code: "settings-missing",
          message: "The Navidrome index was not checked because its URL, username, or password is missing."
        })
      ),
      warnings: tracks.length
        ? [`Navidrome index: settings missing; skipped comparison for ${tracks.length.toLocaleString()} files.`]
        : warnings
    };
  }

  let navidromeTracks: NavidromeLibraryTrack[];

  try {
    navidromeTracks = await fetchNavidromeLibraryTracks(settings);
  } catch (error) {
    return {
      tracks: tracks.map((track) =>
        withNavidromeDiagnostic(track, {
          status: "skipped",
          code: "api-request-failed",
          message: `The Navidrome index was not checked because the API request failed: ${(error as Error).message}`
        })
      ),
      warnings: [`Navidrome index comparison skipped: ${(error as Error).message}`]
    };
  }

  if (navidromeTracks.length === 0) {
    return {
      tracks: tracks.map((track) =>
        withNavidromeDiagnostic(track, {
          status: "skipped",
          code: "zero-tracks",
          message: "Navidrome returned zero indexed tracks; it was not used as a metadata authority."
        })
      ),
      warnings: ["Navidrome index comparison returned no tracks."]
    };
  }

  const index = buildNavidromeMatchIndex(navidromeTracks);
  let matched = 0;
  let searchFallbackMatched = 0;
  let searchFallbackFailures = 0;
  const unmatchedExamples: string[] = [];
  const unmatchedTracks: Array<{ index: number; track: TrackFile }> = [];
  const enrichedTracks: TrackFile[] = new Array(tracks.length);

  tracks.forEach((track, trackIndex) => {
    const navidromeMatch = findIndexedNavidromeMatch(index, track);

    if (!navidromeMatch) {
      unmatchedTracks.push({ index: trackIndex, track });
      return;
    }

    matched += 1;
    enrichedTracks[trackIndex] = withNavidromeDiagnostic(track, matchedNavidromeDiagnostic(navidromeMatch.method, navidromeTracks.length));
  });

  onProgress?.({ processedFiles: tracks.length - unmatchedTracks.length });
  for (let offset = 0; offset < unmatchedTracks.length; offset += 6) {
    const batch = unmatchedTracks.slice(offset, offset + 6);
    const batchMatches = await Promise.all(
      batch.map(async ({ track }) => {
        try {
          return await findNavidromeSearchFallbackForFile(settings, track);
        } catch {
          if (!hasConfirmedIdentity(track)) {
            searchFallbackFailures += 1;
          }
          return null;
        }
      })
    );

    batch.forEach(({ index: trackIndex, track }, batchIndex) => {
      const navidromeMatch = batchMatches[batchIndex];

      if (!navidromeMatch) {
        if (!hasConfirmedIdentity(track) && unmatchedExamples.length < 5) {
          unmatchedExamples.push(track.relativePath);
        }
        enrichedTracks[trackIndex] = withNavidromeDiagnostic(
          track,
          hasConfirmedIdentity(track)
            ? confirmedIdentityDiagnostic(track, navidromeTracks.length)
            : unmatchedNavidromeDiagnostic(track, navidromeTracks.length)
        );
        return;
      }

      matched += 1;
      searchFallbackMatched += 1;
      enrichedTracks[trackIndex] = withNavidromeDiagnostic(track, matchedNavidromeDiagnostic(navidromeMatch.method, navidromeTracks.length));
    });
    onProgress?.({ processedFiles: tracks.length - unmatchedTracks.length + offset + batch.length });
  }
  const tracksWithUsablePaths = navidromeTracks.filter((track) => track.sourcePathStatus === "usable").length;
  const tracksWithoutPaths = navidromeTracks.filter((track) => track.sourcePathStatus === "missing").length;
  const tracksOutsideLibrary = navidromeTracks.filter((track) => track.sourcePathStatus === "outside-library-root").length;
  const unmatchedDiagnostics = enrichedTracks
    .map((track) => track.navidromeEnrichment)
    .filter((diagnostic): diagnostic is NavidromeMetadataEnrichment => Boolean(diagnostic));
  const noApiMatchCount = unmatchedDiagnostics.filter((diagnostic) => diagnostic.code === "no-api-match").length;
  const possibleStaleScanCount = unmatchedDiagnostics.filter((diagnostic) => diagnostic.code === "possible-stale-scan").length;
  const spotifyConfirmedCount = unmatchedDiagnostics.filter((diagnostic) => diagnostic.code === "spotify-confirmed").length;

  warnings.push(
    `Navidrome index: ${matched.toLocaleString()} matched / ${tracks.length.toLocaleString()} files (${navidromeTracks.length.toLocaleString()} indexed tracks).`
  );

  if (searchFallbackMatched > 0) {
    warnings.push(
      `Navidrome metadata: ${searchFallbackMatched.toLocaleString()} files matched through Navidrome search fallback after the full album catalog did not expose a matching key; these matches succeeded and need no action.`
    );
  }

  if (searchFallbackFailures > 0) {
    warnings.push(
      `Navidrome metadata: search fallback failed for ${searchFallbackFailures.toLocaleString()} unmatched files.`
    );
  }

  if (spotifyConfirmedCount > 0) {
    warnings.push(
      `Navidrome metadata: ${spotifyConfirmedCount.toLocaleString()} files did not match Navidrome and retained user-confirmed Spotify metadata; no action is required.`
    );
  }

  if (tracksWithoutPaths > 0) {
    warnings.push(
      `Navidrome metadata: ${tracksWithoutPaths.toLocaleString()} indexed tracks did not expose a usable path.`
    );
  }

  if (tracksOutsideLibrary > 0) {
    warnings.push(
      `Navidrome metadata: ${tracksOutsideLibrary.toLocaleString()} indexed tracks point outside the configured library root (${path.resolve(settings.naming.libraryPath)}).`
    );
  }

  if (tracksWithUsablePaths < navidromeTracks.length) {
    warnings.push(
      `Navidrome metadata: ${(navidromeTracks.length - tracksWithUsablePaths).toLocaleString()} indexed tracks did not expose a usable path under the library mount.`
    );
  }

  if (noApiMatchCount > 0) {
    warnings.push(
      `Navidrome metadata: ${noApiMatchCount.toLocaleString()} local files did not match any Navidrome API record by absolute path, relative path, filename+size, metadata key, or metadata+size. Review them under Organize > Navidrome unmatched.`
    );
  }

  if (possibleStaleScanCount > 0) {
    warnings.push(
      `Navidrome metadata: ${possibleStaleScanCount.toLocaleString()} organized local files did not match any Navidrome API record by path or metadata+size. If these files were recently moved, rescan Navidrome; otherwise inspect match details for metadata/path differences and review them under Organize > Navidrome unmatched.`
    );
  }

  if (matched < tracks.length && unmatchedExamples.length > 0) {
    warnings.push(`Navidrome unmatched examples: ${unmatchedExamples.join("; ")}`);
  }

  return {
    tracks: enrichedTracks,
    warnings
  };
}

async function findNavidromeSearchFallbackForFile(
  settings: PrivateSettings,
  track: TrackFile
): Promise<NavidromeTrackMatch | null> {
  const result = await searchNavidromeLibraryTrackCandidates(settings, {
    album: track.album,
    albumArtist: track.albumArtist,
    artist: track.artist,
    title: track.title
  });
  const matches = result.tracks.flatMap((candidate): NavidromeTrackMatch[] => {
    const method = navidromeCandidateMatchMethod(track, candidate);
    return method ? [{ track: candidate, method }] : [];
  });

  if (matches.length !== 1) {
    return null;
  }

  return matches[0];
}

function matchedNavidromeDiagnostic(
  matchMethod: NavidromeMetadataMatchMethod,
  indexedTrackCount: number
): NavidromeMetadataEnrichment {
  return {
    status: "matched",
    code: "matched",
    message: `Matched the Navidrome index by ${navidromeMatchDescription(matchMethod)}.`,
    matchMethod,
    indexedTrackCount
  };
}

function withNavidromeDiagnostic(track: TrackFile, navidromeEnrichment: NavidromeMetadataEnrichment): TrackFile {
  return {
    ...track,
    navidromeEnrichment
  };
}

function spotifyConfirmedDiagnostic(indexedTrackCount: number): NavidromeMetadataEnrichment {
  return {
    status: "skipped",
    code: "spotify-confirmed",
    message: "Navidrome did not match this file, so NaviClean retained the user-confirmed Spotify metadata.",
    indexedTrackCount
  };
}

function confirmedIdentityDiagnostic(track: TrackFile, indexedTrackCount: number): NavidromeMetadataEnrichment {
  if (track.metadataConfidence === "spotify") {
    return spotifyConfirmedDiagnostic(indexedTrackCount);
  }
  return {
    status: "skipped",
    code: "identity-confirmed",
    message: "Navidrome did not match this file; NaviClean retained its confirmed identity metadata.",
    indexedTrackCount
  };
}

function hasConfirmedIdentity(track: TrackFile) {
  return isConfirmedIdentityStatus(track.identification?.status);
}

function unmatchedNavidromeDiagnostic(track: TrackFile, indexedTrackCount: number): NavidromeMetadataEnrichment {
  const possibleStaleScan =
    track.targetRelativePath &&
    navidromeRelativePathKey(track.relativePath) === navidromeRelativePathKey(track.targetRelativePath);

  if (possibleStaleScan) {
    return {
      status: "unmatched",
      code: "possible-stale-scan",
      message:
        "Navidrome returned tracks, but none matched this organized local file by path, filename+size, metadata key, or metadata+size. If the file was recently moved, rescan Navidrome; otherwise inspect match details for metadata/path differences.",
      indexedTrackCount
    };
  }

  return {
    status: "unmatched",
    code: "no-api-match",
    message:
      "No Navidrome API record matched this local file by absolute path, relative path, filename+size, metadata key, or metadata+size; NaviClean used local metadata and path inference.",
    indexedTrackCount
  };
}
