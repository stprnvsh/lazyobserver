/**
 * Requirements encoded here (2026-12-16 audit: 22 of 33 synthetic secrets
 * survived redaction):
 *  - the secret VALUE never survives, for every credential shape below;
 *    asserting "[REDACTED" appears is not enough (the old backreference bug
 *    kept the value and appended a marker);
 *  - the label and the surrounding context survive, so the text still reads.
 *
 * Every secret is synthetic and assembled at runtime, so no token-shaped
 * literal sits in the repo for a secret scanner to flag.
 */
import { describe, expect, it } from "vitest";

import { redactSecrets } from "../src/redact.js";

/** deterministic fake of `n` chars from `alphabet` */
function fake(n: number, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"): string {
  let s = "";
  for (let i = 0; i < n; i++) s += alphabet[(i * 7 + n * 3) % alphabet.length];
  return s;
}
const HEX = "0123456789abcdef";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** [name, text before, secret value, text after] */
const CASES: [string, string, string, string][] = [
  ["env assignment", "export AWS_SECRET_ACCESS_KEY=", fake(40), " && aws s3 ls"],
  ["aws credentials file", "aws_secret_access_key = ", fake(40), "\nregion = eu"],
  ["SECRET_KEY setting", "SECRET_KEY = '", "django-insecure-" + fake(40), "'"],
  ["json client_secret", '{"client_secret": "', fake(30), '"}'],
  ["PGPASSWORD", "PGPASSWORD=", fake(14), " psql -h db"],
  ["labelled hex token", "TOKEN: ", fake(64, HEX), " end"],
  ["x-api-key header", 'curl -H "x-api-key: ', fake(32), '" https://api.example.com'],
  ["bearer header", "Authorization: Bearer ", fake(40), "\nAccept: json"],
  ["basic auth header", "Authorization: Basic ", Buffer.from("user:" + fake(12)).toString("base64"), "\n"],
  ["postgres url", "psql postgres://app:", fake(16), "@db.internal:5432/plan"],
  ["DATABASE_URL", "DATABASE_URL=postgresql://app:", fake(16), "@db:5432/x"],
  ["password flag", "mysql -u root --password ", fake(14), " -e 'select 1'"],
  ["client-secret flag", "aws cognito-idp x --client-secret ", fake(52), " --region eu"],
  ["bare 40-char aws secret", "the key is ", fake(19) + "/" + fake(20), " ok"],
  ["gitlab token", "token ", "glpat-" + fake(20), " ok"],
  ["slack webhook", "post to https://hooks.slack.com/services/T", fake(8, UPPER) + "/B" + fake(8, UPPER) + "/" + fake(24), " now"],
  ["stripe key", "key ", "sk_" + "live_" + fake(24), " ok"],
  ["google api key", "key=", "AI" + "za" + fake(35), "&q=1"],
  ["sendgrid key", "key ", "SG." + fake(22) + "." + fake(43), " ok"],
  ["npm token", "//registry.npmjs.org/:_authToken=", "npm_" + fake(36), "\n"],
  ["smtp2go key", "SMTP2GO key ", "api-" + fake(32, "0123456789ABCDEF"), " ok"],
  ["azure account key", "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=", fake(86) + "==", ";EndpointSuffix=core.windows.net"],
];

describe("redactSecrets never keeps the secret value", () => {
  for (const [name, before, secret, after] of CASES) {
    it(`scrubs ${name}`, () => {
      const r = redactSecrets(`context ${before}${secret}${after} tail`);
      expect(r.text).not.toContain(secret);
      // no fragment of the value survives either (8-char windows)
      for (let i = 0; i + 8 <= secret.length; i += 4) {
        expect(r.text).not.toContain(secret.slice(i, i + 8));
      }
      expect(r.text).toContain("context ");
      expect(r.text).toContain(" tail");
      expect(r.hits).toBeGreaterThanOrEqual(1);
    });
  }

  it("keeps the label of an assignment and replaces only the value", () => {
    const secret = fake(20);
    expect(redactSecrets(`export DB_PASSWORD=${secret} next`).text).toBe(
      "export DB_PASSWORD=[REDACTED] next",
    );
    expect(redactSecrets(`Authorization: Bearer ${secret}${secret}x`).text).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactSecrets(`postgres://app:${secret}@db:5432/x`).text).toBe(
      "postgres://app:[REDACTED]@db:5432/x",
    );
  });

  it("keeps JSON valid when it redacts inside a JSON string", () => {
    const json = JSON.stringify({ env: `PGPASSWORD=${fake(14)}`, client_secret: fake(30) });
    const out = redactSecrets(json).text;
    expect(() => JSON.parse(out)).not.toThrow();
    expect(out).not.toContain(fake(14));
  });

  it("leaves types, env references and prose alone", () => {
    for (const clean of [
      "interface Cfg { token: string; password?: undefined }",
      "const apiKey = process.env.API_KEY;",
      'password: "${PASSWORD}" and token=$GITHUB_TOKEN',
      "the basic setup works; a token bucket of size 10",
      "run with --token-file ./t.txt",
      '{"input_tokens":152,"cache_read_tokens":20858150,"max_tokens": 4096}',
      "aws secretsmanager get-secret-value --secret-id prod/db --query SecretString",
      "aws secretsmanager list-secrets --max-results 10",
      "arn:aws:secretsmanager:eu-central-1:123456789012:secret:prod/db-app-AbCdEf",
      "commit 3f2a9c4e1b7d8a6f5e4c3b2a1908f7e6d5c4b3a2 merged",
      "see https://example.com/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u",
    ]) {
      expect(redactSecrets(clean)).toEqual({ text: clean, hits: 0 });
    }
  });

  it("is idempotent: redacting twice changes nothing more", () => {
    const once = redactSecrets(`export TOKEN=${fake(30)} and Bearer ${fake(30)}`).text;
    expect(redactSecrets(once)).toEqual({ text: once, hits: 0 });
  });
});
