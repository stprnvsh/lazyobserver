/**
 * Requirements encoded here (independent review, 12-16):
 *  - a value never takes the backslash of an escaped quote with it: text
 *    inside serialized JSON stays valid JSON (3,252 live payloads broke);
 *  - escaped quoted values are scrubbed: PGPASSWORD=\"…\", --password \"…\";
 *  - basic/digest need a digit or "=" in what follows ("Basic Authentication"
 *    and "SessionAuthentication" are words);
 *  - hf_ tokens, PGP private key blocks and truncated PEM keys are scrubbed;
 *  - redactText redacts a JSON document field by field and keeps it valid.
 * Secrets are synthetic and assembled at runtime.
 */
import { describe, expect, it } from "vitest";

import { redactSecrets, redactText } from "../src/redact.js";

const fake = (n: number) => Array.from({ length: n }, (_, i) => "Ab3Cd5Ef7Gh9Jk2Mn4Pq6Rs8Tu"[(i * 5 + n) % 26]).join("");

describe("escaped quotes", () => {
  it("never consumes the backslash of \\\" inside serialized JSON", () => {
    const json = JSON.stringify({ tool_input: { command: `export PGPASSWORD="${fake(16)}" && psql`, other: 'say "token: abcdefgh" now' } });
    const out = redactSecrets(json).text;
    expect(() => JSON.parse(out)).not.toThrow();
    expect(out).not.toContain(fake(16));
  });

  it("scrubs escaped quoted values", () => {
    const s1 = fake(18);
    const s2 = fake(15);
    const out = redactSecrets(`run PGPASSWORD=\\"${s1}\\" psql; mysql --password \\"${s2}\\"`).text;
    expect(out).not.toContain(s1);
    expect(out).not.toContain(s2);
    expect(out).toContain('PGPASSWORD=\\"[REDACTED]\\"');
  });
});

describe("basic and digest", () => {
  it("are left alone when followed by a word", () => {
    // on a live clone 18 hits remained with a digit or "=": hashes and ids
    for (const t of ["DRF Basic Authentication and SessionAuthentication", "use Digest authentication here", "the basic configuration file", "image digest 3f2a9c4e1b7d8a6f", "Basic 2026fooBarBaz1x", "basic ab12cd34ef56gh78=="]) {
      expect(redactSecrets(t)).toEqual({ text: t, hits: 0 });
    }
  });
  it("still scrub a credential", () => {
    const b64 = Buffer.from(`user:${fake(12)}`).toString("base64");
    expect(redactSecrets(`Authorization: Basic ${b64}`).text).toBe("Authorization: Basic [REDACTED]");
  });
});

describe("more key shapes", () => {
  it("scrubs hf_ tokens, PGP blocks and truncated PEM keys", () => {
    const hf = `hf_${fake(34)}`;
    expect(redactSecrets(`HF ${hf} ok`).text).toBe("HF [REDACTED:hf-token] ok");
    const pgp = `-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQ${fake(60)}\n=${fake(4)}\n-----END PGP PRIVATE KEY BLOCK-----`;
    expect(redactSecrets(`key:\n${pgp}\ndone`).text).toBe("key:\n[REDACTED:private-key]\ndone");
    const cut = `-----BEGIN RSA PRIVATE KEY-----\nMIIE${fake(64)}\n${fake(64)}`;
    const out = redactSecrets(`pasted ${cut}`).text;
    expect(out).not.toContain(fake(64));
    expect(out).toContain("[REDACTED:private-key]");
    const esc = `"-----BEGIN PRIVATE KEY-----\\nMIIE${fake(64)}\\n${fake(40)}`;
    expect(redactSecrets(esc).text).not.toContain(fake(40));
  });
});

describe("redactText", () => {
  it("never rewrites path fields (paths must stay unchanged)", () => {
    const doc = JSON.stringify({ tool_input: { file_path: "/Users/a/Mail/jane.doe@example-corp.com/notes.md", command: "cat jane.doe@example-corp.com" }, cwd: "/w/password=abcdefgh/x" });
    const out = JSON.parse(redactText(doc).text);
    expect(out.tool_input.file_path).toBe("/Users/a/Mail/jane.doe@example-corp.com/notes.md");
    expect(out.cwd).toBe("/w/password=abcdefgh/x");
    expect(out.tool_input.command).toBe("cat [REDACTED:email]");
  });

  it("redacts a JSON document field by field and keeps it valid", () => {
    const doc = JSON.stringify({ a: `token=${fake(20)}\\"x`, list: [`Bearer ${fake(30)}`], n: 3 });
    const out = redactText(doc);
    const parsed = JSON.parse(out.text) as { a: string; list: string[]; n: number };
    expect(parsed.a).toBe('token=[REDACTED]\\"x');
    expect(parsed.list[0]).toBe("Bearer [REDACTED]");
    expect(parsed.n).toBe(3);
    expect(out.hits).toBe(2);
  });
  it("leaves an unchanged document byte-identical and falls back to text for non-JSON", () => {
    const doc = '{ "a" : 1.0,  "b": "plain" }';
    expect(redactText(doc)).toEqual({ text: doc, hits: 0 });
    expect(redactText(`not json token=${fake(20)}`).text).toBe("not json token=[REDACTED]");
  });
});
