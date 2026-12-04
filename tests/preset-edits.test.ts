import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrcaAdapter, OrcaWorker } from "../src/worker/adapter";
import { createApi } from "../src/worker/api";
import { PresetEdits, presetEditFile } from "../src/worker/preset-edits";
import type { Store } from "../src/worker/store";
import { readPresets, writePresets } from "../src/worker/teams";
import { checkTeam, type Preset } from "../src/shared/team";

/** An Orca whose plugin storage is a map, shared by everything made over it (a worker and its restart), and whose notices are kept. */
const orcaWith = () => {
  const storage = new Map<string, unknown>();
  const notices: { title: string; body: string }[] = [];
  const orca = {
    storage: { get: async (key: string) => storage.get(key) ?? null, set: async (key: string, value: unknown) => void storage.set(key, value) },
    host: { call: async (method: string, params: { title: string; body: string }) => void (method === "notifications.show" && notices.push(params)), has: () => true },
  } as unknown as OrcaWorker;
  return { orca, notices };
};

const team = (name: string, mode = "team") => {
  const checked = checkTeam({ version: 1, name, mode, lead: { agent: "claude", model: "opus" }, candidates: [{ name: "fast", agent: "claude", model: "haiku", notes: "" }], preset: { id: "p-from", name: "from" } });
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  return checked.team;
};
const preset = (id: string, name: string): Preset => ({ id, team: team(name), updatedAt: "" });

let edits: PresetEdits[] = [];
afterEach(() => {
  for (const each of edits) each.close();
  edits = [];
});

describe("editing a preset in the team editor", () => {
  const setup = async () => {
    const { orca, notices } = orcaWith();
    const root = mkdtempSync(join(tmpdir(), "ens-preset-edit-"));
    await writePresets(orca, [preset("p-1", "web"), preset("p-2", "docs")]);
    let changes = 0;
    const editor = new PresetEdits(orca, () => (changes += 1));
    edits.push(editor);
    const file = await editor.open(root, (await readPresets(orca))[0]!);
    // Syncs below are called directly; only the last test goes through the folder watch.
    editor.close();
    const path = join(root, file);
    const name = path.split("/").pop()!;
    const write = (value: unknown) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    const current = async () => (await readPresets(orca)).find((entry) => entry.id === "p-1")!;
    return { orca, notices, root, editor, file, path, name, write, current, changes: () => changes };
  };

  it("writes the preset under the folder run report links already keep out of git, without the preset it came from", async () => {
    const { root, file, path } = await setup();
    expect(file).toBe(presetEditFile("p-1"));
    expect(file.startsWith(".agents/runs/")).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ name: "web", mode: "team", candidates: [{ name: "fast" }] });
    expect(JSON.parse(readFileSync(path, "utf8")).preset).toBeUndefined();
    expect(readFileSync(join(root, ".agents", ".gitignore"), "utf8").split("\n")).toContain("runs/");
  });

  it("never edits a .gitignore the checkout already has", async () => {
    const { orca } = orcaWith();
    const root = mkdtempSync(join(tmpdir(), "ens-preset-edit-"));
    mkdirSync(join(root, ".agents"));
    writeFileSync(join(root, ".agents", ".gitignore"), "custom/\n");
    await writePresets(orca, [preset("p-1", "web")]);
    const editor = new PresetEdits(orca);
    edits.push(editor);
    await editor.open(root, (await readPresets(orca))[0]!);
    expect(readFileSync(join(root, ".agents", ".gitignore"), "utf8")).toBe("custom/\n");
  });

  it("takes a saved edit into the preset by its id, once, and tells the panels", async () => {
    const { root, editor, name, write, current, changes } = await setup();
    write({ ...team("web pro", "delegation"), preset: undefined });
    expect(await editor.sync(root, name)).toBe(true);
    expect((await current()).team).toMatchObject({ name: "web pro", mode: "delegation" });
    expect((await current()).team.preset).toBeUndefined();
    expect(changes()).toBe(1);
    // The same content again is not taken again.
    expect(await editor.sync(root, name)).toBe(false);
    expect(changes()).toBe(1);
  });

  it("ignores an invalid file and a deleted preset; a taken or emptied name keeps the old one, and a taken name is told", async () => {
    const { orca, notices, root, editor, name, write, current } = await setup();
    write("{ not json");
    expect(await editor.sync(root, name)).toBe(false);
    write({ ...team("DOCS", "delegation"), preset: undefined });
    expect(await editor.sync(root, name)).toBe(true);
    expect((await current()).team).toMatchObject({ name: "web", mode: "delegation" });
    expect(notices.map((notice) => notice.title)).toEqual(["Preset name taken"]);
    write({ ...team("", "auto"), preset: undefined });
    expect(await editor.sync(root, name)).toBe(true);
    expect((await current()).team).toMatchObject({ name: "web", mode: "auto" });
    await writePresets(orca, (await readPresets(orca)).filter((entry) => entry.id !== "p-1"));
    write({ ...team("back"), preset: undefined });
    expect(await editor.sync(root, name)).toBe(false);
    expect((await readPresets(orca)).map((entry) => entry.id)).toEqual(["p-2"]);
  });

  it("takes an edit nobody synced yet when Edit is pressed again, instead of overwriting it", async () => {
    const { root, editor, path, write, current } = await setup();
    editor.close();
    write({ ...team("web saved while away", "delegation"), preset: undefined });
    await editor.open(root, await current());
    expect((await current()).team.name).toBe("web saved while away");
    expect(JSON.parse(readFileSync(path, "utf8")).name).toBe("web saved while away");
  });

  it("refreshes a file nobody changed from the preset when Edit is pressed, and doesn't take it back over a rename", async () => {
    const { orca, root, editor, path, name, current } = await setup();
    await writePresets(orca, (await readPresets(orca)).map((entry) => (entry.id === "p-1" ? { ...entry, team: { ...entry.team, name: "web renamed" } } : entry)));
    // The old file, untouched since the plugin wrote it, doesn't undo the rename.
    expect(await editor.sync(root, name)).toBe(false);
    expect((await current()).team.name).toBe("web renamed");
    await editor.open(root, await current());
    expect(JSON.parse(readFileSync(path, "utf8")).name).toBe("web renamed");
  });

  it("keeps every change when preset writes land at once (an editor's save, a rename in the panel, a save from the CLI)", async () => {
    const { orca, root, editor, name, write } = await setup();
    // Storage that answers a read a moment later, as Orca's does: two writes that don't wait their turn both read the
    // old list, and the second one drops the first one's change.
    const get = orca.storage.get.bind(orca.storage);
    (orca.storage as { get: typeof get }).get = async (key) => {
      const value = await get(key);
      await new Promise((resolve) => setImmediate(resolve));
      return value;
    };
    const api = createApi({ adapter: { orca } as unknown as OrcaAdapter, store: null as unknown as Store, settings: async () => ({ language: "auto", directive: true, defaultTeam: "" }), locale: () => "en", problems: () => [], presetEdits: editor });
    write({ ...team("web", "delegation"), preset: undefined });
    await Promise.all([editor.sync(root, name), api.renamePreset({ id: "p-2", name: "docs renamed" }), api.savePreset({ preset: { team: team("cli", "auto") } })]);
    const presets = await readPresets(orca);
    expect(presets.find((entry) => entry.id === "p-1")!.team.mode).toBe("delegation");
    expect(presets.find((entry) => entry.id === "p-2")!.team.name).toBe("docs renamed");
    expect(presets.map((entry) => entry.team.name)).toContain("cli");
  });

  it("takes a save made while no worker ran when it restarts, and removes a deleted preset's file", async () => {
    const { orca, root, write, current } = await setup();
    write({ ...team("web saved while down"), preset: undefined });
    const restarted = new PresetEdits(orca);
    edits.push(restarted);
    await restarted.restore();
    expect((await current()).team.name).toBe("web saved while down");
    await restarted.forget("p-1");
    expect(existsSync(join(root, presetEditFile("p-1")))).toBe(false);
  });

  it("follows the folder through a real save", async () => {
    const { orca, write, current } = await setup();
    const watching = new PresetEdits(orca);
    edits.push(watching);
    await watching.restore();
    // Only this test goes through fs.watch, which reports a save on the platform's clock and may miss one made the
    // moment it starts: save again each try (past the 300 ms debounce) until the preset changes.
    await vi.waitFor(async () => {
      write({ ...team("web saved live"), preset: undefined });
      expect((await current()).team.name).toBe("web saved live");
    }, { timeout: 8000, interval: 400 });
  });
});
