// The agent-team socket lives in a folder of this user's alone, and the commands connect only to a socket this user
// owns: another local user can't stand in for the plugin (as they could at the /tmp path of versions before 0.5.9).
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataDir, rootKey, socketOwner, socketPath, versionDataDir, versionSocketPath } from "../src/shared/paths";
import { privateSocketFolder } from "../src/worker/listen";
import { adoptVersionData, versionSockets } from "../src/worker/versions";

const uid = process.getuid?.();
let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "oe-sock-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const serve = (path: string, answer: (line: string) => string = () => '{"text":"pong","isError":false}'): Promise<Server> =>
  new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const end = buffer.indexOf("\n");
        if (end >= 0) socket.end(`${answer(buffer.slice(0, end))}\n`);
      });
    });
    server.listen(path, () => resolve(server));
  });

describe("where the socket is", () => {
  it("is in the user's ~/.orca-ensemble, or a folder of the user's in /tmp when that path is too long", () => {
    const key = rootKey("/plugins/ensemble");
    expect(socketPath("/plugins/ensemble", "linux", "/home/me", 501)).toBe(`/home/me/.orca-ensemble/${key}.sock`);
    expect(socketPath("/plugins/ensemble", "linux", `/home/${"x".repeat(90)}`, 501)).toBe(`/tmp/orca-ensemble-501/${key}.sock`);
    expect(socketPath("/plugins/ensemble", "win32", "C:\\Users\\me")).toBe(`\\\\.\\pipe\\orca-ensemble-${key}`);
  });
});

describe("an installed plugin's socket and state across updates", () => {
  const version = (letter: string, install = "/plugins/mrcord.ensemble") => `${install}/${letter.repeat(64)}`;

  it("belong to its install folder, the same for every version Orca installs there; a dev folder keeps its own", () => {
    expect(socketPath(version("a"), "linux", "/home/me", 501)).toBe(socketPath(version("b"), "linux", "/home/me", 501));
    expect(socketPath(version("a"), "linux", "/home/me", 501)).toBe(`/home/me/.orca-ensemble/${rootKey("/plugins/mrcord.ensemble")}.sock`);
    expect(dataDir(version("a"), "linux", "/home/me")).toBe(dataDir(version("b"), "linux", "/home/me"));
    expect(socketPath(`C:\\Orca\\Plugins\\mrcord.ensemble\\${"c".repeat(64)}`, "win32")).toBe(socketPath(`c:\\orca\\plugins\\mrcord.ensemble\\${"d".repeat(64)}`, "win32"));
    // What a version before 0.5.15 used: its own folder's.
    expect(versionSocketPath(version("a"), "linux", "/home/me", 501)).toBe(`/home/me/.orca-ensemble/${rootKey(version("a"))}.sock`);
    expect(socketPath("/dev/ensemble", "linux", "/home/me", 501)).toBe(`/home/me/.orca-ensemble/${rootKey("/dev/ensemble")}.sock`);
  });

  it("takes over the newest state an earlier version kept under its own folder, once, as a copy, and serves its socket", () => {
    const home = join(base, "home");
    const install = join(base, "plugins", "mrcord.ensemble");
    const [previous, earliest, current] = ["a", "b", "c"].map((letter) => version(letter, install)) as [string, string, string];
    for (const folder of [previous, earliest, current]) mkdirSync(folder, { recursive: true });
    const keep = (folder: string, index: object, at: number) => {
      const dir = versionDataDir(folder, process.platform, home);
      mkdirSync(join(dir, "runs"), { recursive: true });
      writeFileSync(join(dir, "index.json"), JSON.stringify(index));
      writeFileSync(join(dir, "runs", "R1.json"), JSON.stringify(index));
      utimesSync(join(dir, "index.json"), at, at);
    };
    keep(earliest, { leads: { earliest: {} } }, 1_000);
    keep(previous, { leads: { live: {} } }, 2_000);

    expect(adoptVersionData(current, home)).toBe(versionDataDir(previous, process.platform, home));
    const target = dataDir(current, process.platform, home);
    expect(JSON.parse(readFileSync(join(target, "index.json"), "utf8"))).toEqual({ leads: { live: {} } });
    expect(existsSync(join(target, "runs", "R1.json"))).toBe(true);
    // A copy: the earlier version still has its own, and the install folder's state, once there, is never replaced.
    expect(existsSync(join(versionDataDir(previous, process.platform, home), "index.json"))).toBe(true);
    writeFileSync(join(target, "index.json"), '{"leads":{}}');
    expect(adoptVersionData(current, home)).toBeNull();
    expect(readFileSync(join(target, "index.json"), "utf8")).toBe('{"leads":{}}');

    // The agents the earlier versions started still call their sockets.
    expect(versionSockets(current, process.platform, home).sort()).toEqual([previous, earliest].map((folder) => versionSocketPath(folder, process.platform, home)).sort());
    expect(adoptVersionData(join(base, "dev"), home)).toBeNull();
    expect(versionSockets(join(base, "dev"), process.platform, home)).toEqual([]);
  });
});

describe.skipIf(uid === undefined)("whose socket it is", () => {
  it("is this user's own socket, another user's, or nothing", async () => {
    const path = join(base, "s.sock");
    expect(socketOwner(path)).toBe("none");
    const server = await serve(path);
    try {
      expect(socketOwner(path)).toBe("own");
      expect(socketOwner(path, uid! + 1)).toBe("foreign");
    } finally {
      server.close();
    }
    writeFileSync(join(base, "file"), "");
    expect(socketOwner(join(base, "file"))).toBe("none");
    expect(socketOwner("\\\\.\\pipe\\orca-ensemble-x")).toBe("own");
  });

  it("is served only from a folder of this user's alone", () => {
    const home = join(base, "home");
    mkdirSync(home);
    // Made private, or tightened when it already exists.
    expect(privateSocketFolder(join(home, ".orca-ensemble", "k.sock"), uid, home)).toBeNull();
    expect(statSync(join(home, ".orca-ensemble")).mode & 0o777).toBe(0o700);
    chmodSync(join(home, ".orca-ensemble"), 0o755);
    expect(privateSocketFolder(join(home, ".orca-ensemble", "k.sock"), uid, home)).toBeNull();
    expect(statSync(join(home, ".orca-ensemble")).mode & 0o777).toBe(0o700);
    // Outside the home folder: a link, or someone else's folder, is refused.
    mkdirSync(join(base, "theirs"));
    symlinkSync(join(base, "theirs"), join(base, "link"));
    expect(privateSocketFolder(join(base, "link", "k.sock"), uid, home)).toContain("is not a folder");
    expect(privateSocketFolder(join(base, "theirs", "k.sock"), uid! + 1, home)).toContain("belongs to another user");
  });
});

describe.skipIf(uid === undefined)("the commands", () => {
  /** Builds a command into a plugin folder of its own, and runs it there with this home. */
  const command = async (name: "agent-team" | "orca-ensemble", root: string) => {
    const file = join(root, "dist", `${name}.cjs`);
    await build({ entryPoints: [join(__dirname, "..", "src", "cli", `${name}.ts`)], bundle: true, platform: "node", format: "cjs", outfile: file, logLevel: "silent" });
    return (args: string[], env: Record<string, string>) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) =>
        execFile(process.execPath, [file, ...args], { env: { PATH: process.env.PATH ?? "", ...env } }, (error, stdout, stderr) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out: String(stdout), err: String(stderr) })),
      );
  };

  it("agent-team falls back from an old socket to the plugin's own, and never uses another user's", async () => {
    const root = join(base, "plugin");
    const home = join(base, "home");
    mkdirSync(home);
    const run = await command("agent-team", root);
    const own = socketPath(root, process.platform, home);
    expect(privateSocketFolder(own, uid, home)).toBeNull();
    const server = await serve(own);
    try {
      // An agent started by an older version names the /tmp socket, which is gone now.
      const old = await run(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x", AGENT_TEAM_SOCKET: join(base, "gone.sock") });
      expect(old).toMatchObject({ code: 0, out: "pong\n" });
      // The named socket answers first when it is there.
      const named = join(base, "named.sock");
      const other = await serve(named, () => '{"text":"named","isError":false}');
      try {
        expect((await run(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x", AGENT_TEAM_SOCKET: named })).out).toBe("named\n");
      } finally {
        other.close();
      }
    } finally {
      server.close();
    }
    const none = await run(["status", "{}"], { HOME: home, ORCA_TERMINAL_HANDLE: "term_x", AGENT_TEAM_SOCKET: join(base, "gone.sock") });
    expect(none.code).toBe(2);
    expect(none.err).toContain("not running in Orca");
  }, 60_000);

  it("orca-ensemble falls back from a stale socket to the plugin's own", async () => {
    const root = join(base, "plugin");
    const home = join(base, "home");
    mkdirSync(home);
    const run = await command("orca-ensemble", root);
    const own = socketPath(root, process.platform, home);
    expect(privateSocketFolder(own, uid, home)).toBeNull();
    const server = await serve(own, () => '{"text":"sessions here","isError":false}');
    try {
      expect(await run(["sessions"], { HOME: home, ORCA_ENSEMBLE_SOCKET: join(base, "stale.sock") })).toMatchObject({ code: 0, out: "sessions here\n" });
    } finally {
      server.close();
    }
  }, 60_000);

  it("both commands print a reply far past a pipe's buffer in full before they exit", async () => {
    const home = join(base, "home");
    mkdirSync(home);
    // 300 KB of text, read through a pipe as an agent's shell or `| jq` reads it; a pipe takes 64 KB at a time.
    const big = Array.from({ length: 6000 }, (_, index) => `line ${index} ${"x".repeat(40)}`).join("\n");
    const reply = JSON.stringify({ text: big, isError: false, data: { lines: big.split("\n") } });
    for (const name of ["agent-team", "orca-ensemble"] as const) {
      const root = join(base, name);
      const run = await command(name, root);
      const own = socketPath(root, process.platform, home);
      expect(privateSocketFolder(own, uid, home)).toBeNull();
      const server = await serve(own, () => reply);
      try {
        const env = { HOME: home, ORCA_TERMINAL_HANDLE: "term_x" };
        expect(await run(name === "agent-team" ? ["status", "{}"] : ["sessions"], env)).toEqual({ code: 0, out: `${big}\n`, err: "" });
        if (name === "orca-ensemble") {
          const json = await run(["sessions", "--json"], env);
          expect(JSON.parse(json.out)).toEqual({ ok: true, lines: big.split("\n") });
        }
      } finally {
        server.close();
      }
    }
  }, 60_000);
});
