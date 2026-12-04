// Editing a preset in the team editor. Orca's editors open files of a workspace, and presets live in the plugin's
// storage, so "Edit" writes the preset to `.agents/presets/<id>.team.json` in the focused checkout (kept out of git,
// like run report links) and opens it there; saving that file in the editor updates the preset. The folders holding
// such files are remembered, so a restarted worker keeps following them.
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseTeam, serializeTeam, teamTitle, TEAM_SUFFIX, type Preset, type Team } from "../shared/team";
import type { OrcaWorker } from "./adapter";
import { ignoreLocally, readPresets, writePresets } from "./teams";

export const PRESET_EDIT_DIR = ".agents/presets";
const ROOTS_KEY = "presetEditRoots";

/** The file a preset is edited in, relative to its checkout. */
export const presetEditFile = (id: string): string => `${PRESET_EDIT_DIR}/${id}${TEAM_SUFFIX}`;

/** A preset's team as its edit file holds it: without the note of a preset it was copied from. */
function editable(team: Team): Team {
  const { preset: _origin, ...plain } = team;
  return plain;
}

export class PresetEdits {
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** `changed` tells the panels when a save updated a preset. */
  constructor(private readonly orca: OrcaWorker, private readonly changed: () => void = () => undefined) {}

  /** Writes the preset into `root` for the editor and follows that folder; returns the file, relative to `root`. */
  async open(root: string, preset: Preset): Promise<string> {
    await mkdir(join(root, PRESET_EDIT_DIR), { recursive: true });
    await ignoreLocally(root, "presets/");
    const file = presetEditFile(preset.id);
    const text = serializeTeam(editable(preset.team));
    // Left alone when it already holds the preset, so an editor that has it open sees no outside change.
    if ((await readFile(join(root, file), "utf8").catch(() => null)) !== text) await writeFile(join(root, file), text);
    this.follow(root);
    const roots = await this.roots();
    if (!roots.includes(root)) await this.orca.storage.set(ROOTS_KEY, [...roots, root]);
    return file;
  }

  /** Follows the folders remembered from earlier edits; a folder that is gone is dropped. */
  async restore(): Promise<void> {
    const kept: string[] = [];
    for (const root of await this.roots()) if (this.follow(root)) kept.push(root);
    await this.orca.storage.set(ROOTS_KEY, kept).catch(() => undefined);
  }

  /** Removes a deleted preset's edit files, so a later save can't bring it back. */
  async forget(id: string): Promise<void> {
    for (const root of await this.roots()) await rm(join(root, presetEditFile(id)), { force: true }).catch(() => undefined);
  }

  close(): void {
    for (const watcher of this.watchers.values()) watcher.close();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.watchers.clear();
    this.timers.clear();
  }

  private async roots(): Promise<string[]> {
    const value = await this.orca.storage.get(ROOTS_KEY).catch(() => null);
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  }

  /** Watches the folder (not the file: editors save by replacing it); false when it isn't there. */
  private follow(root: string): boolean {
    if (this.watchers.has(root)) return true;
    try {
      const watcher = watch(join(root, PRESET_EDIT_DIR), (_event, name) => {
        if (typeof name === "string" && name.endsWith(TEAM_SUFFIX)) this.schedule(root, name);
      });
      watcher.on("error", () => {
        watcher.close();
        this.watchers.delete(root);
      });
      this.watchers.set(root, watcher);
      return true;
    } catch {
      return false;
    }
  }

  private schedule(root: string, name: string): void {
    const key = join(root, name);
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      void this.sync(root, name).catch(() => undefined);
    }, 300));
  }

  /** Takes a saved edit file into its preset when the team is valid, the preset still exists, and its name is free. */
  async sync(root: string, name: string): Promise<boolean> {
    const id = name.slice(0, -TEAM_SUFFIX.length);
    const text = await readFile(join(root, PRESET_EDIT_DIR, name), "utf8").catch(() => null);
    if (text === null) return false;
    const parsed = parseTeam(text);
    if (!parsed.ok) return false;
    const list = await readPresets(this.orca);
    const current = list.find((preset) => preset.id === id);
    if (!current) return false;
    // An emptied name keeps the preset's; a name another preset has is refused, so a name still finds one preset.
    const title = parsed.team.name.trim() || teamTitle(current.team);
    if (list.some((preset) => preset.id !== id && teamTitle(preset.team).toLowerCase() === title.toLowerCase())) return false;
    const team: Team = { ...editable(parsed.team), name: title };
    if (serializeTeam(team) === serializeTeam(editable(current.team))) return false;
    await writePresets(this.orca, list.map((preset) => (preset.id === id ? { ...preset, team, updatedAt: new Date().toISOString() } : preset)));
    this.changed();
    return true;
  }
}
