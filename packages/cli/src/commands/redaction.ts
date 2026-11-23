/**
 * `lzo redaction` — the capture-time secret-scrubbing toggle (ON by default
 * for new configs).
 *
 * Applies at CAPTURE time (event payloads, transcript messages, memory
 * writes). Rows captured BEFORE enabling stay as they were — redaction is not
 * retroactive.
 */
import { loadConfig, saveConfig } from "@lazyobserver/core";
import { Command } from "commander";

import { info, ok, warn } from "../ui.js";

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
      warn("existing store rows are unchanged (redaction is not retroactive)");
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
