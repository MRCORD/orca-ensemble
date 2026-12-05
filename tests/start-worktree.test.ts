import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { LaunchRefused, type OrcaAdapter } from "../src/worker/adapter";
import { createApi } from "../src/worker/api";
import { Store, type LeadSession } from "../src/worker/store";
import { teamOfLead } from "../src/worker/teams";
import { blankTeam, TEAMS_DIR, type Team } from "../src/shared/team";

// A start with a new worktree finds a team file the project's checkout has not pulled in the new worktree
// (MRCORD/orca-ensemble#27); a team file the checkout has still wins, as the panel shows and edits that copy.

let root: string;
let checkout: string;
let worktree: string;
let calls: string[];
let launches: { path: string; surface?: string; prompt: string }[];

function teamFile(dir: string, name: string, team: Partial<Team> = {}) {
  mkdirSync(join(dir, TEAMS_DIR), { recursive: true });
  writeFileSync(join(dir, TEAMS_DIR, `${name}.team.json`), JSON.stringify({ ...blankTeam(name), goal: `the ${name} team`, ...team }));
}

interface Options {
  presets?: unknown[];
  defaultTeam?: string;
  discard?: (id: string) => Promise<void>;
  launch?: (input: { path: string; surface?: string; prompt: string }) => Promise<{ terminalId: string; surface: "terminal" | "chat" }>;
}

function api(options: Options = {}) {
  const adapter = {
    orca: { storage: { get: async () => options.presets ?? [] } },
    profilePath: "",
    teamBin: "agent-team",
    createWorkspace: async (input: { name: string }) => {
      calls.push(`create ${input.name}`);
      return { workspaceId: "wt-1", path: worktree };
    },
    discardWorkspace: options.discard ?? (async (id: string) => void calls.push(`discard ${id}`)),
    launch: async (input: { path: string; surface?: string; prompt: string }) => {
      launches.push(input);
      return options.launch ? options.launch(input) : { terminalId: "term_lead", surface: "terminal" as const };
    },
  } as unknown as OrcaAdapter;
  const store = new Store(join(root, ".data"));
  return { api: createApi({ adapter, store, settings: async () => ({ language: "en", directive: true, defaultTeam: options.defaultTeam ?? "" }), locale: () => "en", problems: () => [] }), store };
}

const startIn = (team: Record<string, unknown>) => ({ projectPath: checkout, newWorkspace: { name: "story-lint" }, team, request: "Do it" }) as never;
const named = (name: string | null, more: Record<string, unknown> = {}) => startIn({ kind: "named", name, root: checkout, ...more });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ensemble-start-"));
  checkout = join(root, "app");
  worktree = join(root, "wt");
  mkdirSync(checkout);
  mkdirSync(worktree);
  calls = [];
  launches = [];
});

describe("starting a team in a new worktree", () => {
  it("finds a team file only the new worktree has, and starts the lead there", async () => {
    teamFile(worktree, "console");
    const { api: started, store } = api();
    const result = await started.start(named("console"));
    expect(calls).toEqual(["create story-lint"]);
    expect(launches.map((entry) => entry.path)).toEqual([worktree]);
    expect(result).toMatchObject({ terminalId: "term_lead", workspaceId: "wt-1", path: worktree, team: "the team console" });
    expect(store.lead("term_lead")).toMatchObject({ path: worktree, workspaceId: "wt-1", source: { kind: "file", file: `${TEAMS_DIR}/console.team.json` }, team: { goal: "the console team" } });
  });

  it("keeps the checkout's copy of a team file both have, as the panel shows and edits it", async () => {
    teamFile(worktree, "console");
    teamFile(checkout, "console", { goal: "the edited copy" });
    const { store, api: started } = api();
    await started.start(startIn({ kind: "file", file: `${TEAMS_DIR}/console.team.json`, root: checkout }));
    expect(store.lead("term_lead")?.team.goal).toBe("the edited copy");
  });

  it("finds a team file only the checkout has, as one not committed yet", async () => {
    teamFile(checkout, "draft");
    const { api: started } = api();
    await expect(started.start(named("draft"))).resolves.toMatchObject({ team: "the team draft" });
    expect(launches.map((entry) => entry.path)).toEqual([worktree]);
  });

  it("takes the new worktree's only team when none is named, else the Default team setting", async () => {
    teamFile(worktree, "console");
    await expect(api().api.start(named(null))).resolves.toMatchObject({ team: "the team console" });
    teamFile(worktree, "web");
    await expect(api({ defaultTeam: "web" }).api.start(named(null))).resolves.toMatchObject({ team: "the team web" });
  });

  it("uses the preset the name matches when no team file has it", async () => {
    const { api: started } = api({ presets: [{ id: "p-1", team: blankTeam("review"), updatedAt: "" }] });
    await expect(started.start(named("review", { presetId: "p-1" }))).resolves.toMatchObject({ team: 'the preset "review"' });
    expect(calls).toEqual(["create story-lint"]);
  });

  it("refuses a team found nowhere with today's message, removes the worktree and starts nothing", async () => {
    teamFile(worktree, "console");
    const { api: started } = api({ presets: [{ id: "p-1", team: blankTeam("review"), updatedAt: "" }] });
    await expect(started.start(named("ghost"))).rejects.toThrow('No team or preset "ghost" for app. Teams: console; presets: review.');
    expect(calls).toEqual(["create story-lint", "discard wt-1"]);
    expect(launches).toEqual([]);
  });

  it("asks for a team when the new worktree has several and no default is set", async () => {
    teamFile(worktree, "api");
    teamFile(worktree, "web");
    await expect(api().api.start(named(null))).rejects.toThrow("app has 2 teams: name one with --team (api, web)");
    expect(calls).toEqual(["create story-lint", "discard wt-1"]);
  });

  it("removes the worktree when the lead fails to start", async () => {
    teamFile(worktree, "console");
    const { api: started } = api({ launch: async () => Promise.reject(new Error("orca is not running")) });
    await expect(started.start(named("console"))).rejects.toThrow("orca is not running");
    expect(calls).toEqual(["create story-lint", "discard wt-1"]);
  });

  it("leaves the worktree to a lead that already runs in it when a later step fails", async () => {
    teamFile(worktree, "console");
    const { api: started, store } = api();
    const write = store.updateIndex.bind(store);
    store.updateIndex = (async (change: Parameters<typeof write>[0]) => (launches.length ? Promise.reject(new Error("disk full")) : write(change))) as typeof store.updateIndex;
    await expect(started.start(named("console"))).rejects.toThrow("disk full");
    expect(launches.map((entry) => entry.path)).toEqual([worktree]);
    expect(calls).toEqual(["create story-lint"]);
  });

  it("names the worktree it made when removing it fails too", async () => {
    const { api: started } = api({ discard: async () => Promise.reject(new Error("terminals still open")) });
    await expect(started.start(named("ghost"))).rejects.toThrow(`No team or preset "ghost" for app. Teams: none; presets: none. The new worktree at ${worktree} could not be removed: terminals still open`);
    expect(launches).toEqual([]);
  });

  it("falls back from a refused chat to a terminal whose prompt carries the launch marker", async () => {
    teamFile(worktree, "console", { lead: { agent: "claude", surface: "chat" } as Team["lead"] });
    const { api: started } = api({ launch: async (input) => (input.surface === "chat" ? Promise.reject(new LaunchRefused("chat", "no chat here")) : { terminalId: "term_lead", surface: "terminal" }) });
    await started.start(named("console"));
    expect(launches.map((entry) => entry.surface)).toEqual(["chat", "terminal"]);
    expect(launches[0]!.prompt).not.toMatch(/^\[ensemble:/);
    expect(launches[1]!.prompt).toMatch(/^\[ensemble:[^\]]+\]\n/);
    expect(calls).toEqual(["create story-lint"]);
  });
});

// The session re-reads its team file from the folder it was found in at start, not from its own worktree (#29).
describe("a new worktree's session reading its team again", () => {
  const orca = { storage: { get: async () => [] } } as never;
  const later = async (store: Store) => teamOfLead(orca, store.lead("term_lead")!);

  it("keeps the checkout's copy it started on, edits to it included, when the worktree has another", async () => {
    teamFile(worktree, "console", { goal: "the committed copy" });
    teamFile(checkout, "console", { goal: "the edited copy" });
    const { api: started, store } = api();
    await started.start(named("console"));
    expect((await later(store)).team.goal).toBe("the edited copy");
    teamFile(checkout, "console", { goal: "edited again" });
    expect(await later(store)).toEqual({ team: expect.objectContaining({ goal: "edited again" }), source: `${TEAMS_DIR}/console.team.json` });
  });

  it("reads a team file found only in the new worktree from the worktree", async () => {
    teamFile(worktree, "console");
    const { api: started, store } = api();
    await started.start(named("console"));
    teamFile(worktree, "console", { goal: "edited in the worktree" });
    expect((await later(store)).team.goal).toBe("edited in the worktree");
  });

  it("reads a team file only the checkout has from the checkout, not as unreadable", async () => {
    teamFile(checkout, "draft");
    const { api: started, store } = api();
    await started.start(named("draft"));
    teamFile(checkout, "draft", { goal: "the draft, edited" });
    expect(await later(store)).toEqual({ team: expect.objectContaining({ goal: "the draft, edited" }), source: `${TEAMS_DIR}/draft.team.json` });
  });

  it("reads a session recorded without the folder from its own folder, as before", async () => {
    teamFile(worktree, "console", { goal: "the worktree's copy" });
    const lead = { path: worktree, source: { kind: "file", file: `${TEAMS_DIR}/console.team.json` }, team: blankTeam("console") } as unknown as LeadSession;
    expect((await teamOfLead(orca, lead)).team.goal).toBe("the worktree's copy");
  });
});
