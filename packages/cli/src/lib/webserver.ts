/**
 * The local web app (`lzo web`) — full observability in the browser.
 * Read-only over the store (MVCC-safe next to the daemon), localhost only.
 * Zero frontend dependencies: one self-contained page + a JSON API.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { URL } from "node:url";

import {
  Embedder,
  localDate,
  PATH_KEYS,
  redactSecrets,
  redactText,
  smartSearch,
  Store,
  TABLES,
} from "@lazyobserver/core";

import { assembleReport, renderHtml, renderMarkdown } from "./report.js";
import { DASHBOARD_HTML } from "./webhtml.js";

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".map": "application/json",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** The built React app (@lazyobserver/web/dist); null when not built. */
function webDistDir(): string | null {
  try {
    const require_ = createRequire(import.meta.url);
    const pkg = require_.resolve("@lazyobserver/web/package.json");
    const dir = path.join(path.dirname(pkg), "dist");
    return existsSync(path.join(dir, "index.html")) ? dir : null;
  } catch {
    return null;
  }
}

/** Every string inside `v`, redacted field by field (path fields kept, JSON strings stay valid JSON). */
export function redactDeep(v: unknown, key = ""): unknown {
  if (typeof v === "string") return PATH_KEYS.has(key) ? v : redactText(v).text;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, key));
  if (v && typeof v === "object" && !(ArrayBuffer.isView(v))) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, k)]));
  }
  return v;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_RE = /^[\w.-]{1,128}$/;

/** A request whose Host names this machine (DNS rebinding sends another name). */
function localHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host.toLowerCase());
}

export async function startWebServer(port: number): Promise<http.Server> {
  const store = await Store.open();
  let embedder: Embedder | null = null;
  const dist = webDistDir();

  const json = (res: http.ServerResponse, data: unknown): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(redactDeep(data)));
  };
  const bad = (res: http.ServerResponse, status: number, msg: string): void => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: msg }));
  };

  const server = http.createServer(async (req, res) => {
    try {
      const actual = (server.address() as { port: number } | null)?.port ?? port;
      if (!localHost(req.headers.host, actual)) return bad(res, 403, "host not allowed");
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${actual}`);
      const date = url.searchParams.get("date") ?? localDate();
      if (!DATE_RE.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00`))) {
        return bad(res, 400, "date must be YYYY-MM-DD");
      }
      const sessionParam = url.searchParams.get("session") ?? "";
      if (sessionParam && !SESSION_RE.test(sessionParam)) return bad(res, 400, "bad session id");

      if (url.pathname === "/" || url.pathname.startsWith("/assets/")) {
        // the React app when built; the embedded vanilla page as fallback
        if (dist) {
          const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
          const file = path.resolve(dist, rel);
          if (!file.startsWith(dist + path.sep)) {
            res.writeHead(403).end();
            return;
          }
          try {
            const body = await readFile(file);
            res.writeHead(200, {
              "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
            });
            res.end(body);
          } catch {
            res.writeHead(404).end("not found");
          }
        } else {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(DASHBOARD_HTML);
        }
      } else if (url.pathname === "/api/report") {
        const r = await assembleReport(store, date);
        json(res, r);
      } else if (url.pathname === "/api/tasks") {
        const rows = await (await store.table(TABLES.tasks))
          .query()
          .limit(2000)
          .toArray();
        json(res, rows.map((r) => ({ ...r, vector: undefined })));
      } else if (url.pathname === "/api/journal") {
        const rows = await (await store.table(TABLES.dailyMemory))
          .query()
          .where(`date = '${date}'`)
          .limit(300)
          .toArray();
        json(res, rows.map((r) => ({ ...r, vector: undefined })));
      } else if (url.pathname === "/api/events") {
        const from = Date.parse(`${date}T00:00:00`);
        const to = Date.parse(`${date}T23:59:59.999`);
        const where = sessionParam ? `session_id = '${sessionParam}'` : `ts >= ${from} AND ts <= ${to}`;
        const rows = await (await store.table(TABLES.events))
          .query()
          .where(where)
          .limit(3000)
          .toArray();
        json(
          res,
          (rows as { ts: number }[]).sort((a, b) => a.ts - b.ts),
        );
      } else if (url.pathname === "/api/search") {
        const q = url.searchParams.get("q") ?? "";
        if (!q) return json(res, { memory: [], messages: [] });
        embedder ??= new Embedder();
        const vector = await embedder.embedOne(q);
        const [mem, msgs] = await Promise.all([
          smartSearch(store, TABLES.codebaseMemory, {
            query: q,
            vector,
            k: 8,
            where: "status = 'active'",
          }),
          smartSearch(store, TABLES.messages, { query: q, vector, k: 8 }),
        ]);
        json(res, {
          memory: mem.rows.map((r) => ({ ...r, vector: undefined })),
          messages: msgs.rows.map((r) => ({ ...r, vector: undefined })),
        });
      } else if (url.pathname.startsWith("/export/")) {
        const m = url.pathname.match(/^\/export\/(\d{4}-\d{2}-\d{2})\.(md|html|json)$/);
        if (!m) {
          res.writeHead(404).end("bad export path");
          return;
        }
        if (!Number.isFinite(Date.parse(`${m[1]}T00:00:00`))) {
          return bad(res, 400, "date must be YYYY-MM-DD");
        }
        const r = await assembleReport(store, m[1]);
        // exports are always scrubbed, whatever the capture setting
        const scrub = (s: string): string => redactSecrets(s).text;
        if (m[2] === "json") return json(res, r);
        const body = scrub(m[2] === "md" ? renderMarkdown(r) : renderHtml(r));
        res.writeHead(200, {
          "content-type": m[2] === "md" ? "text/markdown" : "text/html",
          "content-disposition": `attachment; filename="lazyobserver-${m[1]}.${m[2]}"`,
        });
        res.end(body);
      } else {
        res.writeHead(404).end("not found");
      }
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (err as Error).message }));
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
