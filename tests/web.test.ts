import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startWebServer, type WebServer } from "../src/worker/web";

const TOKEN = "t0ken-for-tests-0123456789abcdef";

/** One HTTP request to the server, with the Host header given (Node's fetch can't set it). */
function hit(url: string, options: { method?: string; host?: string; type?: string; body?: string } = {}): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: target.port, path: target.pathname, method: options.method ?? "GET", headers: { host: options.host ?? target.host, ...(options.type ? { "content-type": options.type } : {}) } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

async function listening(web: WebServer): Promise<string> {
  await web.ready;
  return web.reportUrl("R1")!;
}

describe("the browser report server", () => {
  let web: WebServer | null = null;
  afterEach(() => web?.close());

  const start = () => {
    const dir = mkdtempSync(join(tmpdir(), "oat-web-"));
    const html = join(dir, "run-report.html");
    writeFileSync(html, `<!doctype html><html><head><style>:root{}</style></head><body><div id="root"></div><script>window.__page = typeof window.orca;</script></body></html>`);
    web = startWebServer({ reportHtml: html, handler: (name) => (name === "runDetail" ? async (input) => ({ echoed: input }) : undefined), log: () => undefined }, TOKEN);
    return web;
  };

  it("serves the report with the frame stand-in ahead of the page's script", async () => {
    const url = await listening(start());
    const page = await hit(url);
    expect(page.status).toBe(200);
    const shim = page.body.indexOf("window.orca = Object.freeze(");
    expect(shim).toBeGreaterThan(0);
    expect(shim).toBeLessThan(page.body.indexOf("window.__page"));
    expect(page.body).toContain(JSON.stringify(JSON.stringify({ agentTeamRun: "R1" })));
  });

  it("answers only its token, its own Host, the report's calls, and JSON", async () => {
    const url = await listening(start());
    const origin = new URL(url).origin;
    expect((await hit(`${origin}/wrong-token-wrong-token-wrong-tok/report/R1`)).status).toBe(404);
    expect((await hit(url, { host: "evil.example:80" })).status).toBe(403);
    const api = `${origin}/${TOKEN}/api/`;
    const ok = await hit(`${api}api.runDetail`, { method: "POST", type: "application/json", body: JSON.stringify({ runId: "R1" }) });
    expect(ok).toEqual({ status: 200, body: JSON.stringify({ echoed: { runId: "R1" } }) });
    expect((await hit(`${api}api.start`, { method: "POST", type: "application/json", body: "{}" })).status).toBe(404);
    expect((await hit(`${api}api.runDetail`, { method: "POST", type: "text/plain", body: "{}" })).status).toBe(415);
  });

  it("streams the worker's change events to open reports", async () => {
    const server = start();
    const url = await listening(server);
    const events = new URL(`/${TOKEN}/events`, url);
    const seenEvent = new Promise<string>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: events.port, path: events.pathname, headers: { host: events.host } }, (res) => {
        let seen = "";
        let posted = false;
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          seen += chunk;
          // Post once the stream is open, so the event can't be sent before this report listens.
          if (!posted && seen.includes(": connected")) {
            posted = true;
            server.post("changed", { runs: ["R1"] });
          }
          if (seen.includes("data: ")) {
            resolve(seen);
            req.destroy();
          }
        });
      });
      req.on("error", (error) => (error.message.includes("aborted") ? undefined : reject(error)));
      req.end();
    });
    expect(await seenEvent).toContain(`data: ${JSON.stringify({ event: "changed", data: { runs: ["R1"] } })}`);
  });
});
