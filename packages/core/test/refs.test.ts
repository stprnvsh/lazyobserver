/**
 * Requirements encoded here: commit SHAs and pull request URLs are pulled
 * out of a Bash command and its output, so ticket recall can list a
 * ticket's commits and PRs without keeping the whole output.
 */
import { describe, expect, it } from "vitest";

import { extractRefs, formatRefs, parseRefs } from "../src/refs.js";

describe("extractRefs", () => {
  it("finds the commit a git commit created", () => {
    expect(extractRefs("git commit -m 'x'", "[feat/CU-86c1abc2d-x 3f2a9c4] fix(x): y\n 1 file changed").commits).toEqual(["3f2a9c4"]);
    expect(extractRefs("git commit -q -m x", "[main (root-commit) a1b2c3d4e5] init").commits).toEqual(["a1b2c3d4e5"]);
  });
  it("finds pull request URLs in output and command, deduplicated", () => {
    const r = extractRefs(
      "gh pr view https://github.com/Transcality/django_base_login/pull/812",
      "https://github.com/Transcality/django_base_login/pull/812\nhttps://github.com/Transcality/infra_module/pull/249/files",
    );
    expect(r.prs).toEqual([
      "https://github.com/Transcality/django_base_login/pull/812",
      "https://github.com/Transcality/infra_module/pull/249",
    ]);
  });
  it("ignores bracketed text that is not a commit line, and non-git commands", () => {
    expect(extractRefs("echo", "[INFO 2026] started").commits).toEqual([]);
    expect(extractRefs("ls", "[main 3f2a9c4] looks like one").commits).toEqual([]);
  });
  it("round-trips through the refs column format", () => {
    const refs = { commits: ["3f2a9c4"], prs: ["https://github.com/o/r/pull/1"] };
    expect(formatRefs(refs)).toBe("commit:3f2a9c4,pr:https://github.com/o/r/pull/1");
    expect(parseRefs(formatRefs(refs))).toEqual(refs);
    expect(parseRefs("")).toEqual({ commits: [], prs: [] });
  });
});
