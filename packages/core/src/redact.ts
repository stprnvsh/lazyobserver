/**
 * Secret scrubbing — the redaction pass (ON by default for new configs;
 * `lzo redaction off` stores captures verbatim).
 *
 * When enabled it runs at CAPTURE time (event payloads, transcript messages,
 * memory writes); exports (reports, day docs), the session brief and every
 * MCP answer are scrubbed too. Deliberately aggressive: a false positive
 * costs a hint of context, a false negative leaks a credential.
 *
 * Replacements are functions, never `$n` templates: the old template code
 * resolved `$1` to the whole match, so assignments, Bearer headers and URL
 * credentials kept their secret and only gained a marker.
 */

export interface RedactionResult {
  text: string;
  hits: number;
}

type Replace = (match: string, ...groups: string[]) => string;

/** values that look assigned but are not secrets (types, references, markers) */
const NOT_A_VALUE =
  String.raw`(?!(?:string|number|boolean|null|undefined|true|false|none|required|optional|object|unknown|str|int|bool|list|dict|any)\b)(?![$<{-]|process\.env|os\.environ|\[REDACTED|\.{0,2}\/|~\/)(?![\d.]+(?![^\s"'&,;\\]))`;

/** names that hold a reference to a secret, not the secret (TOKEN_FILE, --token-path) */
const NAMES_A_REFERENCE = /(?:file|path|dir|type|count|len|length|name|id|tokens)$/i;

/** names whose value is a secret: PGPASSWORD, client_secret, x-api-key, SECRET_KEY, AccountKey */
const SECRET_NAME =
  String.raw`[\w-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|account[_-]?key|private[_-]?key|credential)[\w-]*`;

const PATTERNS: [RegExp, Replace][] = [
  // key material blocks (literal or JSON-escaped newlines), PGP included
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g,
    () => "[REDACTED:private-key]",
  ],
  // a truncated key (no END line): to the first character a key cannot hold
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:\\[nr]|[\sA-Za-z0-9+/=:-])*/g,
    () => "[REDACTED:private-key]",
  ],
  // provider tokens with a recognisable shape
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, () => "[REDACTED:aws-key-id]"],
  // a bare AWS secret access key: exactly 40 base64 chars with upper, lower
  // and a digit (git SHAs are lowercase hex, so they never match)
  [
    /(?<![A-Za-z0-9/+=])(?=[A-Za-z0-9/+]{0,39}[A-Z])(?=[A-Za-z0-9/+]{0,39}[a-z])(?=[A-Za-z0-9/+]{0,39}[0-9])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g,
    () => "[REDACTED:aws-secret]",
  ],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, () => "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, () => "[REDACTED:github-token]"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, () => "[REDACTED:gitlab-token]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, () => "[REDACTED:slack-token]"],
  [
    /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9_/-]{10,}/g,
    (_m, base) => `${base}[REDACTED]`,
  ],
  [/\bpk_\d+_[A-Z0-9]{16,}\b/g, () => "[REDACTED:clickup-key]"],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, () => "[REDACTED:stripe-key]"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, () => "[REDACTED:api-key]"],
  [/\bAIza[0-9A-Za-z_-]{35}/g, () => "[REDACTED:google-key]"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, () => "[REDACTED:sendgrid-key]"],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, () => "[REDACTED:npm-token]"],
  [/\bhf_[A-Za-z0-9]{30,}\b/g, () => "[REDACTED:hf-token]"],
  [/\bapi-[A-Fa-f0-9]{32}\b/g, () => "[REDACTED:api-key]"],
  [
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
    () => "[REDACTED:jwt]",
  ],
  // Authorization: Bearer <token>, Basic <base64 of user:password>, Token
  // <value with a digit>. "Basic Authentication" is a word, and a hash after
  // "digest" is not a credential (Digest auth sends key="value" pairs).
  [
    /\b(bearer|basic|token)\s+(?!\[REDACTED)([A-Za-z0-9._~+/=-]{12,})/gi,
    (m, scheme, value) => {
      const s = scheme.toLowerCase();
      const credential =
        s === "bearer" ||
        (s === "token" && /[0-9]/.test(value)) ||
        (s === "basic" &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(value) &&
          value.length % 4 !== 1 &&
          /^[\x20-\x7e]+:[\x20-\x7e]*$/.test(Buffer.from(value, "base64").toString("latin1")));
      return credential ? `${scheme} [REDACTED]` : m;
    },
  ],
  // credentials embedded in URLs — ANY scheme (postgres://, redis://, ...)
  [
    /(\b[a-z][a-z0-9+.-]*:\/\/)([^\s/:@\\]+):(?!\[REDACTED\])([^\s/@\\]+)@/gi,
    (_m, scheme, user) => `${scheme}${user}:[REDACTED]@`,
  ],
  // command-line flags: --password x, --client-secret=x, --token "x"
  [
    new RegExp(String.raw`(?<![^\s"'=])(--?${SECRET_NAME})(=|\s+)(\\?["']?)${NOT_A_VALUE}[^\s"'\\]{4,}`, "gi"),
    (m, flag, sep, quote) =>
      NAMES_A_REFERENCE.test(flag) ? m : `${flag}${sep}${quote}[REDACTED]`,
  ],
  // email addresses — not git@ remotes, not icon@2x.png / pkg@1.2.3 (the
  // domain must start with a letter and end in a 2+ letter TLD)
  [
    /(?<![\w.%+-])(?!git@)[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
    () => "[REDACTED:email]",
  ],
  // key/value assignments, env-style names included (PGPASSWORD=..., DB_SECRET: "...",
  // SECRET_KEY = '...', "client_secret": "...", AccountKey=...)
  [
    // a value never takes a backslash: inside serialized JSON that would eat
    // the escape of a quote and break the document
    new RegExp(String.raw`(?<![:/])\b(${SECRET_NAME})(\\?["']?\s*[=:]\s*\\?["']?)${NOT_A_VALUE}[^\s"'&,;\\]{6,}`, "gi"),
    (m, name, sep) => (NAMES_A_REFERENCE.test(name) ? m : `${name}${sep}[REDACTED]`),
  ],
];

export function redactSecrets(text: string): RedactionResult {
  let out = text;
  let hits = 0;
  for (const [pattern, replace] of PATTERNS) {
    out = out.replace(pattern, (...args: unknown[]) => {
      const match = String(args[0]);
      // args: match, ...groups, offset, input[, named groups]
      const groups = args.slice(1).filter((a): a is string => typeof a === "string" || a === undefined).map((g) => g ?? "");
      const next = replace(match, ...groups);
      if (next !== match) hits++;
      return next;
    });
  }
  return { text: out, hits };
}

/** JSON fields that hold paths: never rewritten, so paths stay comparable and usable. */
export const PATH_KEYS = new Set(["file_path", "notebook_path", "path", "cwd", "transcript_path", "agent_transcript_path", "scratchpad_dir"]);

/** Every string inside a parsed JSON value, redacted (path fields kept); counts hits. */
function redactJsonValue(v: unknown, acc: { hits: number }, key = ""): unknown {
  if (typeof v === "string") {
    if (PATH_KEYS.has(key)) return v;
    const r = redactSecrets(v);
    acc.hits += r.hits;
    return r.text;
  }
  if (Array.isArray(v)) return v.map((x) => redactJsonValue(x, acc, key));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactJsonValue(x, acc, k)]));
  }
  return v;
}

/**
 * Redact a stored text: a JSON document field by field (it stays valid
 * JSON, and an unchanged one stays byte-identical), anything else as text.
 */
export function redactText(text: string): RedactionResult {
  const t = text.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return redactSecrets(text);
    }
    const acc = { hits: 0 };
    const out = redactJsonValue(parsed, acc);
    return acc.hits === 0 ? { text, hits: 0 } : { text: JSON.stringify(out), hits: acc.hits };
  }
  return redactSecrets(text);
}

/** Redact every string field of a record (memory rows, task rows, ...). */
export function redactRecord(
  row: Record<string, unknown>,
): { row: Record<string, unknown>; hits: number } {
  let hits = 0;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "string") {
      const r = redactText(v);
      out[k] = r.text;
      hits += r.hits;
    } else {
      out[k] = v;
    }
  }
  return { row: out, hits };
}
