// The only module that talks to GitHub (`gh`) and instabox (`instabox`): the CI follower reads a member's pull request,
// its required checks and its failed runs through these functions and never runs either CLI itself. Every call is an
// `execFile` (no shell) with a timeout and a buffer limit, and returns typed data.
//
// The worker runs inside Orca, a GUI app on macOS whose PATH usually lacks Homebrew, so the CLIs are looked up in the
// usual install folders too. A missing or signed-out `gh` is a typed state: `ghStatus()` says it up front, and every
// other function throws a `GhError` whose `reason` names it, so the sweep can explain it instead of guessing.
//
// What the real gh (2.101) does, observed against cli/cli, MRCORD/fudis-api-cloud and `gh pr checks --help`:
// - `gh pr checks --json` prints keys sorted alphabetically; `bucket` is pass | fail | pending | skipping | cancel. The
//   exit code is 0 when every check passed, 1 when one failed, 8 while some are pending, and JSON is on stdout in all
//   three, so stdout is parsed whenever it is a JSON array and the exit code is ignored.
// - A PR with no checks yet prints nothing on stdout, "no checks reported on the '<branch>' branch" on stderr, exit 1.
//   With `--required` and a repo that requires nothing (no branch protection) the stderr says "no required checks
//   reported on the '<branch>' branch" (the string is in the gh binary), and the fallback is the same call without it.
// - Checks that are not Actions jobs (CodeQL, third-party apps) link to `…/runs/<id>`, not `…/actions/runs/<id>/job/<id>`:
//   `runIdOf` returns null for them.
// - `gh run view <run> --json jobs`: jobs[].name, conclusion (lowercase: success, failure, cancelled, skipped…), url,
//   steps[].name and conclusion. `--log-failed` prints `<job>\t<step>\t<timestamp> <line>` for every failed job of the
//   run, and fails with "log not found" when the logs expired.
// - Not signed in: exit 4 and "To use GitHub CLI in automation, set the GH_TOKEN environment variable" (or a 401).
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { CheckBucket, CheckRow } from "../shared/ci";

/** The folders the CLIs are looked up in after PATH: Homebrew on Apple silicon and Intel, then the user's own. Tests narrow it. */
export const lookup = { extraDirs: ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")] };

async function isExecutable(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const found = new Map<string, Promise<string | null>>();

/** Where `name` is: PATH first, then the usual install folders. Cached, so a CLI installed later needs `resetCliCache()`. */
export function findCli(name: "gh" | "instabox"): Promise<string | null> {
  let hit = found.get(name);
  if (!hit) {
    hit = (async () => {
      const dirs = [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), ...lookup.extraDirs];
      for (const dir of dirs) {
        const file = join(dir, name);
        if (await isExecutable(file)) return file;
      }
      return null;
    })();
    found.set(name, hit);
  }
  return hit;
}

/** Forgets where the CLIs were found; for tests, and for a sweep that wants to notice a fresh install. */
export function resetCliCache(): void {
  found.clear();
}

interface Ran {
  /** The exit code; null when the process could not start or was killed (timeout, output over the buffer). */
  code: number | null;
  stdout: string;
  stderr: string;
}

const GH_TIMEOUT_MS = 30_000;
const GH_LOG_TIMEOUT_MS = 60_000;
const BUFFER = 8 * 1024 * 1024;
const LOG_BUFFER = 64 * 1024 * 1024;

/** gh with its own PATH widened to the install folders (its git credential helper may live there), no prompts, no colour. */
function ghEnv(): NodeJS.ProcessEnv {
  const path = [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), ...lookup.extraDirs].join(delimiter);
  return { ...process.env, PATH: path, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", CLICOLOR: "0" };
}

/** Runs a file and never rejects: a failure is a code (or null) with whatever was printed before it. */
function run(file: string, args: string[], timeout: number, maxBuffer: number, cwd?: string): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer, env: ghEnv(), cwd, windowsHide: true }, (error, stdout, stderr) => {
      // A non-zero exit sets `code` to the number; a missing file or a kill sets it to a string or leaves it unset.
      const failure: { code?: unknown } | null = error;
      const code = failure ? (typeof failure.code === "number" ? failure.code : null) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? error?.message ?? "") });
    });
  });
}

export type GhReason = "gh-missing" | "gh-auth" | "gh-failed";

/** Why a gh call could not give its data. `gh-failed` is everything else (network, a missing PR, a timeout), with gh's own message. */
export class GhError extends Error {
  constructor(readonly reason: GhReason, message: string) {
    super(message);
    this.name = "GhError";
  }
}

export type GhStatus = { ok: true; path: string } | { ok: false; reason: "gh-missing" | "gh-auth"; message: string };

const AUTH_PATTERN = /gh auth login|GH_TOKEN|not logged in|HTTP 401|Bad credentials|authentication required/i;

/** gh is installed and signed in to github.com; otherwise the typed reason and a message to show. Call it once per sweep. */
export async function ghStatus(): Promise<GhStatus> {
  const gh = await findCli("gh");
  if (!gh) return { ok: false, reason: "gh-missing", message: "The GitHub CLI (gh) was not found on PATH or in /opt/homebrew/bin, /usr/local/bin or ~/.local/bin." };
  const r = await run(gh, ["auth", "status", "-h", "github.com"], GH_TIMEOUT_MS, BUFFER);
  if (r.code === 0) return { ok: true, path: gh };
  return { ok: false, reason: "gh-auth", message: (r.stderr || r.stdout).trim().split("\n")[0] || "gh is not signed in to github.com (run `gh auth login`)." };
}

/** Runs gh; a missing gh and a sign-in problem are a GhError with their reason, other failures are left to the caller. */
async function gh(args: string[], timeout = GH_TIMEOUT_MS, maxBuffer = BUFFER): Promise<Ran> {
  const file = await findCli("gh");
  if (!file) throw new GhError("gh-missing", "The GitHub CLI (gh) is not installed.");
  const r = await run(file, args, timeout, maxBuffer);
  if (r.code !== 0 && (r.code === 4 || AUTH_PATTERN.test(r.stderr))) throw new GhError("gh-auth", r.stderr.trim() || "gh is not signed in.");
  return r;
}

function failed(what: string, r: Ran): GhError {
  return new GhError("gh-failed", `${what}: ${(r.stderr || r.stdout).trim().split("\n")[0] || (r.code === null ? "gh timed out or could not start" : `exit ${r.code}`)}`);
}

/** Parsed JSON, or undefined when it is not JSON; the callers check the shape they need. */
function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** `owner/name` of a github.com remote URL (https, ssh://, scp-like git@), with or without `.git`; null for anything else. */
export function parseGithubRemote(url: string): string | null {
  const m = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?|[^@/\s]+@)(?:ssh\.)?github\.com(?::\d+)?[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** `owner/name` of `remote` in the repo at `cwd`. The caller passes the remote of the member's base (`fork/main` → `fork`): gh's own default repo is wrong in a fork. */
export async function repoOfRemote(cwd: string, remote: string): Promise<string | null> {
  const r = await run("git", ["-C", cwd, "remote", "get-url", remote], 15_000, BUFFER);
  return r.code === 0 ? parseGithubRemote(r.stdout) : null;
}

export interface PrRef {
  number: number;
  url: string;
  headSha: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
}

/** The newest PR whose head is `branch`, in any state; null when there is none. */
export async function findPr(repo: string, branch: string): Promise<PrRef | null> {
  const r = await gh(["pr", "list", "-R", repo, "--head", branch, "--state", "all", "--json", "number,url,headRefOid,state,isDraft", "--limit", "1"]);
  const rows = r.code === 0 ? parseJson(r.stdout) : undefined;
  if (!Array.isArray(rows)) throw failed("gh pr list", r);
  const row = rows[0];
  if (!row) return null;
  return { number: row.number, url: row.url, headSha: row.headRefOid, state: String(row.state).toLowerCase() as PrRef["state"], draft: row.isDraft === true };
}

const BUCKETS: Record<string, true> = { pass: true, fail: true, pending: true, skipping: true, cancel: true };

/** GitHub prints Go's zero time for a check that has not started or finished. */
function timeOrNull(value: unknown): string | null {
  return typeof value === "string" && value && !value.startsWith("0001-") ? value : null;
}

function toRow(raw: Record<string, unknown>): CheckRow {
  const bucket = String(raw.bucket ?? "");
  return {
    name: String(raw.name ?? ""),
    workflow: String(raw.workflow ?? ""),
    bucket: (BUCKETS[bucket] ? bucket : "pending") as CheckBucket,
    state: String(raw.state ?? ""),
    link: String(raw.link ?? ""),
    startedAt: timeOrNull(raw.startedAt),
    completedAt: timeOrNull(raw.completedAt),
  };
}

const CHECK_FIELDS = "name,workflow,bucket,state,link,startedAt,completedAt";

/**
 * The checks of a PR's head commit: the required ones, or every check when the repo requires none. gh exits 8 while checks
 * are pending and 1 when one failed, yet prints the JSON, so stdout decides, not the exit code. A PR whose checks have not
 * been created yet gives an empty list.
 */
export async function prChecks(repo: string, pr: number): Promise<CheckRow[]> {
  let r = await gh(["pr", "checks", String(pr), "-R", repo, "--required", "--json", CHECK_FIELDS]);
  let rows = parseJson(r.stdout);
  if (!Array.isArray(rows) && /no required checks reported/i.test(r.stderr)) {
    r = await gh(["pr", "checks", String(pr), "-R", repo, "--json", CHECK_FIELDS]);
    rows = parseJson(r.stdout);
  }
  if (Array.isArray(rows)) return rows.map((row) => toRow(row as Record<string, unknown>));
  if (/no (required )?checks reported/i.test(r.stderr)) return [];
  throw failed("gh pr checks", r);
}

/** The Actions run id in a check's link (`…/actions/runs/<run>/job/<job>`); null for a check that is not an Actions job. */
export function runIdOf(link: string): number | null {
  const m = /\/actions\/runs\/(\d+)/.exec(link);
  return m ? Number(m[1]) : null;
}

export interface RunFailure {
  job: string;
  conclusion: string;
  failedSteps: string[];
  link: string;
  /** The end of `gh run view --log-failed`, at most LOG_TAIL_BYTES; the caller trims it further. */
  logTail: string;
}

const LOG_TAIL_CHARS = 64 * 1024;
const FAILED: Record<string, true> = { failure: true, timed_out: true, startup_failure: true };
const FAILED_STEP: Record<string, true> = { failure: true, timed_out: true, cancelled: true };

/** The last `max` characters of a log, starting on a line boundary. */
function tailOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const nl = cut.indexOf("\n");
  return nl >= 0 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut;
}

interface RunJob {
  databaseId?: number;
  name: string;
  conclusion: string;
  url: string;
  steps?: { name: string; conclusion: string }[];
}

const failedStepsOf = (job: RunJob) => (job.steps ?? []).filter((s) => FAILED_STEP[s.conclusion]).map((s) => s.name);

/** The "Fail unless every job succeeded" job of a gate: its only failed step says another job failed, and nothing about why. */
const isGate = (job: RunJob) => {
  const steps = failedStepsOf(job);
  return steps.length > 0 && steps.every((name) => /^fail unless/i.test(name));
};

/**
 * The first failed job of a run that is not the gate (the gate only when nothing else failed; a cancelled job only when
 * none failed), its failed steps and the end of its log; null when no job failed.
 */
export async function failureOf(repo: string, runId: number): Promise<RunFailure | null> {
  const view = await gh(["run", "view", String(runId), "-R", repo, "--json", "jobs"]);
  const parsed: { jobs?: RunJob[] } | undefined = view.code === 0 ? parseJson(view.stdout) : undefined; // gh's own JSON, checked below
  if (!parsed || !Array.isArray(parsed.jobs)) throw failed("gh run view", view);
  const failedJobs = parsed.jobs.filter((j) => FAILED[j.conclusion]);
  const job = failedJobs.find((j) => !isGate(j)) ?? failedJobs[0] ?? parsed.jobs.find((j) => j.conclusion === "cancelled");
  if (!job) return null;
  // The log of that job alone: the run-level log ends with the gate's noise, and the failure sits further up. Logs that
  // expired ("log not found") are an empty tail, and a log that outgrew the buffer still has what was read.
  let lines: string[] = [];
  if (job.databaseId) lines = (await gh(["run", "view", String(runId), "-R", repo, "--log-failed", "--job", String(job.databaseId)], GH_LOG_TIMEOUT_MS, LOG_BUFFER)).stdout.split("\n");
  if (!lines.some(Boolean)) {
    // Without a job id, or when the job's own log is empty: the run's failed logs, each line led by its job name.
    const all = (await gh(["run", "view", String(runId), "-R", repo, "--log-failed"], GH_LOG_TIMEOUT_MS, LOG_BUFFER)).stdout.split("\n");
    const own = all.filter((line) => line.startsWith(`${job.name}\t`));
    lines = own.length ? own : all;
  }
  return {
    job: job.name,
    conclusion: job.conclusion,
    failedSteps: failedStepsOf(job),
    link: job.url,
    logTail: tailOf(lines.join("\n").trimEnd(), LOG_TAIL_CHARS),
  };
}

/** Reruns the failed jobs of a run (`--failed`); never throws: a refusal is `ok: false` with gh's message. */
export async function rerunFailed(repo: string, runId: number): Promise<{ ok: boolean; message: string }> {
  try {
    const r = await gh(["run", "rerun", String(runId), "-R", repo, "--failed"]);
    return { ok: r.code === 0, message: (r.stderr || r.stdout).trim() };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/** The files a PR changes, for the merge gate. */
export async function prFiles(repo: string, pr: number): Promise<{ path: string; additions: number; deletions: number }[]> {
  const r = await gh(["pr", "view", String(pr), "-R", repo, "--json", "files"]);
  const parsed: { files?: { path: string; additions: number; deletions: number }[] } | undefined = r.code === 0 ? parseJson(r.stdout) : undefined; // gh's own JSON, checked below
  if (!parsed || !Array.isArray(parsed.files)) throw failed("gh pr view", r);
  return parsed.files.map((f) => ({ path: String(f.path), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 }));
}

export interface InstaboxJob {
  repo?: string;
  commit?: string;
  job?: string;
  state?: string;
  reason?: string;
}

/** What instabox says about a job GitHub shows only as QUEUED: it waits for a machine, or it was refused or failed before it ran. */
export interface QueueStatus {
  state: "waiting" | "refused" | "failed";
  job: string;
  reason: string;
}

const QUEUE_STATES: Record<string, true> = { waiting: true, refused: true, failed: true };

/**
 * What instabox says about the jobs of this repo and commit, from `instabox ci --json` (an object with `jobs`, newest
 * first): the first job whose `state` is waiting, refused or failed, with its `job` name and its `reason` ("" when it has
 * none). GitHub shows such a job only as QUEUED, and a refused one never starts by itself, so this is the only way to tell a
 * PR that waits for a machine from one that will wait forever. The fields are from instabox's OpenAPI schema
 * (GitHubJob.state: waiting, starting, started, completed, refused, failed; GitHubJob.reason: "Why the job waits, was
 * refused or failed", left out when empty), not from an observed waiting job: every job `instabox ci --json` listed here
 * was completed. `instaboxJobs()` is null when instabox is missing or fails; queueStatus is then null, as it is when no
 * job of that commit is in one of those states.
 */
export async function instaboxJobs(): Promise<InstaboxJob[] | null> {
  const file = await findCli("instabox");
  if (!file) return null;
  const r = await run(file, ["ci", "--json"], GH_TIMEOUT_MS, BUFFER);
  const parsed: { jobs?: InstaboxJob[] } | undefined = r.code === 0 ? parseJson(r.stdout) : undefined;
  return parsed && Array.isArray(parsed.jobs) ? parsed.jobs : null;
}

/** The state of the first job of this repo and commit that waits, was refused or failed; `jobs` is one `instaboxJobs()` read, shared by every PR of a sweep (one `instabox ci` call per sweep). */
export async function queueStatus(repo: string, sha: string, jobs?: InstaboxJob[] | null): Promise<QueueStatus | null> {
  const listing = jobs === undefined ? await instaboxJobs() : jobs;
  if (!listing) return null;
  const same = (a?: string, b?: string) => !!a && a.toLowerCase() === b?.toLowerCase();
  for (const job of listing) {
    if (!job.state || !QUEUE_STATES[job.state] || !same(job.repo, repo) || !same(job.commit, sha)) continue;
    return { state: job.state as QueueStatus["state"], job: String(job.job ?? ""), reason: String(job.reason ?? "") };
  }
  return null;
}
