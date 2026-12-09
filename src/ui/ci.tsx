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

/** Why a member's PR can't be followed, in the warning tone: gh missing or signed out, no access, an error that repeats. */
export function CiError({ error }: { error: string }) {
  return (
    <span className="row" style={{ "--gap": "6px", color: TONE.working } as CSSProperties} title={error}>
      <Icon name="alert" size={12} />
      <span className="tiny ellipsis grow">{t("ci.error", { error })}</span>
    </span>
  );
}

/**
 * The compact PR line of a member card in the panel: number, status, and what waits or failed; or, when the PR can't be
 * followed, why (the PR, if there is one, is what it was when the plugin last read it). The report has the rest.
 */
export function PrLine({ pr, ciError }: { pr: PrCiView | null; ciError?: string | null }) {
  const note = pr ? prNote(pr) : null;
  return (
    <span className="row" style={{ "--gap": "6px", paddingLeft: 30, flexWrap: "wrap" } as CSSProperties}>
      {pr ? (
        <>
          <Icon name="git-pull-request" size={12} style={{ color: STATUS_TONE[prStatus(pr)] }} />
          <ExtLink url={pr.url} className="tiny strong">{`#${pr.number}`}</ExtLink>
          <StatusChip pr={pr} />
          {pr.draft && pr.state === "open" ? <span className="tiny muted">{t("ci.state.draft")}</span> : null}
          {note ? <span className="tiny muted ellipsis grow" title={pr.humanMerge ? pr.humanMerge.join("; ") : note}>{note}</span> : null}
        </>
      ) : null}
      {ciError ? <CiError error={ciError} /> : null}
    </span>
  );
}

/** "CI: 2 running · 1 red": a run's PR counts for the sessions overview. */
export function ciCounts(ci: { pending: number; pass: number; red: number; merged: number; total: number }): string {
  const parts = [
    [ci.pending, "ci.count.running"],
    [ci.pass, "ci.count.green"],
    [ci.red, "ci.count.red"],
    [ci.merged, "ci.count.merged"],
  ] as const;
  const text = parts.flatMap(([count, key]) => (count ? [t(key, { count })] : [])).join(" · ");
  return t("ci.count.line", { counts: text || t("ci.count.none", { count: ci.total }) });
}
