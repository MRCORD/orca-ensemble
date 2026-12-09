import { describe, expect, it } from "vitest";
import { CI_LOG_TAIL_CHARS, classifyFailure, gateMerge, logTail, instaboxStopOf, instaboxStopTail, noticeDue, noticeKey, NO_CHECKS_AFTER_MS, STUCK_AFTER_MS, verdictOf, type ChangedFile, type CheckBucket, type CheckRow } from "../src/shared/ci";

const STATES: Record<CheckBucket, string> = { pass: "SUCCESS", fail: "FAILURE", pending: "IN_PROGRESS", skipping: "SKIPPED", cancel: "CANCELLED" };
const check = (bucket: CheckBucket, name = "Validate & Test"): CheckRow => ({
  name, workflow: "CI", bucket, state: STATES[bucket], link: "https://github.com/MRCORD/app/actions/runs/42", startedAt: null, completedAt: null,
});
const file = (path: string, additions = 10, deletions = 2): ChangedFile => ({ path, additions, deletions });

describe("verdictOf", () => {
  it("is pending while no check has reported", () => {
    expect(verdictOf([])).toBe("pending");
  });

  it("passes when every check passed or was skipped", () => {
    expect(verdictOf([check("pass"), check("skipping", "Deploy")])).toBe("pass");
  });

  it("fails when a check failed", () => {
    expect(verdictOf([check("pass"), check("fail", "Run the tests")])).toBe("fail");
  });

  it("fails when a check was cancelled", () => {
    expect(verdictOf([check("pass"), check("cancel")])).toBe("fail");
  });

  it("stays pending while another check still runs, so the lead does not act on a failure that may be the machine's", () => {
    expect(verdictOf([check("fail", "Run the tests"), check("pending", "Typecheck")])).toBe("pending");
  });
});

describe("classifyFailure", () => {
  const testFailure = {
    conclusion: "failure",
    failedSteps: ["Run the tests"],
    logTail: "FAIL  tests/cart.test.ts > total\nAssertionError: expected 3 to equal 4",
    queueReason: null,
  };

  it("reads a failing test step as the change's own failure", () => {
    expect(classifyFailure(testFailure)).toBe("test");
  });

  it.each(["timed_out", "startup_failure"])("reads a %s job as infra", (conclusion) => {
    expect(classifyFailure({ ...testFailure, conclusion })).toBe("infra");
  });

  it("reads a cancelled job as infra only when no step after the setup failed or was cancelled", () => {
    expect(classifyFailure({ ...testFailure, conclusion: "cancelled", failedSteps: [] })).toBe("infra");
    expect(classifyFailure({ ...testFailure, conclusion: "cancelled", failedSteps: ["Set up job"] })).toBe("infra");
    // A step cut off by `timeout-minutes` is a hung test: the code's.
    expect(classifyFailure({ ...testFailure, conclusion: "cancelled", failedSteps: ["Run the tests"] })).toBe("test");
    expect(classifyFailure({ ...testFailure, conclusion: "cancelled", failedSteps: ["Run the tests"], logTail: "The runner has received a shutdown signal" })).toBe("infra");
  });

  it("reads a job that never reached a step as infra", () => {
    expect(classifyFailure({ ...testFailure, failedSteps: [] })).toBe("infra");
  });

  it("reads a failure of runner setup alone as infra", () => {
    expect(classifyFailure({ ...testFailure, failedSteps: ["Set up job"] })).toBe("infra");
  });

  it("reads a job still waiting for a runner as infra, even if a test step failed", () => {
    expect(classifyFailure({ ...testFailure, queueReason: "starts per hour limit reached" })).toBe("infra");
  });

  it("reads a runner that lost its host mid-job as infra, even if a test step failed", () => {
    const log = "Running tests...\nThe runner has received a shutdown signal\n";
    expect(classifyFailure({ ...testFailure, logTail: log })).toBe("infra");
  });

  it("reads a full disk on the runner as infra", () => {
    expect(classifyFailure({ ...testFailure, logTail: "ENOSPC: No space left on device, write" })).toBe("infra");
  });
});

describe("gateMerge", () => {
  it("lets the lead merge an ordinary source change", () => {
    expect(gateMerge([file("src/cart/total.ts", 40, 12)])).toEqual({ ok: true, reasons: [] });
  });

  it("does not gate source files whose names only resemble protected ones", () => {
    expect(gateMerge([file("src/envelope.ts"), file("src/lockfile-utils.ts"), file("src/migrations-helper.ts")])).toEqual({ ok: true, reasons: [] });
  });

  it.each([
    "pnpm-lock.yaml",
    ".github/workflows/ci.yml",
    "packages/api/AGENTS.md",
    ".agents/teams/x.team.json",
    "scripts/deploy-prod.sh",
    "apps/web/.env.production",
    "db/migrations/0007_orders.sql",
    "apps/worker/wrangler.toml",
  ])("gates a change to %s", (path) => {
    const gate = gateMerge([file(path)]);
    expect(gate.ok).toBe(false);
    expect(gate.reasons[0]).toContain(`\`${path}\``);
  });

  it("gates a rename that moves a protected file away, not only one that lands on it", () => {
    const gate = gateMerge([{ path: "src/deps.ts", previousPath: "pnpm-lock.yaml", additions: 1, deletions: 1 }]);
    expect(gate.ok).toBe(false);
    expect(gate.reasons[0]).toContain("`pnpm-lock.yaml`");
  });

  it("names at most ten protected paths and counts the rest", () => {
    const files = Array.from({ length: 12 }, (_, i) => file(`.github/workflows/w${i}.yml`));
    const reason = gateMerge(files).reasons[0]!;
    expect(reason).toContain("`.github/workflows/w9.yml`");
    expect(reason).not.toContain("`.github/workflows/w10.yml`");
    expect(reason).toContain("and 2 more");
  });

  it("gates a change of more than 1500 changed lines", () => {
    expect(gateMerge([file("src/big.ts", 1000, 501)])).toEqual({
      ok: false,
      reasons: ["1501 changed lines, over the 1500-line ceiling"],
    });
  });

  it("allows a change of exactly 1500 changed lines", () => {
    expect(gateMerge([file("src/big.ts", 1000, 500)]).ok).toBe(true);
  });

  it("gates a PR of 3000 files, which GitHub cannot list in full", () => {
    const files = Array.from({ length: 3000 }, (_, i) => file(`src/f${i}.ts`, 0, 0));
    const gate = gateMerge(files);
    expect(gate.ok).toBe(false);
    expect(gate.reasons[0]).toContain("3000+ files changed");
  });

  it("allows 2999 files when they are all within the line ceiling", () => {
    const files = Array.from({ length: 2999 }, (_, i) => file(`src/f${i}.ts`, 0, 0));
    expect(gateMerge(files).ok).toBe(true);
  });

  it("reports both reasons when a change is protected and too large", () => {
    const gate = gateMerge([file("pnpm-lock.yaml", 1200, 400)]);
    expect(gate.reasons).toHaveLength(2);
  });
});

describe("logTail", () => {
  it("returns a short log unchanged", () => {
    expect(logTail("Error: boom\n")).toBe("Error: boom\n");
  });

  it("keeps the end of a long log, where the failure is, and says it was cut", () => {
    const text = `start\n${"x".repeat(CI_LOG_TAIL_CHARS * 2)}\nexpected 3 to equal 4\n`;
    const out = logTail(text);
    expect(out).toHaveLength(CI_LOG_TAIL_CHARS);
    expect(out.startsWith("[... truncated ...]\n")).toBe(true);
    expect(out.endsWith("expected 3 to equal 4\n")).toBe(true);
  });

  it("strips colour codes before it measures the log", () => {
    const colored = `\x1b[31m${"x".repeat(3995)}\x1b[0m`;
    expect(logTail(colored)).toBe("x".repeat(3995));
  });

  it("removes colour codes from a short log", () => {
    expect(logTail("\x1b[31mFAIL\x1b[0m tests/cart.test.ts")).toBe("FAIL tests/cart.test.ts");
  });
});

describe("noticeKey", () => {
  const cell = check("pass");
  const seen = "2026-12-08T10:00:00Z";
  const head = { headSha: "a1b2c3", headSince: seen };
  it("changes with the verdict or the head commit, so each new state is announced once", () => {
    const first = noticeKey({ ...head, verdict: "pending", checks: [cell] }, Date.parse(seen));
    expect(first).toBe("a1b2c3:pending");
    expect(noticeKey({ ...head, verdict: "pass", checks: [cell] })).not.toBe(first);
    expect(noticeKey({ ...head, headSha: "d4e5f6", verdict: "pending", checks: [cell] }, Date.parse(seen))).not.toBe(first);
  });

  it("names a pending head without checks apart, so its notice is its own", () => {
    expect(noticeKey({ ...head, verdict: "pending", checks: [] })).toBe("a1b2c3:nochecks");
  });

  it("names a head with a check pending over 45 minutes apart", () => {
    const running = { ...head, verdict: "pending" as const, checks: [check("pending")] };
    expect(noticeKey(running, Date.parse(seen) + STUCK_AFTER_MS)).toBe("a1b2c3:pending");
    expect(noticeKey(running, Date.parse(seen) + STUCK_AFTER_MS + 1)).toBe("a1b2c3:stuck");
  });
});

describe("noticeDue", () => {
  const seen = "2026-12-08T10:00:00Z";
  const at = (ms: number) => Date.parse(seen) + ms;
  const head = { headSha: "a1b2c3", headSince: seen, notified: null };

  it("tells a finished head once", () => {
    const done = { ...head, verdict: "fail" as const, checks: [check("fail")] };
    expect(noticeDue(done, at(0))).toBe(true);
    expect(noticeDue({ ...done, notified: noticeKey(done) }, at(0))).toBe(false);
  });

  it("does not tell a pending head whose checks run, until one is stuck, and then once", () => {
    const running = { ...head, verdict: "pending" as const, checks: [check("pending")] };
    expect(noticeDue(running, at(STUCK_AFTER_MS - 1000))).toBe(false);
    expect(noticeDue(running, at(STUCK_AFTER_MS + 1000))).toBe(true);
    expect(noticeDue({ ...running, notified: `${running.headSha}:stuck` }, at(3 * 3600_000))).toBe(false);
  });

  it("tells a head without checks only after the wait, once", () => {
    const none = { ...head, verdict: "pending" as const, checks: [] };
    expect(noticeDue(none, at(NO_CHECKS_AFTER_MS - 1))).toBe(false);
    expect(noticeDue(none, at(NO_CHECKS_AFTER_MS))).toBe(true);
    expect(noticeDue({ ...none, notified: noticeKey(none) }, at(NO_CHECKS_AFTER_MS * 2))).toBe(false);
  });
});

describe("instaboxStopOf", () => {
  it("reads the stop a failure was made from, and nothing in an ordinary log", () => {
    const failure = (logTail: string) => ({ runId: 0, job: "Tests", step: null, link: "", logTail });
    expect(instaboxStopOf(failure(instaboxStopTail("refused", "starts per hour limit reached")))).toBe("refused");
    expect(instaboxStopOf(failure(instaboxStopTail("failed", "")))).toBe("failed");
    expect(instaboxStopOf(failure("FAIL a.test.ts\ninstabox refused the job: x"))).toBeNull();
    expect(instaboxStopOf(null)).toBeNull();
  });
});

describe("gateMerge against what GitHub reports", () => {
  const some = [file("src/a.ts", 3, 1), file("src/b.ts", 2, 0)];

  it("gates a file list that is shorter than the PR, whatever its files are", () => {
    const gate = gateMerge(some, { changedFiles: 120, additions: 400, deletions: 20 });
    expect(gate.ok).toBe(false);
    expect(gate.reasons[0]).toMatch(/file list was incomplete: 2 of 120 files/);
  });

  it("gates a list whose changed lines do not add up", () => {
    expect(gateMerge(some, { changedFiles: 2, additions: 9, deletions: 1 }).reasons[0]).toMatch(/incomplete/);
  });

  it("passes a list that adds up", () => {
    expect(gateMerge(some, { changedFiles: 2, additions: 5, deletions: 1 })).toEqual({ ok: true, reasons: [] });
  });

  it("gates a rename out of a human-only folder", () => {
    const gate = gateMerge([{ path: "docs/ci.yml", previousPath: ".github/workflows/ci.yml", additions: 0, deletions: 0 }], { changedFiles: 1, additions: 0, deletions: 0 });
    expect(gate.ok).toBe(false);
    expect(gate.reasons[0]).toContain(".github/workflows/ci.yml");
  });
});
