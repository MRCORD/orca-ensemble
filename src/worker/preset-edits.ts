// Editing a preset in the team editor. Orca's editors open files of a workspace, and presets live in the plugin's
// storage, so "Edit" writes the preset to `.agents/runs/presets/<id>.team.json` in the focused checkout (under the
// folder the plugin already keeps out of git for run report links) and opens it there; saving that file in the editor
// updates the preset. The plugin's storage stays the owner: the file is a view of one preset, matched by its id.
//
// What the plugin last wrote to or took from each file is remembered by content, with the folders holding such files,
// so a restarted worker keeps following them (and takes what was saved while it was down), a file nobody changed is
// never taken again (it would undo a rename made in the panel since), and a file the user changed is never overwritten
// before it is taken.
import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseTeam, serializeTeam, teamTitle, TEAM_SUFFIX, type Preset, type Team } from "../shared/team";
import type { OrcaWorker } from "./adapter";
import { ensureIgnored, updatePresets } from "./teams";

export const PRESET_EDIT_DIR = ".agents/runs/presets";
const STATE_KEY = "presetEdits";

/** The file a preset is edited in, relative to its checkout. */
export const presetEditFile = (id: string): string => `${PRESET_EDIT_DIR}/${id}${TEAM_SUFFIX}`;

/** A preset's team as its edit file holds it: without the note of a preset it was copied from. */
function editable(team: Team): Team {
  const { preset: _origin, ...plain } = team;
  return plain;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** The folders holding edit files, and by file path the digest of the content the plugin last wrote or took. */
interface EditState {
  roots: string[];
  seen: Record<string, string>;
}

export class PresetEdits {
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** `changed` tells the panels when a save updated a preset. */
  constructor(private readonly orca: OrcaWorker, private readonly changed: () => void = () => undefined) {}

  /**
   * Puts the preset in a file of `root` for the editor and follows that folder; returns the file, relative to `root`.
   * A file the user changed since the plugin last wrote it is taken into the preset first and left as it is.
   */
  async open(root: string, preset: Preset): Promise<string> {
    await mkdir(join(root, PRESET_EDIT_DIR), { recursive: true });
    await ensureIgnored(root);
    const file = presetEditFile(preset.id);
    const path = join(root, file);
    const existing = await readFile(path, "utf8").catch(() => null);
    if (existing !== null && digest(existing) !== (await this.state()).seen[path]) {
      // Changed by the user since the plugin last wrote it: taken first, and left as it is.
      await this.sync(root, `${preset.id}${TEAM_SUFFIX}`);
    } else {
      const text = serializeTeam(editable(preset.team));
      if (existing !== text) await writeFile(path, text);
      await this.save((current) => ({ ...current, seen: { ...current.seen, [path]: digest(text) } }));
    }
    this.follow(root);
    await this.save((current) => (current.roots.includes(root) ? current : { ...current, roots: [...current.roots, root] }));
    return file;
  }

  /**
   * Follows the folders remembered from earlier edits (a folder that is gone is dropped), and takes what was saved in
   * them while no worker was watching.
   */
  async restore(): Promise<void> {
    const kept = (await this.state()).roots.filter((root) => this.follow(root));
    await this.save((current) => ({ ...current, roots: kept }));
    for (const root of kept) {
      const names = await readdir(join(root, PRESET_EDIT_DIR)).catch(() => [] as string[]);
      for (const name of names.filter((entry) => entry.endsWith(TEAM_SUFFIX))) await this.sync(root, name).catch(() => false);
    }
  }

  /** Removes a deleted preset's edit files, so a later save can't bring it back. */
  async forget(id: string): Promise<void> {
    const { roots } = await this.state();
    for (const root of roots) await rm(join(root, presetEditFile(id)), { force: true }).catch(() => undefined);
    await this.save((current) => ({ ...current, seen: Object.fromEntries(Object.entries(current.seen).filter(([path]) => !roots.some((root) => path === join(root, presetEditFile(id))))) }));
  }

  close(): void {
    for (const watcher of this.watchers.values()) watcher.close();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.watchers.clear();
    this.timers.clear();
  }

  private async state(): Promise<EditState> {
    const value = (await this.orca.storage.get(STATE_KEY).catch(() => null)) as Partial<EditState> | null;
    const roots = Array.isArray(value?.roots) ? value.roots.filter((entry): entry is string => typeof entry === "string") : [];
    const seen = value?.seen && typeof value.seen === "object" ? Object.fromEntries(Object.entries(value.seen).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
    return { roots, seen };
  }

  /** Changes the remembered state from what storage holds now, one change at a time. */
  private saving: Promise<unknown> = Promise.resolve();
  private save(change: (current: EditState) => EditState): Promise<void> {
    const next = this.saving.catch(() => undefined).then(async () => this.orca.storage.set(STATE_KEY, change(await this.state())));
    this.saving = next;
    return next;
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

  /**
   * Takes a saved edit file into its preset, by its id: once per content, when the team is valid and the preset still
   * exists. An emptied name keeps the preset's; a name another preset has keeps the preset's too, and the user is told,
   * so a name still finds one preset. Returns whether the preset changed.
   */
  async sync(root: string, name: string): Promise<boolean> {
    const id = name.slice(0, -TEAM_SUFFIX.length);
    const path = join(root, PRESET_EDIT_DIR, name);
    const text = await readFile(path, "utf8").catch(() => null);
    if (text === null) return false;
    const hash = digest(text);
    if ((await this.state()).seen[path] === hash) return false;
    const parsed = parseTeam(text);
    // Invalid: left to the user to fix in the editor (it shows the problems); taken once it is valid.
    if (!parsed.ok) return false;
    const outcome = await updatePresets(this.orca, (list) => {
      const current = list.find((preset) => preset.id === id);
      if (!current) return { presets: null, result: { written: false, taken: false } };
      const wanted = parsed.team.name.trim();
      const taken = !!wanted && list.some((preset) => preset.id !== id && teamTitle(preset.team).toLowerCase() === wanted.toLowerCase());
      const team: Team = { ...editable(parsed.team), name: wanted && !taken ? wanted : teamTitle(current.team) };
      const same = serializeTeam(team) === serializeTeam(editable(current.team));
      return { presets: same ? null : list.map((preset) => (preset.id === id ? { ...preset, team, updatedAt: new Date().toISOString() } : preset)), result: { written: !same, taken } };
    });
    await this.save((current) => ({ ...current, seen: { ...current.seen, [path]: hash } }));
    if (outcome.taken) {
      await this.orca.host.call("notifications.show", { title: "Preset name taken", body: `Another preset is already named "${parsed.team.name.trim()}", so the preset kept its name. The rest of the edit was saved.` }).catch(() => undefined);
    }
    if (outcome.written) this.changed();
    return outcome.written;
  }
}
