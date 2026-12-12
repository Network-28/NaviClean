import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { compressResponses } from "../src/server/compression.js";

async function withServer(run: (base: string) => Promise<void>) {
  const app = express();
  app.use(compressResponses);
  app.get("/plan", (_req, res) => {
    res.json({ items: Array.from({ length: 2000 }, (_, i) => ({ id: `t${i}`, targetRelativePath: `Artist/Artist - Album (2026)/Track ${i}.flac` })) });
  });
  app.get("/events", (_req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: "hello", padding: "x".repeat(2048) })}\n\n`);
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("large JSON responses are gzipped", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/plan`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(response.headers.get("content-encoding"), "gzip");
    const body = (await response.json()) as { items: unknown[] };
    assert.equal(body.items.length, 2000);
  });
});

test("event streams are sent uncompressed so updates arrive immediately", async () => {
  await withServer(async (base) => {
    const controller = new AbortController();
    const response = await fetch(`${base}/events`, {
      headers: { Accept: "text/event-stream", "Accept-Encoding": "gzip" },
      signal: controller.signal
    });
    assert.equal(response.headers.get("content-encoding"), null);
    const reader = response.body!.getReader();
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /^data: \{"type":"hello"/);
    controller.abort();
    await reader.cancel().catch(() => undefined);
  });
});
