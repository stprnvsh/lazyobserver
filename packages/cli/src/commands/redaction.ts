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
  saveConfig,
  Store,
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
 * `lzo redact --retro [--dry-run]` — re-scrub stored rows, exports and logs.
 * Writes LanceDB directly, so it refuses while the daemon (the single
 * writer) runs: stop it first (launchctl bootout / lzo daemon stop).
 */
export function redactCommand(): Command {
  return new Command("redact")
    .description("re-scrub already stored rows, exports and logs with the current patterns")
    .requiredOption("--retro", "scrub what is already stored")
    .option("--dry-run", "count what would change, write nothing")
    .action(async (opts: { retro: boolean; dryRun?: boolean }) => {
      const pid = await runningDaemonPid();
      if (pid) {
        fail(`the daemon is running (pid ${pid}); stop it first — the store has one writer`);
        process.exitCode = 1;
        return;
      }
      const store = await Store.open();
      const r = await retroRedact(store, { dryRun: opts.dryRun, log: info });
      store.close();
      if (opts.dryRun) {
        ok(`dry run: ${r.totalChanged} row(s) would be scrubbed (${r.totalHits} secrets); nothing written`);
        return;
      }
      ok(`store: ${r.totalChanged} row(s) scrubbed (${r.totalHits} secrets, ${r.knownValues} values also removed where they appeared bare); older versions pruned`);
      const files = retroRedactFiles([paths.exports(), paths.logs()], r.values);
      ok(`files: ${files.changed} of ${files.scanned} scrubbed in exports/ and logs/`);
    });
}
