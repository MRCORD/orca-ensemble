// Orca installs each version of a plugin in a folder of its own, beside the plugin's other versions. Before 0.5.15 the
// plugin kept its state and served its socket under that version folder, so an update started with no sessions and left
// a running team's agents calling a socket no one served. Both now belong to the install folder (see paths.ts); this
// carries what a version before that left behind over to it.
import { cpSync, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dataDir, installFolder, socketPath, VERSION_FOLDER, versionDataDir, versionSocketPath } from "../shared/paths";

/** The version folders Orca keeps in the plugin's install folder; none for a folder that isn't one (a dev folder). */
function versionFolders(pluginRoot: string): string[] {
  const install = installFolder(pluginRoot);
  if (install === pluginRoot) return [];
  try {
    return readdirSync(install).filter((name) => VERSION_FOLDER.test(name)).map((name) => join(install, name));
  } catch {
    return [];
  }
}

/**
 * Copies the newest state a version kept under its own folder into the install folder's, when that has none yet. A
 * copy, so going back to that version still finds its own. Returns the folder copied, or null.
 */
export function adoptVersionData(pluginRoot: string, home: string = homedir(), os: NodeJS.Platform = process.platform): string | null {
  const target = dataDir(pluginRoot, os, home);
  if (existsSync(join(target, "index.json"))) return null;
  const modified = (dir: string) => statSync(join(dir, "index.json")).mtimeMs;
  const newest = versionFolders(pluginRoot)
    .map((folder) => versionDataDir(folder, os, home))
    .filter((dir) => dir !== target && existsSync(join(dir, "index.json")))
    .sort((a, b) => modified(b) - modified(a))[0];
  if (!newest) return null;
  cpSync(newest, target, { recursive: true });
  return newest;
}

/** The sockets the other versions served: agents they started call these until they end. */
export function versionSockets(pluginRoot: string, os: NodeJS.Platform = process.platform, home: string = homedir(), uid: number | undefined = process.getuid?.()): string[] {
  const own = socketPath(pluginRoot, os, home, uid);
  return versionFolders(pluginRoot)
    .filter((folder) => folder !== pluginRoot)
    .map((folder) => versionSocketPath(folder, os, home, uid))
    .filter((path) => path !== own);
}
