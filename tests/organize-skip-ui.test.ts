import assert from "node:assert/strict";
import { test } from "node:test";
import { clientSource } from "./helpers/client-source.js";

test("every organizer row exposes persistent skip, retry, and Spotify options", async () => {
  const appSource = await clientSource();

  assert.match(appSource, /id: "skipped", label: "Skipped"/);
  assert.match(appSource, /"\/organize\/skip"/);
  assert.match(appSource, /"Skip track"/);
  assert.match(appSource, /"Retry organization"/);
  assert.match(appSource, /organizationSkipped &&[\s\S]+Find on Spotify/);
  assert.match(appSource, /!organizationSkipped && \([\s\S]+"Skip track"[\s\S]+Find on Spotify/);
  assert.doesNotMatch(appSource, /metadataConfidence === "path-suggestion" && !organizationSkipped && \([\s\S]{0,1200}"Skip track"/);
});
