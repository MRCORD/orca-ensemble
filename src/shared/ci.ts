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
  /** `${headSha}:${verdict}` last told to the lead: each finished head is told once. */
  notified: string | null;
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
