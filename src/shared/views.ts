// What the panel, the team editor and the run report get from the worker.
import type { PrCiView } from "./ci";
import type { RunEvent } from "./flow";
import type { CollabMode, PromptLanguage, TeamMode } from "./modes";
import type { Preset, Team } from "./team";

export interface RunView {
  id: string;
  mode: CollabMode;
  title: string;
  status: "active" | "closed";
  round: number;
  rounds: number;
  planApproval: boolean;
  language: PromptLanguage;
  createdAt: string;
  updatedAt: string;
  brief: { title: string; goal: string; acceptance: string[] } | null;
  members: { role: string; agentId: string; title: string; state: "working" | "done" | "attention" | "failed"; task: string; retired: boolean; agent: string | null; model: string | null; /** Its worktree branch's PR and CI, once the plugin found one. */ pr: PrCiView | null; /** Why its PR can't be followed (gh missing or signed out, no access, an error that repeats); null when it can. */ ciError: string | null }[];
  tasks: { id: string; title: string; role: string | null; state: "todo" | "doing" | "done" | "dropped"; ownerTitle: string | null; waitingOn: string[]; plan: "pending" | "approved" | "rejected" | null; sentBack: boolean }[];
  posts: { seq: number; round: number; author: string; kind: string; text: string; to: string[]; at: string }[];
  postCount: number;
  claims: { role: string; path: string }[];
  events: RunEvent[];
  batches: { round: number; title: string; packets: number; warnings: number; followUp: boolean; summarized: boolean }[];
}

export interface RunDetail {
  id: string;
  /** The lead's terminal. */
  leadAgentId: string;
  mode: CollabMode;
  title: string;
  reason: string;
  status: "active" | "closed";
  round: number;
  rounds: number;
  planApproval: boolean;
  language: PromptLanguage;
  createdAt: string;
  updatedAt: string;
  brief: { title: string; goal: string; requirements: string[]; acceptance: string[]; constraints: string[]; outOfScope: string[]; userConfirmation: string } | null;
  leadReadSeq: number;
  members: { role: string; agentId: string; title: string; state: "working" | "done" | "attention" | "failed"; task: string; result: string | null; collected: boolean; readSeq: number; inboxSeq: number; retired: boolean; dispatchedAt: string; agent: string | null; model: string | null; live: string | null; /** Its worktree branch's PR and CI, once the plugin found one. */ pr: PrCiView | null; /** Why its PR can't be followed (gh missing or signed out, no access, an error that repeats); null when it can. */ ciError: string | null }[];
  tasks: { id: string; title: string; detail: string; role: string | null; deps: string[]; waitingOn: string[]; files: string[]; state: "todo" | "doing" | "done" | "dropped"; owner: string | null; ownerTitle: string | null; result: string; plan: { text: string; status: "pending" | "approved" | "rejected"; feedback: string; delivered: boolean } | null; feedback: string; createdBy: string; updatedAt: string }[];
  posts: { seq: number; round: number; author: string; agentId: string; kind: string; text: string; to: string[]; files: string[]; at: string }[];
  claims: { role: string; agentId: string; path: string; at: string }[];
  events: RunEvent[];
  batches: { round: number; title: string; reason: string; at: string; taskIds: string[]; warnings: string[]; followUp: boolean; summary: string; summaryAt: string | null }[];
}

export interface PendingBriefView {
  brief: { title: string; goal: string; requirements: string[]; acceptance: string[]; constraints: string[]; outOfScope: string[] };
  roles: string[];
  rounds: number;
  planApproval: boolean;
  tasks: { title: string; detail: string; role: string | null; after: string[]; files: string[] }[];
  at: string;
  confirmed: boolean;
}

/** The child worktree a member was started in, as the panel shows it. */
export interface MemberWorktreeView {
  name: string;
  branch: string;
  path: string;
  /** The lead released the worktree after its work was merged; the folder may still be on disk. */
  removed: boolean;
  /** The task's issue: its number, and the link when the task gave a URL. */
  issue: { number: number | null; url: string | null } | null;
  /** The PR of the member's branch and its CI, once the plugin found one. */
  pr: PrCiView | null;
  /** Why the PR of this worktree can't be followed; null when it can. */
  ciError: string | null;
}

/** A lead session as the panel lists it. */
export interface LeadView {
  terminalId: string;
  workspaceId: string | null;
  workspaceName: string;
  path: string;
  teamTitle: string;
  source: string;
  team: Team;
  language: PromptLanguage;
  configured: TeamMode;
  override: TeamMode | null;
  locked: CollabMode | null;
  effective: TeamMode;
  state: "working" | "blocked" | "waiting" | "done" | "ended" | "unknown";
  createdAt: string;
  ended: boolean;
  roles: { name: string; candidate: string; agent: string; model?: string }[];
  members: { terminalId: string; role: string; title: string; agent: string; model?: string; state: string; worktree: MemberWorktreeView | null }[];
  pendingBrief: PendingBriefView | null;
  run: RunView | null;
  runCount: number;
  /** Worktrees of this lead's members that still exist: a session that ended leaves them for the user to remove. */
  worktrees: { name: string; branch: string; path: string }[];
}

/** A live session as the browser overview shows it: who, where, its state, what waits for the person, and its run. */
export interface SessionOverview {
  terminalId: string;
  teamTitle: string;
  workspaceName: string;
  state: LeadView["state"];
  mode: TeamMode;
  createdAt: string;
  /** The title of a brief waiting for the person's confirmation. */
  briefWaiting: string | null;
  members: { role: string; agent: string; model?: string; state: string }[];
  run: { id: string; title: string; status: RunView["status"]; round: number; rounds: number; updatedAt: string; tasks: Record<RunView["tasks"][number]["state"], number>; /** Its members' PRs: open ones by verdict (red: fail or infra), merged, and all; null when it has none. */ ci: { pending: number; pass: number; red: number; merged: number; total: number } | null } | null;
  runCount: number;
}

export interface OverviewView {
  sessions: SessionOverview[];
}

export interface ProjectView {
  id: string;
  name: string;
  path: string;
  kind: "git" | "folder";
  hostId: string;
  teams: { file: string; title: string; errors: string[]; mode: TeamMode | null }[];
}

export interface WorkspaceAgentView {
  terminalId: string;
  title: string | null;
  agent: string | null;
  state: string;
  role: "lead" | "member" | null;
}

export interface AppState {
  /** The focused workspace, with its agents. */
  focused: { workspaceId: string | null; name: string; branch: string; path: string | null; projectId: string | null; projectPath: string | null; projectName: string | null; projectKind: "git" | "folder" | null; agents: WorkspaceAgentView[] } | null;
  leads: LeadView[];
  /** Planner agents writing team files in the focused checkout, newest first. */
  planners: { terminalId: string; file: string; goal: string; status: "planning" | "done" | "failed"; errors: string[]; startedAt: string }[];
  projects: ProjectView[];
  presets: Preset[];
  settings: { language: "auto" | PromptLanguage; directive: boolean; defaultTeam: string };
  locale: string;
  pluginReady: { cli: boolean; problems: string[] };
}

export interface StartInput {
  /** A project (new worktree) or an existing workspace path. */
  projectPath?: string;
  workspacePath?: string;
  newWorkspace?: { name: string; baseBranch?: string };
  /**
   * The team: a team file (`file`, under `root`), a preset, a team given inline, or `named`, which a start in a new
   * worktree uses: the team file called `name` in `root` (the project's checkout), else in the new worktree (which has
   * one merged on the remote that the checkout has not pulled), else the preset `presetId`. A null `name` takes the
   * only team file there, else the "Default team" setting, else `presetId`.
   */
  team: { kind: "file"; file: string; root: string } | { kind: "preset"; presetId: string } | { kind: "inline"; team: Team } | { kind: "named"; name: string | null; root: string; presetId?: string };
  request: string;
  mode?: TeamMode;
  language?: PromptLanguage;
}
