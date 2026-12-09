import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noGhPath } from "./no-gh-path";
import { createRun, updateMember, upsertMember } from "../src/shared/collab";
import { checkTeam, type Team } from "../src/shared/team";
import { OrcaAdapter, type AgentRow, type OrcaWorker } from "../src/worker/adapter";
import { prCiView } from "../src/shared/ci";
import type { Api } from "../src/worker/api";
import { handleClient } from "../src/worker/client";
import { followPrs, handleShim, initCollaboration, tellLeadCi } from "../src/worker/collab";
import { lookup, resetCliCache } from "../src/worker/gh";
import { runView } from "../src/worker/api";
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
  /** Orca refuses every message. */
  failSend = false;
  override async send(terminalId: string, text: string) {
    if (this.failSend) throw new Error("Orca refused the message");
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
const NO_GH = noGhPath();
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

/** What the PR is now: found by branch (`pr list`), read by number (`pr view`). */
const prList = (head: string, state = "OPEN", number = 12, createdAt = "2026-12-08T10:01:00Z") => {
  const url = `https://github.com/MRCORD/app/pull/${number}`;
  say("pr_list", [{ number, url, headRefOid: head, state, isDraft: false, baseRefName: "main", headRepositoryOwner: { login: "MRCORD" }, headRepository: { name: "app" }, createdAt }]);
  say("pr_view", { number, url, headRefOid: head, state, isDraft: false, baseRefName: "main" });
};
/** The base branch requires these checks (branch protection, readable with read access); none when the list is empty. */
const requires = (names: string[], rules: string[] = []) => {
  say("api_repos_MRCORD_app_branches_main", { name: "main", protected: names.length > 0, protection: { enabled: names.length > 0, required_status_checks: { contexts: names, checks: names.map((context) => ({ context })) } } });
  say("api_repos_MRCORD_app_rules_branches_main", rules.length ? [{ type: "required_status_checks", parameters: { required_status_checks: rules.map((context) => ({ context })) } }] : []);
};
/** The files of PR 12 as the REST list gives them, with the totals `gh pr view` reports. */
const files = (list: { filename: string; previous_filename?: string; additions?: number; deletions?: number }[], reportedFiles = list.length) => {
  say("api_repos_MRCORD_app_pulls_12_files", list.map((f) => ({ additions: 1, deletions: 0, ...f })));
  say("pr_view.totals", { changedFiles: reportedFiles, additions: list.reduce((n, f) => n + (f.additions ?? 1), 0), deletions: list.reduce((n, f) => n + (f.deletions ?? 0), 0) });
};
const check = (name: string, bucket: string, extra: object = {}) => ({ name, workflow: "CI", bucket, state: bucket === "pending" ? "IN_PROGRESS" : bucket.toUpperCase(), link: "https://github.com/MRCORD/app/actions/runs/77/job/3", startedAt: "2026-12-08T10:00:00Z", completedAt: bucket === "pending" ? "0001-01-01T00:00:00Z" : "2026-12-08T10:05:00Z", ...extra });
const checks = (rows: object[], code = 0) => say("pr_checks", rows, code);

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
  requires(["Validate & Test"]);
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
    expect(callsOf("pr list")[0]).toBe("pr list -R MRCORD/app --head member/auth --state all --json number,url,headRefOid,state,isDraft,baseRefName,headRepositoryOwner,headRepository,createdAt --limit 30");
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
    files([{ filename: "src/cart.ts", additions: 4, deletions: 1 }, { filename: "pnpm-lock.yaml", additions: 30, deletions: 10 }]);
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
    files([{ filename: "src/cart.ts", additions: 4, deletions: 1 }]);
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
    files([{ filename: "src/cart.ts", additions: 1, deletions: 1 }]);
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

  it("survives a gh that is missing, tells the lead once, shows it in the status, and carries on when gh is back", async () => {
    process.env.PATH = NO_GH;
    resetCliCache();
    await expect(followPrs()).resolves.toBeUndefined();
    expect(store.member("term_m1")!.ciError).toMatchObject({ kind: "gh-missing", message: expect.stringContaining("not found"), told: true });
    expect(fake.logged.filter((line) => line.includes("The GitHub CLI (gh) was not found"))).toHaveLength(1);
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toMatch(/can't be followed: The GitHub CLI \(gh\) was not found/);
    expect(fake.toLead()[0]).toContain("member/auth");
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.logged.filter((line) => line.includes("The GitHub CLI (gh) was not found"))).toHaveLength(1);
    expect((await status()).text).toMatch(/auth#1: CI can't be followed: The GitHub CLI/);

    // Installed later: the next sweep finds it, without a restart.
    process.env.PATH = `${FAKE_BIN}:${savedPath}`;
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ number: 12, verdict: "pending" });
    expect(store.member("term_m1")!.ciError).toBeUndefined();
    expect((await status()).text).not.toMatch(/can't be followed/);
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
    say("pr_checks", "", 1, "no checks reported on the 'member/auth' branch\n");
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pending", checks: [] });
    vi.setSystemTime(T0 + 9 * 60_000);
    await followPrs();
    expect(fake.toLead()).toEqual([]);
    vi.setSystemTime(T0 + 11 * 60_000);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toMatch(/no checks reported on a1a1a1a/);
    expect(prOf().notified).toBe(`${HEAD_A}:nochecks`);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });

  it("does not tell a pending head whose checks run until one is stuck (running 90 minutes), and then once, naming only the stuck checks", async () => {
    checks([check("Validate & Test", "pending"), check("Lint", "pending", { state: "QUEUED", startedAt: null })], 8);
    await followPrs();
    vi.setSystemTime(T0 + 29 * 60_000);
    await followPrs();
    expect(fake.toLead()).toEqual([]);
    // A check that has not started for 30 minutes is stuck; one that runs is not, until 90.
    vi.setSystemTime(T0 + 31 * 60_000);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toMatch(/pending too long on a1a1a1a: Lint \(queued 31 min\)/);
    expect(fake.toLead()[0]).not.toContain("Validate & Test");
    expect(fake.toLead()[0]).toMatch(/before cancelling/);
    expect(prOf().notified).toBe(`${HEAD_A}:stuck`);
    vi.setSystemTime(T0 + 3 * 3600_000);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });

  it("counts a running check from when it started to run: a change of state starts its clock again", async () => {
    checks([check("Validate & Test", "pending", { state: "QUEUED", startedAt: null })], 8);
    await followPrs();
    vi.setSystemTime(T0 + 25 * 60_000);
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    vi.setSystemTime(T0 + 25 * 60_000 + 89 * 60_000);
    await followPrs();
    expect(fake.toLead()).toEqual([]);
    vi.setSystemTime(T0 + 25 * 60_000 + 91 * 60_000);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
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

  it("names the run of the pending check that is the refused job, and tells the lead to cancel it first", async () => {
    checks([check("Lint", "pending", { state: "QUEUED", startedAt: null, link: "https://github.com/MRCORD/app/actions/runs/77/job/1" }), check("Tests", "pending", { state: "QUEUED", startedAt: null, link: "https://github.com/MRCORD/app/actions/runs/88/job/2" })], 8);
    instabox([job({ job: "Lint", state: "waiting", reason: "busy" }), job({ job: "Tests", state: "refused", reason: "limit" })]);
    await followPrs();
    vi.setSystemTime(T0 + 2 * 60_000);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "infra", failure: { runId: 88, job: "Tests", link: "https://github.com/MRCORD/app/actions/runs/88/job/2" } });
    expect(fake.toLead()[0]).toContain("gh run cancel 88");
    expect(fake.toLead()[0]).not.toMatch(/gh run (cancel|rerun) 0/);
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
    files([{ filename: ".github/workflows/ci.yml", additions: 3, deletions: 0 }]);
    await followPrs();
    const text = (await status()).text ?? "";
    expect(text).toContain("PR CI:");
    expect(text).toMatch(/auth#1: #12 checks passed \(2\/2 passed\)/);
    expect(text).toMatch(/a human must merge: .*ci\.yml/);
    expect(text).toContain(PR_URL);
  });
});

describe("the merge gate sees the whole PR", () => {
  it("gates a 120-file PR whose lockfile is the 110th file", async () => {
    checks([check("Validate & Test", "pass")]);
    files(Array.from({ length: 120 }, (_, i) => ({ filename: i === 109 ? "pnpm-lock.yaml" : `src/f${i}.ts` })));
    await followPrs();
    expect(prOf().gate).toMatchObject({ ok: false, reasons: [expect.stringContaining("pnpm-lock.yaml")] });
    expect(fake.toLead()[0]).toMatch(/human must merge/);
  });

  it("gates a rename out of .github", async () => {
    checks([check("Validate & Test", "pass")]);
    files([{ filename: "docs/ci.yml", previous_filename: ".github/workflows/ci.yml" }]);
    await followPrs();
    expect(prOf().gate).toMatchObject({ ok: false, reasons: [expect.stringContaining(".github/workflows/ci.yml")] });
  });

  it("gates a PR whose file list is shorter than what GitHub reports, naming why", async () => {
    checks([check("Validate & Test", "pass")]);
    files([{ filename: "src/a.ts" }, { filename: "src/b.ts" }], 120);
    await followPrs();
    expect(prOf().gate!.ok).toBe(false);
    expect(prOf().gate!.reasons[0]).toMatch(/file list was incomplete: 2 of 120/);
  });
});

describe("a head that runs again after it finished", () => {
  it("tells the lead of an infrastructure failure again when it fails again on the same commit after a rerun", async () => {
    checks([check("Validate & Test", "fail")], 1);
    runnerLoss();
    say("run_rerun", "", 1, "run 77 cannot be rerun\n");
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(prOf()).toMatchObject({ verdict: "infra", notified: `${HEAD_A}:infra` });

    // The lead reruns the job itself: the same head runs again, so its next finish is news again.
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pending", notified: null });
    checks([check("Validate & Test", "fail", { completedAt: "2026-12-08T10:09:00Z" })], 1);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "infra", notified: `${HEAD_A}:infra` });
    expect(fake.toLead()).toHaveLength(2);
  });
});

describe("two sweeps never undo each other", () => {
  it("keeps a notice that was marked sent while the sweep waited for gh", async () => {
    fake.setState("lead1", "working");
    checks([check("Validate & Test", "fail")], 1);
    testFailure();
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "fail", notified: null });

    // The next read differs (a new completion time), so the sweep writes; gh holds it open while the lead's turn ends.
    checks([check("Validate & Test", "fail", { completedAt: "2026-12-08T10:06:00Z" })], 1);
    writeFileSync(join(dir, "pr_checks.sleep"), "0.6");
    const before = callsOf("pr checks").length;
    const sweep = followPrs();
    await vi.waitFor(() => expect(callsOf("pr checks").length).toBe(before + 1));
    fake.setState("lead1", "done");
    await tellLeadCi("lead1");
    expect(prOf().notified).toBe(`${HEAD_A}:fail`);
    await sweep;
    expect(prOf().notified).toBe(`${HEAD_A}:fail`);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });
});

describe("when CI can't be followed", () => {
  it("tells the lead at once of an error that does not pass (a SAML 403), once, and shows it in the views", async () => {
    say("pr_list", "", 1, "GraphQL: Resource protected by organization SAML enforcement (HTTP 403)\n");
    await followPrs();
    expect(store.member("term_m1")!.ciError).toMatchObject({ kind: "gh-failed", message: expect.stringContaining("SAML") });
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toContain("SAML");
    expect(runView(store.get("run_ci")!, (id) => store.member(id)).members[0]!.ciError).toContain("SAML");
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });

  it("waits for a transient error to repeat before it tells the lead", async () => {
    say("pr_list", "", 1, "error connecting to api.github.com\n");
    await followPrs();
    await followPrs();
    expect(store.member("term_m1")!.ciError).toBeUndefined();
    expect(fake.toLead()).toEqual([]);
    await followPrs();
    expect(store.member("term_m1")!.ciError).toBeDefined();
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.logged.filter((line) => line.includes("error connecting"))).toHaveLength(1);
  });

  it("tells the lead when the base's remote is not a GitHub repository, with git's message", async () => {
    execFileSync("git", ["-C", repo, "remote", "add", "lab", "https://gitlab.com/a/b.git"]);
    const member = store.member("term_m1")!;
    await store.patchMember("term_m1", { worktree: { ...member.worktree!, base: "lab/main" } });
    await followPrs();
    expect(store.member("term_m1")!.ciError).toMatchObject({ kind: "no-repo", message: expect.stringContaining("gitlab.com") });
    expect(fake.toLead()[0]).toContain("gitlab.com");
  });

  it("clears the error when a read works again, and tells the lead again only after an hour if it comes back", async () => {
    process.env.PATH = NO_GH;
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    process.env.PATH = `${FAKE_BIN}:${savedPath}`;
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(store.member("term_m1")!.ciError).toBeUndefined();
    // Back within the hour: the same kind is not told again.
    process.env.PATH = NO_GH;
    resetCliCache();
    await followPrs();
    expect(store.member("term_m1")!.ciError).toBeDefined();
    expect(fake.toLead()).toHaveLength(1);
    // After the hour, whatever happened in between, it is.
    process.env.PATH = `${FAKE_BIN}:${savedPath}`;
    resetCliCache();
    await followPrs();
    vi.setSystemTime(T0 + 61 * 60_000);
    process.env.PATH = NO_GH;
    resetCliCache();
    await followPrs();
    expect(fake.toLead()).toHaveLength(2);
  });

  it("logs a notice the lead could not be sent once, not silently and not every sweep", async () => {
    fake.failSend = true;
    checks([check("Validate & Test", "fail")], 1);
    testFailure();
    await followPrs();
    await followPrs();
    expect(fake.logged.filter((line) => line.includes("could not be sent: Orca refused the message"))).toHaveLength(1);
    expect(prOf().notified).toBeNull();
  });
});

describe("which checks count", () => {
  const instabox = (jobs: object[]) => writeFileSync(join(dir, "instabox.out"), JSON.stringify({ jobs }));

  it("lets every check decide when the base branch requires none", async () => {
    requires([]);
    checks([check("lint", "pass")]);
    files([{ filename: "src/a.ts" }]);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pass", checks: [expect.objectContaining({ name: "lint" })] });
    expect(callsOf("pr checks").every((line) => !line.includes("--required"))).toBe(true);
  });

  it("is pending, not a missing-checks notice, while the gate that GitHub creates after the heavy jobs is not there yet", async () => {
    checks([check("Build", "pass"), check("Tests", "pending")], 8);
    await followPrs();
    vi.setSystemTime(T0 + 11 * 60_000);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pending", notified: null });
    expect(fake.toLead()).toEqual([]);

    // The heavy jobs are done and the gate is not there yet: still pending, not green on the others.
    checks([check("Build", "pass"), check("Tests", "pass")]);
    await followPrs();
    expect(prOf().verdict).toBe("pending");
    checks([check("Build", "pass"), check("Tests", "pass"), check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf().verdict).toBe("pending");
    checks([check("Build", "pass"), check("Tests", "pass"), check("Validate & Test", "pass")]);
    files([{ filename: "src/a.ts" }]);
    await followPrs();
    expect(prOf().verdict).toBe("pass");
    expect(fake.toLead()).toHaveLength(1);
  });

  it("turns the PR infra when a heavy job is refused, though the gate never appears", async () => {
    checks([check("Heavy", "pending", { state: "QUEUED", startedAt: null, link: "https://github.com/MRCORD/app/actions/runs/88/job/2" })], 8);
    instabox([{ repo: "MRCORD/app", workflow: "CI", job: "Heavy", state: "refused", reason: "limit", commit: HEAD_A }]);
    await followPrs();
    vi.setSystemTime(T0 + 2 * 60_000);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "infra", failure: { runId: 88, job: "Heavy" } });
    expect(fake.toLead()).toHaveLength(1);
  });

  it("honours the required names a non-admin can read from the branch record, and lets an optional red check be", async () => {
    checks([check("Validate & Test", "pass"), check("lint", "fail")], 1);
    files([{ filename: "src/a.ts" }]);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pass", failure: null });
    expect(callsOf("run view")).toEqual([]);
    expect(fake.toLead()[0]).toMatch(/Merge it/);
  });

  it("reads the required names of rulesets too", async () => {
    requires([], ["Validate & Test"]);
    checks([check("Build", "pass")]);
    await followPrs();
    expect(prOf().verdict).toBe("pending");
  });

  it("reads the required names of the PR's own base branch, which may differ from the worktree's", async () => {
    say("pr_view", { number: 12, url: PR_URL, headRefOid: HEAD_A, state: "OPEN", isDraft: false, baseRefName: "release/2" });
    say("pr_list", [{ number: 12, url: PR_URL, headRefOid: HEAD_A, state: "OPEN", isDraft: false, baseRefName: "release/2", headRepositoryOwner: { login: "MRCORD" }, headRepository: { name: "app" }, createdAt: "2026-12-08T10:01:00Z" }]);
    say("api_repos_MRCORD_app_branches_release_2", { protection: { required_status_checks: { contexts: ["Release gate"] } } });
    say("api_repos_MRCORD_app_rules_branches_release_2", []);
    checks([check("Validate & Test", "pass")]);
    await followPrs();
    expect(callsOf("api repos/MRCORD/app/branches/release/2")).toHaveLength(1);
    expect(prOf().verdict).toBe("pending");
  });

  it("lets every check decide, and says so once, when the required names can't be read", async () => {
    say("api_repos_MRCORD_app_branches_main", "", 1, "gh: Server Error (HTTP 500)\n");
    say("api_repos_MRCORD_app_rules_branches_main", "", 1, "gh: Server Error (HTTP 500)\n");
    checks([check("lint", "pass")]);
    files([{ filename: "src/a.ts" }]);
    await followPrs();
    await followPrs();
    expect(prOf().verdict).toBe("pass");
    expect(fake.logged.filter((line) => line.includes("can't be read: every check decides"))).toHaveLength(1);
  });
});

describe("which PR is the member's", () => {
  it("reads an open PR by its number after it is found", async () => {
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    await followPrs();
    expect(callsOf("pr list")).toHaveLength(1);
    expect(callsOf("pr view 12 -R MRCORD/app --json number,url,headRefOid,state,isDraft")).toHaveLength(1);
  });

  it("ignores a PR from before the member started", async () => {
    prList(HEAD_A, "OPEN", 12, "2026-12-01T10:00:00Z");
    await followPrs();
    expect(store.member("term_m1")!.pr).toBeUndefined();
  });

  it("keeps looking after a PR was closed without merging, and follows the new one", async () => {
    prList(HEAD_A, "CLOSED");
    await followPrs();
    expect(prOf()).toMatchObject({ number: 12, state: "closed" });
    await followPrs();
    expect(ciEvents().filter((event) => event.startsWith("close:"))).toEqual(["close:closed"]);

    prList(HEAD_B, "OPEN", 13, "2026-12-08T11:00:00Z");
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ number: 13, state: "open", headSha: HEAD_B });
    expect(ciEvents().filter((event) => event.startsWith("start:"))).toHaveLength(2);
  });

  it("follows a reopened PR", async () => {
    prList(HEAD_A, "CLOSED");
    await followPrs();
    prList(HEAD_A, "OPEN");
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ number: 12, state: "open" });
  });
});

describe("reading a red head", () => {
  const link = (run: number) => `https://github.com/MRCORD/app/actions/runs/${run}/job/${run}`;

  it("reruns every failed run of the head once, and tells the lead only of the failures after the plugin's reruns", async () => {
    requires([]);
    runnerLoss();
    checks([check("Tests", "fail", { link: link(77) }), check("Build", "fail", { link: link(78) })], 1);
    await followPrs();
    expect(callsOf("run rerun")).toEqual(["run rerun 77 -R MRCORD/app --failed", "run rerun 78 -R MRCORD/app --failed"]);
    expect(prOf()).toMatchObject({ verdict: "pending", rerunRuns: [77, 78] });
    expect(fake.toLead()).toEqual([]);

    vi.setSystemTime(T0 + 5 * 60_000);
    checks([check("Tests", "fail", { link: link(77), completedAt: "2026-12-08T10:09:00Z" }), check("Build", "fail", { link: link(78), completedAt: "2026-12-08T10:09:00Z" })], 1);
    await followPrs();
    expect(callsOf("run rerun")).toHaveLength(2);
    expect(prOf().verdict).toBe("infra");
    expect(fake.toLead()[0]).toMatch(/again after the plugin reran/);
  });

  it("does not rerun or tell anyone when the run has no failed job in its latest attempt", async () => {
    say("run_view", { jobs: [{ databaseId: 3, name: "Tests (api)", conclusion: "success", url: link(77), steps: [] }] });
    checks([check("Validate & Test", "fail")], 1);
    await followPrs();
    expect(callsOf("run rerun")).toEqual([]);
    expect(prOf()).toMatchObject({ verdict: "pending", failure: null });
    expect(fake.toLead()).toEqual([]);
  });

  it("reads a step cut off by its timeout (the log says so) as the code's failure, not the machine's", async () => {
    say("run_view", { jobs: [{ databaseId: 3, name: "Tests (api)", conclusion: "cancelled", url: link(77), steps: [{ name: "Set up job", conclusion: "success" }, { name: "Run the tests", conclusion: "cancelled" }] }] });
    say("run_view.log.job", "Tests (api)\tRun the tests\tts The job running on runner X has exceeded the maximum execution time of 30 minutes.\n");
    checks([check("Validate & Test", "cancel")], 1);
    await followPrs();
    expect(callsOf("run rerun")).toEqual([]);
    expect(prOf()).toMatchObject({ verdict: "fail", failure: { job: "Tests (api)", step: "Run the tests" } });
    expect(fake.toLead()).toHaveLength(1);
  });
});

describe("checkedAt", () => {
  it("is not written again for an unchanged PR within two minutes, and is after that", async () => {
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    const first = prOf().checkedAt;
    vi.setSystemTime(T0 + 60_000);
    await followPrs();
    expect(prOf().checkedAt).toBe(first);
    vi.setSystemTime(T0 + 3 * 60_000);
    await followPrs();
    expect(prOf().checkedAt).toBe(new Date(T0 + 3 * 60_000).toISOString());
  });
});

describe("a head that runs again, whatever the cause", () => {
  const instabox = (jobs: object[], code = 0) => {
    writeFileSync(join(dir, "instabox.out"), JSON.stringify({ jobs }));
    rmSync(join(dir, "instabox.code"), { force: true });
    if (code) writeFileSync(join(dir, "instabox.code"), String(code));
  };
  const job = (state: string) => ({ repo: "MRCORD/app", workflow: "CI", job: "Heavy", state, reason: "limit", commit: HEAD_A });
  const queued = (run: number) => checks([check("Heavy", "pending", { state: "QUEUED", startedAt: null, link: `https://github.com/MRCORD/app/actions/runs/${run}/job/2` })], 8);

  it("tells an instabox refusal again after the lead cancelled and reran the job and it was refused again", async () => {
    queued(88);
    instabox([job("refused")]);
    await followPrs();
    vi.setSystemTime(T0 + 2 * 60_000);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "infra", notified: `${HEAD_A}:infra` });
    expect(fake.toLead()).toHaveLength(1);

    // The lead cancels and reruns: a new run, now started.
    instabox([job("started")]);
    checks([check("Heavy", "pending", { link: "https://github.com/MRCORD/app/actions/runs/99/job/2" })], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "pending", notified: null });

    queued(99);
    instabox([job("refused")]);
    vi.setSystemTime(T0 + 5 * 60_000);
    await followPrs();
    vi.setSystemTime(T0 + 7 * 60_000);
    await followPrs();
    expect(prOf().verdict).toBe("infra");
    expect(fake.toLead()).toHaveLength(2);
  });

  it("keeps a refusal it already has when instabox can't be read, instead of flapping to pending", async () => {
    queued(88);
    instabox([job("refused")]);
    await followPrs();
    vi.setSystemTime(T0 + 2 * 60_000);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    instabox([], 1);
    vi.setSystemTime(T0 + 3 * 60_000);
    await followPrs();
    vi.setSystemTime(T0 + 4 * 60_000);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "infra", failure: { job: "Heavy" }, notified: `${HEAD_A}:infra` });
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.logged.filter((line) => line.includes("instabox ci --json"))).toHaveLength(1);
  });

  it("tells an infrastructure failure again after the plugin's own rerun fails again", async () => {
    checks([check("Validate & Test", "fail")], 1);
    runnerLoss();
    say("run_rerun", "", 1, "run 77 cannot be rerun\n");
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toContain("gh said: run 77 cannot be rerun");

    // GitHub lets the rerun through this time.
    say("run_rerun", "", 0, "Requested rerun\n");
    checks([check("Validate & Test", "fail", { completedAt: "2026-12-08T10:06:00Z" })], 1);
    await followPrs();
    expect(callsOf("run rerun")).toHaveLength(2);
    expect(prOf()).toMatchObject({ verdict: "pending", notified: null, rerunRuns: [77] });

    vi.setSystemTime(T0 + 5 * 60_000);
    checks([check("Validate & Test", "fail", { completedAt: "2026-12-08T10:09:00Z" })], 1);
    await followPrs();
    expect(prOf().verdict).toBe("infra");
    expect(fake.toLead()).toHaveLength(2);
    expect(fake.toLead()[1]).toMatch(/again after the plugin reran/);
  });
});

describe("which branch has no PR", () => {
  const reported = () => store.mutate("run_ci", (current) => updateMember(current, "term_m1", { state: "done" }, new Date(T0).toISOString()));

  it("finds a PR from before the member when its head is the branch's tip", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).toString().trim();
    git("commit", "--allow-empty", "-q", "-m", "x");
    git("branch", "member/auth");
    const tip = git("rev-parse", "member/auth");
    prList(tip, "OPEN", 12, "2026-12-01T10:00:00Z");
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ number: 12, headSha: tip });
  });

  it("finds a PR whose head is in the repository of the branch's upstream remote", async () => {
    execFileSync("git", ["-C", repo, "remote", "add", "mine", "git@github.com:me/app-fork.git"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "x"]);
    execFileSync("git", ["-C", repo, "branch", "member/auth"]);
    execFileSync("git", ["-C", repo, "config", "branch.member/auth.remote", "mine"]);
    say("pr_list", [{ number: 12, url: PR_URL, headRefOid: HEAD_A, state: "OPEN", isDraft: false, baseRefName: "main", headRepositoryOwner: { login: "me" }, headRepository: { name: "app-fork" }, createdAt: "2026-12-08T10:01:00Z" }]);
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(prOf()).toMatchObject({ number: 12 });
  });

  it("tells the lead once, 30 minutes after the member reported, that its branch has no PR", async () => {
    say("pr_list", []);
    await reported();
    await followPrs();
    vi.setSystemTime(T0 + 29 * 60_000);
    await followPrs();
    expect(fake.toLead()).toEqual([]);
    vi.setSystemTime(T0 + 31 * 60_000);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toMatch(/No PR found for auth#1's branch `member\/auth` in MRCORD\/app/);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });

  it("says nothing of a member that is still working, and stops waiting once a PR shows up", async () => {
    say("pr_list", []);
    await followPrs();
    vi.setSystemTime(T0 + 60 * 60_000);
    await followPrs();
    expect(fake.toLead()).toEqual([]);
    await reported();
    await followPrs();
    expect(store.member("term_m1")!.noPr).toBeDefined();
    prList(HEAD_A);
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    expect(store.member("term_m1")!.noPr).toBeUndefined();
  });
});

describe("a red check whose run shows no failed job", () => {
  const noFailedJob = () => say("run_view", { jobs: [{ databaseId: 3, name: "Tests (api)", conclusion: "success", url: "https://github.com/MRCORD/app/actions/runs/77/job/3", steps: [] }] });

  it("is reported as the check itself, without a log, after three sweeps", async () => {
    noFailedJob();
    checks([check("Validate & Test", "fail")], 1);
    await followPrs();
    await followPrs();
    expect(prOf().verdict).toBe("pending");
    expect(fake.toLead()).toEqual([]);
    await followPrs();
    expect(prOf()).toMatchObject({ verdict: "fail", failure: { job: "Validate & Test", step: null, logTail: "", link: "https://github.com/MRCORD/app/actions/runs/77/job/3" } });
    expect(fake.toLead()).toHaveLength(1);
    expect(callsOf("run rerun")).toEqual([]);
  });

  it("stays a rerun starting for a run the plugin reran", async () => {
    runnerLoss();
    checks([check("Validate & Test", "fail")], 1);
    await followPrs();
    expect(callsOf("run rerun")).toHaveLength(1);
    noFailedJob();
    vi.setSystemTime(T0 + 5 * 60_000);
    for (let i = 0; i < 5; i++) await followPrs();
    expect(prOf().verdict).toBe("pending");
    expect(fake.toLead()).toEqual([]);
  });
});

describe("how a failure is classified", () => {
  it("reruns a cancelled step that was not cut off by the time limit, and tells nobody", async () => {
    say("run_view", { jobs: [{ databaseId: 3, name: "Tests (api)", conclusion: "cancelled", url: "https://github.com/MRCORD/app/actions/runs/77/job/3", steps: [{ name: "Set up job", conclusion: "success" }, { name: "Run the tests", conclusion: "cancelled" }] }] });
    say("run_view.log.job", "Tests (api)\tRun the tests\tts Canceling since a higher priority waiting request for CI exists\n");
    checks([check("Validate & Test", "cancel")], 1);
    await followPrs();
    expect(callsOf("run rerun")).toHaveLength(1);
    expect(fake.toLead()).toEqual([]);
  });
});

describe("rate limits", () => {
  it("count only when they repeat, though gh calls them an HTTP 403", async () => {
    say("pr_list", "", 1, "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n");
    await followPrs();
    await followPrs();
    expect(fake.toLead()).toEqual([]);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });
});

describe("a PR closed without merging", () => {
  it("tells the lead once when it was closed while its checks ran, and says nothing of a merge", async () => {
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    prList(HEAD_A, "CLOSED");
    await followPrs();
    expect(prOf()).toMatchObject({ state: "closed", notified: `${HEAD_A}:closed` });
    expect(fake.toLead()).toHaveLength(1);
    expect(fake.toLead()[0]).toMatch(/PR #12 was closed without merging/);
    await followPrs();
    expect(fake.toLead()).toHaveLength(1);
  });

  it("does not tell a merged PR, or one closed after its verdict was told", async () => {
    checks([check("Validate & Test", "pending")], 8);
    await followPrs();
    prList(HEAD_A, "MERGED");
    await followPrs();
    expect(fake.toLead()).toEqual([]);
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
