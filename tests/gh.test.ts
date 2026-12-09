import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failureOf, findCli, findPr, ghStatus, GhError, instaboxJobs, lookup, parseGithubRemote, prChecks, prFiles, prView, queueStatus, repoOfRemote, requiresChecks, rerunFailed, resetCliCache, runIdOf } from "../src/worker/gh";

const FAKE_BIN = join(__dirname, "fake-gh");
const savedPath = process.env.PATH;
const savedExtra = lookup.extraDirs;
let dir: string;

/** What the fake gh prints for a command key (see tests/fake-gh/gh). */
function say(key: string, out: string | object, code = 0, err = "") {
  if (out !== "") writeFileSync(join(dir, `${key}.out`), typeof out === "string" ? out : JSON.stringify(out));
  if (err) writeFileSync(join(dir, `${key}.err`), err);
  if (code) writeFileSync(join(dir, `${key}.code`), String(code));
}
const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n");

const row = (name: string, bucket: string, extra: object = {}) => ({ name, workflow: "CI", bucket, state: bucket.toUpperCase(), link: `https://github.com/o/r/actions/runs/77/job/${name.length}`, startedAt: "2026-12-08T10:00:00Z", completedAt: "2026-12-08T10:05:00Z", ...extra });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  process.env.FAKE_GH_DIR = dir;
  process.env.PATH = `${FAKE_BIN}:${savedPath}`;
  lookup.extraDirs = [];
  resetCliCache();
});

afterEach(() => {
  process.env.PATH = savedPath;
  lookup.extraDirs = savedExtra;
  resetCliCache();
});

describe("findPr", () => {
  const SINCE = "2026-12-08T09:00:00Z";
  const pr = (extra: object) => ({ number: 12, url: "https://github.com/o/r/pull/12", headRefOid: "abc123", state: "OPEN", isDraft: false, headRepositoryOwner: { login: "o" }, headRepository: { name: "r" }, createdAt: "2026-12-08T10:00:00Z", ...extra });

  it("is null when the branch has no PR", async () => {
    say("pr_list", []);
    expect(await findPr("o/r", "feat/x", SINCE)).toBeNull();
    expect(calls()[0]).toBe("pr list -R o/r --head feat/x --state all --json number,url,headRefOid,state,isDraft,headRepositoryOwner,headRepository,createdAt --limit 30");
  });

  it("reads an open draft PR", async () => {
    say("pr_list", [pr({ isDraft: true })]);
    expect(await findPr("o/r", "feat/x", SINCE)).toEqual({ number: 12, url: "https://github.com/o/r/pull/12", headSha: "abc123", state: "open", draft: true });
  });

  it("reads a merged PR", async () => {
    say("pr_list", [pr({ number: 9, headRefOid: "def456", state: "MERGED" })]);
    expect(await findPr("o/r", "feat/x", SINCE)).toMatchObject({ number: 9, state: "merged", draft: false });
  });

  it("ignores a fork's PR of the same branch name, and one from before the member started", async () => {
    say("pr_list", [pr({ number: 20, headRepositoryOwner: { login: "someone" } }), pr({ number: 21, createdAt: "2026-12-01T10:00:00Z" })]);
    expect(await findPr("o/r", "main", SINCE)).toBeNull();
  });

  it("prefers an open PR to a newer closed one, else takes the newest", async () => {
    say("pr_list", [pr({ number: 30, state: "CLOSED", createdAt: "2026-12-08T12:00:00Z" }), pr({ number: 29, createdAt: "2026-12-08T11:00:00Z" })]);
    expect(await findPr("o/r", "feat/x", SINCE)).toMatchObject({ number: 29, state: "open" });
    say("pr_list", [pr({ number: 30, state: "CLOSED", createdAt: "2026-12-08T12:00:00Z" }), pr({ number: 29, state: "MERGED", createdAt: "2026-12-08T11:00:00Z" })]);
    expect(await findPr("o/r", "feat/x", SINCE)).toMatchObject({ number: 30, state: "closed" });
  });

  it("throws gh's message when the call fails", async () => {
    say("pr_list", "", 1, "GraphQL: Could not resolve to a Repository\n");
    await expect(findPr("o/nope", "b", SINCE)).rejects.toMatchObject({ reason: "gh-failed", message: expect.stringContaining("Could not resolve") });
  });
});

describe("prView", () => {
  it("reads a PR by its number", async () => {
    say("pr_view", { number: 12, url: "https://github.com/o/r/pull/12", headRefOid: "abc123", state: "OPEN", isDraft: false });
    expect(await prView("o/r", 12)).toEqual({ number: 12, url: "https://github.com/o/r/pull/12", headSha: "abc123", state: "open", draft: false });
    expect(calls()[0]).toBe("pr view 12 -R o/r --json number,url,headRefOid,state,isDraft");
  });

  it("throws when gh answers something else", async () => {
    say("pr_view", "", 1, "GraphQL: Could not resolve to a PullRequest\n");
    await expect(prView("o/r", 12)).rejects.toBeInstanceOf(GhError);
  });
});

/** What the base branch requires, as the rulesets and the branch protection say it. */
const REQUIRED_RULES = "api_repos_o_r_rules_branches_main";
const PROTECTION = "api_repos_o_r_branches_main_protection_required_status_checks";
const requireChecks = () => say(REQUIRED_RULES, [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Validate & Test" }] } }]);
const requireNothing = () => {
  say(REQUIRED_RULES, []);
  say(PROTECTION, "", 1, "gh: Branch not protected (HTTP 404)\n");
};

describe("requiresChecks", () => {
  it("is true when a ruleset requires status checks", async () => {
    requireChecks();
    say(PROTECTION, "", 1, "gh: Not Found (HTTP 404)\n");
    expect(await requiresChecks("o/r", "main")).toBe(true);
  });

  it("is true when the classic branch protection lists contexts", async () => {
    say(REQUIRED_RULES, []);
    say(PROTECTION, { strict: true, contexts: ["Validate & Test"], checks: [{ context: "Validate & Test", app_id: 15368 }] });
    expect(await requiresChecks("o/r", "main")).toBe(true);
  });

  it("is false when neither requires any (404 on the protection)", async () => {
    requireNothing();
    expect(await requiresChecks("o/r", "main")).toBe(false);
  });

  it("goes with the ruleset when the protection can't be read by a non-admin", async () => {
    requireChecks();
    say(PROTECTION, "", 1, "gh: Resource not accessible by integration (HTTP 403)\n");
    expect(await requiresChecks("o/r", "main")).toBe(true);
  });

  it("throws when neither source can be read", async () => {
    say(REQUIRED_RULES, "", 1, "gh: Server Error (HTTP 500)\n");
    say(PROTECTION, "", 1, "gh: Server Error (HTTP 500)\n");
    await expect(requiresChecks("o/r", "main")).rejects.toBeInstanceOf(GhError);
  });

  it("asks once per repo and branch for ten minutes", async () => {
    requireChecks();
    await requiresChecks("o/r", "main");
    await requiresChecks("o/r", "main");
    expect(calls().filter((line) => line.startsWith("api "))).toHaveLength(2);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await requiresChecks("o/r", "main");
    vi.useRealTimers();
    expect(calls().filter((line) => line.startsWith("api "))).toHaveLength(4);
  });
});

describe("prChecks", () => {
  it("parses the JSON gh prints while checks are pending (exit 8)", async () => {
    requireChecks();
    say("pr_checks.required", [row("Validate & Test", "pending", { state: "IN_PROGRESS", completedAt: "0001-01-01T00:00:00Z" }), row("Build", "pass")], 8);
    const rows = await prChecks("o/r", 5, "main");
    expect(rows.map((r) => [r.name, r.bucket])).toEqual([["Validate & Test", "pending"], ["Build", "pass"]]);
    expect(rows[0].completedAt).toBeNull();
    expect(rows[0].startedAt).toBe("2026-12-08T10:00:00Z");
    expect(calls().at(-1)).toBe("pr checks 5 -R o/r --required --json name,workflow,bucket,state,link,startedAt,completedAt");
  });

  it("parses the JSON gh prints when a check failed (exit 1)", async () => {
    requireChecks();
    say("pr_checks.required", [row("Tests", "fail")], 1);
    expect(await prChecks("o/r", 5, "main")).toMatchObject([{ name: "Tests", bucket: "fail", state: "FAIL" }]);
  });

  it("reads every check when the base branch requires none", async () => {
    requireNothing();
    say("pr_checks", [row("lint", "pass")]);
    expect(await prChecks("o/r", 5, "main")).toMatchObject([{ name: "lint", bucket: "pass" }]);
    expect(calls().at(-1)).not.toContain("--required");
  });

  it("stays empty, never falling back to every check, while a required check has not reported", async () => {
    requireChecks();
    say("pr_checks.required", "", 1, "no required checks reported on the 'feat/x' branch\n");
    say("pr_checks", [row("lint", "pass")]);
    expect(await prChecks("o/r", 5, "main")).toEqual([]);
    expect(calls().filter((line) => line.startsWith("pr checks"))).toHaveLength(1);
  });

  it("is empty before any check exists", async () => {
    requireNothing();
    say("pr_checks", "", 1, "no checks reported on the 'feat/x' branch\n");
    expect(await prChecks("o/r", 5, "main")).toEqual([]);
  });

  it("throws on a failure that printed no JSON", async () => {
    requireChecks();
    say("pr_checks.required", "", 1, "GraphQL: Could not resolve to a PullRequest with the number of 5.\n");
    await expect(prChecks("o/r", 5, "main")).rejects.toBeInstanceOf(GhError);
  });
});

describe("runIdOf", () => {
  it("reads the run in an Actions job link", () => {
    expect(runIdOf("https://github.com/o/r/actions/runs/48181954997/job/147887607321")).toBe(48181954997);
    expect(runIdOf("https://github.com/o/r/actions/runs/48181954997")).toBe(48181954997);
  });

  it("is null for a check that is not an Actions job", () => {
    expect(runIdOf("https://github.com/o/r/runs/147513889829")).toBeNull();
    expect(runIdOf("")).toBeNull();
  });
});

describe("failureOf", () => {
  const jobs = {
    jobs: [
      { databaseId: 1, name: "Build", conclusion: "success", url: "https://github.com/o/r/actions/runs/77/job/1", steps: [{ name: "Compile", conclusion: "success" }] },
      { databaseId: 2, name: "Deploy", conclusion: "cancelled", url: "https://github.com/o/r/actions/runs/77/job/2", steps: [] },
      { databaseId: 4, name: "Validate & Test", conclusion: "failure", url: "https://github.com/o/r/actions/runs/77/job/4", steps: [{ name: "Fail unless every job succeeded", conclusion: "failure" }] },
      { databaseId: 3, name: "Tests (api)", conclusion: "failure", url: "https://github.com/o/r/actions/runs/77/job/3", steps: [{ name: "Set up job", conclusion: "success" }, { name: "Run the tests", conclusion: "failure" }, { name: "Post checkout", conclusion: "skipped" }] },
    ],
  };

  it("picks the failed job that is not the gate, even when the gate is listed first, and reads that job's log", async () => {
    say("run_view", jobs);
    say("run_view.log.job", "Tests (api)\tRun the tests\t2026-12-08T10:00:00Z FAIL expected 1 to be 2\n");
    say("run_view.log", "Tests (api)\tRun the tests\tts FAIL\nValidate & Test\tFail\tts ##[error]Process completed with exit code 1.\n");
    expect(await failureOf("o/r", 77)).toEqual({
      job: "Tests (api)",
      conclusion: "failure",
      failedSteps: ["Run the tests"],
      link: "https://github.com/o/r/actions/runs/77/job/3",
      logTail: "Tests (api)\tRun the tests\t2026-12-08T10:00:00Z FAIL expected 1 to be 2",
    });
    expect(calls()[1]).toBe("run view 77 -R o/r --log-failed --job 3");
  });

  it("falls back to the run's log, this job's lines, when the job's own log is empty", async () => {
    say("run_view", jobs);
    say("run_view.log", "Tests (api)\tRun the tests\tts FAIL\nValidate & Test\tFail\tts ##[error]gate\n");
    expect((await failureOf("o/r", 77))!.logTail).toBe("Tests (api)\tRun the tests\tts FAIL");
  });

  it("names the gate only when nothing else failed", async () => {
    say("run_view", { jobs: [jobs.jobs[2]] });
    expect(await failureOf("o/r", 77)).toMatchObject({ job: "Validate & Test", failedSteps: ["Fail unless every job succeeded"] });
  });

  it("keeps at most the last 64 KB of the log, from a line start", async () => {
    say("run_view", jobs);
    const lines = Array.from({ length: 4000 }, (_, i) => `Tests (api)\tRun the tests\tts line ${i} ${"x".repeat(40)}`);
    say("run_view.log.job", lines.join("\n"));
    const f = await failureOf("o/r", 77);
    expect(f!.logTail.length).toBeLessThanOrEqual(64 * 1024);
    expect(f!.logTail.endsWith("line 3999 " + "x".repeat(40))).toBe(true);
    expect(f!.logTail.startsWith("Tests (api)\t")).toBe(true);
  });

  it("still answers when the logs expired", async () => {
    say("run_view", { jobs: [jobs.jobs[3]] });
    say("run_view.log.job", "", 1, "failed to get run log: log not found\n");
    say("run_view.log", "", 1, "failed to get run log: log not found\n");
    expect(await failureOf("o/r", 77)).toMatchObject({ job: "Tests (api)", logTail: "" });
  });

  it("prefers a cancelled job that is not the gate to the gate (a step cut off by its timeout says why)", async () => {
    say("run_view", { jobs: [jobs.jobs[2], { databaseId: 5, name: "Tests (web)", conclusion: "cancelled", url: "https://github.com/o/r/actions/runs/77/job/5", steps: [{ name: "Run the tests", conclusion: "cancelled" }] }] });
    expect(await failureOf("o/r", 77)).toMatchObject({ job: "Tests (web)", conclusion: "cancelled", failedSteps: ["Run the tests"] });
  });

  it("is null when no job failed", async () => {
    say("run_view", { jobs: [jobs.jobs[0]] });
    expect(await failureOf("o/r", 77)).toBeNull();
  });
});

describe("rerunFailed and prFiles", () => {
  it("reruns only the failed jobs", async () => {
    say("run_rerun", "", 0, "✓ Requested rerun (failed jobs) of run 77\n");
    expect(await rerunFailed("o/r", 77)).toEqual({ ok: true, message: "✓ Requested rerun (failed jobs) of run 77" });
    expect(calls()[0]).toBe("run rerun 77 -R o/r --failed");
  });

  it("reports a refused rerun instead of throwing", async () => {
    say("run_rerun", "", 1, "run 77 cannot be rerun; its workflow file may be broken\n");
    expect(await rerunFailed("o/r", 77)).toEqual({ ok: false, message: "run 77 cannot be rerun; its workflow file may be broken" });
  });

  it("keeps gh's own message when a rerun is refused for a sign-in problem", async () => {
    say("run_rerun", "", 4, "gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable.\n");
    expect(await rerunFailed("o/r", 77)).toEqual({ ok: false, message: "gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable." });
  });
});

describe("prFiles", () => {
  const FILES = "api_repos_o_r_pulls_5_files";

  it("pages the REST list, with the previous path of a rename, and the PR's own totals", async () => {
    say(FILES, JSON.stringify([{ filename: "src/a.ts", additions: 3, deletions: 1 }, { filename: "docs/ci.yml", previous_filename: ".github/workflows/ci.yml", additions: 0, deletions: 0 }]) + JSON.stringify([{ filename: "b.md", additions: 0, deletions: 2 }]));
    say("pr_view.totals", { additions: 3, deletions: 3, changedFiles: 3 });
    expect(await prFiles("o/r", 5)).toEqual({
      files: [{ path: "src/a.ts", additions: 3, deletions: 1 }, { path: "docs/ci.yml", previousPath: ".github/workflows/ci.yml", additions: 0, deletions: 0 }, { path: "b.md", additions: 0, deletions: 2 }],
      reported: { changedFiles: 3, additions: 3, deletions: 3 },
    });
    expect(calls()[0]).toBe("api --paginate repos/o/r/pulls/5/files?per_page=100");
    expect(calls()[1]).toBe("pr view 5 -R o/r --json additions,deletions,changedFiles");
  });

  it("reads one array as well as several", async () => {
    say(FILES, [{ filename: "a.ts", additions: 1, deletions: 0 }]);
    say("pr_view.totals", { additions: 1, deletions: 0, changedFiles: 1 });
    expect((await prFiles("o/r", 5)).files).toHaveLength(1);
  });

  it("throws when the list can't be read", async () => {
    say(FILES, "", 1, "gh: Not Found (HTTP 404)\n");
    await expect(prFiles("o/r", 5)).rejects.toBeInstanceOf(GhError);
  });
});

describe("gh missing or signed out", () => {
  it("names a missing gh", async () => {
    process.env.PATH = "/usr/bin:/bin";
    resetCliCache();
    expect(await ghStatus()).toMatchObject({ ok: false, reason: "gh-missing" });
    await expect(findPr("o/r", "b", "2026-01-01T00:00:00Z")).rejects.toMatchObject({ reason: "gh-missing" });
    expect(await rerunFailed("o/r", 1)).toMatchObject({ ok: false });
  });

  it("does not remember a missing CLI: one installed later is found by the next call", async () => {
    process.env.PATH = "/usr/bin:/bin";
    expect(await findCli("gh")).toBeNull();
    process.env.PATH = `${FAKE_BIN}:/usr/bin:/bin`;
    expect(await findCli("gh")).toBe(join(FAKE_BIN, "gh"));
    expect(await findCli("instabox")).toBe(join(FAKE_BIN, "instabox"));
  });

  it("names a gh that is not signed in", async () => {
    say("auth_status", "", 1, "You are not logged into any GitHub hosts. To log in, run: gh auth login\n");
    expect(await ghStatus()).toMatchObject({ ok: false, reason: "gh-auth", message: expect.stringContaining("not logged") });
    say("pr_list", "", 4, "gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable.\n");
    await expect(findPr("o/r", "b", "2026-01-01T00:00:00Z")).rejects.toMatchObject({ reason: "gh-auth" });
  });

  it("asks for the active account and takes the message from the error lines, not the hostname header", async () => {
    say("auth_status", "", 1, "github.com\n  X Failed to log in to github.com account octo (keyring)\n  - Active account: true\n  - The token in keyring is invalid.\n  - To re-authenticate, run: gh auth login -h github.com\n");
    const status = await ghStatus();
    expect(status).toMatchObject({ ok: false, reason: "gh-auth" });
    expect(status).toMatchObject({ message: expect.stringContaining("Failed to log in to github.com account octo") });
    expect((status as { message: string }).message.startsWith("github.com ")).toBe(false);
    expect(calls()[0]).toBe("auth status --active -h github.com");
  });

  it("calls a network error a failure, not an auth problem", async () => {
    say("auth_status", "", 1, "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n");
    expect(await ghStatus()).toMatchObject({ ok: false, reason: "gh-failed", message: expect.stringContaining("error connecting") });
  });

  it("is ok when signed in", async () => {
    say("auth_status", "", 0);
    expect(await ghStatus()).toEqual({ ok: true, path: join(FAKE_BIN, "gh") });
  });

  it("finds gh in an install folder that is not on PATH", async () => {
    process.env.PATH = "/usr/bin:/bin";
    lookup.extraDirs = [FAKE_BIN];
    resetCliCache();
    say("auth_status", "", 0);
    expect(await ghStatus()).toMatchObject({ ok: true });
  });
});

describe("repoOfRemote", () => {
  it("parses https, ssh and scp-like URLs, with or without .git", () => {
    for (const url of ["https://github.com/MRCORD/orca-ensemble.git", "https://github.com/MRCORD/orca-ensemble", "https://user@github.com/MRCORD/orca-ensemble.git", "git@github.com:MRCORD/orca-ensemble.git", "git@github.com:MRCORD/orca-ensemble", "ssh://git@github.com/MRCORD/orca-ensemble.git", "ssh://git@ssh.github.com:443/MRCORD/orca-ensemble.git"]) {
      expect(parseGithubRemote(url), url).toBe("MRCORD/orca-ensemble");
    }
    expect(parseGithubRemote("https://gitlab.com/a/b.git")).toBeNull();
    expect(parseGithubRemote("/local/path/repo.git")).toBeNull();
  });

  it("reads the named remote of a repository", async () => {
    const repo = mkdtempSync(join(tmpdir(), "gh-remote-"));
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
    git("init", "-q");
    git("remote", "add", "origin", "https://github.com/DueGin/orca-ensemble.git");
    git("remote", "add", "fork", "git@github.com:MRCORD/orca-ensemble.git");
    expect(await repoOfRemote(repo, "fork")).toBe("MRCORD/orca-ensemble");
    expect(await repoOfRemote(repo, "origin")).toBe("DueGin/orca-ensemble");
    await expect(repoOfRemote(repo, "nope")).rejects.toMatchObject({ reason: "no-repo", message: expect.stringContaining("nope") });
    git("remote", "add", "lab", "https://gitlab.com/a/b.git");
    await expect(repoOfRemote(repo, "lab")).rejects.toMatchObject({ reason: "no-repo", message: expect.stringContaining("gitlab.com") });
  });
});

describe("queueStatus", () => {
  // Fixtures of the shape instabox's OpenAPI schema gives (GitHubJob); a waiting or refused job was never seen live.
  const job = (extra: object) => ({ repo: "O/R", workflow: "CI", job: "Tests", state: "started", commit: "ABC123", ...extra });
  const instabox = (jobs: object[]) => writeFileSync(join(dir, "instabox.out"), JSON.stringify({ jobs }));

  it("gives the first waiting job of that repo and commit with its reason, ignoring case", async () => {
    instabox([job({ repo: "o/other", state: "waiting", reason: "other repo" }), job({ state: "waiting", reason: "starts per hour limit reached" })]);
    expect(await queueStatus("o/r", "abc123")).toEqual({ state: "waiting", job: "Tests", reason: "starts per hour limit reached" });
  });

  it("gives a refused or failed job, with an empty reason when instabox sent none", async () => {
    instabox([job({ state: "refused", job: "Build" })]);
    expect(await queueStatus("o/r", "abc123")).toEqual({ state: "refused", job: "Build", reason: "" });
    instabox([job({ state: "failed", reason: "machine did not start" })]);
    expect(await queueStatus("o/r", "abc123")).toEqual({ state: "failed", job: "Tests", reason: "machine did not start" });
  });

  it("is null for jobs that run or finished, or for another commit", async () => {
    instabox([job({ state: "completed", conclusion: "success", reason: "stale" }), job({ state: "started" }), job({ state: "starting" })]);
    expect(await queueStatus("o/r", "abc123")).toBeNull();
    instabox([job({ state: "waiting", reason: "waits" })]);
    expect(await queueStatus("o/r", "def456")).toBeNull();
  });

  it("keeps only the newest record of each job: a job that was refused and then ran is not refused", async () => {
    instabox([job({ state: "started" }), job({ state: "refused", reason: "old" })]);
    expect(await queueStatus("o/r", "abc123")).toBeNull();
    instabox([job({ state: "refused", reason: "new" }), job({ state: "completed" })]);
    expect(await queueStatus("o/r", "abc123")).toMatchObject({ state: "refused", reason: "new" });
  });

  it("prefers a refused or failed job to a waiting one, and the job named like a pending check to both", async () => {
    instabox([job({ job: "Lint", state: "waiting", reason: "busy" }), job({ job: "Tests", state: "refused", reason: "limit" })]);
    expect(await queueStatus("o/r", "abc123")).toMatchObject({ job: "Tests", state: "refused" });
    expect(await queueStatus("o/r", "abc123", undefined, ["lint"])).toMatchObject({ job: "Lint", state: "waiting" });
  });

  it("reads the listing once when given it", async () => {
    instabox([job({ state: "waiting", reason: "w" })]);
    const jobs = await instaboxJobs();
    expect(await queueStatus("o/r", "abc123", jobs)).toMatchObject({ state: "waiting" });
    expect(await queueStatus("o/r", "abc123", jobs)).toMatchObject({ state: "waiting" });
    expect(calls().filter((line) => line.startsWith("instabox"))).toHaveLength(1);
  });

  it("is null without instabox, and throws instabox's message when it fails", async () => {
    writeFileSync(join(dir, "instabox.code"), "1");
    await expect(instaboxJobs()).rejects.toMatchObject({ reason: "gh-failed", message: expect.stringContaining("instabox ci --json") });
    process.env.PATH = "/usr/bin:/bin";
    resetCliCache();
    expect(await instaboxJobs()).toBeNull();
    expect(await queueStatus("o/r", "abc123")).toBeNull();
  });
});
