import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRun, upsertMember } from "../src/shared/collab";
import { checkTeam, type Team } from "../src/shared/team";
import { OrcaAdapter, type AgentRow, type OrcaWorker } from "../src/worker/adapter";
import { prCiView } from "../src/shared/ci";
import type { Api } from "../src/worker/api";
import { handleClient } from "../src/worker/client";
import { followPrs, handleShim, initCollaboration } from "../src/worker/collab";
import { lookup, resetCliCache } from "../src/worker/gh";
import { Store, type LeadSession, type MemberSession } from "../src/worker/store";

const worker: OrcaWorker = {
  api: { major: 1, minor: 9 },
  host: { call: async <T,>() => ({}) as T, has: () => true },
  commands: { register: () => ({ dispose() {} }) },
  events: { on: () => ({ dispose() {} }) },
  hooks: { on: () => ({ dispose() {} }) },
  panels: { handle: () => ({ dispose() {} }), post() {} },
  storage: { get: async () => null, set: async () => undefined },
  settings: { get: async () => null },
  log() {},
};

/** Orca without Orca: what is typed into an agent is recorded, and the lead is idle or busy as the test says. */
class FakeOrca extends OrcaAdapter {
  sent: { terminalId: string; text: string }[] = [];
  logged: string[] = [];
  constructor() {
    super({ ...worker, log: (message: string) => void this.logged.push(message) });
  }
  override async send(terminalId: string, text: string) {
    this.sent.push({ terminalId, text });
    return true;
  }
  override async listAgents(_workspaceId?: string): Promise<AgentRow[]> {
    return [...this.agents.values()];
  }
  override async terminalAlive() {
    return true;
  }
  override async readTerminal() {
    return [] as string[];
  }
  override async runCli<T>(): Promise<T> {
    return {} as T;
  }
  setState(terminalId: string, state: "working" | "done") {
    this.agents.set(terminalId, { terminalId, title: null, agent: "claude", state, stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
  }
  toLead() {
    return this.sent.filter((entry) => entry.terminalId === "lead1").map((entry) => entry.text);
  }
}

const FAKE_BIN = join(__dirname, "fake-gh");
const savedPath = process.env.PATH;
const savedExtra = lookup.extraDirs;
const T0 = Date.parse("2026-12-08T10:00:00Z");
const HEAD_A = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const HEAD_B = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const PR_URL = "https://github.com/MRCORD/app/pull/12";

let dir: string;
let repo: string;
let fake: FakeOrca;
let store: Store;

/** What the fake gh (tests/fake-gh) prints for a command key; replaces what was said before. */
function say(key: string, out: string | object, code = 0, err = "") {
  for (const suffix of ["out", "err", "code"]) rmSync(join(dir, `${key}.${suffix}`), { force: true });
  if (out !== "") writeFileSync(join(dir, `${key}.out`), typeof out === "string" ? out : JSON.stringify(out));
  if (err) writeFileSync(join(dir, `${key}.err`), err);
  if (code) writeFileSync(join(dir, `${key}.code`), String(code));
}
const calls = (): string[] => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);
const callsOf = (prefix: string) => calls().filter((line) => line.startsWith(prefix));

const prList = (head: string, state = "OPEN") => say("pr_list", [{ number: 12, url: PR_URL, headRefOid: head, state, isDraft: false }]);
const check = (name: string, bucket: string, extra: object = {}) => ({ name, workflow: "CI", bucket, state: bucket === "pending" ? "IN_PROGRESS" : bucket.toUpperCase(), link: "https://github.com/MRCORD/app/actions/runs/77/job/3", startedAt: "2026-12-08T10:00:00Z", completedAt: bucket === "pending" ? "0001-01-01T00:00:00Z" : "2026-12-08T10:05:00Z", ...extra });
const checks = (rows: object[], code = 0) => say("pr_checks.required", rows, code);

const FAILED_RUN = {
  jobs: [
    { databaseId: 3, name: "Tests (api)", conclusion: "failure", url: "https://github.com/MRCORD/app/actions/runs/77/job/3", steps: [{ name: "Set up job", conclusion: "success" }, { name: "Run the tests", conclusion: "failure" }] },
  ],
};
const testFailure = () => {
  say("run_view", FAILED_RUN);
  say("run_view.log.job", "Tests (api)\tRun the tests\t2026-12-08T10:05:00Z FAIL tests/cart.test.ts > total\nTests (api)\tRun the tests\t2026-12-08T10:05:01Z AssertionError: expected 3 to equal 4\n");
};
const runnerLoss = () => {
  say("run_view", { jobs: [{ ...FAILED_RUN.jobs[0], steps: [{ name: "Run the tests", conclusion: "failure" }] }] });
  say("run_view.log.job", "Tests (api)\tRun the tests\tts The runner has received a shutdown signal\n");
};

const team = (): Team => {
  const checked = checkTeam({ version: 1, name: "notes", mode: "delegation", lead: { agent: "claude", model: "haiku", surface: "terminal" }, roles: [{ name: "api", agent: "claude", model: "haiku", folders: [], instructions: "Writes the api.", surface: "terminal" }] });
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  return checked.team;
};

const leadSession = (path: string): LeadSession => ({
  terminalId: "lead1", workspaceId: "w", path, projectId: null, projectName: "app", source: { kind: "inline" }, team: team(), language: "en", mode: null, locked: null, roles: [], brief: null, agentSessionId: null, createdAt: new Date(T0).toISOString(), endedAt: null,
});

const memberSession = (terminalId: string, branch: string): MemberSession => ({
  terminalId, leadTerminalId: "lead1", role: "api", agent: "claude", title: `${branch.split("/")[1]}#1`, createdAt: new Date(T0).toISOString(),
  worktree: { id: `repo::/worktrees/${branch}`, path: `/worktrees/${branch}`, name: branch.split("/")[1]!, branch, base: "fork/main" },
});

const ciEvents = () => store.get("run_ci")!.events.filter((event) => event.component === "ci").map((event) => `${event.action}:${event.note}`);
const prOf = (terminalId = "term_m1") => store.member(terminalId)!.pr!;
const status = () => handleShim({ command: "status", input: {}, terminalId: "lead1", workspaceId: "w", userDataPath: null, cwd: repo });

async function addMember(terminalId: string, branch: string) {
  const at = new Date(T0).toISOString();
  await store.setMember(memberSession(terminalId, branch));
  await store.mutate("run_ci", (current) => upsertMember(current, { role: "api", agentId: terminalId, title: `${branch.split("/")[1]}#1`, task: "" }, at));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ci-watch-gh-"));
  process.env.FAKE_GH_DIR = dir;
  process.env.PATH = `${FAKE_BIN}:${savedPath}`;
  lookup.extraDirs = [];
  resetCliCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);

  // The lead's checkout: `fork` is the repository the PR is in, `origin` is somebody else's.
  repo = mkdtempSync(join(tmpdir(), "ci-watch-repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/DueGin/app.git");
  git("remote", "add", "fork", "git@github.com:MRCORD/app.git");

  fake = new FakeOrca();
  store = new Store(join(mkdtempSync(join(tmpdir(), "ci-watch-data-")), ".data"));
  await store.load();
  initCollaboration(fake, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
  await store.setLead(leadSession(repo));
  await store.create({ ...createRun({ id: "run_ci", leadAgentId: "lead1", workspaceId: "w", mode: "delegation", title: "t", rounds: 1, language: "en", now: new Date(T0).toISOString() }), members: [] });
  await addMember("term_m1", "member/auth");
  fake.setState("lead1", "done");
  prList(HEAD_A);
});

afterEach(() => {
  vi.useRealTimers();
  process.env.PATH = savedPath;
  lookup.extraDirs = savedExtra;
  resetCliCache();
});

describe("following a member's PR", () => {
  it("finds the PR of the branch in the repository of the base's remote, not the fork's upstream", async () => {
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(callsOf("pr list")[0]).toBe("pr list -R MRCORD/app --head member/auth --state all --json number,url,headRefOid,state,isDraft --limit 1");
    expect(prOf()).toMatchObject({ number: 12, repo: "MRCORD/app", headSha: HEAD_A, state: "open", verdict: "pending" });
    expect(ciEvents()).toEqual([`start:${PR_URL}`]);
    expect(fake.toLead()).toEqual([]);
  });

  it("tells the lead a test failure once, with the job, the step and the end of the log", async () => {
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(fake.toLead()).toEqual([]);

    checks([check("Validate & Test", "fail")], 1);
    testFailure();
    await followPrs();
    const [notice] = fake.toLead();
    expect(prOf()).toMatchObject({ verdict: "fail", notified: `${HEAD_A}:fail`, failure: { runId: 77, job: "Tests (api)", step: "Run the tests" } });
    expect(notice).toContain("Tests (api)");
    expect(notice).toContain("Run the tests");
    expect(notice).toContain("AssertionError: expected 3 to equal 4");
    expect(notice).toContain("a1a1a1a");
    expect(callsOf("run rerun")).toEqual([]);

    await followPrs();
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    // The failure was read once: an unchanged red head costs no more gh calls than the PR and its checks.
    expect(callsOf("run view").length).toBe(2);
    expect(ciEvents()).toEqual([`start:${PR_URL}`, `verdict:fail ${HEAD_A.slice(0, 7)}`, "notify:fail"]);
  });

  it("starts over on a new head, and tells a green PR that touches a lockfile that a human must merge it", async () => {
    checks([check("Validate & Test", "fail")], 1);
    testFailure();
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);

    prList(HEAD_B);
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ headSha: HEAD_B, verdict: "pending", failure: null, gate: null, checks: [expect.objectContaining({ bucket: "pending" })] });
    expect(fake.toLead()).toHaveLength(1);

    checks([check("Validate & Test", "pass")]);
    say("pr_view", { files: [{ path: "src/cart.ts", additions: 4, deletions: 1 }, { path: "pnpm-lock.yaml", additions: 30, deletions: 10 }] });
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pass", gate: { ok: false } });
    expect(fake.toLead()).toHaveLength(2);
    expect(fake.toLead()[1]).toMatch(/human must merge/);
    expect(fake.toLead()[1]).toContain("pnpm-lock.yaml");
    expect(fake.toLead()[1]).not.toContain("tools/release");

    await followPrs();
    expect(fake.toLead()).toHaveLength(2);
  });

  it("tells a green PR that anyone may merge to merge it", async () => {
    checks([check("Validate & Test", "pass")]);
    say("pr_view", { files: [{ path: "src/cart.ts", additions: 4, deletions: 1 }] });
    await followPrs();
    expect(prOf().gate).toEqual({ ok: true, reasons: [] });
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toMatch(/Merge it/);
  });

  it("reruns an infrastructure failure once without telling the lead, and tells it when the rerun fails the same way", async () => {
    checks([check("Validate & Test", "fail")], 1);
    runnerLoss();
    await followPrs();
    expect(callsOf("run rerun")).toEqual(["run rerun 77 -R MRCORD/app --failed"]);
    expect(prOf()).toMatchObject({ verdict: "pending", rerunSha: HEAD_A, failure: null });
    expect(fake.toLead()).toEqual([]);

    // GitHub still shows the old result for a moment: that is not a second failure.
    await followPrs();
    expect(callsOf("run rerun")).toHaveLength(1);
    expect(fake.toLead()).toEqual([]);

    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    vi.setSystemTime(T0 + 5 * 60_000);
    checks([check("Validate & Test", "fail", { completedAt: "2026-12-08T10:08:00Z" })], 1);
    await followPrs();
    expect(callsOf("run rerun")).toHaveLength(1);
    expect(prOf()).toMatchObject({ verdict: "infra", rerunSha: HEAD_A });
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toMatch(/again after the plugin reran/);
    expect(ciEvents()).toEqual([`start:${PR_URL}`, "rerun:Tests (api)", `verdict:infra ${HEAD_A.slice(0, 7)}`, "notify:infra"]);
  });

  it("tells the lead when gh refuses the rerun, and does not retry it", async () => {
    checks([check("Validate & Test", "fail")], 1);
    runnerLoss();
    say("run_rerun", "", 1, "run 77 cannot be rerun; its workflow file may be broken\n");
    await followPrs();
    await followPrs();
    expect(callsOf("run rerun")).toHaveLength(1);
    expect(prOf()).toMatchObject({ verdict: "infra", rerunSha: null });
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toContain("gh run rerun 77 --failed");
  });

  it("stops following a merged PR: no more gh calls for it", async () => {
    checks([check("Validate & Test", "pass")]);
    say("pr_view", { files: [{ path: "src/cart.ts", additions: 1, deletions: 1 }] });
    await followPrs();
    prList(HEAD_A, "MERGED");
    await followPrs();
    expect(prOf()).toMatchObject({ state: "merged" });
    expect(ciEvents().at(-1)).toBe("close:merged");
    const before = calls().length;
    await followPrs();
    await followPrs();
    expect(calls().length).toBe(before);
  });

  it("survives a gh that is missing, says so in the lead's status, and carries on when it is back", async () => {
    process.env.PATH = "/usr/bin:/bin";
    resetCliCache();
    await expect(followPrs()).resolves.toBeUndefined();
    expect(fake.logged.filter((line) => line.includes("CI is not followed"))).toHaveLength(1);
    await followPrs();
    expect(fake.logged.filter((line) => line.includes("CI is not followed"))).toHaveLength(1);
    const missing = await status();
    expect(missing.text).toMatch(/not followed: The GitHub CLI \(gh\) was not found/);

    process.env.PATH = `${FAKE_BIN}:${savedPath}`;
    resetCliCache();
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ number: 12, verdict: "pending" });
    expect((await status()).text).not.toMatch(/not followed/);
  });

  it("tells a lead that was busy on a later sweep, once", async () => {
    fake.setState("lead1", "working");
    checks([check("Validate & Test", "fail")], 1);
    testFailure();
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "fail", notified: null });
    expect(fake.toLead()).toEqual([]);

    fake.setState("lead1", "done");
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(prOf().notified).toBe(`${HEAD_A}:fail`);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });

  it("puts every PR that is due into one message", async () => {
    await addMember("term_m2", "member/docs");
    checks([check("Validate & Test", "fail")], 1);
    testFailure();
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toContain("auth#1");
    expect(fake.toLead()[0]).toContain("docs#1");
    expect(prOf("term_m1").notified).toBe(`${HEAD_A}:fail`);
    expect(prOf("term_m2").notified).toBe(`${HEAD_A}:fail`);
  });

  it("tells the lead once when no check ever reported on the head", async () => {
    say("pr_checks.required", "", 1, "no required checks reported on the 'member/auth' branch\n");
    say("pr_checks", "", 1, "no checks reported on the 'member/auth' branch\n");
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pending", checks: [] });
    vi.setSystemTime(T0 + 9 * 60_000);
    await followPrs();
    expect(fake.toLead()).toEqual([]);
    vi.setSystemTime(T0 + 11 * 60_000);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toMatch(/no required checks reported on a1a1a1a/);
    expect(prOf().notified).toBe(`${HEAD_A}:nochecks`);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });

  it("never tells a pending head that has checks, however long they run", async () => {
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    vi.setSystemTime(T0 + 3 * 3600_000);
    await followPrs();
    expect(fake.toLead()).toEqual([]);
  });
});

describe("a check that waits for an instabox machine", () => {
  const queued = () => checks([check("Validate & Test", "pending", { state: "QUEUED", startedAt: null })], 8);
  const instabox = (jobs: object[]) => writeFileSync(join(dir, "instabox.out"), JSON.stringify({ jobs }));
  // Fixtures of the shape instabox's OpenAPI schema gives (state waiting | refused, reason); never seen from a live job.
  const job = (extra: object) => ({ repo: "MRCORD/app", workflow: "CI", job: "Checks", state: "waiting", commit: HEAD_A, ...extra });

  it("shows why it waits and does not tell the lead", async () => {
    queued();
    instabox([job({ reason: "starts per hour limit reached" })]);
    await followPrs();
    expect(callsOf("instabox")).toEqual([]);
    vi.setSystemTime(T0 + 2 * 60_000);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pending", queue: "starts per hour limit reached" });
    expect((await status()).text).toContain("waiting: starts per hour limit reached");
    expect(fake.toLead()).toEqual([]);

    instabox([job({ reason: "" })]);
    await followPrs();
    expect(prOf().queue).toBe("waiting for an instabox machine");
  });

  it("tells the lead about a refused job, without rerunning it", async () => {
    queued();
    instabox([job({ state: "refused", reason: "starts per hour limit reached" })]);
    await followPrs();
    vi.setSystemTime(T0 + 2 * 60_000);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "infra", failure: { runId: 77, job: "Checks", step: null, logTail: "instabox refused the job: starts per hour limit reached" } });
    expect(callsOf("run rerun")).toEqual([]);
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toContain("refused");
    expect(fake.toLead()[0]).toContain("starts per hour limit reached");
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });

  it("asks instabox once per sweep for all PRs", async () => {
    await addMember("term_m2", "member/docs");
    queued();
    instabox([job({ reason: "busy" })]);
    await followPrs();
    vi.setSystemTime(T0 + 2 * 60_000);
    await followPrs();
    expect(callsOf("instabox ci --json")).toHaveLength(1);
    expect(prOf("term_m1").queue).toBe("busy");
    expect(prOf("term_m2").queue).toBe("busy");
  });
});

describe("the lead's view of the PRs", () => {
  it("lists each followed PR in agent-team status", async () => {
    checks([check("Validate & Test", "pass"), check("Typecheck", "pass")]);
    say("pr_view", { files: [{ path: ".github/workflows/ci.yml", additions: 3, deletions: 0 }] });
    await followPrs();
    const text = (await status()).text ?? "";
    expect(text).toContain("PR CI:");
    expect(text).toMatch(/auth#1: #12 checks passed \(2\/2 passed\)/);
    expect(text).toMatch(/a human must merge: .*ci\.yml/);
    expect(text).toContain(PR_URL);
  });
});

describe("orca-ensemble report", () => {
  it("shows each member's PR, and carries the PR views in --json", async () => {
    checks([check("Validate & Test", "fail")], 1);
    testFailure();
    await followPrs();
    const detail = { id: "run_ci", title: "t", mode: "delegation", status: "active", round: 1, rounds: 1, reason: "", brief: null, batches: [], tasks: [], members: [{ title: "auth#1", role: "api", agent: "claude", model: null, state: "working", result: null, retired: false, pr: prCiView(prOf()) }] };
    const api = { state: async () => ({ leads: [{ terminalId: "lead1", run: { id: "run_ci" } }] }), runDetail: async () => detail } as unknown as Api;
    const deps = { api, lastReply: async () => null, send: async () => true, state: () => null, workspaces: async () => [] };
    const answer = await handleClient({ command: "report", input: { args: ["lead1"] }, terminalId: null, workspaceId: null, userDataPath: null, cwd: "/", client: true }, deps);
    expect(answer.text).toMatch(/PR #12 checks failed \(0\/1 passed, 1 failed\) · failed at job Tests \(api\), step Run the tests · https:\/\/github\.com\/MRCORD\/app\/pull\/12/);
    expect((answer.data as { run: typeof detail }).run.members[0]!.pr).toMatchObject({ number: 12, verdict: "fail", failure: { job: "Tests (api)" } });
  });
});
