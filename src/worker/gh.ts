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

const found = new Map<string, string>();

/**
 * Where `name` is: PATH first, then the usual install folders. Only a found path is remembered: a CLI that was missing is
 * looked for again on the next call, so one installed (or put on PATH) later is picked up by the next sweep.
 */
export async function findCli(name: "gh" | "instabox"): Promise<string | null> {
  const known = found.get(name);
  if (known) return known;
  const dirs = [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), ...lookup.extraDirs];
  for (const dir of dirs) {
    const file = join(dir, name);
    if (await isExecutable(file)) {
      found.set(name, file);
      return file;
    }
  }
  return null;
}

/** Forgets where the CLIs were found, and what the repositories require; for tests, and for a sweep that wants to notice a moved install. */
export function resetCliCache(): void {
  found.clear();
  requiredCache.clear();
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

export type GhReason = "gh-missing" | "gh-auth" | "gh-failed" | "no-repo";

/** Why a gh call could not give its data. `gh-failed` is everything else (network, a missing PR, a timeout), with gh's own message; `no-repo`: the base's remote is not a github.com repository. */
export class GhError extends Error {
  constructor(readonly reason: GhReason, message: string) {
    super(message);
    this.name = "GhError";
  }
}

export type GhStatus = { ok: true; path: string } | { ok: false; reason: "gh-missing" | "gh-auth" | "gh-failed"; message: string };

const AUTH_PATTERN = /gh auth login|GH_TOKEN|not logged in|HTTP 401|Bad credentials|authentication required/i;
/** gh could not reach GitHub: the sign-in may be fine, so this is not an auth problem. */
const NETWORK_PATTERN = /error connecting|check your internet|githubstatus|timed out|timeout|no such host|could not resolve|dial tcp|i\/o timeout|connection (refused|reset)|network is unreachable|TLS|EOF/i;

/** The lines of `gh auth status` that say what is wrong: not the hostname header, and without the status marks. */
function authProblem(text: string): string {
  const lines = text.split("\n").map((line) => line.replace(/^\s*[X✗!✓-]\s+/, "").trim()).filter((line) => line && !/^[\w.-]+\.[a-z]{2,}$/i.test(line));
  return lines.slice(0, 3).join(" ");
}

/**
 * gh is installed and signed in to github.com with its active account; otherwise the typed reason and a message to show.
 * A failure to reach GitHub is `gh-failed`, not an auth problem. Call it once per sweep.
 */
export async function ghStatus(): Promise<GhStatus> {
  const gh = await findCli("gh");
  if (!gh) return { ok: false, reason: "gh-missing", message: "The GitHub CLI (gh) was not found on PATH or in /opt/homebrew/bin, /usr/local/bin or ~/.local/bin." };
  let r = await run(gh, ["auth", "status", "--active", "-h", "github.com"], GH_TIMEOUT_MS, BUFFER);
  // An older gh has no --active (it reports every account): ask the way it knows.
  if (r.code !== 0 && /unknown flag/i.test(r.stderr)) r = await run(gh, ["auth", "status", "-h", "github.com"], GH_TIMEOUT_MS, BUFFER);
  if (r.code === 0) return { ok: true, path: gh };
  const text = `${r.stderr}\n${r.stdout}`;
  const message = authProblem(r.stderr.trim() ? r.stderr : r.stdout);
  if (r.code === null || (NETWORK_PATTERN.test(text) && !AUTH_PATTERN.test(text))) return { ok: false, reason: "gh-failed", message: message || "gh could not reach github.com." };
  return { ok: false, reason: "gh-auth", message: message || "gh is not signed in to github.com (run `gh auth login`)." };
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

/**
 * `owner/name` of `remote` in the repo at `cwd`. The caller passes the remote of the member's base (`fork/main` → `fork`):
 * gh's own default repo is wrong in a fork. Throws a `no-repo` GhError, with git's message, when the remote is missing or
 * is not a github.com repository.
 */
export async function repoOfRemote(cwd: string, remote: string): Promise<string> {
  const r = await run("git", ["-C", cwd, "remote", "get-url", remote], 15_000, BUFFER);
  if (r.code !== 0) throw new GhError("no-repo", `git remote get-url ${remote}: ${r.stderr.trim().split("\n")[0] || `exit ${r.code}`}`);
  const repo = parseGithubRemote(r.stdout);
  if (!repo) throw new GhError("no-repo", `The remote ${remote} (${r.stdout.trim()}) is not a github.com repository.`);
  return repo;
}

export interface PrRef {
  number: number;
  url: string;
  headSha: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** The branch the PR merges into (`baseRefName`): its required checks are that branch's, which may differ from the worktree's base. */
  baseRef: string;
}

const PR_FIELDS = "number,url,headRefOid,state,isDraft,baseRefName";

function toRef(row: any): PrRef {
  return { number: row.number, url: row.url, headSha: row.headRefOid, state: String(row.state).toLowerCase() as PrRef["state"], draft: row.isDraft === true, baseRef: String(row.baseRefName ?? "") };
}

/** Where the member's branch is, to recognise its PR: its tip commit, and the repository its upstream remote is (a fork the member pushes to). */
export interface BranchHints {
  tip: string | null;
  upstreamRepo: string | null;
}

/** What the checkout at `cwd` says about `branch`: its tip commit and the github repo of its upstream remote; null where it can't tell. */
export async function branchHints(cwd: string, branch: string): Promise<BranchHints> {
  const tip = await run("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], 15_000, BUFFER);
  const remote = await run("git", ["-C", cwd, "config", "--get", `branch.${branch}.remote`], 15_000, BUFFER);
  const name = remote.code === 0 ? remote.stdout.trim() : "";
  let upstreamRepo: string | null = null;
  if (name && name !== ".") upstreamRepo = await repoOfRemote(cwd, name).catch(() => null);
  return { tip: tip.code === 0 ? tip.stdout.trim() || null : null, upstreamRepo };
}

/**
 * The PR of a member's branch: one whose head is `branch` in `repo` (or in the repo of the branch's upstream remote, where a
 * member pushing to a fork opens it) and not another fork's PR of the same branch name; created after `since` (the member's
 * start: an older PR of a reused branch name is not its work), unless its head commit is the branch's tip, which it then is.
 * An open one first, else the newest; null when there is none.
 */
export async function findPr(repo: string, branch: string, since: string, hints: BranchHints = { tip: null, upstreamRepo: null }): Promise<PrRef | null> {
  const r = await gh(["pr", "list", "-R", repo, "--head", branch, "--state", "all", "--json", `${PR_FIELDS},headRepositoryOwner,headRepository,createdAt`, "--limit", "30"]);
  const rows = r.code === 0 ? parseJson(r.stdout) : undefined;
  if (!Array.isArray(rows)) throw failed("gh pr list", r);
  const after = Date.parse(since);
  const heads = [repo, hints.upstreamRepo].filter((entry): entry is string => !!entry).map((entry) => entry.toLowerCase());
  const mine = rows
    .filter((row) => heads.includes(`${row.headRepositoryOwner?.login}/${row.headRepository?.name}`.toLowerCase()) && (!(Date.parse(row.createdAt) < after) || (!!hints.tip && row.headRefOid === hints.tip)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const row = mine.find((entry) => String(entry.state).toUpperCase() === "OPEN") ?? mine[0];
  return row ? toRef(row) : null;
}

/** A PR by its number: its head commit, base branch, state and draft flag now. */
export async function prView(repo: string, number: number): Promise<PrRef> {
  const r = await gh(["pr", "view", String(number), "-R", repo, "--json", PR_FIELDS]);
  const row = r.code === 0 ? parseJson(r.stdout) : undefined;
  if (!row || typeof row !== "object" || row.number !== number) throw failed("gh pr view", r);
  return toRef(row);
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

const REQUIRED_CACHE_MS = 10 * 60_000;
const requiredCache = new Map<string, { names: string[]; at: number }>();

/**
 * The names of the status checks the base branch requires, from its branch record (`branches/<base>`, whose `protection`
 * is readable with read access; the `protection/required_status_checks` endpoint is admin-only and answers a non-admin 404
 * as if nothing were required) and its rulesets (`rules/branches/<base>`). The two are joined. `null` when it can't be told:
 * a source that failed and no names from the other. A failed read is never cached; a good one is, per repo and branch, for
 * 10 minutes.
 */
export async function requiredChecks(repo: string, base: string): Promise<string[] | null> {
  const key = `${repo}@${base}`.toLowerCase();
  const hit = requiredCache.get(key);
  if (hit && Date.now() - hit.at < REQUIRED_CACHE_MS) return hit.names;
  const encoded = base.split("/").map(encodeURIComponent).join("/");
  const names = new Set<string>();
  let unreadable = false;
  const branch = await gh(["api", `repos/${repo}/branches/${encoded}`]);
  const record = branch.code === 0 ? parseJson(branch.stdout) : undefined;
  if (record && typeof record === "object") {
    const protection = record.protection?.required_status_checks;
    for (const context of Array.isArray(protection?.contexts) ? protection.contexts : []) names.add(String(context));
    for (const entry of Array.isArray(protection?.checks) ? protection.checks : []) if (entry?.context) names.add(String(entry.context));
  } else unreadable = true;
  const rules = await gh(["api", `repos/${repo}/rules/branches/${encoded}`]);
  const ruleList = rules.code === 0 ? parseJson(rules.stdout) : undefined;
  if (Array.isArray(ruleList)) {
    for (const rule of ruleList) if (rule?.type === "required_status_checks") for (const entry of Array.isArray(rule.parameters?.required_status_checks) ? rule.parameters.required_status_checks : []) if (entry?.context) names.add(String(entry.context));
  } else unreadable = true;
  if (unreadable && names.size === 0) return null;
  const list = [...names];
  if (!unreadable) requiredCache.set(key, { names: list, at: Date.now() });
  return list;
}

/**
 * Every check of a PR's head commit, required or not: the sweep decides which of them settle the verdict (see
 * requiredChecks), and reads the rest for queue and refusal detection, stuck checks and failures. gh exits 8 while checks are
 * pending and 1 when one failed, yet prints the JSON, so stdout decides, not the exit code. A PR whose checks have not been
 * created yet gives an empty list.
 */
export async function prChecks(repo: string, pr: number): Promise<CheckRow[]> {
  const r = await gh(["pr", "checks", String(pr), "-R", repo, "--json", CHECK_FIELDS]);
  const rows = parseJson(r.stdout);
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

/** `gh run view --log-failed` columns before the text: job, step (always "UNKNOWN STEP" on today's logs) and the time. */
const LOG_COLUMNS = /^[^\t]*\t[^\t]*\t(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?/;

/**
 * The log as the reader needs it: the text without gh's job/step/time columns, ending at the job's last `##[error]` line.
 * What follows that line is post-job cleanup (credentials removed, orphan processes), which pushed the failure out of
 * the tail (seen on fudis-api-cloud run 48181954997: 35 cleanup lines after the error).
 */
function readableLog(lines: string[]): string {
  const text = lines.map((line) => line.replace(LOG_COLUMNS, ""));
  const lastError = text.findLastIndex((line) => line.startsWith("##[error]"));
  return (lastError >= 0 ? text.slice(0, lastError + 1) : text).join("\n").trimEnd();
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
 * The first failed job of the run's latest attempt that is not the gate, else the first cancelled one that is not, else the
 * gate; its failed steps and the end of its log. Null when no job failed or was cancelled (a rerun may have just started).
 */
export async function failureOf(repo: string, runId: number): Promise<RunFailure | null> {
  const view = await gh(["run", "view", String(runId), "-R", repo, "--json", "jobs"]);
  const parsed: { jobs?: RunJob[] } | undefined = view.code === 0 ? parseJson(view.stdout) : undefined; // gh's own JSON, checked below
  if (!parsed || !Array.isArray(parsed.jobs)) throw failed("gh run view", view);
  const failedJobs = parsed.jobs.filter((j) => FAILED[j.conclusion]);
  const cancelledJobs = parsed.jobs.filter((j) => j.conclusion === "cancelled");
  // A failed job that is not the gate says why; so does a cancelled one (a step cut off by its timeout) next to a gate that only says "something failed".
  const job = failedJobs.find((j) => !isGate(j)) ?? cancelledJobs.find((j) => !isGate(j)) ?? failedJobs[0] ?? cancelledJobs[0];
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
    logTail: tailOf(readableLog(lines), LOG_TAIL_CHARS),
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

/** The pages `gh api --paginate` printed: one array per page, back to back, or already one array. */
function pagesOf(text: string): unknown[] | undefined {
  const whole = parseJson(text);
  if (Array.isArray(whole)) return whole.flatMap((page) => (Array.isArray(page) ? page : [page]));
  const joined = parseJson(`[${text.trim().replace(/\]\s*\[/g, "],[")}]`);
  return Array.isArray(joined) ? joined.flatMap((page) => (Array.isArray(page) ? page : [page])) : undefined;
}

export interface PrFiles {
  files: { path: string; previousPath?: string; additions: number; deletions: number }[];
  /** What GitHub says the PR changes in all, to check the list against (`gh pr view` has no file limit on these counts). */
  reported: { changedFiles: number; additions: number; deletions: number };
}

/**
 * The files a PR changes, for the merge gate. `gh pr view --json files` stops at 100 files (cli/cli#13338) and has no
 * previous path for a rename, so the list is paged from the REST API (3000 files at most), with the PR's own totals next to it.
 */
export async function prFiles(repo: string, pr: number): Promise<PrFiles> {
  const listed = await gh(["api", "--paginate", `repos/${repo}/pulls/${pr}/files?per_page=100`], GH_TIMEOUT_MS * 2, LOG_BUFFER);
  const pages = listed.code === 0 ? pagesOf(listed.stdout) : undefined;
  if (!pages) throw failed("gh api pulls files", listed);
  const totals = await gh(["pr", "view", String(pr), "-R", repo, "--json", "additions,deletions,changedFiles"]);
  const t: { additions?: number; deletions?: number; changedFiles?: number } | undefined = totals.code === 0 ? parseJson(totals.stdout) : undefined; // gh's own JSON, checked below
  if (!t || typeof t.changedFiles !== "number") throw failed("gh pr view", totals);
  return {
    files: (pages as { filename: string; previous_filename?: string; additions?: number; deletions?: number }[]).map((f) => ({
      path: String(f.filename),
      ...(f.previous_filename ? { previousPath: String(f.previous_filename) } : {}),
      additions: Number(f.additions) || 0,
      deletions: Number(f.deletions) || 0,
    })),
    reported: { changedFiles: t.changedFiles, additions: Number(t.additions) || 0, deletions: Number(t.deletions) || 0 },
  };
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
 * first): per job name only its newest record, then the first whose `state` is waiting, refused or failed, with its `job` name
 * and its `reason` ("" when it has none). GitHub shows such a job only as QUEUED, and a refused one never starts by itself, so
 * this is the only way to tell a PR that waits for a machine from one that will wait forever. The fields are from instabox's
 * OpenAPI schema (GitHubJob.state: waiting, starting, started, completed, refused, failed; GitHubJob.reason: "Why the job
 * waits, was refused or failed", left out when empty), not from an observed waiting job: every job `instabox ci --json`
 * listed here was completed. `instaboxJobs()` is null when instabox is not installed (it is optional) and throws a GhError
 * with its message when it runs and fails.
 */
export async function instaboxJobs(): Promise<InstaboxJob[] | null> {
  const file = await findCli("instabox");
  if (!file) return null;
  const r = await run(file, ["ci", "--json"], GH_TIMEOUT_MS, BUFFER);
  const parsed: { jobs?: InstaboxJob[] } | undefined = r.code === 0 ? parseJson(r.stdout) : undefined;
  if (!parsed || !Array.isArray(parsed.jobs)) throw new GhError("gh-failed", `instabox ci --json: ${(r.stderr || r.stdout).trim().split("\n")[0] || (r.code === null ? "instabox timed out or could not start" : `exit ${r.code}`)}`);
  return parsed.jobs;
}

/**
 * The stop that explains a pending PR: among the newest record of each job of this repo and commit, one that waits, was
 * refused or failed. A job named like a pending check (`names`) comes first, a refusal or failure before a wait. `jobs` is one
 * `instaboxJobs()` read, shared by every PR of a sweep (one `instabox ci` call per sweep).
 */
export async function queueStatus(repo: string, sha: string, jobs?: InstaboxJob[] | null, names: string[] = []): Promise<QueueStatus | null> {
  const listing = jobs === undefined ? await instaboxJobs() : jobs;
  if (!listing) return null;
  const same = (a?: string, b?: string) => !!a && a.toLowerCase() === b?.toLowerCase();
  const newest = new Map<string, InstaboxJob>();
  for (const job of listing) if (same(job.repo, repo) && same(job.commit, sha) && !newest.has(String(job.job ?? "").toLowerCase())) newest.set(String(job.job ?? "").toLowerCase(), job);
  const stops = [...newest.values()].filter((job) => job.state && QUEUE_STATES[job.state]);
  const named = stops.filter((job) => names.some((name) => same(name, job.job)));
  const pool = named.length ? named : stops;
  const job = pool.find((entry) => entry.state !== "waiting") ?? pool[0];
  return job ? { state: job.state as QueueStatus["state"], job: String(job.job ?? ""), reason: String(job.reason ?? "") } : null;
}
