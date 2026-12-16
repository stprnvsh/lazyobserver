/**
 * `lzo migrate [--backfill] [--since <date>] [--dry-run]` — upgrade the
 * store in place: add the ticket attribution columns, and with --backfill
 * recover lost messages and attribute history from the transcripts (see
 * @lazyobserver/daemon/backfill). Writes LanceDB directly, so it refuses
 * while the daemon (the single writer) runs.
 */
import path from "node:path";

import { Embedder, loadConfig, Store } from "@lazyobserver/core";
import { backfill } from "@lazyobserver/daemon/backfill";
import { MAX_EMBED_TOKENS, modelTokenCounter, truncateToTokens } from "@lazyobserver/daemon/embed";
import { Command } from "commander";

import { runningDaemonPid } from "../lib/daemonpid.js";
import { fail, info, ok } from "../ui.js";

export function migrateCommand(): Command {
  return new Command("migrate")
    .description("add new columns; with --backfill, recover and attribute history from transcripts")
    .option("--backfill", "recover lost messages; attribute branch, ticket, repo id, refs and usage")
    .option("--since <date>", "only transcripts modified since YYYY-MM-DD", "2026-07-01")
    .option("--dry-run", "count what would change, write nothing")
    .action(async (opts: { backfill?: boolean; since: string; dryRun?: boolean }) => {
      const pid = await runningDaemonPid();
      if (pid) {
        fail(`the daemon is running (pid ${pid}); stop it first — the store has one writer`);
        process.exitCode = 1;
        return;
      }
      const since = Date.parse(`${opts.since}T00:00:00`);
      if (!Number.isFinite(since)) {
        fail(`--since must be YYYY-MM-DD, got "${opts.since}"`);
        process.exitCode = 1;
        return;
      }
      const store = await Store.open();
      await store.ensureTables();
      if (!opts.dryRun) {
        const added = await store.migrate();
        const n = Object.values(added).flat().length;
        ok(n ? `columns added: ${Object.entries(added).map(([t, c]) => `${t}(${c.join(",")})`).join(" ")}` : "schema up to date");
      }
      if (!opts.backfill) {
        store.close();
        return;
      }
      const cfg = await loadConfig();
      // the model loads only if messages are recovered (never in a dry run)
      const embedder = new Embedder();
      let count: ((t: string) => number) | null = null;
      const r = await backfill(store, {
        cfg,
        roots: cfg.profiles.map((p) => ({ profile: p.name, dir: path.join(p.claudeConfigDir, "projects") })),
        embed: async (texts) => {
          count ??= await modelTokenCounter();
          const c = count;
          return embedder.embed(texts.map((t) => truncateToTokens(t, MAX_EMBED_TOKENS, c)));
        },
        since,
        dryRun: opts.dryRun,
        log: info,
      });
      store.close();
      ok(
        `${opts.dryRun ? "dry run: would write" : "backfill:"} ${r.messagesRecovered} messages recovered, ` +
          `${r.messagesAttributed} messages, ${r.eventsAttributed} events, ${r.sessionsUpdated} sessions attributed, ` +
          `${r.usageRows} usage rows (${r.transcripts} transcripts, ${r.lines} lines)`,
      );
    });
}
