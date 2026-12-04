import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OrcaWorker } from "../src/worker/adapter";
import { PresetEdits, presetEditFile } from "../src/worker/preset-edits";
import { readPresets, writePresets } from "../src/worker/teams";
import { checkTeam, type Preset } from "../src/shared/team";

/** An Orca whose plugin storage is a map, shared by the PresetEdits made over it (a worker and its restart). */
const orcaWith = (storage = new Map<string, unknown>()) => ({ storage: { get: async (key: string) => storage.get(key) ?? null, set: async (key: string, value: unknown) => void storage.set(key, value) } }) as unknown as OrcaWorker;

const team = (name: string, mode = "team") => {
  const checked = checkTeam({ version: 1, name, mode, lead: { agent: "claude", model: "opus" }, candidates: [{ name: "fast", agent: "claude", model: "haiku", notes: "" }], preset: { id: "p-from", name: "from" } });
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  return checked.team;
};
const preset = (id: string, name: string): Preset => ({ id, team: team(name), updatedAt: "" });
// fs.watch reports a save on the platform's own clock, so these waits poll for the preset to change (at most 4 s).
const until = async (check: () => Promise<boolean>, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) if (await check()) return true;
  return false;
};

let edits: PresetEdits[] = [];
afterEach(() => {
  for (const each of edits) each.close();
  edits = [];
});

describe("editing a preset in the team editor", () => {
  const setup = async () => {
    const orca = orcaWith();
    const root = mkdtempSync(join(tmpdir(), "ens-preset-edit-"));
    await writePresets(orca, [preset("p-1", "web"), preset("p-2", "docs")]);
    let changes = 0;
    const editor = new PresetEdits(orca, () => (changes += 1));
    edits.push(editor);
    const file = await editor.open(root, (await readPresets(orca))[0]!);
    const path = join(root, file);
    const write = (value: unknown) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    const current = async () => (await readPresets(orca)).find((entry) => entry.id === "p-1")!;
    return { orca, root, editor, file, path, write, current, changes: () => changes };
  };

  it("writes the preset to a file of the checkout that git ignores, without the preset it came from", async () => {
    const { root, file, path } = await setup();
    expect(file).toBe(presetEditFile("p-1"));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ name: "web", mode: "team", candidates: [{ name: "fast" }] });
    expect(JSON.parse(readFileSync(path, "utf8")).preset).toBeUndefined();
    expect(readFileSync(join(root, ".agents", ".gitignore"), "utf8").split("\n")).toContain("presets/");
  });

  it("takes a saved edit into the preset, keeping its id, and tells the panels", async () => {
    const { write, current, changes } = await setup();
    write({ ...team("web pro", "delegation"), preset: undefined });
    expect(await until(async () => (await current()).team.name === "web pro")).toBe(true);
    expect((await current()).team).toMatchObject({ name: "web pro", mode: "delegation" });
    expect((await current()).team.preset).toBeUndefined();
    expect(changes()).toBeGreaterThanOrEqual(1);
  });

  it("ignores an invalid file, a name another preset has, and a preset that was deleted; an emptied name keeps the old one", async () => {
    const { orca, root, editor, path, write, current } = await setup();
    const name = path.split("/").pop()!;
    write("{ not json");
    expect(await editor.sync(root, name)).toBe(false);
    write({ ...team("DOCS"), preset: undefined });
    expect(await editor.sync(root, name)).toBe(false);
    write({ ...team("", "delegation"), preset: undefined });
    expect(await editor.sync(root, name)).toBe(true);
    expect((await current()).team).toMatchObject({ name: "web", mode: "delegation" });
    await writePresets(orca, (await readPresets(orca)).filter((entry) => entry.id !== "p-1"));
    write({ ...team("back"), preset: undefined });
    expect(await editor.sync(root, name)).toBe(false);
    expect((await readPresets(orca)).map((entry) => entry.id)).toEqual(["p-2"]);
  });

  it("removes a deleted preset's file, and keeps following the folder after a restart", async () => {
    const { orca, root, editor, write, current } = await setup();
    editor.close();
    const restarted = new PresetEdits(orca);
    edits.push(restarted);
    await restarted.restore();
    write({ ...team("web after restart"), preset: undefined });
    expect(await until(async () => (await current()).team.name === "web after restart")).toBe(true);
    await restarted.forget("p-1");
    expect(existsSync(join(root, presetEditFile("p-1")))).toBe(false);
  });
});
