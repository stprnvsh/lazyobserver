/**
 * `lzo health` / the MCP health tool: is capture complete today, and is
 * everything around it fresh?
 *
 * Capture completeness re-reads today's transcript lines (files modified
 * today), derives the message rows they should have produced, the same way
 * the tailer does, and counts how many the store holds. Lines from the last
 * 90 s are left out: they may still wait for the 30 s commit.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

import {
  chunkText,
  isSelfCaptureSession,
  loadConfig,
  localDate,
  paths,
  Store,
  TABLES,
  taskSyncStatus,
} from "@lazyobserver/core";

import type { DaemonState } from "./main.js";
import { isAlive } from "./main.js";
import { parseTranscriptLine } from "./transcript/parser.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface HealthReport {
  verdict: CheckStatus;
  checks: { name: string; status: CheckStatus; detail: string }[];
  daemon: {
    running: boolean;
    pid: number | null;
    heartbeatAgeSec: number | null;
    uptimeSec: number | null;
    rssBytes: number | null;
    writesPaused: boolean;
    freeDiskBytes: number | null;
  };
  capture: {
    date: string;
    transcriptsToday: number;
    messagesExpected: number;
    messagesStored: number;
    completeness: number;
  };
  backlog: { spool: number; tailerLagBytes: number };
  errors24h: Record<string, number>;
  lastCompaction: string;
  lastDayDoc: string;
  tasks: { lastSyncedAt: number | null; stale: boolean; connected: boolean };
  memoryImport: { files: number; imported: number; stale: number; missing: number };
}

const GB = 1e9;
const SETTLE_MS = 90_000;
const worst = (a: CheckStatus, b: CheckStatus): CheckStatus =>
  a === "fail" || b === "fail" ? "fail" : a === "warn" || b === "warn" ? "warn" : "ok";

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function listJsonl(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
      .map((e) => path.join(e.parentPath, e.name));
  } catch {
    return [];
  }
}

export async function healthReport(opts: { now?: Date } = {}): Promise<HealthReport> {
  const now = opts.now ?? new Date();
  const date = localDate(now);
  const dayStart = Date.parse(`${date}T00:00:00`);
  const cfg = await loadConfig();
  const checks: HealthReport["checks"] = [];
  const check = (name: string, status: CheckStatus, detail: string): void => {
    checks.push({ name, status, detail });
  };

  // daemon
  const state = await readJson<DaemonState>(path.join(paths.home(), "daemon.state.json"));
  const pidText = await readFile(path.join(paths.home(), "daemon.pid"), "utf8").catch(() => "");
  const pid = Number(pidText) || null;
  const alive = pid !== null && isAlive(pid);
  const beatAge = state ? Math.round((now.getTime() - state.lastBeat) / 1000) : null;
  const running = alive && beatAge !== null && beatAge < 15;
  const h = state?.health;
  const daemon = {
    running,
    pid: alive ? pid : null,
    heartbeatAgeSec: beatAge,
    uptimeSec: state ? Math.round((now.getTime() - state.startedAt) / 1000) : null,
    rssBytes: h?.rssBytes ?? null,
    writesPaused: h?.writesPaused ?? false,
    freeDiskBytes: h?.freeDiskBytes ?? null,
  };
  check(
    "daemon",
    running ? "ok" : "fail",
    running
      ? `running (pid ${pid}, heartbeat ${beatAge} s ago, RSS ${h?.rssBytes ? `${Math.round(h.rssBytes / 1e6)} MB` : "?"})`
      : alive
        ? `pid ${pid} alive but heartbeat ${beatAge ?? "?"} s old`
        : "not running",
  );
  check("writes", daemon.writesPaused ? "fail" : "ok", daemon.writesPaused ? "paused: free disk below 10 GB" : "flowing");
  const free = daemon.freeDiskBytes;
  check("disk", free === null ? "warn" : free < 12 * GB ? "warn" : "ok", free === null ? "unknown" : `${(free / GB).toFixed(1)} GB free`);

  // capture completeness today
  const expected = new Set<string>();
  let transcriptsToday = 0;
  for (const p of cfg.profiles) {
    for (const file of await listJsonl(path.join(p.claudeConfigDir, "projects"))) {
      if (isSelfCaptureSession({ transcriptPath: file })) continue;
      let mtime = 0;
      try {
        mtime = (await stat(file)).mtimeMs;
      } catch {
        continue;
      }
      if (mtime < dayStart) continue;
      transcriptsToday++;
      const rl = readline.createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of rl) {
        const m = /"timestamp":"([^"]+)"/.exec(line);
        if (!m) continue;
        const ts = Date.parse(m[1]);
        if (!(ts >= dayStart && ts <= now.getTime() - SETTLE_MS)) continue;
        const { messages, meta } = parseTranscriptLine(line);
        if (isSelfCaptureSession({ cwd: meta?.cwd })) continue;
        for (const msg of messages) {
          for (const c of chunkText(msg.text)) expected.add(`${msg.uuid}#${msg.blockIx}#${c.seq}`);
        }
      }
    }
  }
  const store = await Store.open();
  let stored = 0;
  if (expected.size) {
    const rows = (await (await store.table(TABLES.messages))
      .query()
      .where(`ts >= ${dayStart - 86_400_000}`)
      .select(["id"])
      .toArray()) as { id: string }[];
    const have = new Set(rows.map((r) => r.id));
    for (const id of expected) if (have.has(id)) stored++;
  }
  const completeness = expected.size ? stored / expected.size : 1;
  const capture = { date, transcriptsToday, messagesExpected: expected.size, messagesStored: stored, completeness };
  check(
    "capture",
    completeness >= 0.99 ? "ok" : completeness >= 0.9 ? "warn" : "fail",
    `${stored} of ${expected.size} message rows from today's ${transcriptsToday} transcript(s) (${(completeness * 100).toFixed(1)} %)`,
  );

  // backlog and errors
  let spool = 0;
  try {
    spool = (await readdir(paths.spool())).filter((f) => /^(evt|mem|tag)-.*\.json$/.test(f)).length;
  } catch {
    /* no spool */
  }
  const lag = h?.tailerLagBytes ?? 0;
  check("backlog", spool > 200 || lag > 50e6 ? "warn" : "ok", `${spool} spool file(s), ${(lag / 1e6).toFixed(1)} MB of transcripts unread`);
  const errors24h = h?.errors24h ?? {};
  const nErrors = Object.values(errors24h).reduce((a, b) => a + b, 0);
  check("errors", nErrors ? "warn" : "ok", nErrors ? `${nErrors} in 24 h: ${Object.entries(errors24h).map(([k, v]) => `${k} ${v}`).join(", ")}` : "none in 24 h");

  // maintenance and the memory layer
  const maint = await readJson<{ lastCompaction?: string }>(path.join(paths.home(), "maintenance-state.json"));
  const lastCompaction = h?.lastCompaction ?? maint?.lastCompaction ?? "";
  const age = (d: string): number => (d ? Math.round((Date.parse(`${date}T00:00:00`) - Date.parse(`${d}T00:00:00`)) / 86_400_000) : Infinity);
  check("compaction", age(lastCompaction) <= 2 ? "ok" : "warn", lastCompaction ? `last ${lastCompaction}` : "never");
  const dayDocs = (await (await store.table(TABLES.dailyMemory)).query().where("kind = 'day_doc'").select(["date"]).toArray()) as { date: string }[];
  const lastDayDoc = dayDocs.map((d) => d.date).sort().pop() ?? "";
  check("eod", age(lastDayDoc) <= 3 ? "ok" : "warn", lastDayDoc ? `last day doc ${lastDayDoc}` : "no day doc yet (lzo eod)");
  const connected = cfg.workspaces.some((w) => w.connections.clickup || w.connections.github);
  const sync = taskSyncStatus((await (await store.table(TABLES.tasks)).query().select(["synced_at"]).toArray()) as { synced_at: unknown }[], now.getTime());
  check("tasks", !connected ? "ok" : sync.stale ? "warn" : "ok", connected ? sync.line : "no task source connected");

  const imported = new Map(
    ((await (await store.table(TABLES.codebaseMemory))
      .query()
      .where("source_session LIKE 'import:%' AND status = 'active'")
      .select(["id", "updated_at"])
      .toArray()) as { id: string; updated_at: number }[]).map((r) => [r.id, Number(r.updated_at)]),
  );
  const mi = { files: 0, imported: 0, stale: 0, missing: 0 };
  for (const p of cfg.profiles) {
    const projects = path.join(p.claudeConfigDir, "projects");
    let slugs: string[] = [];
    try {
      slugs = await readdir(projects);
    } catch {
      continue;
    }
    for (const slug of slugs) {
      let names: string[] = [];
      try {
        names = await readdir(path.join(projects, slug, "memory"));
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith(".md") || n === "MEMORY.md") continue;
        const full = path.join(projects, slug, "memory", n);
        mi.files++;
        const id = `import-${createHash("sha1").update(full).digest("hex").slice(0, 16)}`;
        const at = imported.get(id);
        if (at === undefined) {
          mi.missing++;
          continue;
        }
        mi.imported++;
        if ((await stat(full)).mtimeMs > at + 1_000) mi.stale++;
      }
    }
  }
  check(
    "memory import",
    mi.missing + mi.stale ? "warn" : "ok",
    `${mi.imported} of ${mi.files} memory files imported, ${mi.stale} changed since, ${mi.missing} never (lzo import claude-memory)`,
  );
  store.close();

  return {
    verdict: checks.reduce<CheckStatus>((v, c) => worst(v, c.status), "ok"),
    checks,
    daemon,
    capture,
    backlog: { spool, tailerLagBytes: lag },
    errors24h,
    lastCompaction,
    lastDayDoc,
    tasks: { lastSyncedAt: sync.lastSyncedAt, stale: sync.stale, connected },
    memoryImport: mi,
  };
}

export function renderHealth(r: HealthReport): string {
  const mark = { ok: "ok  ", warn: "WARN", fail: "FAIL" } as const;
  return [
    `lazyobserver health: ${r.verdict.toUpperCase()}`,
    ...r.checks.map((c) => `  ${mark[c.status]} ${c.name.padEnd(14)} ${c.detail}`),
  ].join("\n");
}
