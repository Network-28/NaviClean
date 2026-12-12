import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TrackFile } from "../src/shared/types.js";
import { trustPathMetadataForFolder } from "../src/server/metadata-review.js";
import { setTrackOrganizationSkipped } from "../src/server/organize-skip.js";
import { applyOrganizePlan, buildOrganizePlan, targetForTrack, trackNeedsMove, trashOrganizeCandidate, trashOrganizeCandidates } from "../src/server/organizer.js";
import type { PrivateSettings } from "../src/server/settings.js";

test("standard mode uses the clean artist album year layout", () => {
  const target = targetForTrack(track(), settings());

  assert.equal(
    target.targetRelativePath,
    "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3"
  );
});

test("standard mode includes disc number for multi-disc albums", () => {
  const target = targetForTrack(track({ discNumber: 2, discTotal: 2 }), settings());

  assert.equal(
    target.targetRelativePath,
    "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 02-03 - Track.mp3"
  );
});

test("standard mode keeps disc one tracks in standard numbering", () => {
  const target = targetForTrack(track({ discNumber: 1, discTotal: 2 }), settings());

  assert.equal(
    target.targetRelativePath,
    "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3"
  );
});

test("custom naming templates are ignored", () => {
  const target = targetForTrack(
    track({ albumType: "single", trackTotal: 5 }),
    settings({
    })
  );

  assert.equal(
    target.targetRelativePath,
    "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3"
  );
});

test("standard folder with a different local year needs organization", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const standardRelativePath = "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3";
    const sourcePath = path.join(root, ...standardRelativePath.split("/"));
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "audio");

    const plan = await buildOrganizePlan(
      [
        track({
          absolutePath: sourcePath,
          relativePath: standardRelativePath,
          year: 2025
        })
      ],
      settings({
        libraryPath: root,
      })
    );

    assert.equal(plan.summary.ready, 1);
    assert.equal(plan.summary.same, 0);
    assert.equal(plan.items[0]?.status, "ready");
    assert.equal(
      plan.items[0]?.targetRelativePath,
      "Artist/Artist - Album Name (2025)/Artist - Album Name (2025) - 03 - Track.mp3"
    );
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("standard folder with inferred year needs organization when metadata year is unknown", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const standardRelativePath =
      "Journey Worship Co/Journey Worship Co. - Come to the Lord (2021)/Journey Worship Co. - Come to the Lord (2021) - 01 - Come to the Lord.mp3";
    const sourcePath = path.join(root, ...standardRelativePath.split("/"));
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "audio");

    const plan = await buildOrganizePlan(
      [
        track({
          absolutePath: sourcePath,
          relativePath: standardRelativePath,
          artist: "Journey Worship Co.",
          albumArtist: "Journey Worship Co.",
          album: "Come to the Lord",
          title: "Come to the Lord",
          trackNumber: 1,
          year: null
        })
      ],
      settings({
        libraryPath: root,
      })
    );

    assert.equal(plan.summary.ready, 1);
    assert.equal(plan.summary.same, 0);
    assert.equal(plan.items[0]?.status, "ready");
    assert.equal(
      plan.items[0]?.targetRelativePath,
      "Journey Worship Co/Journey Worship Co. - Come to the Lord (Unknown Year)/Journey Worship Co. - Come to the Lord (Unknown Year) - 01 - Come to the Lord.mp3"
    );
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("TrackKeep-managed file is not organized only because its path differs", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const sourceRelativePath = "Moved Somewhere/Track Copy.mp3";
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "audio");

    const plan = await buildOrganizePlan(
      [
        track({
          absolutePath: sourcePath,
          relativePath: sourceRelativePath,
          managedBy: "trackkeep"
        })
      ],
      settings({
        libraryPath: root,
      })
    );

    assert.equal(plan.summary.ready, 0);
    assert.equal(plan.summary.same, 1);
    assert.equal(plan.items[0]?.status, "same");
    assert.equal(plan.items[0]?.managedBy, "trackkeep");
    assert.equal(plan.items[0]?.message, "Managed by TrackKeep");
    assert.equal(
      plan.items[0]?.targetRelativePath,
      "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3"
    );
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("legacy SpotifyBU-managed file receives TrackKeep organization protection", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const sourceRelativePath = "Legacy Downloads/Track Copy.mp3";
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "audio");

    const plan = await buildOrganizePlan(
      [track({ absolutePath: sourcePath, relativePath: sourceRelativePath, managedBy: "spotifybu" })],
      settings({ libraryPath: root })
    );

    assert.equal(plan.summary.ready, 0);
    assert.equal(plan.summary.same, 1);
    assert.equal(plan.items[0]?.managedBy, "trackkeep");
    assert.equal(plan.items[0]?.message, "Managed by TrackKeep");
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("TrackKeep and legacy SpotifyBU files reject path metadata trust", () => {
  for (const managedBy of ["trackkeep", "spotifybu"] as const) {
    const managedTrack = track({
      managedBy,
      metadataConfidence: "path-suggestion",
      metadataSuggestion: {
        artist: "Artist",
        albumArtist: "Artist",
        album: "Album Name",
        title: "Track",
        trackNumber: 3,
        discNumber: 1,
        year: 2026
      }
    });

    assert.throws(
      () => trustPathMetadataForFolder(settings(), [managedTrack], managedTrack.id),
      /TrackKeep-managed files do not use path metadata trust/
    );
  }
});

test("trusting an ordinary folder never trusts managed tracks in that folder", () => {
  const suggestion = {
    artist: "Artist",
    albumArtist: "Artist",
    album: "Album Name",
    title: "Track",
    trackNumber: 3,
    discNumber: 1,
    year: 2026
  };
  const tracks = [
    track({
      id: "ordinary",
      relativePath: "Incoming/ordinary.mp3",
      metadataConfidence: "path-suggestion",
      organizeSkippedAt: "2026-07-18T12:00:00.000Z",
      metadataSuggestion: suggestion
    }),
    track({
      id: "trackkeep",
      relativePath: "Incoming/trackkeep.mp3",
      managedBy: "trackkeep",
      metadataConfidence: "path-suggestion",
      metadataSuggestion: suggestion
    }),
    track({
      id: "legacy",
      relativePath: "Incoming/legacy.mp3",
      managedBy: "spotifybu",
      metadataConfidence: "path-suggestion",
      metadataSuggestion: suggestion
    })
  ];

  const result = trustPathMetadataForFolder(settings(), tracks, "ordinary");

  assert.deepEqual(result.updatedTrackIds, ["ordinary"]);
  assert.equal(result.tracks[0]?.metadataConfidence, "trusted-path");
  assert.equal(result.tracks[0]?.organizeSkippedAt, undefined);
  assert.equal(result.tracks[1]?.metadataConfidence, "path-suggestion");
  assert.equal(result.tracks[2]?.metadataConfidence, "path-suggestion");
});

test("trusting a folder confirms its identity immediately, without waiting for a rescan", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const sourceRelativePath = "Artist/Album Name/03 - Track.mp3";
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "audio");
    const testSettings = settings({ libraryPath: root });
    const pathTrack = track({
      id: "path-only",
      absolutePath: sourcePath,
      relativePath: sourceRelativePath,
      metadataConfidence: "path-suggestion",
      metadataSuggestion: { artist: "Artist", albumArtist: "Artist", album: "Album Name", title: "Track", trackNumber: 3, discNumber: 1, year: 2026 },
      identification: { status: "candidate-only", source: "local-path", message: "Path hints only." },
      issues: ["Path-derived artist or album requires metadata review"]
    });

    const before = await buildOrganizePlan([pathTrack], testSettings);
    assert.equal(before.items[0]?.status, "metadata-review");

    const trusted = trustPathMetadataForFolder(testSettings, [pathTrack], "path-only");
    const after = await buildOrganizePlan(trusted.tracks, testSettings);

    assert.equal(trusted.tracks[0]?.identification?.status, "user-confirmed");
    assert.deepEqual(trusted.tracks[0]?.issues, []);
    assert.equal(after.items[0]?.status, "ready");
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("normal file without TrackKeep identity keeps existing organization behavior", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const sourceRelativePath = "Incoming/Track Copy.mp3";
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "audio");

    const plan = await buildOrganizePlan(
      [
        track({
          absolutePath: sourcePath,
          relativePath: sourceRelativePath
        })
      ],
      settings({
        libraryPath: root,
      })
    );

    assert.equal(plan.summary.ready, 1);
    assert.equal(plan.summary.same, 0);
    assert.equal(plan.items[0]?.status, "ready");
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("a skipped metadata-review track is saved for later and excluded from organization", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const sourceRelativePath = "Incoming/Track Copy.mp3";
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "audio");
    const skippedTrack = track({
      absolutePath: sourcePath,
      relativePath: sourceRelativePath,
      metadataConfidence: "path-suggestion",
      organizeSkippedAt: "2026-07-18T12:00:00.000Z"
    });
    const plan = await buildOrganizePlan([skippedTrack], settings({ libraryPath: root }));

    assert.equal(plan.items[0]?.status, "skipped");
    assert.equal(plan.items[0]?.message, "Skipped by user");
    assert.equal(plan.summary.skipped, 1);
    assert.equal(plan.summary.ready, 0);
    assert.equal(plan.summary.metadataReview, 0);
    assert.equal(trackNeedsMove({ ...skippedTrack, targetPath: path.join(root, "different.mp3") }), false);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("a skipped track still reports a missing source while remaining browseable as skipped", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));
  const missingPath = path.join(root, "Incoming", "Missing.mp3");

  try {
    const plan = await buildOrganizePlan(
      [track({ absolutePath: missingPath, relativePath: "Incoming/Missing.mp3", organizeSkippedAt: "2026-07-18T12:00:00.000Z" })],
      settings({ libraryPath: root })
    );

    assert.equal(plan.items[0]?.status, "missing-source");
    assert.equal(plan.summary.missing, 1);
    assert.equal(plan.summary.skipped, 1);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("every track can be skipped and retried without mutating the original catalog track", () => {
  const original = track({ metadataConfidence: "path-suggestion" });
  const skipped = setTrackOrganizationSkipped([original], original.id, true, new Date("2026-07-18T12:00:00.000Z"));

  assert.equal(skipped.tracks[0]?.organizeSkippedAt, "2026-07-18T12:00:00.000Z");
  assert.equal(original.organizeSkippedAt, undefined);
  assert.deepEqual(skipped.updatedTrackIds, [original.id]);

  const retried = setTrackOrganizationSkipped(skipped.tracks, original.id, false);
  assert.equal(retried.tracks[0]?.organizeSkippedAt, undefined);
  assert.equal(retried.skipped, false);

  const embedded = setTrackOrganizationSkipped([track({ metadataConfidence: "embedded" })], "track-1", true);
  assert.ok(embedded.tracks[0]?.organizeSkippedAt);

  const trackKeep = setTrackOrganizationSkipped([track({ managedBy: "trackkeep" })], "track-1", true);
  assert.ok(trackKeep.tracks[0]?.organizeSkippedAt);
});

test("skipped TrackKeep tracks appear in the skipped plan", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));
  const relativePath = "TrackKeep Downloads/Managed.mp3";
  const absolutePath = path.join(root, ...relativePath.split("/"));

  try {
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, "audio");
    const skipped = track({
      absolutePath,
      relativePath,
      managedBy: "trackkeep",
      organizeSkippedAt: "2026-07-18T12:00:00.000Z"
    });
    const plan = await buildOrganizePlan([skipped], settings({ libraryPath: root }));

    assert.equal(plan.items[0]?.status, "skipped");
    assert.equal(plan.summary.skipped, 1);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("TrackKeep-managed missing source still reports the hard error", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const sourceRelativePath = "TrackKeep Downloads/Missing Track.mp3";
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));

    const plan = await buildOrganizePlan(
      [
        track({
          absolutePath: sourcePath,
          relativePath: sourceRelativePath,
          managedBy: "trackkeep"
        })
      ],
      settings({
        libraryPath: root,
      })
    );

    assert.equal(plan.summary.ready, 0);
    assert.equal(plan.summary.same, 0);
    assert.equal(plan.summary.missing, 1);
    assert.equal(plan.items[0]?.status, "missing-source");
    assert.equal(plan.items[0]?.message, "Source file is missing");
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("duplicate source blocked by an existing organized target does not count as a conflict", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const targetRelativePath = "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3";
    const sourceRelativePath = "Unsorted/Track Copy.mp3";
    const targetPath = path.join(root, ...targetRelativePath.split("/"));
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(targetPath, "audio-one");
    await fs.writeFile(sourcePath, "audio-two");

    const plan = await buildOrganizePlan(
      [
        track({
          id: "organized",
          absolutePath: targetPath,
          relativePath: targetRelativePath
        }),
        track({
          id: "copy",
          absolutePath: sourcePath,
          relativePath: sourceRelativePath
        })
      ],
      settings({
        libraryPath: root,
      })
    );

    assert.equal(plan.summary.conflicts, 0);
    assert.equal(plan.summary.duplicateTargets, 1);
    const duplicateItem = plan.items.find((item) => item.id === "copy");
    assert.equal(duplicateItem?.status, "duplicate-target");
    assert.equal(duplicateItem?.collision?.duplicateKeyMatches, true);
    assert.equal(duplicateItem?.collision?.candidates.length, 2);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("multiple duplicate sources for an empty target do not count as conflicts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const firstRelativePath = "Unsorted/Track One.mp3";
    const secondRelativePath = "More/Track Two.mp3";
    const firstPath = path.join(root, ...firstRelativePath.split("/"));
    const secondPath = path.join(root, ...secondRelativePath.split("/"));
    await fs.mkdir(path.dirname(firstPath), { recursive: true });
    await fs.mkdir(path.dirname(secondPath), { recursive: true });
    await fs.writeFile(firstPath, "audio-one");
    await fs.writeFile(secondPath, "audio-two");

    const plan = await buildOrganizePlan(
      [
        track({
          id: "first-copy",
          absolutePath: firstPath,
          relativePath: firstRelativePath
        }),
        track({
          id: "second-copy",
          absolutePath: secondPath,
          relativePath: secondRelativePath
        })
      ],
      settings({
        libraryPath: root,
      })
    );

    assert.equal(plan.summary.ready, 0);
    assert.equal(plan.summary.conflicts, 0);
    assert.equal(plan.summary.duplicateTargets, 2);
    assert.deepEqual(new Set(plan.items.map((item) => item.status)), new Set(["duplicate-target"]));
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("target collisions that duplicate cleanup cannot match still count as conflicts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const firstRelativePath = "Unsorted/Track One.mp3";
    const secondRelativePath = "More/Track Two.mp3";
    const firstPath = path.join(root, ...firstRelativePath.split("/"));
    const secondPath = path.join(root, ...secondRelativePath.split("/"));
    await fs.mkdir(path.dirname(firstPath), { recursive: true });
    await fs.mkdir(path.dirname(secondPath), { recursive: true });
    await fs.writeFile(firstPath, "audio-one");
    await fs.writeFile(secondPath, "audio-two");

    const plan = await buildOrganizePlan(
      [
        track({
          id: "short-copy",
          absolutePath: firstPath,
          relativePath: firstRelativePath,
          duration: 180
        }),
        track({
          id: "long-copy",
          absolutePath: secondPath,
          relativePath: secondRelativePath,
          duration: 240
        })
      ],
      settings({
        libraryPath: root,
      })
    );

    assert.equal(plan.summary.ready, 0);
    assert.equal(plan.summary.duplicateTargets, 0);
    assert.equal(plan.summary.conflicts, 2);
    assert.deepEqual(new Set(plan.items.map((item) => item.status)), new Set(["conflict"]));
    assert.equal(plan.items[0]?.collision?.duplicateKeyMatches, false);
    assert.equal(plan.items[0]?.collision?.candidates.length, 2);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("applying a stale plan never overwrites a file that appeared at the target", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const targetRelativePath = "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3";
    const sourcePath = path.join(root, "Unsorted", "Track.mp3");
    const targetPath = path.join(root, ...targetRelativePath.split("/"));
    const testSettings = settings({ libraryPath: root });
    const tracks = [track({ id: "source", absolutePath: sourcePath, relativePath: "Unsorted/Track.mp3" })];

    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "local-copy");

    const reviewedPlan = await buildOrganizePlan(tracks, testSettings);
    assert.equal(reviewedPlan.summary.ready, 1);

    // Something else (a provider download, another tool) writes the target after the preview.
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, "downloaded");

    const result = await applyOrganizePlan(reviewedPlan);

    assert.equal(result.moved, 0);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /Target already exists/);
    assert.equal(await fs.readFile(targetPath, "utf8"), "downloaded");
    assert.equal(await fs.readFile(sourcePath, "utf8"), "local-copy");
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("organize plan fingerprint changes when the ready moves change", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const targetRelativePath = "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3";
    const sourcePath = path.join(root, "Unsorted", "Track.mp3");
    const targetPath = path.join(root, ...targetRelativePath.split("/"));
    const testSettings = settings({ libraryPath: root });
    const tracks = [track({ id: "source", absolutePath: sourcePath, relativePath: "Unsorted/Track.mp3" })];

    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "local-copy");

    const first = await buildOrganizePlan(tracks, testSettings);
    const unchanged = await buildOrganizePlan(tracks, testSettings);

    assert.equal(first.fingerprint, unchanged.fingerprint);

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, "downloaded");

    const changed = await buildOrganizePlan(tracks, testSettings);

    assert.equal(changed.summary.ready, 0);
    assert.notEqual(changed.fingerprint, first.fingerprint);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("trashing an organize collision candidate recycles the file and refreshes the plan", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const targetRelativePath = "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3";
    const sourceRelativePath = "Unsorted/Track Copy.mp3";
    const targetPath = path.join(root, ...targetRelativePath.split("/"));
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));
    const testSettings = settings({
      libraryPath: root,
    });
    const tracks = [
      track({
        id: "organized",
        absolutePath: targetPath,
        relativePath: targetRelativePath,
        duration: 180,
        size: 20
      }),
      track({
        id: "copy",
        absolutePath: sourcePath,
        relativePath: sourceRelativePath,
        duration: 240,
        size: 10
      })
    ];

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(targetPath, "audio-one");
    await fs.writeFile(sourcePath, "audio-two");

    const plan = await buildOrganizePlan(tracks, testSettings);
    const sourceItem = plan.items.find((item) => item.id === "copy");
    const targetCandidate = sourceItem?.collision?.candidates.find((candidate) => candidate.trackId === "organized");

    assert.equal(sourceItem?.status, "conflict");
    assert.ok(targetCandidate);

    const result = await trashOrganizeCandidate(testSettings, tracks, "copy", targetCandidate.id);

    await assert.rejects(fs.access(targetPath), /ENOENT/);
    await fs.access(sourcePath);
    assert.equal(result.trashed, 1);
    assert.deepEqual(result.removedTrackIds, ["organized"]);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.tracks.map((resultTrack) => resultTrack.id), ["copy"]);
    assert.equal(result.plan.summary.conflicts, 0);
    assert.equal(result.plan.summary.ready, 1);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("trashing multiple organize collision candidates recycles them in one plan refresh", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const testSettings = settings({
      libraryPath: root,
    });
    const firstTargetRelativePath = "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3";
    const firstSourceRelativePath = "Unsorted/Track Copy.mp3";
    const secondTargetRelativePath = "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 04 - Other Track.mp3";
    const secondSourceRelativePath = "Unsorted/Other Track Copy.mp3";
    const firstTargetPath = path.join(root, ...firstTargetRelativePath.split("/"));
    const firstSourcePath = path.join(root, ...firstSourceRelativePath.split("/"));
    const secondTargetPath = path.join(root, ...secondTargetRelativePath.split("/"));
    const secondSourcePath = path.join(root, ...secondSourceRelativePath.split("/"));
    const tracks = [
      track({
        id: "organized-one",
        absolutePath: firstTargetPath,
        relativePath: firstTargetRelativePath,
        duration: 180,
        size: 20
      }),
      track({
        id: "copy-one",
        absolutePath: firstSourcePath,
        relativePath: firstSourceRelativePath,
        duration: 240,
        size: 10
      }),
      track({
        id: "organized-two",
        absolutePath: secondTargetPath,
        relativePath: secondTargetRelativePath,
        title: "Other Track",
        trackNumber: 4,
        duration: 180,
        size: 30
      }),
      track({
        id: "copy-two",
        absolutePath: secondSourcePath,
        relativePath: secondSourceRelativePath,
        title: "Other Track",
        trackNumber: 4,
        duration: 240,
        size: 15
      })
    ];

    for (const filePath of [firstTargetPath, firstSourcePath, secondTargetPath, secondSourcePath]) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, path.basename(filePath));
    }

    const plan = await buildOrganizePlan(tracks, testSettings);
    const firstSourceItem = plan.items.find((item) => item.id === "copy-one");
    const firstTargetCandidate = firstSourceItem?.collision?.candidates.find((candidate) => candidate.trackId === "organized-one");
    const secondSourceItem = plan.items.find((item) => item.id === "copy-two");
    const secondTargetCandidate = secondSourceItem?.collision?.candidates.find((candidate) => candidate.trackId === "organized-two");

    assert.equal(plan.summary.conflicts, 2);
    assert.ok(firstTargetCandidate);
    assert.ok(secondTargetCandidate);

    const result = await trashOrganizeCandidates(testSettings, tracks, [
      { itemId: "copy-one", candidateId: firstTargetCandidate.id },
      { itemId: "copy-two", candidateId: secondTargetCandidate.id }
    ]);

    await assert.rejects(fs.access(firstTargetPath), /ENOENT/);
    await assert.rejects(fs.access(secondTargetPath), /ENOENT/);
    await fs.access(firstSourcePath);
    await fs.access(secondSourcePath);
    assert.equal(result.trashed, 2);
    assert.deepEqual(new Set(result.removedTrackIds), new Set(["organized-one", "organized-two"]));
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.tracks.map((resultTrack) => resultTrack.id), ["copy-one", "copy-two"]);
    assert.equal(result.plan.summary.conflicts, 0);
    assert.equal(result.plan.summary.ready, 2);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("trashing an organize duplicate-target candidate refreshes the plan", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const testSettings = settings({
      libraryPath: root,
    });
    const firstRelativePath = "Incoming/Track One.mp3";
    const secondRelativePath = "Incoming/Track Two.mp3";
    const firstPath = path.join(root, ...firstRelativePath.split("/"));
    const secondPath = path.join(root, ...secondRelativePath.split("/"));
    const tracks = [
      track({
        id: "copy-one",
        absolutePath: firstPath,
        relativePath: firstRelativePath,
        size: 20
      }),
      track({
        id: "copy-two",
        absolutePath: secondPath,
        relativePath: secondRelativePath,
        size: 10
      })
    ];

    await fs.mkdir(path.dirname(firstPath), { recursive: true });
    await fs.writeFile(firstPath, "audio-one");
    await fs.writeFile(secondPath, "audio-two");

    const plan = await buildOrganizePlan(tracks, testSettings);
    const sourceItem = plan.items.find((item) => item.id === "copy-one");
    const duplicateCandidate = sourceItem?.collision?.candidates.find((candidate) => candidate.trackId === "copy-two");

    assert.equal(plan.summary.duplicateTargets, 2);
    assert.equal(sourceItem?.status, "duplicate-target");
    assert.ok(duplicateCandidate);

    const result = await trashOrganizeCandidate(testSettings, tracks, "copy-one", duplicateCandidate.id);

    await fs.access(firstPath);
    await assert.rejects(fs.access(secondPath), /ENOENT/);
    assert.equal(result.trashed, 1);
    assert.deepEqual(result.removedTrackIds, ["copy-two"]);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.tracks.map((resultTrack) => resultTrack.id), ["copy-one"]);
    assert.equal(result.plan.summary.duplicateTargets, 0);
    assert.equal(result.plan.summary.ready, 1);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test("trashing an organize existing-file conflict refreshes the plan", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const testSettings = settings({
      libraryPath: root,
    });
    const targetRelativePath = "Artist/Artist - Album Name (2026)/Artist - Album Name (2026) - 03 - Track.mp3";
    const sourceRelativePath = "Incoming/Track Copy.mp3";
    const targetPath = path.join(root, ...targetRelativePath.split("/"));
    const sourcePath = path.join(root, ...sourceRelativePath.split("/"));
    const tracks = [
      track({
        id: "copy",
        absolutePath: sourcePath,
        relativePath: sourceRelativePath,
        size: 10
      })
    ];

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(targetPath, "existing-target");
    await fs.writeFile(sourcePath, "audio");

    const plan = await buildOrganizePlan(tracks, testSettings);
    const sourceItem = plan.items.find((item) => item.id === "copy");
    const existingTargetCandidate = sourceItem?.collision?.candidates.find((candidate) => candidate.role === "existing-target");

    assert.equal(plan.summary.conflicts, 1);
    assert.equal(sourceItem?.status, "conflict");
    assert.ok(existingTargetCandidate);
    // Not a readable audio file, so it has no score and the page suggests nothing to remove.
    assert.equal(existingTargetCandidate.qualityScore, null);

    const result = await trashOrganizeCandidate(testSettings, tracks, "copy", existingTargetCandidate.id);

    await assert.rejects(fs.access(targetPath), /ENOENT/);
    await fs.access(sourcePath);
    assert.equal(result.trashed, 1);
    assert.deepEqual(result.removedTrackIds, []);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.tracks.map((resultTrack) => resultTrack.id), ["copy"]);
    assert.equal(result.plan.summary.conflicts, 0);
    assert.equal(result.plan.summary.ready, 1);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

function settings(overrides: Partial<PrivateSettings["naming"]> = {}): PrivateSettings {
  const libraryPath = overrides.libraryPath ?? path.resolve("C:/music");

  return {
    auth: {
      enabled: true,
      username: "admin",
      passwordHash: ""
    },
    navidrome: {
      baseUrl: "",
      username: "",
      password: ""
    },
    catalog: {
      spotify: {
        clientId: "",
        clientSecret: "",
        market: "US"
      },
      providers: {
        maxConcurrentDownloads: 1, opusQuality: 192, mp3FallbackEnabled: true, mp3FallbackQuality: 320
      },
      discovery: {
        requestsPerMinute: 40
      }
    },
    identification: {
      acoustIdEnabled: false,
      acoustIdApiKey: "",
      useEmbeddedTagsAsHints: true,
      usePathAsHints: true,
      autoAcceptUniqueFingerprintMatches: true,
      requireReviewBeforeFileChanges: true
    },
    // Tests never query MusicBrainz over the network.
    musicbrainz: { textSearchEnabled: false, maxTextLookupsPerScan: 0, catalogSource: "musicbrainz" },
    naming: {
      libraryPath,
      recycleBinPath: path.join(libraryPath, ".naviclean-trash"),
      ...overrides
    },
    scan: {
      extensions: [".mp3"],
      autoScanEnabled: true,
      autoScanTime: "02:00"
    },
    cleanup: {
      emptyFolderExclusions: ["provider-downloads", ".spotifybu/tmp/provider-downloads"]
    }
  };
}

function track(overrides: Partial<TrackFile> = {}): TrackFile {
  return {
    id: "track-1",
    absolutePath: "C:/music/Artist/old.mp3",
    relativePath: "Artist/old.mp3",
    extension: ".mp3",
    size: 1,
    mtimeMs: 1,
    artist: "Artist",
    albumArtist: "Artist",
    album: "Album Name",
    albumType: "Album",
    title: "Track",
    trackNumber: 3,
    trackTotal: 10,
    discNumber: 1,
    discTotal: 1,
    year: 2026,
    duration: 180,
    bitrate: null,
    sampleRate: null,
    bitsPerSample: null,
    codec: null,
    container: null,
    lossless: false,
    duplicateKey: "",
    qualityScore: 0,
    targetPath: "",
    targetRelativePath: "",
    issues: [],
    ...overrides
  };
}

test("an organize apply stops between files once shutdown starts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naviclean-organizer-"));

  try {
    const sourcePath = path.join(root, "Unsorted", "Track.mp3");
    const tracks = [track({ id: "source", absolutePath: sourcePath, relativePath: "Unsorted/Track.mp3" })];
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, "local-copy");

    const plan = await buildOrganizePlan(tracks, settings({ libraryPath: root }));
    assert.equal(plan.summary.ready, 1);

    const controller = new AbortController();
    controller.abort();
    const result = await applyOrganizePlan(plan, [], undefined, undefined, controller.signal);

    assert.equal(result.moved, 0);
    assert.match(result.errors[0] ?? "", /shutting down/);
    assert.equal(await fs.readFile(sourcePath, "utf8"), "local-copy");
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});
