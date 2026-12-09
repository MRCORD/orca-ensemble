// How a followed PR reads in text: one line in the lead's `agent-team status` and in `orca-ensemble report`, the same for both.
import type { PrCiView } from "../shared/ci";

const VERDICT = {
  en: { pending: "checks running", pass: "checks passed", fail: "checks failed", infra: "checks failed for the machine's reasons" },
  zh: { pending: "检查进行中", pass: "检查通过", fail: "检查失败", infra: "检查失败（机器原因）" },
} as const;

/** The checks as a count: how many passed (or were skipped), still run, or failed. */
function checksSummary(pr: PrCiView, zh: boolean): string {
  const total = pr.checks.length;
  if (!total) return zh ? "还没有检查上报" : "no checks reported yet";
  const passed = pr.checks.filter((check) => check.bucket === "pass" || check.bucket === "skipping").length;
  const running = pr.checks.filter((check) => check.bucket === "pending").length;
  const failed = total - passed - running;
  const parts = [zh ? `${passed}/${total} 通过` : `${passed}/${total} passed`];
  if (running) parts.push(zh ? `${running} 进行中` : `${running} running`);
  if (failed) parts.push(zh ? `${failed} 失败` : `${failed} failed`);
  return parts.join(zh ? "，" : ", ");
}

/** `#12 checks failed (2/3 passed, 1 failed) · failed at job Tests, step Run tests · https://…`; a merged or closed PR says so. */
export function prText(pr: PrCiView, zh: boolean): string {
  const sep = " · ";
  const parts = [`#${pr.number}${pr.draft ? (zh ? "（草稿）" : " (draft)") : ""}`];
  if (pr.state !== "open") {
    parts[0] += ` ${pr.state === "merged" ? (zh ? "已合并" : "merged") : zh ? "已关闭" : "closed"}`;
  } else {
    parts[0] += ` ${VERDICT[zh ? "zh" : "en"][pr.verdict]} (${checksSummary(pr, zh)})`;
    if (pr.queue) parts.push(zh ? `等待：${pr.queue}` : `waiting: ${pr.queue}`);
    if (pr.failure) parts.push(zh ? `失败于作业 ${pr.failure.job}${pr.failure.step ? `，步骤 ${pr.failure.step}` : ""}` : `failed at job ${pr.failure.job}${pr.failure.step ? `, step ${pr.failure.step}` : ""}`);
    if (pr.reran) parts.push(zh ? "插件已重跑一次" : "the plugin reran it once");
    if (pr.humanMerge) parts.push(zh ? `必须由人合并：${pr.humanMerge.join("；")}` : `a human must merge: ${pr.humanMerge.join("; ")}`);
  }
  parts.push(pr.url);
  return parts.join(sep);
}

/** The same, led by the member that owns the PR. */
export const prLine = (title: string, pr: PrCiView, zh: boolean): string => `${title}: ${prText(pr, zh)}`;
