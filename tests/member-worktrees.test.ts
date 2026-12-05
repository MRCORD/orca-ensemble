import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { OrcaAdapter, type AgentRow, type OrcaWorker } from "../src/worker/adapter";
import { handleShim, initCollaboration } from "../src/worker/collab";
import { createApi } from "../src/worker/api";
import { Store, type LeadSession, type MemberSession } from "../src/worker/store";
import { checkTeam, type Team } from "../src/shared/team";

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

const LEAD_PATH = "/repos/proj";
const ISSUE_URL = "https://github.com/MRCORD/orca-ensemble/issues/12";

/** Orca without Orca: `worktree create` answers like the CLI, launches become terminal ids and record their path. */
class FakeOrca extends OrcaAdapter {
  calls: string[][] = [];
  launched: { terminalId: string; path: string; prompt: string }[] = [];
  sent: { terminalId: string; text: string }[] = [];
  /** Paths whose launch fails. */
  failLaunchAt = new Set<string>();
  /** `worktree create` fails with this message. */
  failCreate: string | null = null;
  /** `worktree create` answers without a branch. */
  omitBranch = false;
  /** The repository Orca reports for the lead's worktree; null when Orca doesn't know that worktree. */
  repoId: string | null = "repo-7";
  private nextTerminal = 1;
  constructor() {
    super(worker);
  }
  override async runCli<T>(args: string[]): Promise<T> {
    this.calls.push(args);
    if (args[0] === "worktree" && args[1] === "show") {
      return { worktree: this.repoId ? { repoId: this.repoId, path: args[args.indexOf("--worktree") + 1]!.replace(/^path:/, "") } : undefined } as T;
    }
    if (args[0] === "worktree" && args[1] === "create") {
      if (this.failCreate) throw new Error(this.failCreate);
      const name = args[args.indexOf("--name") + 1]!;
      return { worktree: { id: `repo::/repos/${name}`, path: `/worktrees/${name}`, ...(this.omitBranch ? {} : { branch: `refs/heads/member/${name}` }) } } as T;
    }
    return {} as T;
  }
  creates(): string[][] {
    return this.calls.filter((args) => args[0] === "worktree" && args[1] === "create");
  }
  override async launch(input: { path: string; agent: string; prompt: string; surface?: "chat" | "terminal" }) {
    if (this.failLaunchAt.has(input.path)) throw new Error("Orca could not start the agent.");
    const terminalId = `term_m${this.nextTerminal++}`;
    this.launched.push({ terminalId, path: input.path, prompt: input.prompt });
    this.agents.set(terminalId, { terminalId, title: null, agent: input.agent, state: "working", stateStartedAt: Date.now(), workspaceId: "w", at: Date.now() });
    return { terminalId, surface: input.surface ?? ("terminal" as const) };
  }
  override async send(terminalId: string, text: string) {
    this.sent.push({ terminalId, text });
    this.noteWorking(terminalId);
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
  override async piModels() {
    return [];
  }
  idle(terminalId: string) {
    const row = this.agents.get(terminalId)!;
    this.agents.set(terminalId, { ...row, state: "done", at: Date.now() });
  }
}

const team = (): Team => {
  const checked = checkTeam({
    version: 1,
    name: "notes",
    mode: "delegation",
    lead: { agent: "claude", model: "haiku", surface: "terminal" },
    roles: [
      { name: "api", agent: "claude", model: "haiku", folders: ["src/api"], instructions: "Writes the api.", surface: "terminal" },
      { name: "web", agent: "codex", model: "gpt-5.5", folders: ["src/web"], instructions: "Writes the web app.", surface: "terminal" },
      { name: "docs", agent: "claude", model: "haiku", folders: [], instructions: "Writes the docs.", surface: "terminal" },
    ],
  });
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  return checked.team;
};

const lead = (language: "en" | "zh" = "en"): LeadSession => ({
  terminalId: "lead1",
  workspaceId: "w",
  path: LEAD_PATH,
  projectId: null,
  projectName: "proj",
  source: { kind: "inline" },
  team: team(),
  language,
  mode: null,
  locked: null,
  roles: [],
  brief: null,
  agentSessionId: null,
  createdAt: new Date().toISOString(),
  endedAt: null,
});

let fake: FakeOrca;
let store: Store;

const delegate = (tasks: unknown[]) => handleShim({ command: "delegate", input: { tasks, title: "Work" }, terminalId: "lead1", workspaceId: "w", userDataPath: null, cwd: LEAD_PATH });
const report = (terminalId: string) => handleShim({ command: "report", input: { result: "done" }, terminalId, workspaceId: "w", userDataPath: null, cwd: LEAD_PATH });

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "omw-"));
  fake = new FakeOrca();
  store = new Store(join(root, ".data"));
  await store.load();
  initCollaboration(fake, store, async (session) => ({ team: session.team, source: "the test team" }), "/plugins/ensemble/bin/agent-team");
  await store.setLead(lead());
});

describe("a task in its own worktree", () => {
  it("creates a child worktree of the lead's checkout from the named base, with the issue as a reference, then launches the member there", async () => {
    const reply = await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", issue: ISSUE_URL, task: "Add the token endpoint" }]);
    expect(reply.isError).toBe(false);
    expect(fake.creates()).toEqual([["worktree", "create", "--repo", "id:repo-7", "--name", "auth-token", "--parent-worktree", `path:${LEAD_PATH}`, "--base-branch", "fork/main", "--reference", ISSUE_URL, "--setup", "inherit"]]);
    expect(fake.calls[0]).toEqual(["worktree", "show", "--worktree", `path:${LEAD_PATH}`]);
    expect(fake.creates()[0]).not.toContain("--agent");
    expect(fake.launched.map((entry) => entry.path)).toEqual(["/worktrees/auth-token"]);
    // The packet starts with where the member works and what it does with its commits.
    const packet = fake.launched[0]!.prompt;
    const task = packet.slice(packet.indexOf("## Task"));
    expect(task.startsWith("## Task\nYour worktree: `/worktrees/auth-token`\nBranch: `member/auth-token`\nIssue: " + ISSUE_URL + "\nCommit on this branch; don't push and don't open a PR.")).toBe(true);
    expect(task).toContain("Add the token endpoint");
  });

  it("passes an issue number as --issue, not as a reference", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", issue: 12, task: "x" }]);
    const create = fake.creates()[0]!;
    expect(create.slice(create.indexOf("--base-branch"))).toEqual(["--base-branch", "fork/main", "--issue", "12", "--setup", "inherit"]);
    expect(create).not.toContain("--reference");
    expect(fake.launched[0]!.prompt).toContain("Issue: #12");
  });

  it("creates no issue arguments when the task names no issue", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "origin/main", task: "x" }]);
    const create = fake.creates()[0]!;
    expect(create).not.toContain("--issue");
    expect(create).not.toContain("--reference");
    expect(fake.launched[0]!.prompt).not.toContain("Issue:");
  });

  it("refuses a worktree without a base, naming what is missing, and creates and starts nothing", async () => {
    const reply = await delegate([{ role: "api", worktree: "auth-token", issue: 12, task: "x" }, { role: "web", task: "y" }]);
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("needs base");
    expect(reply.text).toContain("PR merges into");
    expect(fake.calls).toEqual([]);
    expect(fake.launched).toEqual([]);
  });

  it("refuses a base or an issue without a worktree, and creates and starts nothing", async () => {
    for (const extra of [{ base: "origin/main" }, { issue: 12 }, { issue: ISSUE_URL }]) {
      const reply = await delegate([{ role: "api", task: "x", ...extra }]);
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain("go with a worktree");
    }
    expect(fake.calls).toEqual([]);
    expect(fake.launched).toEqual([]);
  });

  it("refuses a worktree name that is not lowercase letters, digits and hyphens", async () => {
    for (const worktree of ["Auth", "-auth", "auth token", "a".repeat(49)]) {
      const reply = await delegate([{ role: "api", worktree, base: "origin/main", task: "x" }]);
      expect(reply.isError, worktree).toBe(true);
    }
    expect(fake.calls).toEqual([]);
  });

  it("records the worktree on the member", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", issue: ISSUE_URL, task: "x" }, { role: "web", worktree: "login-form", base: "fork/main", issue: 7, task: "y" }]);
    const [api, web] = fake.launched.map((entry) => store.member(entry.terminalId)!);
    expect(api!.worktree).toEqual({ id: "repo::/repos/auth-token", path: "/worktrees/auth-token", name: "auth-token", branch: "member/auth-token", base: "fork/main", issue: ISSUE_URL, paths: ["src/api"] });
    expect(web!.worktree).toEqual({ id: "repo::/repos/login-form", path: "/worktrees/login-form", name: "login-form", branch: "member/login-form", base: "fork/main", issue: 7, paths: ["src/web"] });
  });

  it("starts two members in two worktrees for two tasks of one role, instead of merging them", async () => {
    const reply = await delegate([
      { role: "api", worktree: "auth-token", base: "fork/main", task: "Token endpoint" },
      { role: "api", worktree: "auth-refresh", base: "fork/main", task: "Refresh endpoint" },
    ]);
    expect(reply.isError).toBe(false);
    expect(fake.creates().map((args) => args[args.indexOf("--name") + 1])).toEqual(["auth-token", "auth-refresh"]);
    expect(fake.launched.map((entry) => entry.path)).toEqual(["/worktrees/auth-token", "/worktrees/auth-refresh"]);
    expect(fake.launched[0]!.prompt).toContain("Token endpoint");
    expect(fake.launched[0]!.prompt).not.toContain("Refresh endpoint");
    expect(fake.launched[1]!.prompt).toContain("Refresh endpoint");
    expect(store.leadRun("lead1", true)!.members.map((member) => member.title)).toEqual(["api", "api 2"]);
  });

  it("starts a new member for a role whose member finished and is idle, where a task without a worktree would continue it", async () => {
    await delegate([{ role: "api", task: "First" }]);
    const first = fake.launched[0]!.terminalId;
    await report(first);
    fake.idle(first);
    // Control: without a worktree the finished member continues.
    await delegate([{ role: "api", task: "Second" }]);
    expect(fake.launched).toHaveLength(1);
    expect(fake.sent.map((entry) => entry.terminalId)).toEqual([first]);
    await report(first);
    fake.idle(first);

    const reply = await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "Third" }]);
    expect(reply.isError).toBe(false);
    expect(fake.launched).toHaveLength(2);
    expect(fake.launched[1]!.path).toBe("/worktrees/auth-token");
    expect(fake.sent.map((entry) => entry.terminalId)).toEqual([first]);
    expect(reply.text).toContain("started");
  }, 30_000);

  it("starts a worktree task while the role's other member is still working", async () => {
    await delegate([{ role: "api", task: "First" }]);
    const reply = await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "Second" }]);
    expect(reply.isError).toBe(false);
    expect(fake.launched.map((entry) => entry.path)).toEqual([LEAD_PATH, "/worktrees/auth-token"]);
  });

  it("never gives a task without a worktree to a member that works in one", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "First" }]);
    const worktreeMember = fake.launched[0]!.terminalId;
    await report(worktreeMember);
    fake.idle(worktreeMember);
    const reply = await delegate([{ role: "api", task: "Second" }]);
    expect(reply.isError).toBe(false);
    expect(fake.sent).toEqual([]);
    expect(fake.launched.map((entry) => entry.path)).toEqual(["/worktrees/auth-token", LEAD_PATH]);
  }, 30_000);

  it("refuses only the task with a worktree name another task of the call already has, and starts the others", async () => {
    const reply = await delegate([
      { role: "api", worktree: "shared", base: "fork/main", task: "One" },
      { role: "web", worktree: "shared", base: "fork/main", task: "Two" },
      { role: "web", worktree: "other", base: "fork/main", task: "Three" },
      { role: "api", task: "Four" },
    ]);
    expect(reply.isError).toBe(false);
    const lines = reply.text.split("\n");
    expect(lines.filter((line) => line.includes("not started"))).toHaveLength(1);
    expect(lines.find((line) => line.includes("not started"))).toMatch(/web \(worktree shared\): not started: another task of this call already uses that worktree name/);
    expect(fake.creates().map((args) => args[args.indexOf("--name") + 1])).toEqual(["shared", "other"]);
    expect(fake.launched.map((entry) => entry.path)).toEqual(["/worktrees/shared", "/worktrees/other", LEAD_PATH]);
  });

  it("refuses a worktree name a live member of the lead already works in", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "One" }]);
    const reply = await delegate([{ role: "web", worktree: "auth-token", base: "fork/main", task: "Two" }, { role: "web", worktree: "login-form", base: "fork/main", task: "Three" }]);
    expect(reply.text).toMatch(/web \(worktree auth-token\): not started: a member of yours already works in that worktree/);
    expect(fake.creates()).toHaveLength(2);
    expect(fake.launched.map((entry) => entry.path)).toEqual(["/worktrees/auth-token", "/worktrees/login-form"]);
  });

  it("refuses the whole call, creating nothing, when every task is refused", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "One" }]);
    fake.calls = [];
    const again = await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "Two" }]);
    expect(again.isError).toBe(true);
    expect(again.text).toContain("auth-token");
    expect(fake.calls).toEqual([]);
    expect(fake.launched).toHaveLength(1);
  });

  it("keeps the worktree and names its path when the launch fails after it was created", async () => {
    fake.failLaunchAt.add("/worktrees/auth-token");
    const reply = await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "One" }, { role: "web", task: "Two" }]);
    expect(reply.isError).toBe(false);
    const line = reply.text.split("\n").find((entry) => entry.includes("not started"))!;
    expect(line).toContain("api");
    expect(line).toContain("Orca could not start the agent.");
    expect(line).toContain("/worktrees/auth-token");
    expect(line).toContain("kept");
    // Nothing removes it, and the other task still started.
    expect(fake.calls.some((args) => args[0] === "worktree" && args[1] !== "create" && args[1] !== "show")).toBe(false);
    expect(fake.launched.map((entry) => entry.path)).toEqual([LEAD_PATH]);
  });

  it("reports a worktree Orca could not create as not started, without a kept worktree, and still starts the other tasks", async () => {
    fake.failCreate = "base branch not found";
    const reply = await delegate([{ role: "api", worktree: "auth-token", base: "fork/nope", task: "One" }, { role: "web", task: "Two" }]);
    expect(reply.isError).toBe(false);
    const line = reply.text.split("\n").find((entry) => entry.includes("not started"))!;
    expect(line).toContain("base branch not found");
    expect(line).not.toContain("kept");
    expect(fake.launched.map((entry) => entry.path)).toEqual([LEAD_PATH]);
  });

  it("refuses the task when Orca does not know the lead's worktree, creating nothing", async () => {
    fake.repoId = null;
    const reply = await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "One" }, { role: "web", task: "Two" }]);
    const line = reply.text.split("\n").find((entry) => entry.includes("not started"))!;
    expect(line).toContain(`Orca does not know the worktree at ${LEAD_PATH}.`);
    expect(line).not.toContain("kept");
    expect(fake.creates()).toEqual([]);
    expect(fake.launched.map((entry) => entry.path)).toEqual([LEAD_PATH]);
  });

  it("reports a worktree Orca answered without a branch as not started, and launches nothing for it", async () => {
    fake.omitBranch = true;
    const reply = await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", task: "One" }, { role: "web", task: "Two" }]);
    const line = reply.text.split("\n").find((entry) => entry.includes("not started"))!;
    expect(line).toContain("Orca did not report the new worktree.");
    expect(fake.launched.map((entry) => entry.path)).toEqual([LEAD_PATH]);
  });

  it("writes the packet header in Chinese for a Chinese team", async () => {
    await store.setLead(lead("zh"));
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", issue: 12, task: "x" }]);
    const packet = fake.launched[0]!.prompt;
    expect(packet).toContain("你的工作树：`/worktrees/auth-token`\n分支：`member/auth-token`\n议题（issue）：#12\n在这个分支上提交；不要推送，也不要创建 PR。");
  });
});

describe("tasks without a worktree", () => {
  it("run in the lead's checkout, merge per role, continue a finished member, and create no worktree", async () => {
    const reply = await delegate([{ role: "api", task: "One" }, { role: "api", task: "Two" }, { role: "web", task: "Three" }]);
    expect(reply.isError).toBe(false);
    expect(fake.launched.map((entry) => entry.path)).toEqual([LEAD_PATH, LEAD_PATH]);
    expect(fake.launched[0]!.prompt).toContain("### Part 1\nOne");
    expect(fake.launched[0]!.prompt).toContain("### Part 2\nTwo");
    const first = fake.launched[0]!.terminalId;
    await report(first);
    await report(fake.launched[1]!.terminalId);
    fake.idle(first);
    await delegate([{ role: "api", task: "Four" }]);
    expect(fake.launched).toHaveLength(2);
    expect(fake.sent.map((entry) => entry.terminalId)).toEqual([first]);
    expect(fake.creates()).toEqual([]);
    expect(store.members().every((member) => member.worktree === undefined)).toBe(true);
  }, 30_000);
});

describe("path claims on worktree tasks", () => {
  const warningsOf = (text: string) => text.split("\n").filter((line) => line.includes(" ↔ "));
  const batchWarnings = () => store.leadRun("lead1", true)!.batches.at(-1)!.warnings;

  it("warns once, naming both members and the overlapping path, for two tasks of one call claiming src/a and src/a/b.ts", async () => {
    const reply = await delegate([
      { role: "api", worktree: "auth-token", base: "fork/main", paths: ["src/a"], task: "One" },
      { role: "web", worktree: "login-form", base: "fork/main", paths: ["src/a/b.ts"], task: "Two" },
    ]);
    expect(reply.isError).toBe(false);
    const lines = warningsOf(reply.text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("api (auth-token) ↔ web (login-form): src/a/b.ts");
    expect(batchWarnings()).toEqual(["api (auth-token) ↔ web (login-form): src/a/b.ts"]);
    // It warns and never refuses: both members started.
    expect(fake.launched).toHaveLength(2);
  });

  it("warns about a claim a worktree member of an earlier call still holds, and keeps the claim on its record", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", paths: ["src/shared/team.ts"], task: "One" }]);
    expect(store.member(fake.launched[0]!.terminalId)!.worktree!.paths).toEqual(["src/shared/team.ts"]);
    const reply = await delegate([{ role: "web", worktree: "login-form", base: "fork/main", paths: ["src/shared"], task: "Two" }]);
    expect(reply.isError).toBe(false);
    const lines = warningsOf(reply.text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("api (auth-token) ↔ web (login-form): src/shared/team.ts");
    expect(fake.launched).toHaveLength(2);
  });

  it("ignores the claim of a member that has finished", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", paths: ["src/shared"], task: "One" }]);
    await report(fake.launched[0]!.terminalId);
    const reply = await delegate([{ role: "web", worktree: "login-form", base: "fork/main", paths: ["src/shared"], task: "Two" }]);
    expect(warningsOf(reply.text)).toEqual([]);
    expect(batchWarnings()).toEqual([]);
  });

  it("gives no warning for claims that don't overlap, within a call or across calls", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", paths: ["src/api", "src/ab.ts"], task: "One" }]);
    const reply = await delegate([
      { role: "web", worktree: "login-form", base: "fork/main", paths: ["src/web", "src/a"], task: "Two" },
      { role: "docs", worktree: "guide", base: "fork/main", paths: ["docs"], task: "Three" },
    ]);
    expect(reply.isError).toBe(false);
    expect(warningsOf(reply.text)).toEqual([]);
    expect(reply.text).not.toContain("Warnings:");
    expect(batchWarnings()).toEqual([]);
  });

  it("falls back to the role's folders when the task claims no paths", async () => {
    const reply = await delegate([
      { role: "api", worktree: "auth-token", base: "fork/main", task: "One" },
      { role: "web", worktree: "login-form", base: "fork/main", paths: ["src/api/routes"], task: "Two" },
    ]);
    expect(warningsOf(reply.text)).toEqual([expect.stringContaining("api (auth-token) ↔ web (login-form): src/api/routes")]);
  });

  it("warns that overlap can't be checked for a worktree task with neither paths nor role folders", async () => {
    const reply = await delegate([{ role: "docs", worktree: "guide", base: "fork/main", task: "One" }, { role: "api", worktree: "auth-token", base: "fork/main", task: "Two" }]);
    expect(reply.isError).toBe(false);
    const lines = reply.text.split("\n").filter((line) => line.includes("no paths claimed"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("docs (guide)");
    expect(batchWarnings()).toEqual(["docs (guide): no paths claimed: overlap can't be checked"]);
    expect(store.member(fake.launched[0]!.terminalId)!.worktree!.paths).toBeUndefined();
  });

  it("refuses paths on a task without a worktree, and starts nothing", async () => {
    const reply = await delegate([{ role: "api", paths: ["src/api"], task: "One" }, { role: "web", task: "Two" }]);
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("paths go with a worktree");
    expect(fake.calls).toEqual([]);
    expect(fake.launched).toEqual([]);
  });

  it("checks tasks without a worktree as before: roles of one call whose folders overlap, and no claim warning", async () => {
    const reply = await delegate([{ role: "api", task: "One" }, { role: "docs", task: "Two" }, { role: "web", task: "Three" }]);
    // docs has no folders: it counts as everything, so it overlaps both.
    expect(reply.text).toContain("api and docs may edit the same files at the same time");
    expect(reply.text).toContain("docs and web may edit the same files at the same time");
    expect(reply.text).not.toContain("api and web may");
    expect(reply.text).not.toContain("no paths claimed");
    expect(batchWarnings()).toEqual(["api ↔ docs", "docs ↔ web"]);
  });

  it("does not compare a task without a worktree with worktree members", async () => {
    await delegate([{ role: "api", worktree: "auth-token", base: "fork/main", paths: ["src/api"], task: "One" }]);
    const reply = await delegate([{ role: "web", task: "Two" }]);
    expect(warningsOf(reply.text)).toEqual([]);
    expect(reply.text).not.toContain("Warnings:");
  });

  it("writes the warning in Chinese for a Chinese team", async () => {
    await store.setLead(lead("zh"));
    const reply = await delegate([
      { role: "api", worktree: "auth-token", base: "fork/main", paths: ["src/a"], task: "One" },
      { role: "docs", worktree: "guide", base: "fork/main", task: "Two" },
    ]);
    expect(reply.text).toContain("未声明路径：无法检查重叠");
  });
});

describe("the lead view's members show their worktree", () => {
  const api = () => createApi({ adapter: fake, store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "" }), locale: () => "en", problems: () => [] });
  const member = (terminalId: string, worktree?: MemberSession["worktree"]) =>
    store.setMember({ terminalId, leadTerminalId: "lead1", role: "api", agent: "claude", surface: "terminal", title: `api ${terminalId}`, createdAt: new Date().toISOString(), ...(worktree ? { worktree } : {}) });
  const viewOf = async (terminalId: string) => (await api().session({ terminalId: "lead1" }))!.members.find((entry) => entry.terminalId === terminalId)!;

  it("shows name, branch and the linked issue number of a member's worktree", async () => {
    await member("m1", { id: "wt1", path: tmpdir(), name: "api-1", branch: "feat/api", base: "main", issue: ISSUE_URL });
    expect((await viewOf("m1")).worktree).toEqual({ name: "api-1", branch: "feat/api", path: tmpdir(), removed: false, issue: { number: 12, url: ISSUE_URL } });
  });

  it("gives a bare issue number without a link, and no number to a URL that ends without one", async () => {
    await member("bare", { id: "wt2", path: tmpdir(), name: "api-2", branch: "b2", base: "main", issue: 7 });
    await member("tracker", { id: "wt3", path: tmpdir(), name: "api-3", branch: "b3", base: "main", issue: "https://example.com/tasks/abc" });
    expect((await viewOf("bare")).worktree!.issue).toEqual({ number: 7, url: null });
    expect((await viewOf("tracker")).worktree!.issue).toEqual({ number: null, url: "https://example.com/tasks/abc" });
  });

  it("has no worktree line for a member started without a worktree", async () => {
    await member("plain");
    expect((await viewOf("plain")).worktree).toBeNull();
  });

  it("marks a worktree whose folder Orca removed as removed", async () => {
    const gone = mkdtempSync(join(tmpdir(), "omw-gone-"));
    rmSync(gone, { recursive: true });
    await member("m4", { id: "wt4", path: gone, name: "api-4", branch: "b4", base: "main" });
    expect((await viewOf("m4")).worktree).toEqual({ name: "api-4", branch: "b4", path: gone, removed: true, issue: null });
  });

  it("does not call a WSL worktree removed while its distro may be stopped", async () => {
    await member("wsl", { id: "wt5", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\api-5", name: "api-5", branch: "b5", base: "main" });
    expect((await viewOf("wsl")).worktree!.removed).toBe(false);
  });
});
