/** The running daemon's pid, or null. Offline commands that write the store refuse while it runs. */
import { readFile } from "node:fs/promises";
import path from "node:path";

import { paths } from "@lazyobserver/core";
import { isAlive } from "@lazyobserver/daemon";

export async function runningDaemonPid(): Promise<number | null> {
  try {
    const pid = Number(await readFile(path.join(paths.home(), "daemon.pid"), "utf8"));
    return pid && isAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}
