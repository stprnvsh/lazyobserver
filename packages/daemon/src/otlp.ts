/**
 * Minimal OTLP/HTTP (JSON) receiver on 127.0.0.1 for Claude Code telemetry.
 *
 * We configure sessions with OTEL_EXPORTER_OTLP_PROTOCOL=http/json, so the
 * bodies are plain JSON. Log records named like `claude_code.api_request`
 * carry model / token / cost attributes — the precise per-request accounting
 * that transcripts approximate. Metrics are accepted (200) and dropped:
 * the same numbers arrive via logs.
 */
import { createHash } from "node:crypto";
import http from "node:http";

import type { Writer } from "./ingest/writer.js";

/** request bodies above this are refused (413) instead of buffered */
export const MAX_OTLP_BODY = 5 * 1024 * 1024;

/** attributes an api_request row keeps: the accounting, not the identity */
const KEEP = [
  "model",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "cost_usd",
  "duration_ms",
  "request_id",
  "prompt.id",
  "event.sequence",
  "event.timestamp",
];

interface OtlpAttr {
  key: string;
  value?: {
    stringValue?: string;
    intValue?: string | number;
    doubleValue?: number;
    boolValue?: boolean;
  };
}

function attrsToObject(attrs: OtlpAttr[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of attrs ?? []) {
    const v = a.value ?? {};
    out[a.key] =
      v.stringValue ??
      (v.intValue !== undefined ? Number(v.intValue) : undefined) ??
      v.doubleValue ??
      v.boolValue;
  }
  return out;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function ingestOtlpLogs(body: unknown, writer: Writer): number {
  let count = 0;
  const root = body as {
    resourceLogs?: {
      scopeLogs?: {
        logRecords?: {
          timeUnixNano?: string;
          body?: { stringValue?: string };
          attributes?: OtlpAttr[];
        }[];
      }[];
    }[];
  };
  for (const rl of root.resourceLogs ?? []) {
    for (const sl of rl.scopeLogs ?? []) {
      for (const rec of sl.logRecords ?? []) {
        const attrs = attrsToObject(rec.attributes);
        const eventName = String(
          attrs["event.name"] ?? rec.body?.stringValue ?? "",
        );
        if (!eventName.includes("api_request")) continue;

        const sessionId = String(
          attrs["session.id"] ?? attrs["session_id"] ?? "",
        );
        const parsedNano = rec.timeUnixNano ? Number(rec.timeUnixNano) : NaN;
        const ts = Number.isFinite(parsedNano) && parsedNano > 0 ? Math.floor(parsedNano / 1e6) : Date.now();
        const tokensIn = num(attrs["input_tokens"]);
        const tokensOut = num(attrs["output_tokens"]);
        const cost = num(attrs["cost_usd"]);
        // the record itself names the row: a re-sent batch replaces it,
        // two records of one millisecond stay two rows
        const id = `otlp-${createHash("sha1")
          .update(`${rec.timeUnixNano ?? ""}\n${JSON.stringify(rec.attributes ?? [])}`)
          .digest("hex")
          .slice(0, 24)}`;
        const where = writer.sessionInfo(sessionId);

        writer.queueEvent({
          id,
          ts,
          session_id: sessionId,
          surface: "",
          actor: "agent",
          kind: "api_request",
          repo: where?.repo ?? "",
          workspace: where?.workspace ?? "",
          branch: where?.branch ?? "",
          task_id: "",
          // the accounting attributes only (no user.email, terminal, ...)
          payload: JSON.stringify(
            Object.fromEntries(
              KEEP.filter((k) => attrs[k] !== undefined).map((k) => {
                const v = attrs[k];
                return [k, typeof v === "string" ? v.slice(0, 200) : v];
              }),
            ),
          ),
          tokens_in: tokensIn,
          tokens_out: tokensOut,
          cost_usd: cost,
          ticket: where?.ticket ?? "",
          step: where?.step ?? "",
          repo_id: where?.repo_id ?? "",
          refs: "",
        });
        if (sessionId) {
          writer.touchSession({
            id: sessionId,
            cost: { id, usd: cost },
            model: String(attrs["model"] ?? "") || undefined,
            ended_at: ts,
          });
        }
        count++;
      }
    }
  }
  return count;
}

export function startOtlpServer(
  writer: Writer,
  port: number,
  onEvent?: (n: number) => void,
): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    // low disk: nothing is committed, so nothing is queued either (the
    // exporter retries later or drops the batch)
    if (writer.paused) {
      req.resume();
      res.writeHead(503, { "retry-after": "60" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on("data", (c: Buffer) => {
      if (refused) return;
      size += c.length;
      if (size > MAX_OTLP_BODY) {
        refused = true;
        chunks.length = 0;
        res.writeHead(413, { connection: "close" }).end();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (refused) return;
      if (req.url?.startsWith("/v1/logs")) {
        try {
          const n = ingestOtlpLogs(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
            writer,
          );
          onEvent?.(n);
        } catch {
          /* protobuf or malformed — acknowledge and drop */
        }
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
