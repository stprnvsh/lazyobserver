/**
 * Daemon main loop — the ONLY LanceDB writer (local-fs concurrent writes are
 * unsafe; readers are MVCC-safe). Within the daemon every write runs on the
 * writer's single lane, so the timers below never write at the same time.
 *
 *  - pid lock (refuses a second instance — single-writer invariant)
 *  - spool sweep     every 2s   (hook events -> events; files deleted once
 *                                their rows are durable)
 *  - transcript sweep every 3s  (appended lines -> messages/sessions)
 *  - writer flush    every 2s   (commits once the oldest queued row is 30s
 *                                old or a full batch is queued)
 *  - heartbeat       every 5s   (state file `lzo status` reads; checks free
 *                                disk: writes pause below 10 GB, resume
 *                                above 11 GB)
 *  - housekeeping    every 1min (repeat-count lines; rotate daemon.log at
 *                                10 MB keeping 3 old files; delete spool
 *                                temp files abandoned for over 1h)
 *  - maintenance     every 10min (creates missing FTS indexes; the first
 *                                tick at/after 03:00 local compacts the
 *                                tables written since their last compaction
 *                                and prunes every older version)
 */
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import process from "node:process";

import {
  allDirs,
  Embedder,
  loadConfig,
  paths,
  Store,
  type Config,
} from "@lazyobserver/core";

import { Attributor } from "./attribution.js";
import { OTLP_PORT } from "./capture/install.js";
import { DiskGuard, type DaemonHealth } from "./health.js";
import { MAX_EMBED_TOKENS, modelTokenCounter, truncateToTokens } from "./ingest/embed.js";
import { Writer } from "./ingest/writer.js";
import { DaemonLog, installDaemonLog, rotateLog } from "./log.js";
import { Maintenance } from "./maintenance.js";
import { startOtlpServer } from "./otlp.js";
import { cleanStaleSpoolTmp, processSpoolOnce, spoolBacklog } from "./spool.js";
import { TranscriptTailer } from "./transcript/tailer.js";

const pidFile = (): string => path.join(paths.home(), "daemon.pid");
const stateFile = (): string => path.join(paths.home(), "daemon.state.json");

export interface DaemonState {
  pid: number;
  startedAt: number;
  lastBeat: number;
  otlpPort: number;
  counters: {
    events: number;
    messages: number;
    sessions: number;
    flushes: number;
    spoolSweeps: number;
    transcriptLines: number;
    otlpEvents: number;
    filesTracked: number;
  };
  /** absent in states written before this field existed */
  health?: DaemonHealth;
}

export async function readDaemonState(): Promise<DaemonState | null> {
  try {
    return JSON.parse(await readFile(stateFile(), "utf8")) as DaemonState;
  } catch {
    return null;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function acquireLock(): Promise<void> {
  try {
    const existing = Number(await readFile(pidFile(), "utf8"));
    if (existing && isAlive(existing)) {
      throw new Error(`daemon already running (pid ${existing})`);
    }
  } catch (err) {
    if ((err as Error).message?.includes("already running")) throw err;
    /* stale or missing pidfile — take over */
  }
  await writeFile(pidFile(), String(process.pid), "utf8");
}

export async function runDaemon(): Promise<void> {
  const log = new DaemonLog();
  installDaemonLog(log); // timestamps + repeat collapsing for every console.* line
  for (const dir of allDirs()) await mkdir(dir, { recursive: true });
  await acquireLock();

  const store = await Store.open();
  await store.ensureTables();
  // tables made by an older build gain the ticket attribution columns
  const added = await store.migrate();
  for (const [table, cols] of Object.entries(added)) {
    console.log(`[daemon] migrated ${table}: added ${cols.join(", ")}`);
  }
  const embedder = new Embedder();
  await embedder.embed(["daemon warmup"]); // load the model before ingest
  // cut inputs to the model's 256-token window (its tokenizer config says 512)
  const limit = await modelTokenCounter().then(
    (count) => (t: string) => truncateToTokens(t, MAX_EMBED_TOKENS, count),
    (err) => {
      console.error("[daemon] tokenizer unavailable, embedding untruncated:", err);
      return (t: string) => t;
    },
  );
  const writer = new Writer(store, (texts) => embedder.embed(texts.map(limit)));
  const maintenance = new Maintenance(store, writer.lane);
  await maintenance.load();
  const disk = new DiskGuard(writer, paths.home()); // pauses writes below 10 GB free
  await disk.check();

  let cfg: Config = await loadConfig();
  const roots = cfg.profiles.map((p) => ({
    profile: p.name,
    dir: path.join(p.claudeConfigDir, "projects"),
  }));
  const attributor = new Attributor();
  await attributor.load();
  const tailer = new TranscriptTailer(roots, writer, () => cfg, { attributor });
  await tailer.loadState();

  let otlpEvents = 0;
  // LAZYOBSERVER_OTLP_PORT=0 binds an ephemeral port (tests run beside a live daemon)
  const otlp = await startOtlpServer(
    writer,
    Number(process.env.LAZYOBSERVER_OTLP_PORT ?? OTLP_PORT),
    (n) => {
      otlpEvents += n;
    },
  );
  const otlpPort = (otlp.address() as AddressInfo).port;

  let spoolSweeps = 0;
  let stopping = false;

  const beat = async (): Promise<void> => {
    const state: DaemonState = {
      pid: process.pid,
      startedAt,
      lastBeat: Date.now(),
      otlpPort,
      counters: {
        ...writer.counters,
        spoolSweeps,
        transcriptLines: tailer.counters.linesParsed,
        otlpEvents,
        filesTracked: tailer.counters.filesTracked,
      },
      health: {
        lastCommit: writer.lastCommit,
        errors24h: log.errorCounts(),
        tailerLagBytes: tailer.counters.lagBytes,
        spoolBacklog: await spoolBacklog(),
        freeDiskBytes: await disk.check(),
        writesPaused: writer.paused,
        rssBytes: process.memoryUsage.rss(),
        heapUsedBytes: process.memoryUsage().heapUsed,
        sessionsInMemory: writer.sessionsInMemory,
        lastCompaction: maintenance.lastCompaction,
      },
    };
    // readers (lzo status/health) never see a half-written file
    const tmp = `${stateFile()}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
    await rename(tmp, stateFile());
  };

  const startedAt = Date.now();
  console.log(
    `[daemon] pid=${process.pid} home=${paths.home()} otlp=127.0.0.1:${otlpPort} roots=${roots
      .map((r) => r.dir)
      .join(", ")}`,
  );

  const timers: NodeJS.Timeout[] = [];
  const running = new Set<Promise<void>>();
  const every = (ms: number, fn: () => Promise<void>): void => {
    let busy = false;
    timers.push(
      setInterval(() => {
        if (busy || stopping) return;
        busy = true;
        const run = fn()
          .catch((err) => console.error("[daemon]", err))
          .finally(() => {
            busy = false;
            running.delete(run);
          });
        running.add(run);
      }, ms),
    );
  };

  every(2_000, async () => {
    spoolSweeps++;
    await processSpoolOnce(writer, { flush: false, attributor });
  });
  every(3_000, async () => {
    cfg = await loadConfig(); // pick up new workspaces/repos without restart
    await tailer.sweep();
  });
  every(2_000, async () => writer.flushIfDue());
  every(5_000, beat);
  every(60_000, async () => {
    log.flushRepeats();
    await rotateLog(path.join(paths.logs(), "daemon.log"));
    await cleanStaleSpoolTmp();
  });
  every(600_000, async () => {
    if (writer.paused) return; // compaction needs free space too
    const { created, optimized } = await maintenance.tick();
    if (created.length) console.log(`[daemon] FTS indexes created: ${created.join(", ")}`);
    if (optimized.length) console.log(`[daemon] compacted: ${optimized.join(", ")}`);
  });

  /**
   * Stop timers, let running sweeps finish, commit what is queued, release
   * durable spool files and offsets, drain and close the write lane, close
   * LanceDB, then let the event loop end. process.exit() here ran native
   * static destructors while onnxruntime's threads were alive and aborted
   * with "libc++abi ... mutex lock failed" on 12 of 13 SIGTERMs.
   */
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log(`[daemon] ${signal} — draining writes and exiting`);
    for (const t of timers) clearInterval(t);
    await Promise.all(running);
    // close() also drops idle keep-alive sockets; a request still arriving
    // (an exporter stalled mid-body) would hold it open, so cut it after 2 s
    const closed = new Promise<void>((resolve) => otlp.close(() => resolve()));
    await Promise.race([closed, new Promise((r) => setTimeout(r, 2_000).unref())]);
    otlp.closeAllConnections();
    try {
      await processSpoolOnce(writer, { attributor }); // queue late spool files, flush, delete durable ones
      for (let i = 0; i < 10 && writer.pending > 0; i++) await writer.flush();
      await tailer.checkpoint(); // persist offsets whose rows just committed
      await writer.lane.close();
      store.close();
      await beat();
      await unlink(pidFile());
    } catch (err) {
      console.error("[daemon] shutdown error", err);
    }
    log.flushRepeats();
    process.exitCode = 0;
    // a natural exit; force it only if some handle keeps the loop alive
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await beat();
}
