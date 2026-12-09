import { describe, expect, it } from "vitest";
import { createRun } from "../src/shared/collab";
import { LEAD_TOOLS, TEAM_BIN, type TeamMode } from "../src/shared/modes";
import * as en from "../src/shared/prompt";
import * as zh from "../src/shared/prompt-zh";
import type { PrCi } from "../src/shared/ci";
import { checkTeam, type Team } from "../src/shared/team";

function teamIn(mode: TeamMode): Team {
  const result = checkTeam({ version: 1, name: "web", mode, lead: { agent: "claude", model: "opus" }, roles: [], candidates: [{ name: "fast", agent: "claude", model: "haiku", notes: "Good at small edits." }] });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.team;
}

const FLOW = { en: "## Several deliverables: epic flow", zh: "## 多个交付物：epic 流程" };
const WORKTREE = { path: "/work/auth-token", branch: "member/auth-token", issue: "https://github.com/MRCORD/orca-ensemble/issues/12" };

describe("the lead's epic flow", () => {
  it.each(["delegation", "auto"] as const)("is in the %s mode instructions, with its six steps and the fields they name", (mode) => {
    const text = en.orchestratorPrompt(teamIn(mode), "web");
    const flow = text.slice(text.indexOf(FLOW.en), text.indexOf("## Team mode"));
    expect(flow).toMatch(/\n1\. .*`gh`[\s\S]*\n2\. [\s\S]*at most 4[\s\S]*\n3\. [\s\S]*\n4\. [\s\S]*\n5\. [\s\S]*\n6\. /);
    for (const needle of ["`worktree`", "`base`", "`origin/main`", "`issue`", "**URL**", "`paths`", "Validate & Test", "Closes #<issue>", "code-reviewer", "silent-failure-hunter", "agent-team release"]) expect(flow, needle).toContain(needle);
    const chinese = zh.orchestratorPrompt(teamIn(mode), "web");
    const zhFlow = chinese.slice(chinese.indexOf(FLOW.zh), chinese.indexOf("## 团队模式"));
    expect(zhFlow).toMatch(/\n1\. [\s\S]*\n2\. [\s\S]*\n3\. [\s\S]*\n4\. [\s\S]*\n5\. [\s\S]*\n6\. /);
    for (const needle of ["`worktree`", "`base`", "`origin/main`", "`issue`", "**URL**", "`paths`", "Validate & Test", "Closes #<issue>", "code-reviewer", "silent-failure-hunter", "agent-team release"]) expect(zhFlow, needle).toContain(needle);
  });

  it("ends the turn after opening the PR and never waits for its checks", () => {
    const english = en.orchestratorPrompt(teamIn("delegation"), "web");
    const chinese = zh.orchestratorPrompt(teamIn("delegation"), "web");
    const step = (text: string, from: string, to: string) => text.slice(text.indexOf(from), text.indexOf(to));
    const enStep = step(english, "4. When a member reports", "5. After the merge");
    const zhStep = step(chinese, "4. 成员汇报后", "5. 合并之后");
    expect(enStep).toContain("and end your turn");
    expect(enStep).toContain("Never wait for them in `gh pr checks --watch`");
    expect(enStep).toContain(LEAD_TOOLS.send);
    expect(zhStep).toContain("结束你的回合");
    expect(zhStep).toContain("绝不要在 `gh pr checks --watch`");
    expect(zhStep).toContain(LEAD_TOOLS.send);
    for (const text of [english, chinese]) expect(text).not.toContain("gh pr checks <pr>");
  });

  it("names only commands the lead has", () => {
    const named = (text: string, from: string, to: string) => [...text.slice(text.indexOf(from), text.indexOf(to)).matchAll(new RegExp(`${TEAM_BIN} [a-z-]+`, "g"))].map((match) => match[0]);
    const team = teamIn("delegation");
    const english = en.orchestratorPrompt(team, "web");
    const chinese = zh.orchestratorPrompt(team, "web");
    for (const commands of [named(english, FLOW.en, "## Team mode"), named(chinese, FLOW.zh, "## 团队模式")]) {
      expect(commands).toContain(LEAD_TOOLS.delegate);
      expect(commands).toContain(LEAD_TOOLS.release);
      // The run is closed last, after the final release, so it doesn't stay active once the epic is done.
      expect(commands.at(-1)).toBe(LEAD_TOOLS.close);
      expect(commands.indexOf(LEAD_TOOLS.release)).toBeLessThan(commands.lastIndexOf(LEAD_TOOLS.close));
      for (const command of commands) expect(Object.values<string>(LEAD_TOOLS), command).toContain(command);
    }
  });

  it.each(["team", "none"] as const)("is not in the %s mode instructions", (mode) => {
    for (const text of [en.orchestratorPrompt(teamIn(mode), "web"), zh.orchestratorPrompt(teamIn(mode), "web")]) {
      expect(text).not.toContain(FLOW.en);
      expect(text).not.toContain(FLOW.zh);
      expect(text).not.toContain("Closes #<issue>");
      expect(text).not.toContain("gh pr checks");
    }
  });

  it("reviews every commit of a member's branch, not only those its report names", () => {
    const english = en.orchestratorPrompt(teamIn("delegation"), "web");
    const chinese = zh.orchestratorPrompt(teamIn("delegation"), "web");
    expect(english.slice(english.indexOf(FLOW.en), english.indexOf("## Team mode"))).toContain("`git log <base>..<branch>`");
    expect(chinese.slice(chinese.indexOf(FLOW.zh), chinese.indexOf("## 团队模式"))).toContain("`git log <base>..<branch>`");
  });
});

describe("the lead's delegation rules", () => {
  it.each(["delegation", "auto"] as const)("say Orca's orchestration mail is the same report as the plugin's, in %s mode", (mode) => {
    for (const text of [en.orchestratorPrompt(teamIn(mode), "web"), zh.orchestratorPrompt(teamIn(mode), "web")]) {
      const rules = text.slice(text.indexOf("## Delegation mode") >= 0 ? text.indexOf("## Delegation mode") : text.indexOf("## 委派模式"));
      expect(rules).toContain("orca orchestration check");
      expect(rules).toContain(LEAD_TOOLS.wait);
    }
  });
});

describe("the member rules of a worktree task", () => {
  it("come with the worktree header, in both languages", () => {
    const english = en.worktreeHeader(WORKTREE);
    expect(english).toContain("Your worktree: `/work/auth-token`");
    for (const rule of ["Commit on this branch; don't push and don't open a PR.", "Work only in this worktree.", "Run only the checks for the files you changed", "never the whole suite", "The lead pushes and opens the PR after review.", "Commit all your work before you report, then report the branch, your commits, the checks you ran and their results, and anything you did not do.", "report again with the new commits"]) expect(english, rule).toContain(rule);
    const chinese = zh.worktreeHeader(WORKTREE);
    for (const rule of ["在这个分支上提交；不要推送，也不要创建 PR。", "只在这个工作树里工作。", "只运行与你改动的文件相关的检查", "绝不运行整个测试套件", "审查之后由协调器推送并创建 PR。", "汇报前先提交全部工作", "带上新的提交再汇报一次"]) expect(chinese, rule).toContain(rule);
  });

  it("are not in what a member without a worktree gets", () => {
    const team = teamIn("delegation");
    const role = { name: "api", folders: ["src/api"], instructions: "" };
    const run = createRun({ id: "R1A2B3C4D", leadAgentId: "lead", workspaceId: "w", mode: "delegation", title: "r", now: "2026-12-04T00:00:00.000Z" });
    for (const text of [en.memberSystemPrompt(team, role), en.delegationTaskPrompt(run, "Write the schema."), en.roleHeader(role)]) {
      expect(text).not.toContain("Work only in this worktree");
      expect(text).not.toContain("this worktree");
    }
    for (const text of [zh.memberSystemPrompt(team, role), zh.delegationTaskPrompt(run, "Write the schema."), zh.roleHeader(role)]) {
      expect(text).not.toContain("只在这个工作树里工作");
      expect(text).not.toContain("工作树");
    }
  });
});

function pr(over: Partial<PrCi>): PrCi {
  return { number: 7, url: "https://github.com/MRCORD/app/pull/7", repo: "MRCORD/app", headSha: "abcdef1234567890", state: "open", draft: false, checks: [], verdict: "pass", queue: null, failure: null, gate: null, rerunSha: null, notified: null, headSince: "2026-12-08T00:00:00.000Z", checkedAt: "2026-12-08T00:00:00.000Z", ...over };
}
const FAILURE = { runId: 555, job: "Checks", step: "Run tests", link: "https://github.com/MRCORD/app/actions/runs/555/job/1", logTail: "FAIL a.test.ts\nexpected 1" };

describe.each([["en", en], ["zh", zh]] as const)("the CI notice of a PR in %s", (_language, prompts) => {
  const notice = (item: Partial<PrCi>) => prompts.ciNoticePrompt([{ title: "auth", branch: "member/auth", pr: pr(item) }]);

  it("tells the lead to merge a green PR and release the member's worktree", () => {
    for (const gate of [null, { ok: true, reasons: [] }]) {
      const text = notice({ verdict: "pass", gate });
      expect(text).toContain("abcdef1");
      expect(text).not.toContain("abcdef12");
      expect(text).toContain("https://github.com/MRCORD/app/pull/7");
      expect(text).toContain(LEAD_TOOLS.release);
    }
  });

  it("lists why a human must merge a gated green PR, and does not offer the release command", () => {
    const text = notice({ verdict: "pass", gate: { ok: false, reasons: ["touches pnpm-lock.yaml", "1800 changed lines"] } });
    expect(text).toContain("- touches pnpm-lock.yaml");
    expect(text).toContain("- 1800 changed lines");
    expect(text).not.toContain(LEAD_TOOLS.release);
    expect(text).toMatch(prompts === en ? /Don't merge it/ : /不要合并/);
  });

  it("gives a red PR's job, step, link and log, fenced even when the log has backticks", () => {
    const text = notice({ verdict: "fail", failure: { ...FAILURE, logTail: "before\n```ts\ncode\n````\nafter" } });
    expect(text).toContain("Checks");
    expect(text).toContain("Run tests");
    expect(text).toContain(FAILURE.link);
    expect(text).toContain("\n`````\nbefore\n```ts\ncode\n````\nafter\n`````\n");
    expect(text).toContain(LEAD_TOOLS.send);
    expect(text).toContain("auth");
  });

  it("leaves the step out when the failure has none", () => {
    expect(notice({ verdict: "fail", failure: { ...FAILURE, step: null } })).not.toContain("null");
  });

  it("tells a failed rerun from a rerun the plugin could not make", () => {
    const again = notice({ verdict: "infra", failure: FAILURE, rerunSha: "abcdef1234567890", rerunRuns: [555] });
    const refused = notice({ verdict: "infra", failure: FAILURE, rerunSha: null });
    expect(again).not.toContain("gh run rerun");
    expect(refused).toContain("gh run rerun 555 --failed");
    for (const text of [again, refused]) expect(text).toContain(FAILURE.link);
  });

  it("says why when instabox refused the job: no automatic rerun, the cause named, cancel the stuck run first", () => {
    const refused = { ...FAILURE, step: null, logTail: "instabox refused the job: starts per hour limit reached" };
    const text = notice({ verdict: "infra", failure: refused });
    expect(text).toContain("starts per hour limit reached");
    expect(text).toContain("gh run cancel 555");
    expect(text).toContain("gh run rerun 555 --failed");
    expect(text.indexOf("gh run cancel")).toBeLessThan(text.indexOf("gh run rerun"));
    expect(text).toContain(prompts === en ? "refused" : "拒绝");
  });

  it("never prints run 0 for a refused job: it gives the PR's checks link", () => {
    const text = notice({ verdict: "infra", failure: { ...FAILURE, runId: 0, step: null, logTail: "instabox refused the job: limit" } });
    expect(text).not.toMatch(/gh run (cancel|rerun) 0/);
    expect(text).toContain("https://github.com/MRCORD/app/pull/7/checks");
  });

  it("tells the stuck checks by name and age, not the ones that just run, and says to look before cancelling", () => {
    const check = (name: string, state: string, startedAt: string | null) => ({ name, workflow: "CI", bucket: "pending" as const, state, link: "", startedAt, completedAt: null });
    const old = new Date(Date.now() - 40 * 60_000).toISOString();
    const fresh = new Date(Date.now() - 2 * 60_000).toISOString();
    const text = notice({
      verdict: "pending",
      queue: "starts per hour limit reached",
      checks: [check("Checks", "QUEUED", null), check("Lint", "QUEUED", null)],
      pendingSince: { Checks: { state: "QUEUED", since: old }, Lint: { state: "QUEUED", since: fresh } },
    });
    expect(text).toMatch(prompts === en ? /Checks \(queued 40 min\)/ : /Checks（排队 40 分钟）/);
    expect(text).not.toContain("Lint");
    expect(text).toContain("starts per hour limit reached");
    expect(text).toMatch(prompts === en ? /before cancelling anything: it may just be slow/ : /不要急着取消/);
    expect(text).not.toMatch(/path filters|路径过滤/);
  });

  it("says gh's own message when it refused the plugin's rerun", () => {
    const text = notice({ verdict: "infra", failure: FAILURE, rerunError: "run 555 cannot be rerun; its workflow file may be broken" });
    expect(text).toContain("run 555 cannot be rerun; its workflow file may be broken");
    expect(text).toContain("gh run rerun 555 --failed");
  });

  it("tells a PR that was closed without merging while its checks ran", () => {
    const text = notice({ state: "closed", verdict: "pending" });
    expect(text).toContain("pull/7");
    expect(text).toMatch(prompts === en ? /closed without merging/ : /被关闭，没有合并/);
  });

  it("tells which members reported and have no PR, in which repositories", () => {
    const text = prompts.ciNoPrPrompt([{ title: "auth", branch: "member/auth", repos: ["MRCORD/app", "me/app-fork"] }]);
    expect(text).toContain("member/auth");
    expect(text).toContain("MRCORD/app");
    expect(text).toContain("me/app-fork");
  });

  it("tells a head that no check reported on, and never claims the checks are running", () => {
    const text = notice({ verdict: "pending", checks: [] });
    expect(text).toContain("abcdef1");
    expect(text).toMatch(prompts === en ? /path filters/ : /路径过滤/);
    expect(text).not.toMatch(/still running|仍在运行/);
  });

  it("tells the lead which branches' CI can't be followed, and what to do", () => {
    const text = prompts.ciBlockedPrompt([{ title: "auth", branch: "member/auth", message: "gh is not signed in" }, { title: "docs", branch: "member/docs", message: "HTTP 403 SAML" }]);
    expect(text).toContain("gh is not signed in");
    expect(text).toContain("HTTP 403 SAML");
    expect(text).toContain("member/docs");
    expect(text).toContain("gh pr checks <pr>");
  });

  it("covers several PRs in one message", () => {
    const text = prompts.ciNoticePrompt([
      { title: "auth", branch: "member/auth", pr: pr({ verdict: "pass" }) },
      { title: "docs", branch: "member/docs", pr: pr({ number: 8, url: "https://github.com/MRCORD/app/pull/8", verdict: "fail", failure: FAILURE }) },
    ]);
    expect(text).toContain("pull/7");
    expect(text).toContain("pull/8");
    expect(text).toContain("2");
  });
});
