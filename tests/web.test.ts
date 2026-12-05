import { mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionOverview } from "../src/worker/api";
import { browserHandler, startWebServer, type WebServer } from "../src/worker/web";
import type { LeadView, RunView } from "../src/shared/views";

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
  return web.url("R1")!;
}

describe("the browser report server", () => {
  let web: WebServer | null = null;
  afterEach(() => web?.close());

  const start = () => {
    const dir = mkdtempSync(join(tmpdir(), "oat-web-"));
    const html = join(dir, "run-report.html");
    const overview = join(dir, "overview.html");
    writeFileSync(html, `<!doctype html><html><head><style>:root{}</style></head><body><div id="root"></div><script>window.__page = typeof window.orca;</script></body></html>`);
    writeFileSync(overview, `<!doctype html><html><head></head><body><div id="root"></div><script>window.__overview = 1;</script></body></html>`);
    web = startWebServer({ reportHtml: html, overviewHtml: overview, handler: (name) => (name === "runDetail" ? async (input) => ({ echoed: input }) : undefined), log: () => undefined }, TOKEN);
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

  it("serves the overview at the token's folder, sending the bare token there", async () => {
    const server = start();
    await server.ready;
    const overview = server.url()!;
    expect(overview.endsWith(`/${TOKEN}/`)).toBe(true);
    const page = await hit(overview);
    expect(page.status).toBe(200);
    expect(page.body.indexOf("window.orca = Object.freeze(")).toBeLessThan(page.body.indexOf("window.__overview"));
    expect(page.body).not.toContain("agentTeamRun");
    expect((await hit(overview.slice(0, -1))).status).toBe(308);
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
    expect((await hit(`${api}api.runDetail`, { method: "POST", type: "application/json", body: "{not json" })).status).toBe(400);
  });

  it("serves a browser only the pages' read calls, never the ones that start, send or edit", async () => {
    const called: string[] = [];
    const names = ["overview", "runDetail", "focus", "state", "start", "confirmBrief", "endSession", "say", "saveTeam", "setMode", "openInBrowser", "constructor", "toString"];
    const api = Object.fromEntries(names.map((name) => [name, (input: unknown) => (called.push(name), input)]));
    const served = names.filter((name) => browserHandler(api, name));
    expect(served).toEqual(["overview", "runDetail", "focus"]);
    await browserHandler(api, "focus")!({ terminalId: "t1" });
    expect(called).toEqual(["focus"]);
  });

  it("sums a session's tasks by state, shows only an unconfirmed brief, and leaves out paths and texts", () => {
    const task = (state: "todo" | "doing" | "done" | "dropped") => ({ state, title: "SECRET task text" }) as RunView["tasks"][number];
    const lead = {
      terminalId: "t1", teamTitle: "web", workspaceName: "app", path: "/Users/someone/app", workspaceId: "p1::/Users/someone/app", state: "working", effective: "team", createdAt: "2026-12-04T14:00:00.000Z", runCount: 2,
      team: { goal: "SECRET team goal" },
      members: [{ terminalId: "m1", role: "api", title: "api#1", agent: "omp", model: "anthropic/claude-sonnet-5-5", state: "working", worktree: { name: "SECRET-wt", branch: "SECRET-branch", path: "/Users/someone/SECRET-wt", removed: false, issue: { number: 1, url: "https://github.com/x/y/issues/1" } } }],
      pendingBrief: { brief: { title: "Dark mode", goal: "SECRET brief goal" }, confirmed: false },
      run: { id: "R1", title: "Dark mode", status: "active", round: 1, rounds: 2, updatedAt: "2026-12-04T14:05:00.000Z", posts: [{ text: "SECRET post" }], tasks: [task("done"), task("done"), task("doing"), task("todo"), task("dropped")] },
    } as unknown as LeadView;
    const view = sessionOverview(lead);
    expect(view.run?.tasks).toEqual({ todo: 1, doing: 1, done: 2, dropped: 1 });
    expect(view.briefWaiting).toBe("Dark mode");
    expect(view.members).toEqual([{ role: "api", agent: "omp", model: "anthropic/claude-sonnet-5-5", state: "working" }]);
    const sent = JSON.stringify(view);
    expect(sent).not.toContain("/Users/");
    expect(sent).not.toContain("SECRET");
    expect(sessionOverview({ ...lead, pendingBrief: { ...lead.pendingBrief!, confirmed: true } }).briefWaiting).toBeNull();
  });

  it("sends the page with a policy that keeps it unframed and talking only to this server", async () => {
    const url = await listening(start());
    const target = new URL(url);
    const headers = await new Promise<Record<string, string | string[] | undefined>>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: target.port, path: target.pathname, headers: { host: target.host } }, (res) => {
        res.resume();
        resolve(res.headers);
      });
      req.on("error", reject);
      req.end();
    });
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["content-security-policy"]).toContain("connect-src 'self'");
    expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(headers["referrer-policy"]).toBe("no-referrer");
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
