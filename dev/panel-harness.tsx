// Renders the panel's member cards of a fixture run, each with the PR its worktree has: ?run=<id>&width=360
import { createRoot } from "react-dom/client";
import type { RunDetail } from "../src/shared/views";
import type { LeadView } from "../src/shared/views";
import { Members } from "../src/ui/panel/session";
import { overviewOf } from "../src/ui/run/common";

const params = new URLSearchParams(location.search);
const runId = params.get("run") ?? "";
const width = Number(params.get("width") ?? 360);

function Harness() {
  const fixture = (window as unknown as { __FIXTURES: Record<string, RunDetail> }).__FIXTURES[runId];
  if (!fixture) return <div className="pad">No fixture {runId}</div>;
  const run = overviewOf(fixture);
  const lead = {
    run,
    members: run.members.map((member) => ({
      terminalId: member.agentId, role: member.role, title: member.title, agent: member.agent ?? "claude", model: member.model ?? undefined, state: member.state === "working" ? "working" : "done",
      worktree: { name: `${member.role}-timeouts`, branch: `feat/${member.role}-timeouts`, path: `/work/${member.role}`, removed: member.title === "docs", issue: { number: 300 + member.role.length, url: "https://github.com/MRCORD/fudis-web/issues/301" }, pr: member.pr },
    })),
  } as unknown as LeadView;
  return (
    <div style={{ width, margin: 16, border: "1px solid var(--border)", borderRadius: 10, padding: 12 }}>
      <Members lead={lead} />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
