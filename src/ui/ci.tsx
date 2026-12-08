// How a member's pull request and its CI read: the status word and color, the link to GitHub, a check's duration, and
// the one-line PR summary the panel's member cards show. The run report's CI page builds on these (run/pages.tsx).
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import type { CheckBucket, PrCiView } from "../shared/ci";
import { t } from "./i18n";
import { Badge, Dot, Icon, TONE } from "./kit";
import { orca } from "./orca";

/** What a PR stands at: it left review, or the verdict of its head commit's required checks. */
export type PrStatus = "merged" | "closed" | PrCiView["verdict"];

export const prStatus = (pr: PrCiView): PrStatus => (pr.state === "open" ? pr.verdict : pr.state);

export const STATUS_TONE: Record<PrStatus, string> = {
  merged: "var(--c-brief)",
  closed: TONE.idle,
  pending: TONE.working,
  pass: TONE.done,
  fail: TONE.attention,
  infra: "var(--info)",
};

export const BUCKET_TONE: Record<CheckBucket, string> = {
  pass: TONE.done,
  fail: TONE.attention,
  pending: TONE.working,
  skipping: TONE.idle,
  cancel: TONE.idle,
};

/** How long a check ran, or has been running: null before it started or when GitHub reports no times. */
export function checkTime(check: PrCiView["checks"][number], now: number): number | null {
  // GitHub reports a check that did not start with the zero date.
  const read = (at: string | null) => {
    const ms = at ? Date.parse(at) : NaN;
    return Number.isFinite(ms) && ms > Date.UTC(2000, 0, 1) ? ms : null;
  };
  const start = read(check.startedAt);
  if (start === null) return null;
  const end = read(check.completedAt) ?? (check.bucket === "pending" ? now : null);
  return end === null ? null : Math.max(0, end - start);
}

/** The text that says why a PR waits or needs a person, in the order of importance; null when there is nothing to say. */
export function prNote(pr: PrCiView): string | null {
  if (pr.state !== "open") return null;
  if (pr.humanMerge) return t("ci.humanMerge");
  if (pr.verdict === "pending" && pr.queue) return t("ci.queue", { reason: pr.queue });
  if ((pr.verdict === "fail" || pr.verdict === "infra") && pr.failure) return t("ci.failedIn", { job: pr.failure.job });
  return null;
}

/** A link to GitHub: Orca's own browser opening when the plugin runs inside Orca. */
export function ExtLink({ url, className, title, style, children }: { url: string; className?: string; title?: string; style?: CSSProperties; children: ReactNode }) {
  const open = (event: MouseEvent) => {
    const shell = orca().shell;
    if (!shell) return;
    event.preventDefault();
    void shell.openExternal(url);
  };
  return <a className={className} href={url} target="_blank" rel="noreferrer" title={title ?? url} style={style} onClick={open}>{children}</a>;
}

/** The status of a PR as a chip; a pending one pulses. */
export function StatusChip({ pr }: { pr: PrCiView }) {
  const status = prStatus(pr);
  return <Badge tone={STATUS_TONE[status]}>{status === "pending" ? <Dot tone={STATUS_TONE.pending} live /> : null}{t(`ci.status.${status}`)}</Badge>;
}

/** The compact PR line of a member card in the panel: number, status, and what waits or failed. The report has the rest. */
export function PrLine({ pr }: { pr: PrCiView }) {
  const note = prNote(pr);
  return (
    <span className="row" style={{ "--gap": "6px", paddingLeft: 30 } as CSSProperties}>
      <Icon name="git-pull-request" size={12} style={{ color: STATUS_TONE[prStatus(pr)] }} />
      <ExtLink url={pr.url} className="tiny strong">{`#${pr.number}`}</ExtLink>
      <StatusChip pr={pr} />
      {pr.draft && pr.state === "open" ? <span className="tiny muted">{t("ci.state.draft")}</span> : null}
      {note ? <span className="tiny muted ellipsis grow" title={pr.humanMerge ? pr.humanMerge.join("; ") : note}>{note}</span> : null}
    </span>
  );
}

/** "2 running · 1 red": a run's PRs counted for the sessions overview; null when it has none. */
export function ciCounts(prs: readonly PrCiView[]): string | null {
  if (!prs.length) return null;
  const open = (verdict: PrCiView["verdict"]) => prs.filter((pr) => pr.state === "open" && pr.verdict === verdict).length;
  const merged = prs.filter((pr) => pr.state === "merged").length;
  const parts = [
    [open("pending"), "ci.count.running"],
    [open("pass"), "ci.count.green"],
    [open("fail") + open("infra"), "ci.count.red"],
    [merged, "ci.count.merged"],
  ] as const;
  const text = parts.flatMap(([count, key]) => (count ? [t(key, { count })] : [])).join(" · ");
  return t("ci.count.line", { counts: text || t("ci.count.none", { count: prs.length }) });
}
