import { describe, expect, it } from "vitest";
import { createRun } from "../src/shared/collab";
import { LEAD_TOOLS, TEAM_BIN, type TeamMode } from "../src/shared/modes";
import * as en from "../src/shared/prompt";
import * as zh from "../src/shared/prompt-zh";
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
    for (const needle of ["`worktree`", "`base`", "`origin/main`", "`issue`", "**URL**", "`paths`", "gh pr checks <pr> --watch", "Validate & Test", "Closes #<issue>", "code-reviewer", "silent-failure-hunter", "agent-team release"]) expect(flow, needle).toContain(needle);
    const chinese = zh.orchestratorPrompt(teamIn(mode), "web");
    const zhFlow = chinese.slice(chinese.indexOf(FLOW.zh), chinese.indexOf("## 团队模式"));
    expect(zhFlow).toMatch(/\n1\. [\s\S]*\n2\. [\s\S]*\n3\. [\s\S]*\n4\. [\s\S]*\n5\. [\s\S]*\n6\. /);
    for (const needle of ["`worktree`", "`base`", "`origin/main`", "`issue`", "**URL**", "`paths`", "gh pr checks <pr> --watch", "Validate & Test", "Closes #<issue>", "code-reviewer", "silent-failure-hunter", "agent-team release"]) expect(zhFlow, needle).toContain(needle);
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
