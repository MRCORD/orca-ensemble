// The browser view: the worker serves the plugin's frames on 127.0.0.1, under a random token, with a small stand-in for
// Orca's `window.orca` that sends the frame's requests to the worker over HTTP and its change events over server-sent
// events. `/<token>/` is the overview of every session, `/<token>/report/<run>` a run's report. Anyone who can open the
// URL can do what these pages can (read sessions and runs, focus agents), so the token is the key: it is made when the
// worker starts, kept only in memory, and given out only to this user's own panel and `orca-ensemble`.
import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { toJson } from "../shared/json";

/** A request handler of the frames' API (`api.<name>`), as the panel calls it. */
export type WebHandler = (input: unknown) => Promise<unknown>;

/** The calls the overview and the run report make (`call(...)` in src/ui/overview.tsx and src/ui/run*), the only ones
 *  served to a browser: reading sessions and runs, and focusing an agent in Orca. Starting sessions, confirming briefs,
 *  sending text and editing teams stay in Orca. */
export const BROWSER_CALLS: Readonly<Record<string, true>> = { overview: true, runDetail: true, focus: true };

/** The handler a browser may call for `name`, from the frames' API; undefined for any call outside BROWSER_CALLS. */
export function browserHandler(api: Readonly<Record<string, unknown>>, name: string): WebHandler | undefined {
  if (!Object.hasOwn(BROWSER_CALLS, name)) return undefined;
  const handler = api[name];
  return typeof handler === "function" ? async (input) => (handler as (input: unknown) => unknown)(input) : undefined;
}

export interface WebDeps {
  /** The built pages: the run report (dist/run-report.html) and the overview (dist/overview.html). */
  reportHtml: string;
  overviewHtml: string;
  /** The handler for `api.<name>`, or undefined when there is none. */
  handler(name: string): WebHandler | undefined;
  log(message: string): void;
}

export interface WebServer {
  /** Settles once the server listens (or failed to). */
  ready: Promise<void>;
  /** The URL of a run's report, or of the overview without a run, once the server listens; null before. */
  url(runId?: string): string | null;
  /** Tells the open browser reports what changed, as Orca's `panels.post("changed")` tells the frames. */
  post(event: string, data: unknown): void;
  close(): void;
}

/** Opens a URL in this machine's default browser. */
export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const [command, args] = platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  return new Promise((resolve, reject) => execFile(command, args, (error) => (error ? reject(error) : resolve())));
}

const MAX_BODY = 1024 * 1024;

/** The stand-in for Orca's frame API; `base` is the token's path, `runId` the run a report shows (null on the overview). */
export function frameShim(base: string, runId: string | null): string {
  const link = runId === null ? "" : JSON.stringify({ agentTeamRun: runId });
  // Kept to what the pages use: plugin.request/on, document.get/onDidChange (the report), on("theme"), shell.openExternal.
  return `<script>(() => {
  const base = ${JSON.stringify(base)};
  const listeners = new Map();
  const events = new EventSource(base + "/events");
  events.addEventListener("message", (message) => {
    let parsed;
    try { parsed = JSON.parse(message.data); } catch { return; }
    for (const handler of listeners.get(parsed.event) ?? []) handler(parsed.data);
  });
  const subscribe = (name, handler) => {
    const set = listeners.get(name) ?? new Set();
    set.add(handler);
    listeners.set(name, set);
    return { dispose: () => set.delete(handler) };
  };
  const none = { dispose() {} };
  const document = { version: 1, readOnly: true, content: { kind: "text", text: ${JSON.stringify(link)} } };
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const scheme = () => { window.document.documentElement.classList.toggle("light", !dark.matches); window.document.documentElement.classList.toggle("dark", dark.matches); };
  scheme();
  dark.addEventListener("change", scheme);
  window.orca = Object.freeze({
    api: { major: 1, minor: 9 },
    locale: navigator.language,
    host: { call: () => Promise.reject(new Error("Not available in a browser tab.")), has: () => false },
    plugin: {
      request: async (name, input) => {
        const response = await fetch(base + "/api/" + encodeURIComponent(name), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input ?? {}) });
        const text = await response.text();
        if (!response.ok) throw new Error(text || response.statusText);
        return text ? JSON.parse(text) : null;
      },
      on: subscribe,
    },
    on: () => none,
    shell: { openExternal: async (url) => ({ opened: !!window.open(url, "_blank", "noopener") }) },
    document: { get: async () => document, onDidChange: () => none, applyEdit: () => Promise.reject(new Error("The report is read-only here.")) },
  });
})();</script>`;
}

/** A page with the stand-in put ahead of the page's own script, so `window.orca` exists when it runs. */
export function framePage(html: string, base: string, runId: string | null): string {
  const at = html.indexOf("<script>");
  if (at < 0) throw new Error("The page has no script.");
  return html.slice(0, at) + frameShim(base, runId) + html.slice(at);
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(request: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("The request is too large.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Headers for every answer; the page itself also may not be framed, and loads nothing but its inline code and this server. */
const BASE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };
const PAGE_HEADERS = { "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'", "x-frame-options": "DENY" };

function send(response: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": type, ...BASE_HEADERS, ...extra });
  response.end(body);
}

/** Starts the server on a free port of 127.0.0.1; the token is new every time the worker starts. */
export function startWebServer(deps: WebDeps, token: string = randomBytes(24).toString("base64url")): WebServer {
  const clients = new Set<ServerResponse>();
  let port: number | null = null;
  const server: Server = createServer((request, response) => {
    void route(request, response).catch((error) => {
      deps.log(`browser report: ${String(error)}`);
      if (!response.headersSent) send(response, 500, "text/plain; charset=utf-8", "The plugin could not answer.");
      else response.end();
    });
  });

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Only this address: a page on another site that resolves its own name to 127.0.0.1 sends its own Host.
    if (port === null || request.headers.host !== `127.0.0.1:${port}`) return send(response, 403, "text/plain; charset=utf-8", "Forbidden.");
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    const [given, kind, ...rest] = url.pathname.split("/").filter(Boolean);
    if (!given || !sameToken(given, token)) return send(response, 404, "text/plain; charset=utf-8", "Not found.");
    const base = `/${token}`;
    if (request.method === "GET" && kind === undefined) {
      // The overview links to its reports relatively, so it lives at the token's folder.
      if (!url.pathname.endsWith("/")) {
        response.writeHead(308, { location: `${base}/`, ...BASE_HEADERS });
        return void response.end();
      }
      return send(response, 200, "text/html; charset=utf-8", framePage(await readFile(deps.overviewHtml, "utf8"), base, null), PAGE_HEADERS);
    }
    if (request.method === "GET" && kind === "report" && rest.length === 1) {
      const runId = decodeURIComponent(rest[0]!);
      return send(response, 200, "text/html; charset=utf-8", framePage(await readFile(deps.reportHtml, "utf8"), base, runId), PAGE_HEADERS);
    }
    if (request.method === "GET" && kind === "events" && rest.length === 0) {
      response.writeHead(200, { "content-type": "text/event-stream", ...BASE_HEADERS, connection: "keep-alive" });
      response.write(": connected\n\n");
      clients.add(response);
      request.on("close", () => clients.delete(response));
      return;
    }
    if (request.method === "POST" && kind === "api" && rest.length === 1) {
      const name = decodeURIComponent(rest[0]!);
      const handler = name.startsWith("api.") ? deps.handler(name.slice(4)) : undefined;
      if (!handler) return send(response, 404, "text/plain; charset=utf-8", `No request ${name}.`);
      // A JSON body only: a form or a plain-text post from another page can't be sent as JSON without a preflight.
      if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) return send(response, 415, "text/plain; charset=utf-8", "JSON only.");
      const text = await readBody(request);
      let input: unknown;
      try {
        input = text ? JSON.parse(text) : {};
      } catch {
        return send(response, 400, "text/plain; charset=utf-8", "The body is not JSON.");
      }
      return send(response, 200, "application/json; charset=utf-8", JSON.stringify(toJson(await handler(input)) ?? null));
    }
    return send(response, 404, "text/plain; charset=utf-8", "Not found.");
  }

  server.on("error", (error) => deps.log(`browser report: ${String(error)}`));
  // The executor form: the plugin targets Node 20 (ES2023), which has no Promise.withResolvers.
  const ready = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      resolve();
    });
  });
  // A failed listen is logged by the error handler above; `ready` lets a caller wait on it.
  ready.catch(() => undefined);
  // Keep the event streams open through idle proxies and sleeping laptops.
  const ping = setInterval(() => {
    for (const client of clients) client.write(": ping\n\n");
  }, 25_000);
  ping.unref?.();

  return {
    ready,
    url: (runId) => (port === null ? null : `http://127.0.0.1:${port}/${token}/${runId === undefined ? "" : `report/${encodeURIComponent(runId)}`}`),
    post(event, data) {
      const line = `data: ${JSON.stringify({ event, data })}\n\n`;
      for (const client of clients) client.write(line);
    },
    close() {
      clearInterval(ping);
      for (const client of clients) client.end();
      clients.clear();
      server.close();
    },
  };
}
