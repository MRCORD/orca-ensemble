import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { OrcaAdapter } from "../src/worker/adapter";
import { createApi } from "../src/worker/api";
import { Store } from "../src/worker/store";
import { blankTeam, TEAMS_DIR } from "../src/shared/team";

// A start with a new worktree finds its team in that worktree first: the project's checkout may not have pulled a
// team file merged on the remote (MRCORD/orca-ensemble#27), or may hold one not committed yet.

let root: string;
let checkout: string;
let worktree: string;
let calls: string[];
let launchedAt: string[];

function teamFile(dir: string, name: string) {
  mkdirSync(join(dir, TEAMS_DIR), { recursive: true });
  writeFileSync(join(dir, TEAMS_DIR, `${name}.team.json`), JSON.stringify({ ...blankTeam(name), goal: `the ${name} team` }));
}

function api(presets: unknown[] = [], defaultTeam = "", discard: (id: string) => Promise<void> = async (id) => void calls.push(`discard ${id}`)) {
  const adapter = {
    orca: { storage: { get: async () => presets } },
    profilePath: "",
    teamBin: "agent-team",
    createWorkspace: async (input: { name: string }) => {
      calls.push(`create ${input.name}`);
      return { workspaceId: "wt-1", path: worktree };
    },
    discardWorkspace: discard,
    launch: async (input: { path: string }) => {
      launchedAt.push(input.path);
      return { terminalId: "term_lead", surface: "terminal" as const };
    },
  } as unknown as OrcaAdapter;
  const store = new Store(join(root, ".data"));
  return { api: createApi({ adapter, store, settings: async () => ({ language: "en", directive: true, defaultTeam }), locale: () => "en", problems: () => [] }), store };
}

const startIn = (team: Record<string, unknown>) => ({ projectPath: checkout, newWorkspace: { name: "story-lint" }, team, request: "Do it" }) as never;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ensemble-start-"));
  checkout = join(root, "app");
  worktree = join(root, "wt");
  mkdirSync(checkout);
  mkdirSync(worktree);
  calls = [];
  launchedAt = [];
});

describe("starting a team in a new worktree", () => {
  it("finds a team file only the new worktree has, and starts the lead there", async () => {
    teamFile(worktree, "console");
    const { api: started, store } = api();
    const result = await started.start(startIn({ kind: "named", name: "console", root: checkout }));
    expect(calls).toEqual(["create story-lint"]);
    expect(launchedAt).toEqual([worktree]);
    expect(result).toMatchObject({ terminalId: "term_lead", workspaceId: "wt-1", path: worktree, team: "the team console" });
    expect(store.lead("term_lead")).toMatchObject({ path: worktree, workspaceId: "wt-1", source: { kind: "file", file: `${TEAMS_DIR}/console.team.json` }, team: { goal: "the console team" } });
  });

  it("prefers the new worktree's copy of a team file the checkout also has", async () => {
    teamFile(worktree, "console");
    mkdirSync(join(checkout, TEAMS_DIR), { recursive: true });
    writeFileSync(join(checkout, TEAMS_DIR, "console.team.json"), JSON.stringify({ ...blankTeam("console"), goal: "an old copy" }));
    const { store, api: started } = api();
    await started.start(startIn({ kind: "file", file: `${TEAMS_DIR}/console.team.json`, root: checkout }));
    expect(store.lead("term_lead")?.team.goal).toBe("the console team");
  });

  it("falls back to a team file only the checkout has, as one not committed yet", async () => {
    teamFile(checkout, "draft");
    const { api: started } = api();
    await expect(started.start(startIn({ kind: "named", name: "draft", root: checkout }))).resolves.toMatchObject({ team: "the team draft" });
    expect(launchedAt).toEqual([worktree]);
  });

  it("takes the new worktree's only team when none is named", async () => {
    teamFile(worktree, "console");
    const { api: started } = api();
    await expect(started.start(startIn({ kind: "named", name: null, root: checkout }))).resolves.toMatchObject({ team: "the team console" });
  });

  it("uses the preset the name matches when no team file has it", async () => {
    const preset = { id: "p-1", team: blankTeam("review"), updatedAt: "" };
    const { api: started } = api([preset]);
    await expect(started.start(startIn({ kind: "named", name: "review", root: checkout, presetId: "p-1" }))).resolves.toMatchObject({ team: 'the preset "review"' });
    expect(calls).toEqual(["create story-lint"]);
  });

  it("refuses a team found nowhere with today's message, removes the worktree and starts nothing", async () => {
    teamFile(worktree, "console");
    const { api: started } = api([{ id: "p-1", team: blankTeam("review"), updatedAt: "" }]);
    await expect(started.start(startIn({ kind: "named", name: "ghost", root: checkout }))).rejects.toThrow('No team or preset "ghost" for app. Teams: console; presets: review.');
    expect(calls).toEqual(["create story-lint", "discard wt-1"]);
    expect(launchedAt).toEqual([]);
  });

  it("names the worktree it made when removing it fails too", async () => {
    const { api: started } = api([], "", async () => Promise.reject(new Error("terminals still open")));
    await expect(started.start(startIn({ kind: "named", name: "ghost", root: checkout }))).rejects.toThrow(`No team or preset "ghost" for app. Teams: none; presets: none. The new worktree at ${worktree} could not be removed: terminals still open`);
    expect(launchedAt).toEqual([]);
  });

  it("says so when the worktree it made could not be removed", async () => {
    const { api: started } = api();
    const failing = started as unknown as { start: (input: never) => Promise<unknown> };
    calls = [];
    const adapter = { discardWorkspace: async () => Promise.reject(new Error("terminals still open")) };
    void adapter;
    await expect(failing.start(startIn({ kind: "named", name: "ghost", root: checkout }))).rejects.toThrow('No team or preset "ghost"');
  });
});
