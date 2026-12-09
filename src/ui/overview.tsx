// The overview of every live team session, for the browser view (`/<token>/`): one card per session with its team,
// workspace, state, a brief waiting for the person, its run's progress and its members, each linking to the run's
// report. It refreshes when the worker reports a change and every few seconds for the agents' live states.
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import type { OverviewView, SessionOverview } from "../shared/views";
import { t } from "./i18n";
import { AgentAvatar, Badge, Button, Empty, Icon, Spinner, stateTone, TONE, useNow } from "./kit";
import { ciCounts } from "./ci";
import { call, onChanged } from "./orca";
import { agoText, liveText } from "./run/common";

/** How often the live states are read again when nothing in the runs changed. */
const POLL_MS = 10_000;

function focusAgent(terminalId: string) {
  call("focus", { terminalId }).catch((error) => console.warn("[ensemble] focus failed", error));
}

function App() {
  const [view, setView] = useState<OverviewView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(10_000);
  const latest = useRef(0);
  const load = useCallback(() => {
    // Only the newest read is shown: a slow answer must not replace a newer one.
    const request = ++latest.current;
    call("overview", {}).then((next) => {
      if (request !== latest.current) return;
      setView(next);
      setError(null);
    }, (reason: unknown) => {
      if (request === latest.current) setError(String(reason));
    });
  }, []);
  useEffect(() => {
    load();
    const stop = onChanged(() => load());
    const timer = setInterval(load, POLL_MS);
    return () => {
      stop();
      clearInterval(timer);
    };
  }, [load]);

  return (
    <div className="r-root">
      <header className="r-head">
        <div className="r-head-main">
          <span className="r-head-icon" style={{ "--c": "var(--c-tasks)" } as CSSProperties}><Icon name="layers" size={20} /></span>
          <div className="grow" style={{ minWidth: 0 }}>
            <h1 className="r-title">{t("overview.title")}</h1>
            <div className="small muted">{t("overview.hint")}</div>
          </div>
        </div>
      </header>
      {error ? (
        <div className="r-callout" style={{ "--tone": "var(--bad)" } as CSSProperties}>
          <Icon name="alert" size={15} />
          <div className="grow">{t("overview.error", { error })}</div>
          <Button size="sm" icon="refresh" onClick={load}>{t("app.retry")}</Button>
        </div>
      ) : null}
      {!view && !error ? <div className="r-center full"><Spinner /> <span className="muted">{t("overview.loading")}</span></div> : null}
      {view && !view.sessions.length ? <div className="r-center full"><Empty icon="users">{t("overview.none")}</Empty></div> : null}
      {view?.sessions.length ? <div className="o-grid">{view.sessions.map((session) => <SessionCard key={session.terminalId} session={session} now={now} />)}</div> : null}
    </div>
  );
}

function SessionCard({ session, now }: { session: SessionOverview; now: number }) {
  const { run } = session;
  const total = run ? run.tasks.todo + run.tasks.doing + run.tasks.done : 0;
  const tone = stateTone(session.state);
  return (
    <section className="r-panel o-card">
      <div className="o-card-head">
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="o-card-title ellipsis" title={session.teamTitle}>{session.teamTitle}</div>
          <div className="tiny muted ellipsis">{session.workspaceName} · {t("overview.started", { ago: agoText(session.createdAt, now) })}</div>
        </div>
        <button type="button" className="r-status active o-lead" style={{ "--tone": tone } as CSSProperties} onClick={() => focusAgent(session.terminalId)} title={t("overview.focus")}>
          <span className={`dot${session.state === "working" ? " live" : ""}`} style={{ "--tone": tone } as CSSProperties} />
          {t("flow.lead")} · {liveText(session.state)}
        </button>
      </div>
      <div className="row wrap" style={{ "--gap": "6px" } as CSSProperties}>
        <Badge tone="var(--c-tasks)">{t(`mode.${session.mode}`)}</Badge>
        {run ? <Badge>{t("overview.round", { round: run.round, rounds: run.rounds })}</Badge> : null}
        {session.runCount > 1 ? <Badge>{t("overview.runs", { count: session.runCount })}</Badge> : null}
      </div>
      {session.briefWaiting ? (
        <div className="r-callout" style={{ "--tone": "var(--c-brief)" } as CSSProperties}>
          <Icon name="clipboard" size={14} />
          <div className="grow small">{t("overview.briefWaiting", { title: session.briefWaiting })}</div>
        </div>
      ) : null}
      {run ? (
        <div className="stack" style={{ "--gap": "6px" } as CSSProperties}>
          <div className="small ellipsis" title={run.title}><span className={`dot${run.status === "active" ? " live" : ""}`} style={{ "--tone": run.status === "active" ? TONE.working : TONE.idle, display: "inline-block", marginRight: 6 } as CSSProperties} />{run.title}</div>
          <div className="o-progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={run.tasks.done}>
            <span className="o-progress-done" style={{ width: total ? `${(run.tasks.done / total) * 100}%` : "0%" }} />
            <span className="o-progress-doing" style={{ width: total ? `${(run.tasks.doing / total) * 100}%` : "0%" }} />
          </div>
          {run.ci ? <div className="tiny" style={{ color: run.ci.red ? TONE.attention : run.ci.pending ? TONE.working : TONE.done }}><Icon name="git-pull-request" size={11} /> {ciCounts(run.ci)}</div> : null}
          <div className="row between tiny muted">
            <span>{t("overview.tasks", { done: run.tasks.done, total })}{run.tasks.doing ? ` · ${t("overview.doing", { count: run.tasks.doing })}` : ""}</span>
            <span>{t("overview.updated", { ago: agoText(run.updatedAt, now) })}</span>
          </div>
        </div>
      ) : <div className="r-empty-line">{t("overview.noRun")}</div>}
      {session.members.length ? (
        <div className="o-members">
          {session.members.map((member) => (
            <span key={member.role} className="o-member" title={member.model ? `${member.agent} · ${member.model}` : member.agent}>
              <AgentAvatar agent={member.agent} model={member.model} size={18} />
              <span className="ellipsis">{member.role}</span>
              <span className={`dot${member.state === "working" ? " live" : ""}`} style={{ "--tone": stateTone(member.state) } as CSSProperties} />
            </span>
          ))}
        </div>
      ) : null}
      {run ? <a className="r-link" href={`report/${encodeURIComponent(run.id)}`}>{t("overview.openReport")} <Icon name="right" size={12} /></a> : null}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
