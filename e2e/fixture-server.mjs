// Starts the built NaviClean server on a fresh data folder and a small generated library, for the
// browser tests. Needs `npm run build` first and ffmpeg on PATH.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.env.NAVICLEAN_E2E_ROOT;
if (!root) {
  throw new Error("NAVICLEAN_E2E_ROOT is not set; start this through playwright.config.ts.");
}

fs.rmSync(root, { recursive: true, force: true });
const music = path.join(root, "music");
const unsorted = path.join(music, "Downloads", "misc");
fs.mkdirSync(unsorted, { recursive: true });
fs.mkdirSync(path.join(root, "data"), { recursive: true });

function tone(file, frequency, tags) {
  const metadata = Object.entries(tags).flatMap(([key, value]) => ["-metadata", `${key}=${value}`]);
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=4`, ...metadata, file]);
}

// Picard-tagged files are trusted without a lookup, so they are ready to organize offline.
for (const number of [1, 2]) {
  tone(path.join(unsorted, `track${number}.flac`), 300 + number * 100, {
    ARTIST: "Test Artist",
    ALBUMARTIST: "Test Artist",
    ALBUM: "First Album",
    TITLE: `Song ${number}`,
    TRACKNUMBER: String(number),
    TRACKTOTAL: "2",
    DATE: "2021",
    MUSICBRAINZ_TRACKID: `0000000${number}-1111-4111-8111-111111111111`,
    MUSICBRAINZ_ALBUMID: "22222222-2222-4222-8222-222222222222",
    MUSICBRAINZ_RELEASETRACKID: `3333333${number}-3333-4333-8333-333333333333`
  });
}

// Ordinary tags are only hints, so this one waits in Identity review.
tone(path.join(unsorted, "mystery.mp3"), 700, { artist: "Someone Else", album: "Loose Tracks", title: "Mystery", track: "1" });

await import("../dist/server/server/index.js");
