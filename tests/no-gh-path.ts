// A PATH without gh or instabox, for tests of a missing CLI. "/usr/bin:/bin" is not one: GitHub's runners install gh in
// /usr/bin. The folder links only the tools the tests and the fake gh need (git for remotes; cat, tr and sleep for the
// fake gh's script), found on the real PATH.
import { existsSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export function noGhPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "no-gh-"));
  const searched = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const tool of ["git", "cat", "tr", "sleep"]) {
    const found = searched.map((folder) => join(folder, tool)).find((file) => existsSync(file));
    if (!found) throw new Error(`${tool} is not on PATH`);
    symlinkSync(found, join(dir, tool));
  }
  return dir;
}
