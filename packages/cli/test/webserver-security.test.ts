/**
 * Requirements encoded here (the local web API, 12-16 audit):
 *  - only Host headers naming this machine (127.0.0.1, localhost, [::1],
 *    with the server's port) are served: a page from another site that
 *    DNS-rebinds its own name to 127.0.0.1 gets 403, not transcripts;
 *  - `date` must be YYYY-MM-DD and `session` a plain id; anything else is a
 *    400 before it reaches a SQL filter (they were interpolated as is);
 *  - static files resolve inside the app's dist folder only;
 *  - API answers are redacted like every other handoff.
 */
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

import { startWebServer } from "../src/lib/webserver.js";

let tmp: string;
let server: http.Server;
let port: number;
const SECRET = ["Jj", "6f", "Uu", "1d", "Ss", "8a", "Oo", "3l"].join("");

function get(p: string, host?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, headers: host ? { host } : {} }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-web-sec-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  const store = await Store.open();
  await store.ensureTables();
  await (await store.table(TABLES.events)).add([
    { id: "e1", ts: Date.parse("2026-12-10T10:00:00"), session_id: "s1", surface: "cli", actor: "user", kind: "prompt", repo: "", workspace: "", branch: "", task_id: "", payload: JSON.stringify({ prompt: `password=${SECRET}` }), tokens_in: 0, tokens_out: 0, cost_usd: 0 },
  ]);
  store.close();
  server = await startWebServer(0);
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("web API security", () => {
  it("serves local Host headers and refuses others", async () => {
    expect((await get("/api/journal?date=2026-12-10")).status).toBe(200);
    expect((await get("/api/journal?date=2026-12-10", `localhost:${port}`)).status).toBe(200);
    expect((await get("/api/journal?date=2026-12-10", "evil.example.com")).status).toBe(403);
    expect((await get("/api/journal?date=2026-12-10", `attacker.test:${port}`)).status).toBe(403);
  });

  it("rejects a malformed date or session before any query", async () => {
    for (const p of [
      "/api/report?date=2026-12-10'%20OR%20'1'='1",
      "/api/journal?date=x",
      "/api/events?date=2026-13-45",
      "/api/events?session=s1'%20OR%20'1'='1",
      "/export/2026-99-99.md",
    ]) {
      expect((await get(p)).status, p).toBe(400);
    }
  });

  it("redacts API answers while keeping JSON payloads valid", async () => {
    const r = await get("/api/events?session=s1");
    expect(r.status).toBe(200);
    expect(r.body).not.toContain(SECRET);
    expect(r.body).toContain("[REDACTED]");
    const rows = JSON.parse(r.body) as { payload: string }[];
    expect(JSON.parse(rows[0].payload)).toEqual({ prompt: "password=[REDACTED]" });
  });
});
