/**
 * Requirements encoded here (ticket attribution, workflow §4 step 6):
 *  - the CU id comes from a branch `<type>/CU-<id>-<slug>`, ClickUp's own
 *    `CU-<id>_<Name>` branches, a worktree path, or text (a prompt) with
 *    CU-<id> or a ClickUp task URL; normalised to `CU-<lowercase id>`;
 *  - a word after "CU-" without a digit is not an id (CU-review);
 *  - workflow steps are the ten of §4; aliases normalise, others are rejected;
 *  - a repo id comes from the origin remote (owner/name), not a list.
 */
import { describe, expect, it } from "vitest";

import { normalizeStep, parseRepoId, ticketFromBranch, ticketFromPath, ticketsInText, WORKFLOW_STEPS } from "../src/ticket.js";

describe("ticketFromBranch", () => {
  it.each([
    ["feat/CU-86c1abc2d-add-export", "CU-86c1abc2d"],
    ["docs/CU-123wka4p1cc-plan-docs-under-products-plan", "CU-123wka4p1cc"],
    ["bug/cu-86C1ABC2D-fix", "CU-86c1abc2d"],
    ["CU-86c1abc2d_Add-the-export_pranav", "CU-86c1abc2d"],
    ["fix/CU-86c1abc2d", "CU-86c1abc2d"],
  ])("%s -> %s", (branch, id) => expect(ticketFromBranch(branch)).toBe(id));

  it.each(["main", "dev", "feat/review-CU-flow", "chore/CU-review-docs", "feat/x", ""])("%s has no ticket", (b) =>
    expect(ticketFromBranch(b)).toBe(""),
  );
});

describe("ticketFromPath", () => {
  it("reads a worktree folder name", () => {
    expect(ticketFromPath("/Users/a/wt/fe-CU-86c1abc2d-export/src")).toBe("CU-86c1abc2d");
    expect(ticketFromPath("/Users/a/wt/lzo-1216")).toBe("");
  });
});

describe("ticketsInText", () => {
  it("finds CU ids and ClickUp task links, deduplicated in order", () => {
    expect(
      ticketsInText("pick up CU-86c1abc2d, see https://app.clickup.com/t/86c9zzz11 and again cu-86C1ABC2D"),
    ).toEqual(["CU-86c1abc2d", "CU-86c9zzz11"]);
    expect(ticketsInText("https://app.clickup.com/t/9015/DEV-123 and nothing else")).toEqual([]);
  });
});

describe("normalizeStep", () => {
  it("accepts the ten steps and common aliases", () => {
    expect(WORKFLOW_STEPS).toEqual(["file", "triage", "plan", "approve", "schedule", "build", "review", "merge", "docs", "complete"]);
    expect(normalizeStep("Build")).toBe("build");
    expect(normalizeStep("docs-update")).toBe("docs");
    expect(normalizeStep("6")).toBe("build");
    expect(normalizeStep("deploy")).toBeNull();
  });
});

describe("parseRepoId", () => {
  it.each([
    ["git@github.com:Transcality/django_base_login.git", "Transcality/django_base_login"],
    ["https://github.com/stprnvsh/lazyobserver", "stprnvsh/lazyobserver"],
    ["ssh://git@github.com/Transcality/infra_module.git", "Transcality/infra_module"],
    ["git@github-work:Transcality/sumo-k8.git", "Transcality/sumo-k8"],
    ["https://gitlab.example.com/group/sub/proj.git", "gitlab.example.com/group/sub/proj"],
  ])("%s -> %s", (url, id) => expect(parseRepoId(url)).toBe(id));
  it("returns null for junk", () => expect(parseRepoId("not a url")).toBeNull());
});

describe("git lookups", () => {
  it("reads the checked-out branch and the origin repo id of a real repo", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { currentBranch, repoIdOf } = await import("../src/ticket.js");
    const dir = mkdtempSync(path.join(os.tmpdir(), "lzo-ticket-git-"));
    const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { stdio: "ignore" });
    git("init", "-q", "-b", "feat/CU-86c1abc2d-x");
    git("remote", "add", "origin", "git@github.com:Transcality/example.git");
    expect(currentBranch(dir, 0)).toBe("feat/CU-86c1abc2d-x");
    expect(repoIdOf(dir)).toBe("Transcality/example");
    expect(currentBranch(path.join(dir, "..", "no-such-dir-lzo"), 0)).toBe("");
    rmSync(dir, { recursive: true, force: true });
  });
});
