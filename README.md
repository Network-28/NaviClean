# NaviClean

> **Moved:** this project now lives at [github.com/Network-28](https://github.com/Network-28) and its image is `ghcr.io/network-28/naviclean`. The old `ghcr.io/thedinz/naviclean` image no longer gets updates. If you run it, change your container's image (on Unraid: Edit the container, then Repository) to `ghcr.io/network-28/naviclean:latest` and apply. Your settings and data stay as they are.


NaviClean is a Docker-first cleaner and organizer for Navidrome music libraries.
It scans a mounted music library, browses artists, albums, and tracks, previews clean artist/album/track paths, and only unlocks duplicate cleanup after organization is complete.

## 1.0.0 — December 16, 2026

- **Soulseek, built in and optional:** NaviClean can now search Soulseek alongside YouTube and JioSaavn. It's off until you turn it on under **Settings → Downloads → Soulseek** and agree that your library will be shared. NaviClean runs the Soulseek client itself and creates its account, so there's nothing else to install or set up. Only audio and artwork are shared, as a folder called Music; NaviClean's working folders and the recycle bin never are.
- **Lossless downloads:** among matches confident enough to download on their own, a FLAC is tried first and kept as FLAC; MP3s are filed without re-encoding. A FLAC that was converted from a low-bitrate MP3 or AAC fails verification and the next match is tried.
- **Same tags and paths as every download:** a Soulseek file's own tags and artwork are removed. It is tagged from MusicBrainz (or Spotify) with Cover Art Archive (or Spotify) artwork, and moved to its standard place in your library. Soulseek's own copy is deleted straight away, so no downloads folder fills up.
- **Sharing page:** a new menu item shows what other Soulseek users are downloading from you, with progress, speed and totals for the last 7 days.
- **Ports:** Soulseek works without any port setup. For more results, publish TCP port `50300` on the container with the same number on both sides (Compose: uncomment the `50300:50300` line; Unraid: add a port) and forward it on your router.

Nothing changes unless you turn Soulseek on. See [Soulseek](#soulseek-optional-off-by-default) for details.

## 0.7.4 — December 12, 2026

- **Safe stops and updates:** when the container stops, NaviClean finishes the file it's moving or retagging, records what an Organize apply has done so far, and then exits. Run Apply again to finish the rest. Give the container 30 seconds to stop: `stop_grace_period: 30s` in Compose, or `--stop-timeout=30` under **Extra Parameters** on Unraid. Interrupted downloads resume after the restart.
- **Daily backups:** the database and settings are copied to `/data/backups/` once a day, keeping the last 7 (`NAVICLEAN_BACKUP_KEEP` changes the number, `0` turns it off). **Settings → Library & scans → Backups** shows the newest one and has **Back up now**. See [Backups](#backups) for restoring.
- **Faster Organize on large libraries:** responses are compressed, so the Organize plan for a 30,000-track library is about 4 MB instead of 90 MB.
- **Health check and security headers:** Docker and Unraid now show the container as unhealthy if the web server stops answering, and the web UI sends standard browser security headers.
- **Confirm automatic matches:** a track matched by fingerprint shows a **Confirm** button on its suggested release, so tracks no longer get stuck in Identity review with nothing to click.
- **Leftover temp files ignored:** temporary files left by an interrupted retag are no longer picked up by scans, and stale ones are moved to the recycle bin.
- **Downloads:** yt-dlp is now a fixed version in each image, so the same release always downloads the same way.

## 0.7.3 — November 10, 2026

- **Large Organize applies finish:** applying Organize now runs in the background and shows "N of M files" as it goes, so applying a thousand or more tracks no longer stops partway with nothing changed. If you leave and come back, the page picks up the running apply. Other library changes wait until it's done.
- **Every identification candidate:** the fingerprint and MusicBrainz candidates for a track are all listed in a scrolling box instead of stopping at six, and MusicBrainz search now returns up to 15 albums. Tracks matched by search before this release may need searching again to see the longer list.
- **Collisions pick the better file for you:** when an Organize move would land on a file that's already there, the lower-quality copy is pre-selected for the recycle bin and the other is labelled "Best quality". You can still change the choice.

## 0.7.2 — October 17, 2026

- **Faster Spotify matches in Organize:** picking a track from **Find on Spotify** no longer waits for the background Spotify request budget, so it doesn't stall after a dozen or so tracks. Fingerprinting the matched folder now happens after the page updates, so you can move straight on to the next track.
- **New logo:** a broom sweeping a music note into a dustpan, in the app, browser tab and Unraid template.

## 0.7.1 — October 13, 2026

- **Clearer release confirmation in Organize:** after you confirm a MusicBrainz release for a track, the chosen release is marked with a check and the panel turns green, with the other candidates still available if you want to switch. Before, a successful confirmation could look like nothing had happened.

## 0.7.0 — October 9, 2026

- **Native download engine:** Discover now searches MusicBrainz. Request an album or single tracks and NaviClean searches YouTube and JioSaavn, scores every result (penalising live, remix, cover, karaoke, sped-up, and re-upload versions; favouring official artist and Topic uploads), and downloads at score ≥ 80. Scores of 55–80 wait in a **Review** queue; anything lower goes to **Wanted**.
- **Verification and quarantine:** every download must meet a per-codec bitrate floor, match the release track's length, and (with AcoustID on) fingerprint as the same song. A failing source is quarantined for that track and the next candidate is tried.
- **Wanted, Following, Upgrades:** failed tracks are re-searched in the background (1 h, 6 h, 1 day, 3 days, then weekly). Follow artists to be told about new albums, EPs, and singles, optionally downloading them automatically. Upgrades lists lossy files below your quality floor and replaces them with verified better copies; originals go to the recycle bin.
- **Smarter identification:** files already carrying MusicBrainz IDs (Picard, beets) are trusted without a lookup; files fingerprinting cannot place are searched on MusicBrainz by tags, per album folder, and wait for confirmation. AcoustID answers are cached.
- **Full MusicBrainz tags:** organizing and downloading write Picard-standard recording, release, release-group, artist, and release-track IDs for FLAC/Ogg/Opus, MP3 (including the UFID recording frame), and M4A.
- **Faster, safer runtime:** scans reuse cached tags for unchanged files, read in parallel, and can be cancelled. All state lives in SQLite (`/data/naviclean.db`; old JSON files are imported once and kept as `*.migrated`). Download jobs and sign-in sessions survive restarts, failed sign-ins are throttled, and the default `admin`/`admin` password must be changed at first sign-in.
- **Redesigned UI:** grouped navigation with live badges, a live activity bar driven by server-sent events, and new Discover, Downloads, Following, Upgrades, and sectioned Settings pages.

## Also in 0.7.0 — September 14, 2026

- **Identity before organization:** optional AcoustID/MusicBrainz fingerprint matching, release selection, reusable confirmed identities, and canonical tag writing before moves. TrackKeep identities and prior user confirmations remain authoritative; Spotify matching can be switched off.
- **Clearer dashboard and scan controls:** Library overview shows Tracks, Duplicate groups, Pending moves, and Identity review, with a three-step Cleanup workflow. Identity review counts tracks awaiting identity confirmation; Organize's broader **Needs action** filter also includes ready moves, conflicts, and missing files. The **Index & scans** panel separates NaviClean's **Run scan** from Navidrome's **Quick scan** and **Full scan**.
- **Simpler Organize review:** identity-focused filters, a combined current/proposed path column, an **Apply** button with the ready count, and collapsible index notes. Additional filters are under **More filters**, and selection actions appear when needed.
- **Better setup and cleanup states:** Discover links to Settings when Spotify is off or lacks credentials; Empty Folders and Non-Music Files show library-access errors instead of misleading empty results. Duplicate blockers, Diagnostics controls, and Trash selection/empty states are less cluttered.
- **Settings and navigation improvements:** configuration status labels, a sticky save bar with unsaved-change feedback, dark-mode fixes, a tablet navigation rail, a mobile menu, and a scrollable sidebar for short screens. Branch labels now come from the build instead of always showing `main`.
- **Runtime and planning:** Docker now includes Chromaprint's `fpcalc`; the [UI roadmap](docs/ui-roadmap.md) records the design review that preceded the UI work. Its original planning status and some proposed controls predate the implementation described here.

## Current defaults

- Web UI: `http://localhost:8080`
- First sign-in: `admin` / `admin`, after which NaviClean requires a new password
- Config volume: `/data`
- Music volume: `/music`
- Runtime user: `PUID=1000`, `PGID=1000`
- Reverse proxy: `NAVICLEAN_TRUST_PROXY=1`, `NAVICLEAN_SECURE_COOKIES=auto`, `NAVICLEAN_COOKIE_SAMESITE=lax`
- Advanced diagnostics: `NAVICLEAN_ADVANCED_DIAGNOSTICS=1` shows the internal Diagnostics page and enables its matching-inspection API routes
- Image: `ghcr.io/network-28/naviclean:latest`

## Docker Compose

```yaml
services:
  naviclean:
    image: ghcr.io/network-28/naviclean:latest
    container_name: naviclean
    restart: unless-stopped
    stop_grace_period: 30s
    ports:
      - "${NAVICLEAN_PORT:-8080}:8080"
    environment:
      PUID: ${PUID:-1000}
      PGID: ${PGID:-1000}
      NAVICLEAN_DATA_DIR: /data
      NAVICLEAN_MUSIC_DIR: /music
      NAVICLEAN_TRUST_PROXY: ${NAVICLEAN_TRUST_PROXY:-1}
      NAVICLEAN_SECURE_COOKIES: ${NAVICLEAN_SECURE_COOKIES:-auto}
      NAVICLEAN_COOKIE_SAMESITE: ${NAVICLEAN_COOKIE_SAMESITE:-lax}
      NAVICLEAN_ADVANCED_DIAGNOSTICS: ${NAVICLEAN_ADVANCED_DIAGNOSTICS:-0}
    volumes:
      - ${NAVICLEAN_DATA_PATH:-./data}:/data
      - ${NAVICLEAN_MUSIC_PATH:-./music}:/music
```

For Unraid, set `PUID=99` and `PGID=100` so NaviClean can write to `/mnt/user/appdata/naviclean` and the mounted music share.

When the container stops, NaviClean finishes the file it's moving or retagging, records what an Organize apply has done so far, and then exits; an unfinished apply can be run again to finish. Docker waits only 10 seconds by default, so give it more time: `stop_grace_period: 30s` in Compose, or `--stop-timeout=30` under **Extra Parameters** on Unraid (Advanced View). The image's health check calls `/healthz`, so Docker and Unraid show the container as unhealthy if the web server stops answering.

## Backups

NaviClean backs up its database and settings once a day into `/data/backups/<date>/` and keeps the last 7 (set `NAVICLEAN_BACKUP_KEEP` to change the number, or `0` to turn daily backups off). **Settings → Library & scans → Backups** shows the newest one and has **Back up now**. Backups contain your saved Navidrome password and API keys, like the rest of `/data`.

To restore: stop the container, copy `naviclean.db` and `settings.json` from the backup folder over the ones in `/data`, delete `naviclean.db-wal` and `naviclean.db-shm` in `/data` if they exist, and start the container.

## Naming model

NaviClean keeps one stable standard naming contract:

- Artist folder: `{Album Artist Name}`
- Standard track: `{Album Artist Name} - {Album Title} ({Release Year})/{Album Artist Name} - {Album Title} ({Release Year}) - {track:00} - {Track Title}`
- Multi-disc track: `{Album Artist Name} - {Album Title} ({Release Year})/{Album Artist Name} - {Album Title} ({Release Year}) - {medium:00}-{track:00} - {Track Title}`

NaviClean appends the original extension before planning moves. A normal standard target path looks like `Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track`. Missing release years are written as `Unknown Year`. The layout is fixed (only the library and recycle-bin paths are configurable), and the rendered target path is canonical, so a different year, folder name, or filename is treated as organization work instead of being accepted as close enough.

## Audio identification setup

In **Settings → Audio identification**, enable **AcoustID / MusicBrainz** and enter an AcoustID application API key. Lookup is off by default. The key can also be supplied through `ACOUSTID_API_KEY` when initializing settings; enabling lookup remains a separate setting. Docker includes `fpcalc`; local installations need it available on `PATH` for fingerprinting.

| Setting | Default | Behavior |
| --- | --- | --- |
| AcoustID / MusicBrainz | Off | Looks up audio fingerprints for recording and release candidates when enabled with an API key. |
| Embedded tags as hints | On | Allows ordinary tags to supply search hints. |
| Paths as hints | On | Allows filenames and folders to supply search hints. |
| Accept unique fingerprint + release matches | On | Accepts a unique qualifying recording/release match, including release consensus among tracks in a folder. |
| Require review before file changes | On | Keeps automatically matched tracks in identity review until confirmed. |

Spotify matching has its own **Enable Spotify matching** switch under **Settings → Spotify catalog**. It defaults to on, but needs a client ID and secret to search. Discover shows a setup prompt and an **Open Settings** action when it is disabled or unconfigured. Settings labels report configuration state; use the connection test actions to check connectivity.

## Recommended workflow

Existing library files are organized only after their identity is confirmed. TrackKeep tags and prior user decisions are authoritative. When enabled, NaviClean calculates a Chromaprint fingerprint with `fpcalc`, asks AcoustID for MusicBrainz recording and release candidates, and requires ambiguous releases to be selected in Organize. Unique fingerprint-and-release matches can be accepted automatically, while the safer default still requires confirmation before file changes. Ordinary embedded tags, filenames, and folders are optional search hints rather than identity authority. Confirmed decisions are stored by audio fingerprint so they survive file moves, retagging, and compatible format changes.

Spotify matching is optional and has an explicit Settings switch. Each Organize row can search Spotify using the available hints; metadata is used only after the user chooses a result. Navidrome is used for index diagnostics, artwork, and scan coordination, but its cached copy of local tags does not replace confirmed NaviClean metadata.

Use this flow when cleaning a mounted Navidrome library:

1. On **Dashboard → Index & scans**, run **Full scan** for Navidrome and wait for it to finish. Configure the Navidrome connection in Settings to use these controls, or start the scan in Navidrome itself.
2. Select **Run scan** beside **NaviClean library scan**. This reads the mounted library, fingerprints unidentified audio when AcoustID/MusicBrainz is enabled, and checks Navidrome index status. NaviClean and Navidrome scans update separate catalogs.
3. Open **Organize**, preview changes, and resolve **Identity review** rows by confirming a MusicBrainz release or choosing a Spotify result. A MusicBrainz release confirmation also applies to fingerprinted tracks in the same folder that have a candidate for that release. Review the refreshed current/proposed paths, resolve conflicts/missing files, and select **Apply** for ready items. NaviClean stream-copies the audio into a safely retagged file, preserving other embedded tags and artwork, before moving it to the canonical path. If tag writing fails, the original stays in place and the move is not applied.
4. Run a full Navidrome scan/sync again so Navidrome sees the new paths and any new tags.
5. Run a fresh NaviClean scan before doing another organization or duplicate-cleanup pass.

This keeps NaviClean and Navidrome looking at the same library state. Navidrome can report stale paths after a large move until its next scan; those index notes do not override confirmed NaviClean identity or naming metadata.

## Spotify catalog discovery

The Discover page can connect to Spotify with client credentials, search catalog artists, show album discographies beside local library coverage, and stage missing album tracks for provider download. Users can select an album's full track list; provider discovery runs in bounded batches and reports checked/total progress as each batch completes. Spotify is used for metadata and artwork only; downloads come from configured external providers and require the user to confirm they are authorized to download the selected tracks. YouTube downloads share one global queue, wait at least 10 seconds between tracks, and pause for 2 minutes after every 5 attempts. Active jobs continue on the server if the user leaves Discover, and the page reconnects after navigation or a refresh. The Docker image includes `ffmpeg` and current `yt-dlp` for YouTube/JioSaavn provider jobs.

Provider downloads default to Ogg Opus with a 192 kbps quality cap. Settings offers 160, 192, and 256 kbps Opus caps. These are maximums: valid provider audio below the selected bitrate is kept at source quality instead of being upconverted, while audio above the cap is normalized with `libopus`. If Opus cannot be written because of an audio-format, encoder, ffmpeg, header, or postprocessing failure, NaviClean retries the same source as MP3 by default. MP3 fallback can be disabled or set to 192, 256, or 320 kbps (320 kbps by default), uses `libmp3lame`, and writes ID3v2.3 metadata.

NaviClean provider downloads use the same standard target-path renderer as the organizer and dual-write TrackKeep Identity Tags v1 in the current `trackkeep:*` namespace and the legacy `spotifybu:*` namespace. The fields are `track_id`, `track_uri`, `album_id`, `isrc`, and `identity_version`. Those tags let later scans recognize files as TrackKeep-managed so NaviClean does not keep re-organizing provider downloads, even after a file is moved or renamed. NaviClean reads either namespace in canonical colon, underscore, Apple/iTunes freeform, and ID3/native forms, case-insensitively. It also recognizes M4A comment JSON beginning with `TrackKeep identity ` or the legacy `SpotifyBU identity ` prefix. The legacy namespace and prefix remain supported solely for compatibility with files and companion releases from before the TrackKeep rename. Opus files use Navidrome-compatible Vorbis comments and embed cover art as `METADATA_BLOCK_PICTURE`; the large picture block is passed to ffmpeg through a temporary ffmetadata file so it does not consume command-line argument space.

## Download engine

Requests come from Discover (MusicBrainz, or Spotify when configured), Following, Wanted, and Upgrades. Each track moves through search → score → download → verify → tag → import, and every step streams to the Downloads page live. Settings → Downloads controls the auto-accept and review scores, verification checks, per-codec bitrate floors, source order, Wanted interval, and follow checks. Only download music you are authorized to access; each request asks you to confirm this.

## Soulseek (optional, off by default)

The Docker image includes a Soulseek client ([slskd](https://github.com/slskd/slskd), AGPL-3.0, unmodified; its license is at `/opt/slskd/LICENSE` in the image). NaviClean runs it for you: it starts only after you turn Soulseek on under **Settings → Downloads → Soulseek**, creates its own Soulseek account, listens on `127.0.0.1` with a key NaviClean generates, and stops when you turn it off or the container stops. There is no separate web UI or setup.

Soulseek works by sharing, so turning it on shares your music library, read-only, with other Soulseek users as a folder called `Music`. Only audio and artwork files are shared; NaviClean's working folders and the recycle bin never are. Other users can see your IP address. **Sharing** in the menu lists what others are downloading from you. Uploads are capped at 2 at a time and 1,024 KiB/s (about 8 Mbit/s) in total by default, so they leave room for a media server on the same connection; change both under Settings.

Soulseek results are scored like YouTube and JioSaavn results, from the folder and file names and the file's length. Among matches that are confident enough to download on their own, a FLAC is tried before lossy files. FLAC files stay FLAC and MP3s are not re-encoded; a FLAC that turns out to be converted from a low-bitrate MP3 or AAC fails verification and the next candidate is tried. Every download then goes through the same steps as other sources: its own tags and artwork are removed, it is tagged from MusicBrainz (or Spotify) with Cover Art Archive (or Spotify) artwork, and it is moved into your library. Nothing collects in a downloads folder: Soulseek's copy is removed as soon as the file is moved, and its working folders under `/data/soulseek` are emptied regularly.

It works without any port setup. For more results, publish TCP port `50300` on the container with the same number on both sides (`-p 50300:50300`; Unraid: add a port) and forward it on your router. If you must use a different number, set `NAVICLEAN_SOULSEEK_PORT` to it and publish that number on both sides too.

## Library artwork

When Navidrome connection settings are saved, NaviClean uses the local Navidrome Subsonic API to resolve artist and album artwork for Library cards. Artwork is proxied through NaviClean so browser image requests use the existing NaviClean session instead of exposing Navidrome tokens. Cards fall back to generated identity tiles when Navidrome is not configured or does not return artwork.

## Audio conversion

The Convert page groups the latest scan catalog by source extension and lets you convert selected tracks to MP3, FLAC, M4A, Opus, Ogg, or WAV with `ffmpeg`. Conversions stay inside the configured music library, write to a temporary output first, delete the original only after a successful conversion, and trigger a fresh NaviClean scan when the job completes.

## Local development

```bash
npm install
npm run dev
```

The Vite UI runs on `5173` and proxies API requests to the server on `8080`. Install `ffmpeg` for retagging/conversion and Chromaprint's `fpcalc` for audio identification.

The UI branch label uses `VITE_APP_BRANCH` when supplied, otherwise Vite reads the current Git branch (falling back to `unknown`). GitHub Docker builds supply the ref name automatically. For a manual Docker build, pass `--build-arg VITE_APP_BRANCH=dev` to label a development image.

## Safety

Cleanup is staged: scan first, organize second, then review duplicates. The Library page can also move selected artists, albums, or tracks to the recycle bin. Duplicate cleanup stays locked while organization has pending moves, conflicts, or missing files, but target collisions that match duplicate candidates are allowed through so the duplicate review can break the loop. The organize preview also shows collision candidates with quality details and can move a selected blocker to the recycle bin. Duplicate groups require the same organized album identity, disc/track number, title/version text, and duration or ISRC. Removed files are moved into the configured recycle bin path, preserving their relative path under a timestamped folder, and can be reviewed or permanently emptied from the Trash page.

## References

- Navidrome Subsonic API compatibility: <https://www.navidrome.org/docs/developers/subsonic-api/>
