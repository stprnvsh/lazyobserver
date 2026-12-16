/**
 * Who, where and which ticket: the attribution every captured event,
 * message and session carries.
 *
 *  - repo: the main repo root (worktrees and subdirectories resolve to it);
 *  - repo_id: owner/name from the origin remote, so it is the same on every
 *    laptop and needs no configured repo list;
 *  - branch: the transcript line's gitBranch, else the branch checked out
 *    at the cwd (hook payloads carry none);
 *  - ticket: a `lzo tag` override for the session, else the CU id in the
 *    branch, else in the cwd's folder names, else the one ticket the
 *    current turn's prompt named; ticket_source says which;
 *  - step: the workflow step from `lzo tag`, when the workflow plugin (or a
 *    person) sets it. Nothing guesses it.
 *
 * Tags persist in $LAZYOBSERVER_HOME/session-tags.json (entries older than
 * 30 days are dropped on save).
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  attributePath,
  currentBranch,
  normalizeStep,
  paths,
  repoIdOf,
  resolveMainRepo,
  stripInjected,
  ticketFromBranch,
  ticketFromPath,
  ticketsInText,
  type Config,
} from "@lazyobserver/core";

export interface Attribution {
  repo: string;
  repo_id: string;
  workspace: string;
  branch: string;
  ticket: string;
  ticket_source: "" | "tag" | "branch" | "path" | "prompt";
  step: string;
}

interface Tag {
  ticket?: string;
  step?: string;
  at: number;
}

const TAG_TTL_MS = 30 * 86_400_000;
const MAX_PROMPT_SESSIONS = 5_000;

export class Attributor {
  private tags = new Map<string, Tag>();
  /** session -> the ticket its prompts named */
  private promptTickets = new Map<string, string>();

  constructor(
    private readonly file: string = path.join(paths.home(), "session-tags.json"),
    private readonly now: () => number = Date.now,
  ) {}

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.file, "utf8")) as Record<string, Tag>;
      this.tags = new Map(Object.entries(saved));
    } catch {
      this.tags = new Map();
    }
  }

  /** Set or override a session's ticket and/or step; persisted at once. */
  async applyTag(sessionId: string, tag: { ticket?: string; step?: string }): Promise<void> {
    const prev = this.tags.get(sessionId) ?? { at: 0 };
    const ticket = tag.ticket ? ticketFromBranch(tag.ticket) || tag.ticket : prev.ticket;
    const step = tag.step ? normalizeStep(tag.step) ?? prev.step : prev.step;
    this.tags.set(sessionId, { ticket, step, at: this.now() });
    const cutoff = this.now() - TAG_TTL_MS;
    const out: Record<string, Tag> = {};
    for (const [id, t] of this.tags) if (t.at >= cutoff) out[id] = t;
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(out), "utf8");
    await rename(tmp, this.file);
  }

  /**
   * A typed prompt starts a turn: the turn belongs to the one ticket the
   * prompt names, or to none (a prompt-named ticket that stuck to the rest
   * of a session put 82 % of a copy's events on one ticket). Injected-only
   * text (system reminders, notifications) is not a prompt.
   */
  notePrompt(sessionId: string, text: string): void {
    const clean = stripInjected(text).trim();
    if (!clean) return;
    const found = ticketsInText(clean);
    this.promptTickets.delete(sessionId);
    if (found.length !== 1) return;
    this.promptTickets.set(sessionId, found[0]);
    if (this.promptTickets.size > MAX_PROMPT_SESSIONS) {
      this.promptTickets.delete(this.promptTickets.keys().next().value!);
    }
  }

  /**
   * `gitBranch: false` (the backfill) never asks git for the branch: what is
   * checked out today says nothing about a line from last month.
   */
  resolve(
    cfg: Config,
    at: { sessionId: string; cwd?: string; branch?: string },
    opts: { gitBranch?: boolean } = {},
  ): Attribution {
    const cwd = at.cwd ?? "";
    const { repo, workspace } = cwd ? attributePath(cfg, cwd) : { repo: "", workspace: "" };
    const inGit = cwd ? resolveMainRepo(cwd) !== null : false;
    const branch = at.branch || (inGit && opts.gitBranch !== false ? currentBranch(cwd) : "");
    const tag = this.tags.get(at.sessionId);
    let ticket = "";
    let ticket_source: Attribution["ticket_source"] = "";
    const pick = (t: string, source: Attribution["ticket_source"]): void => {
      if (!ticket && t) {
        ticket = t;
        ticket_source = source;
      }
    };
    pick(tag?.ticket ?? "", "tag");
    pick(ticketFromBranch(branch), "branch");
    pick(ticketFromPath(cwd), "path");
    pick(this.promptTickets.get(at.sessionId) ?? "", "prompt");
    return {
      repo,
      repo_id: inGit ? repoIdOf(repo) : "",
      workspace,
      branch,
      ticket,
      ticket_source,
      step: tag?.step ?? "",
    };
  }
}
