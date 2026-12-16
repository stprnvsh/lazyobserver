/**
 * `lzo redaction` — the capture-time secret-scrubbing toggle (ON by default
 * for new configs).
 *
 * Applies at CAPTURE time (event payloads, transcript messages, memory
 * writes). `lzo redact --retro` re-scrubs what is already stored, plus the
 * exports and logs folders, with the current patterns.
 */
import {
  loadConfig,
  paths,
  retroRedact,
  retroRedactFiles,
  retroSnapshot,
  saveConfig,
  Store,
  verifyAgainstClone,
  verifyRedaction,
} from "@lazyobserver/core";
import { Command } from "commander";

import { runningDaemonPid } from "../lib/daemonpid.js";
import { fail, info, ok, warn } from "../ui.js";

export function redactionCommand(): Command {
  const cmd = new Command("redaction").description(
    "secret scrubbing for captures (on by default)",
  );

  cmd
    .command("status", { isDefault: true })
    .description("show whether redaction is enabled")
    .action(async () => {
      const cfg = await loadConfig();
      if (cfg.settings.redaction.enabled) ok("redaction: ON (captures scrubbed)");
      else warn("redaction: off — captures are stored verbatim (lzo redaction on)");
    });

  cmd
    .command("on")
    .description("enable scrubbing of new captures and exports")
    .action(async () => {
      const cfg = await loadConfig();
      cfg.settings.redaction.enabled = true;
      await saveConfig(cfg);
      ok("redaction ON — applies to NEW captures");
      warn("existing store rows are unchanged; scrub them with: lzo redact --retro");
      info("patterns: AWS keys, GitHub/Slack/ClickUp/OpenAI tokens, JWTs, Bearer");
      info("headers, URL credentials, private-key blocks, password/token assignments,");
      info("email addresses");
    });

  cmd
    .command("off")
    .description("disable scrubbing")
    .action(async () => {
      const cfg = await loadConfig();
      cfg.settings.redaction.enabled = false;
      await saveConfig(cfg);
      ok("redaction off");
    });

  return cmd;
}

/**
 * `lzo redact --retro [--values-from <clone db>] [--dry-run]` re-scrubs the
 * stored rows, exports and logs, then verifies the result (row counts kept,
 * no payload newly invalid JSON, paths unchanged, no scrubbed value left)
 * and exits 1 if that fails. With --values-from (the pre-cutover clone) a
 * run killed midway is completed by running it again.
 *
 * `lzo redact --verify --clone <clone db>` is the gate before the clone is
 * deleted: nothing lost, no new invalid JSON, paths kept, no value left.
 *
 * Both write or read LanceDB directly, so they refuse while the daemon (the
 * single writer) runs.
 */
export function redactCommand(): Command {
  return new Command("redact")
    .description("re-scrub stored rows, exports and logs (--retro), or check them against a clone (--verify)")
    .option("--retro", "scrub what is already stored")
    .option("--values-from <db>", "also take scrubbed values from this store (the pre-cutover clone)")
    .option("--verify", "check the store against --clone")
    .option("--clone <db>", "the pre-cutover clone of the db folder")
    .option("--dry-run", "count what would change, write nothing")
    .action(async (opts: { retro?: boolean; valuesFrom?: string; verify?: boolean; clone?: string; dryRun?: boolean }) => {
      const pid = await runningDaemonPid();
      if (pid) {
        fail(`the daemon is running (pid ${pid}); stop it first — the store has one writer`);
        process.exitCode = 1;
        return;
      }
      if (opts.verify) {
        if (!opts.clone) {
          fail("--verify needs --clone <db>");
          process.exitCode = 1;
          return;
        }
        const store = await Store.open();
        const clone = await Store.open(opts.clone);
        const c = await verifyAgainstClone(store, clone);
        clone.close();
        store.close();
        const line =
          `rows lost ${JSON.stringify(c.rowsLost)}, invalid JSON ${c.invalidJsonClone} -> ${c.invalidJsonLive}, ` +
          `paths ${c.pathsKept ? "kept" : "CHANGED"}, ${c.valuesLeft} of ${c.valuesChecked} scrubbed values left`;
        if (c.ok) ok(`clone check passed: ${line}`);
        else {
          fail(`clone check FAILED: ${line}`);
          process.exitCode = 1;
        }
        return;
      }
      if (!opts.retro) {
        fail("give --retro or --verify");
        process.exitCode = 1;
        return;
      }
      const store = await Store.open();
      const from = opts.valuesFrom ? await Store.open(opts.valuesFrom) : undefined;
      const before = await retroSnapshot(store);
      const r = await retroRedact(store, { dryRun: opts.dryRun, log: info, valuesFrom: from });
      if (opts.dryRun) {
        from?.close();
        store.close();
        ok(`dry run: ${r.totalChanged} row(s) would be scrubbed (${r.totalHits} secrets, ${r.knownValues} values to remove where bare); nothing written`);
        return;
      }
      const v = await verifyRedaction(store, { before, values: r.values, collapsed: r.collapsed });
      from?.close();
      store.close();
      ok(`store: ${r.totalChanged} row(s) scrubbed (${r.totalHits} secrets, ${r.knownValues} values also removed where bare); older versions pruned`);
      const files = retroRedactFiles([paths.exports(), paths.logs()], r.values);
      ok(`files: ${files.changed} of ${files.scanned} scrubbed in exports/ and logs/`);
      const summary =
        `row counts ${v.countsEqual ? "kept" : "CHANGED"}, ${Math.max(0, v.invalidJsonAfter - v.invalidJsonBefore)} new invalid JSON payloads, ` +
        `paths ${v.pathsUnchanged ? "unchanged" : "CHANGED"}, ${v.valuesLeft} of ${v.valuesChecked} scrubbed values left`;
      if (v.ok) ok(`verified: ${summary}`);
      else {
        fail(`verification FAILED: ${summary}`);
        process.exitCode = 1;
      }
    });
}
