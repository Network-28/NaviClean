import { useState } from "react";
import { Check, Fingerprint, FolderX, Loader2, Search, Undo2 } from "lucide-react";
import type {
  OrganizeIdentificationMatchResult,
  OrganizeSkipResult,
  OrganizeSpotifyMatchResult,
  OrganizeTrustPathResult,
  SpotifyMetadataMatch,
  SpotifyMetadataSearchResult
} from "../../../shared/types";
import { api } from "../../api";
import { isTrackKeepManaged } from "../../lib/format";
import { matchedIdentificationCandidate } from "../../lib/identification-candidates";
import type { OrganizePreviewItem, SpotifyResolvableItem } from "./preview";

export function SpotifyMetadataResolver({
  item,
  disabled,
  onResolved,
  onIdentified,
  onTrusted,
  onSkipped
}: {
  item: SpotifyResolvableItem & Partial<Pick<OrganizePreviewItem, "status">>;
  disabled: boolean;
  onResolved: (result: OrganizeSpotifyMatchResult) => void;
  onIdentified?: (result: OrganizeIdentificationMatchResult) => void;
  onTrusted?: (result: OrganizeTrustPathResult) => void;
  onSkipped?: (result: OrganizeSkipResult) => void;
}) {
  const spotify = useSpotifyMetadataSearch(item, onResolved);
  const [trustBusy, setTrustBusy] = useState(false);
  const [skipBusy, setSkipBusy] = useState(false);
  const [identifyBusy, setIdentifyBusy] = useState<string | null>(null);
  const organizationSkipped = Boolean(item.organizeSkippedAt);
  const matchedCandidate = matchedIdentificationCandidate(item.identification);
  const confirmedCandidateId = matchedCandidate?.confirmed ? matchedCandidate.id : null;
  const suggestedCandidateId = matchedCandidate && !matchedCandidate.confirmed ? matchedCandidate.id : null;

  const confirmIdentification = async (candidateId: string) => {
    if (!onIdentified) {
      return;
    }
    setIdentifyBusy(candidateId);
    spotify.setError(null);
    try {
      const result = await api<OrganizeIdentificationMatchResult>("/organize/identify-match", {
        method: "POST",
        body: JSON.stringify({ localTrackId: item.id, candidateId })
      });
      onIdentified(result);
    } catch (caught) {
      spotify.setError((caught as Error).message);
    } finally {
      setIdentifyBusy(null);
    }
  };

  const trustFolder = async () => {
    if (!onTrusted) {
      return;
    }

    if (!window.confirm("Trust the artist and album inferred from this folder for every review-needed track in the folder?")) {
      return;
    }

    setTrustBusy(true);
    spotify.setError(null);
    try {
      const result = await api<OrganizeTrustPathResult>("/organize/trust-path", {
        method: "POST",
        body: JSON.stringify({ localTrackId: item.id })
      });
      onTrusted(result);
    } catch (caught) {
      spotify.setError((caught as Error).message);
    } finally {
      setTrustBusy(false);
    }
  };

  const setSkipped = async (skipped: boolean) => {
    if (!onSkipped) {
      return;
    }

    if (
      skipped &&
      !window.confirm("Skip this track instead of organizing it with unverified filename or folder metadata?")
    ) {
      return;
    }

    setSkipBusy(true);
    spotify.setError(null);
    try {
      const result = await api<OrganizeSkipResult>("/organize/skip", {
        method: "POST",
        body: JSON.stringify({ localTrackId: item.id, skipped })
      });
      onSkipped(result);
    } catch (caught) {
      spotify.setError((caught as Error).message);
    } finally {
      setSkipBusy(false);
    }
  };

  return (
    <div className="spotify-metadata-resolver">
      {!organizationSkipped && item.identification?.source === "musicbrainz" && Boolean(item.identification.candidates?.length) && (
        <div className={confirmedCandidateId ? "metadata-review-summary identification-confirmed" : "metadata-review-summary"}>
          <span className="status-detail">
            {confirmedCandidateId
              ? "Release confirmed — pick another to change it"
              : suggestedCandidateId && item.status === "metadata-review"
                ? "Matched by fingerprint — not confirmed yet. Click Confirm to use this release"
              : suggestedCandidateId
                ? "Matched by fingerprint"
              : item.identification.candidateSource === "musicbrainz-search"
                ? "Found by MusicBrainz search — confirm the right release"
                : "Identified from the audio fingerprint"}
          </span>
          <div className="identification-candidates">
            {item.identification.candidates?.map((candidate) => (
              <button
                className={
                  candidate.id === confirmedCandidateId
                    ? "secondary-button compact-button identification-candidate selected"
                    : candidate.id === suggestedCandidateId
                      ? "secondary-button compact-button identification-candidate suggested"
                      : "secondary-button compact-button identification-candidate"
                }
                type="button"
                key={candidate.id}
                aria-pressed={candidate.id === confirmedCandidateId}
                disabled={disabled || Boolean(identifyBusy) || candidate.id === confirmedCandidateId}
                onClick={() => void confirmIdentification(candidate.id)}
                title={`MusicBrainz recording ${candidate.recordingId}${candidate.releaseId ? ` · release ${candidate.releaseId}` : ""}`}
              >
                {identifyBusy === candidate.id
                  ? <Loader2 className="spin" size={16} />
                  : candidate.id === confirmedCandidateId
                    ? <Check size={16} />
                    : <Fingerprint size={16} />}
                <span>
                  {candidate.artist} — {candidate.title} · {candidate.album}
                  {candidate.year ? ` (${candidate.year})` : ""}
                  {candidate.trackNumber ? ` · #${candidate.trackNumber}` : ""}
                  {` · ${Math.round(candidate.score * 100)}%`}
                </span>
                {candidate.id === suggestedCandidateId && identifyBusy !== candidate.id && (
                  <span className="identification-confirm-tag">Confirm</span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
      {!isTrackKeepManaged(item.managedBy) && item.metadataConfidence === "path-suggestion" && !organizationSkipped && (
        <div className="metadata-review-summary">
          <span className="status-detail">Suggested from path — not verified</span>
          <strong>
            {item.metadataSuggestion?.artist || item.artist} · {item.metadataSuggestion?.album || item.album}
          </strong>
          {item.metadataSuggestion?.artist && item.metadataSuggestion.album && (
            <button
              className="secondary-button compact-button"
              type="button"
              disabled={disabled || trustBusy || skipBusy || spotify.busy || Boolean(spotify.selectingId)}
              onClick={() => void trustFolder()}
            >
              {trustBusy ? <Loader2 className="spin" size={16} /> : <Check size={16} />}
              <span>{trustBusy ? "Trusting" : "Trust this folder"}</span>
            </button>
          )}
        </div>
      )}
      {organizationSkipped && (
        <div className="metadata-review-summary">
          <span className="status-detail">Saved for later — no file changes will be made</span>
          <button
            className="secondary-button compact-button"
            type="button"
            disabled={disabled || skipBusy || spotify.busy || Boolean(spotify.selectingId)}
            onClick={() => void setSkipped(false)}
          >
            {skipBusy ? <Loader2 className="spin" size={16} /> : <Undo2 size={16} />}
            <span>{skipBusy ? "Retrying" : "Retry organization"}</span>
          </button>
        </div>
      )}
      {!organizationSkipped && (
        <button
          className="secondary-button compact-button"
          type="button"
          disabled={disabled || trustBusy || skipBusy || spotify.busy || Boolean(spotify.selectingId)}
          onClick={() => void setSkipped(true)}
        >
          {skipBusy ? <Loader2 className="spin" size={16} /> : <FolderX size={16} />}
          <span>{skipBusy ? "Skipping" : "Skip track"}</span>
        </button>
      )}
      <SpotifyMetadataToggle disabled={disabled || trustBusy || skipBusy} spotify={spotify} />
      {spotify.error && !spotify.open && <span className="status-detail spotify-metadata-error">{spotify.error}</span>}
      {spotify.open && <SpotifyMetadataSearchPanel spotify={spotify} />}
    </div>
  );
}

export function useSpotifyMetadataSearch(
  item: SpotifyResolvableItem,
  onResolved: (result: OrganizeSpotifyMatchResult) => void
) {
  const knownArtist = /^(?:\[?unknown artist\]?|unknown)$/i.test(item.albumArtist || item.artist)
    ? ""
    : item.albumArtist || item.artist;
  const initialQuery = [knownArtist, item.title].filter(Boolean).join(" ");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [matches, setMatches] = useState<SpotifyMetadataMatch[]>([]);
  const [busy, setBusy] = useState(false);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const search = async (nextQuery = query) => {
    setBusy(true);
    setError(null);
    try {
      const result = await api<SpotifyMetadataSearchResult>(
        `/spotify/tracks/search?trackId=${encodeURIComponent(item.id)}&query=${encodeURIComponent(nextQuery.trim())}`
      );
      setQuery(result.query);
      setMatches(result.matches);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const choose = async (match: SpotifyMetadataMatch) => {
    setSelectingId(match.id);
    setError(null);
    try {
      const result = await api<OrganizeSpotifyMatchResult>("/organize/spotify-match", {
        method: "POST",
        body: JSON.stringify({ localTrackId: item.id, spotifyTrackId: match.id })
      });

      const resolvedItem = result.plan.items.find((candidate) => candidate.id === item.id);
      if (!result.updatedTrackIds.includes(item.id) || resolvedItem?.metadataConfidence !== "spotify") {
        throw new Error("Spotify metadata was returned but the organizer preview did not update. Refresh the preview and try again.");
      }

      setOpen(false);
      setMatches([]);
      onResolved(result);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setSelectingId(null);
    }
  };

  return {
    busy,
    choose,
    error,
    initialQuery,
    matches,
    open,
    query,
    search,
    selectingId,
    setError,
    setOpen,
    setQuery
  };
}

export type SpotifyMetadataSearchState = ReturnType<typeof useSpotifyMetadataSearch>;

export function SpotifyMetadataToggle({ disabled, spotify }: { disabled: boolean; spotify: SpotifyMetadataSearchState }) {
  return (
    <button
      className="secondary-button compact-button"
      type="button"
      disabled={disabled || spotify.busy || Boolean(spotify.selectingId)}
      onClick={() => {
        if (spotify.open) {
          spotify.setOpen(false);
          return;
        }
        spotify.setOpen(true);
        if (spotify.matches.length === 0) {
          void spotify.search(spotify.initialQuery);
        }
      }}
    >
      {spotify.busy || spotify.selectingId ? <Loader2 className="spin" size={16} /> : <Search size={16} />}
      <span>{spotify.open ? "Close Spotify" : "Find on Spotify"}</span>
    </button>
  );
}

export function SpotifyMetadataSearchPanel({
  spotify,
  wide = false
}: {
  spotify: SpotifyMetadataSearchState;
  wide?: boolean;
}) {
  return (
    <div className={wide ? "spotify-metadata-panel unindexed-spotify-panel" : "spotify-metadata-panel"}>
      <form
        className="spotify-metadata-search"
        onSubmit={(event) => {
          event.preventDefault();
          void spotify.search();
        }}
      >
        <input value={spotify.query} onChange={(event) => spotify.setQuery(event.target.value)} placeholder="Artist and track title" />
        <button className="secondary-button compact-button" type="submit" disabled={spotify.busy || !spotify.query.trim()}>
          {spotify.busy ? <Loader2 className="spin" size={16} /> : <Search size={16} />}
          <span>Search</span>
        </button>
      </form>
      <span className="status-detail">Choose the exact release. Matching tracks in this source folder will be corrected together.</span>
      {spotify.error && <span className="status-detail spotify-metadata-error">{spotify.error}</span>}
      {!spotify.busy && !spotify.error && spotify.matches.length === 0 && <span className="status-detail">No Spotify tracks found.</span>}
      <div className="spotify-metadata-results">
        {spotify.matches.map((match) => (
          <button
            className="spotify-metadata-match"
            type="button"
            key={match.id}
            disabled={Boolean(spotify.selectingId)}
            onClick={() => void spotify.choose(match)}
          >
            {match.imageUrl ? <img src={match.imageUrl} alt="" /> : <span className="spotify-metadata-artwork" aria-hidden="true" />}
            <span>
              <strong>{match.name}</strong>
              <small>{match.artists.join(", ")}</small>
              <small>{match.album}{match.releaseYear ? ` (${match.releaseYear})` : ""} · Track {match.trackNumber}</small>
            </span>
            {spotify.selectingId === match.id && <Loader2 className="spin" size={16} />}
          </button>
        ))}
      </div>
    </div>
  );
}
