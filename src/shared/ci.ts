// CI progress of a member's pull request: the plugin finds the PR of a worktree member's branch, follows its required
// checks on GitHub (Actions, heavy jobs on instabox runners), and tells the lead when they finish, so the lead never
// waits in `gh pr checks --watch`. These are the shapes the worker stores and the panel and run report show.

/** `gh pr checks --json bucket`: GitHub's own grouping of a check's state. */
export type CheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel";

/** One required check of the PR's head commit, as `gh pr checks --required --json` reports it. */
export interface CheckRow {
  name: string;
  workflow: string;
  bucket: CheckBucket;
  /** GitHub's raw state (QUEUED, IN_PROGRESS, SUCCESS, FAILURE, …), kept for display. */
  state: string;
  link: string;
  startedAt: string | null;
  completedAt: string | null;
}

/**
 * The required checks of the head commit, taken together:
 * - pending: at least one still runs or waits for a runner;
 * - pass: every required check passed or was skipped;
 * - fail: a check failed for a reason in the code (a test, a typecheck, a build);
 * - infra: every failure is the machine's, not the code's (a lost runner, a refused or cancelled job on the head commit).
 */
export type CiVerdict = "pending" | "pass" | "fail" | "infra";

/** Where a red run failed: the failed job and step, and the end of its log (where failures are). */
export interface CiFailure {
  runId: number;
  job: string;
  step: string | null;
  link: string;
  /** The last lines of `gh run view --log-failed`, secrets already masked by GitHub; at most CI_LOG_TAIL_CHARS. */
  logTail: string;
}

/** Why the lead must not merge a green PR itself: it touches files only a human may approve, or it is too large. */
export interface MergeGate {
  ok: boolean;
  reasons: string[];
}

/** A worktree member's PR and the CI state of its head commit, kept on the member (store.ts MemberSession.pr). */
export interface PrCi {
  number: number;
  url: string;
  /** owner/name of the repository the PR is in (the remote of the member's `base`, which in a fork is the fork). */
  repo: string;
  headSha: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  checks: CheckRow[];
  verdict: CiVerdict;
  /** Why a pending check waits, from `instabox ci` (e.g. "starts per hour limit reached"); null when it doesn't wait. */
  queue: string | null;
  /** Set for fail and infra verdicts. */
  failure: CiFailure | null;
  /** Checked once the head is green; null before. */
  gate: MergeGate | null;
  /** The head commit the plugin already reran an infrastructure failure on: once per commit, never again. */
  rerunSha: string | null;
  /** The Actions runs of this head the plugin reran: "failed again after the rerun" is said only of these. Reset on a new head. */
  rerunRuns?: number[];
  /** `${headSha}:${verdict}` last told to the lead: each finished head is told once. */
  notified: string | null;
  /** When the plugin first saw this head commit; a new head resets it. A head with no checks for NO_CHECKS_AFTER_MS is told to the lead. */
  headSince: string;
  /** When each pending check was first seen in its current state (by name): a check that waits or runs too long is stuck. Reset on a new head. */
  pendingSince?: Record<string, { state: string; since: string }>;
  /** What gh answered when it refused the plugin's rerun of an infrastructure failure; set with that verdict. */
  rerunError?: string | null;
  /** When the plugin last read the PR from GitHub. */
  checkedAt: string;
}

/** The longest log tail a notice or view carries. */
export const CI_LOG_TAIL_CHARS = 4000;

/** A member's PR as the panel and the run report show it. */
export interface PrCiView {
  number: number;
  url: string;
  repo: string;
  headSha: string;
  state: PrCi["state"];
  draft: boolean;
  verdict: CiVerdict;
  checks: { name: string; bucket: CheckBucket; link: string; startedAt: string | null; completedAt: string | null }[];
  queue: string | null;
  failure: { job: string; step: string | null; link: string } | null;
  /** Reasons a human must merge it; null when not checked yet or when the lead may merge. */
  humanMerge: string[] | null;
  /** The plugin reran an infrastructure failure on this head. */
  reran: boolean;
  checkedAt: string;
}

/** The view of a stored PR. */
export function prCiView(pr: PrCi): PrCiView {
  return {
    number: pr.number,
    url: pr.url,
    repo: pr.repo,
    headSha: pr.headSha,
    state: pr.state,
    draft: pr.draft,
    verdict: pr.verdict,
    checks: pr.checks.map(({ name, bucket, link, startedAt, completedAt }) => ({ name, bucket, link, startedAt, completedAt })),
    queue: pr.queue,
    failure: pr.failure ? { job: pr.failure.job, step: pr.failure.step, link: pr.failure.link } : null,
    humanMerge: pr.gate && !pr.gate.ok ? pr.gate.reasons : null,
    reran: pr.rerunSha === pr.headSha,
    checkedAt: pr.checkedAt,
  };
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The checks that decide the verdict: those the base branch requires when its required names are known and not empty, else
 * every check. All checks are still read and shown (a refused optional job means the required gate never appears).
 */
export function decidingChecks(checks: CheckRow[], required?: readonly string[] | null): CheckRow[] {
  return required?.length ? checks.filter((check) => required.some((name) => sameName(name, check.name))) : checks;
}

/**
 * The verdict of the head commit's checks, before any failure is read. With required names known, the head is pending
 * until every required name is present (a gate job that GitHub only creates after the heavy jobs finish is not there yet)
 * and finished, and only those checks decide; otherwise every check decides. A check still running or waiting for a runner
 * keeps the verdict pending even when another already failed: the failure may be the machine's, and the lead must not act
 * on it yet. A skipped check counts as passed. "infra" is not decided here: classifyFailure reads the log.
 */
export function verdictOf(checks: CheckRow[], required?: readonly string[] | null): CiVerdict {
  if (required?.length && !required.every((name) => checks.some((check) => sameName(name, check.name)))) return "pending";
  const deciding = decidingChecks(checks, required);
  if (deciding.length === 0) return "pending";
  if (deciding.some((check) => check.bucket === "pending")) return "pending";
  if (deciding.some((check) => check.bucket === "fail" || check.bucket === "cancel")) return "fail";
  return "pass";
}

/**
 * Log lines that GitHub or the runner writes when the machine, not the code, stopped a job. A job that fails with one of
 * these is retried once, never reported to the lead as a bug in the change.
 */
export const RUNNER_LOSS_MARKERS: readonly string[] = [
  // The host stopped the runner while the job ran (preempted or scaled in).
  "The runner has received a shutdown signal",
  // The runner's connection to GitHub dropped mid-job, so the job's result is unknown.
  "lost communication with the server",
  // The machine's disk filled up; the tests did not fail on their own.
  "No space left on device",
];

/** Conclusions that mean the job never ran to a result: timed out, or refused before it started. A cancelled job is read by its steps. */
const INFRA_CONCLUSIONS: readonly string[] = ["timed_out", "startup_failure"];

/** The line GitHub writes in a job's log when a job or step ran past `timeout-minutes` and was cut off. */
const TIMEOUT_MARKER = /exceeded the maximum execution time/i;

/**
 * Whether a red job failed for the machine's reasons ("infra") or for the code's ("test"). Infra when the job never
 * reached its steps, when only runner setup failed, when the job waits in a queue, or when its log shows a runner loss.
 * A cancelled job is the code's (a hung test) only when a step after "Set up job" was cancelled and the log says it
 * exceeded the maximum execution time; a manual or concurrency cancel is the machine's. Anything else is the change's own
 * failure: a test, a typecheck or a build.
 */
export function classifyFailure(input: {
  conclusion: string;
  failedSteps: string[];
  logTail: string;
  queueReason: string | null;
}): "infra" | "test" {
  if (RUNNER_LOSS_MARKERS.some((marker) => input.logTail.includes(marker))) return "infra";
  const afterSetup = input.failedSteps.filter((step) => step !== "Set up job");
  if (input.conclusion === "cancelled") return afterSetup.length > 0 && TIMEOUT_MARKER.test(input.logTail) ? "test" : "infra";
  if (INFRA_CONCLUSIONS.includes(input.conclusion)) return "infra";
  if (afterSetup.length === 0) return "infra";
  if (input.queueReason !== null) return "infra";
  return "test";
}

/**
 * Files only a human may approve, whatever the change's size: lockfiles, CI and deploy config, database migrations, secrets,
 * and the agent instruction files. A bot that approves a change touching these would ship changes to what runs or deploys.
 */
export const DEFAULT_HUMAN_ONLY: readonly string[] = [
  "**/pnpm-lock.yaml",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/bun.lock",
  "**/bun.lockb",
  "**/Cargo.lock",
  "**/uv.lock",
  "**/poetry.lock",
  ".github/**",
  "**/wrangler.jsonc",
  "**/wrangler.json",
  "**/wrangler.toml",
  "**/wrangler.config.ts",
  "**/cloudflare.config.ts",
  "**/migrations/**",
  "**/drizzle/**",
  "scripts/ci*",
  "scripts/*deploy*",
  "scripts/sync-secrets*",
  "scripts/sync-env*",
  "**/.env*",
  "**/.dev.vars*",
  ".infisical.json",
  "**/CLAUDE.md",
  "**/AGENTS.md",
  ".claude/**",
  ".agents/**",
  ".mcp.json",
];

/** A change larger than this (additions plus deletions) is too big for the lead to merge without a human reading it. */
export const MAX_CHANGED_LINES = 1500;

/** GitHub lists at most 3000 files of a PR, so a PR that big cannot be checked in full and is never merged by the lead. */
const MAX_LISTED_FILES = 3000;

/** How many human-only paths a gate reason names before it says "and N more". */
const MAX_NAMED_PATHS = 10;

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?"; // `**/` matches zero or more whole directories
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** The human-only globs compiled once: gateMerge runs on every PR the lead checks. */
const HUMAN_ONLY_PATTERNS = DEFAULT_HUMAN_ONLY.map(globToRegExp);

/** One file of a PR as GitHub lists it. `previousPath` is set for a rename, which touches the old path too. */
export interface ChangedFile {
  path: string;
  previousPath?: string;
  additions: number;
  deletions: number;
}

/** What GitHub says the PR changes in all (`gh pr view --json changedFiles,additions,deletions`), to check the file list against. */
export interface ReportedChanges {
  changedFiles: number;
  additions: number;
  deletions: number;
}

/**
 * Whether the lead may merge this PR itself, given its changed files. A PR is gated when it is too large to list in full,
 * when its file list does not add up to what GitHub reports for the PR (a list that stopped early could hide a lockfile),
 * when it touches a human-only path (a rename counts on both its old and new path), or when it changes more than
 * MAX_CHANGED_LINES lines. The reasons are shown to the user, so they name the paths and the numbers.
 */
export function gateMerge(files: ChangedFile[], reported?: ReportedChanges): MergeGate {
  const reasons: string[] = [];
  const changed = files.reduce((total, file) => total + file.additions + file.deletions, 0);
  if (files.length >= MAX_LISTED_FILES) reasons.push(`${files.length}+ files changed: too large to merge without a human`);
  else if (reported && (reported.changedFiles !== files.length || reported.additions + reported.deletions !== changed)) {
    reasons.push(`the file list was incomplete: ${files.length} of ${reported.changedFiles} files read (${changed} of ${reported.additions + reported.deletions} changed lines)`);
  }
  const humanOnly = files
    .flatMap((file) => (file.previousPath ? [file.path, file.previousPath] : [file.path]))
    .filter((path, i, all) => all.indexOf(path) === i && HUMAN_ONLY_PATTERNS.some((pattern) => pattern.test(path)));
  if (humanOnly.length) {
    const shown = humanOnly.slice(0, MAX_NAMED_PATHS).map((path) => `\`${path}\``).join(", ");
    const more = humanOnly.length > MAX_NAMED_PATHS ? ` and ${humanOnly.length - MAX_NAMED_PATHS} more` : "";
    reasons.push(`touches files only a human may approve: ${shown}${more}`);
  }
  if (changed > MAX_CHANGED_LINES) reasons.push(`${changed} changed lines, over the ${MAX_CHANGED_LINES}-line ceiling`);
  return { ok: reasons.length === 0, reasons };
}

/**
 * Strips terminal colour and cursor codes, which a reader of the report cannot use. GitHub's job logs, as gh prints them,
 * spell the escape byte in caret notation (`^[[39m`); raw output keeps the byte itself.
 */
const ANSI_CONTROL = /(?:\x1b|\^\[)\[[0-9;?]*[A-Za-z]/g;

/**
 * The end of a job log, cleaned for the report: ANSI codes removed first, so the length counts what the reader sees, then
 * the last `max` characters kept, since a failure is at the end. A cut log starts with a note saying so.
 */
export function logTail(text: string, max = CI_LOG_TAIL_CHARS): string {
  const plain = text.replace(ANSI_CONTROL, "");
  if (plain.length <= max) return plain;
  const note = "[... truncated ...]\n";
  return note + plain.slice(plain.length - (max - note.length));
}

/** A head that no check reported on for this long probably has no workflow for it (path filters, a merge conflict, no CI). */
export const NO_CHECKS_AFTER_MS = 10 * 60_000;

/** A check that has not started (queued, waiting for a runner) for this long on one head is stuck. */
export const STUCK_QUEUED_MS = 30 * 60_000;

/** A check that has been running for this long is stuck: a hung run, not a slow one. */
export const STUCK_RUNNING_MS = 90 * 60_000;

const NOT_RUNNING = /^(QUEUED|WAITING|PENDING|REQUESTED)$/i;

/** The pending checks that have been in their state longer than the limit of that state: queued for STUCK_QUEUED_MS, running for STUCK_RUNNING_MS. */
export function stuckChecks(pr: Pick<PrCi, "checks" | "headSince" | "pendingSince">, nowMs: number): CheckRow[] {
  return pr.checks.filter((check) => {
    if (check.bucket !== "pending") return false;
    const since = Date.parse(pr.pendingSince?.[check.name]?.since ?? pr.headSince);
    return nowMs - since > (check.startedAt === null || NOT_RUNNING.test(check.state) ? STUCK_QUEUED_MS : STUCK_RUNNING_MS);
  });
}

/**
 * The key the plugin uses to tell the lead about a PR's CI state once: a new head commit or a new verdict is news,
 * the same pair seen again is not. A pending head is news only when it has no checks (nochecks) or a check stuck (stuck);
 * otherwise it is just pending. A PR closed without merging is news of its own (closed).
 */
export function noticeKey(pr: Pick<PrCi, "headSha" | "verdict" | "checks" | "headSince" | "pendingSince"> & { state?: PrCi["state"] }, nowMs: number = Date.now()): string {
  if (pr.state === "closed") return `${pr.headSha}:closed`;
  if (pr.verdict === "pending") {
    if (pr.checks.length === 0) return `${pr.headSha}:nochecks`;
    if (stuckChecks(pr, nowMs).length) return `${pr.headSha}:stuck`;
  }
  return `${pr.headSha}:${pr.verdict}`;
}

/**
 * Whether the lead is owed a notice about this PR: a finished verdict, a head that stayed without checks for
 * NO_CHECKS_AFTER_MS, a stuck check, or a PR closed without merging while its checks still ran (it had some, and they were not finished). A pending PR whose checks
 * run normally is never told: nothing is asked of the lead. A merged PR is never told.
 */
export function noticeDue(pr: Pick<PrCi, "headSha" | "verdict" | "checks" | "headSince" | "pendingSince" | "notified"> & { state?: PrCi["state"] }, nowMs: number): boolean {
  if (pr.state === "merged") return false;
  const key = noticeKey(pr, nowMs);
  if (pr.state === "closed") return pr.verdict === "pending" && pr.checks.length > 0 && key !== pr.notified;
  if (pr.verdict === "pending") {
    if (key.endsWith(":nochecks") ? nowMs - Date.parse(pr.headSince) < NO_CHECKS_AFTER_MS : !key.endsWith(":stuck")) return false;
  }
  return key !== pr.notified;
}

/** What an instabox job that GitHub still shows as QUEUED did instead: "refused" or "failed" before it ran (gh.ts queueStatus). */
export type InstaboxStop = "refused" | "failed";

/** The log tail the plugin gives a failure it made from such a job; the notice names the cause from it. */
export const instaboxStopTail = (stop: InstaboxStop, reason: string): string => `instabox ${stop} the job: ${reason}`;

/** Whether a stored failure is an instabox stop (see instaboxStopTail), and which. */
export function instaboxStopOf(failure: CiFailure | null): InstaboxStop | null {
  const m = failure ? /^instabox (refused|failed) the job: /.exec(failure.logTail) : null;
  return m ? (m[1] as InstaboxStop) : null;
}
