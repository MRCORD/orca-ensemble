<p align="center"><img src="assets/logo.png" width="128" alt="Ensemble logo: a round robot orca with an antenna and a black visor, two small robots in front of it"></p>

# Ensemble for Orca · Orca 智能体团队插件

**[English](#english)** · **[中文](#中文)**

![Run report of a team run: members, the live data-flow diagram from the lead and members to the brief, task board, plan approval, team board and file claims, and the latest flows](docs/images/run-report-team.png)

---

## English

**Ensemble** runs a request with a team of coding agents in [Orca](https://github.com/stablyai/orca). A **lead** agent talks to you; **members** run in their own Orca terminals, each on its own agent CLI and model (Claude, Codex, Gemini, OpenCode, …). The lead works in one of two collaboration modes, or picks one per request:

| Mode | Pattern | How it goes |
| --- | --- | --- |
| **Team** | MA-08, shared board | Intake with you first (the lead restates the request and asks), then a brief and a task plan you confirm. Members share a task board (dependencies, atomic claims, the plugin hands ready tasks to idle members), post on a team board (questions, findings, answers), claim the files they edit, optionally get their plans approved, and review each other's done tasks in a review round. |
| **Delegation** | MA-04, orchestrator–workers | The lead splits the request into self-contained packets, one per role; each member works alone in its own context and reports only to the lead, who sums up. |
| **Auto** | | The lead picks team or delegation per request; the first run fixes the session to that mode. |
| **None** | | No members: the lead works alone. |

Everything the team does is recorded as a **data flow**: who wrote into which part of the mode (the brief, the task board, plan approval, the board, file claims; or the split, the sub-agent contexts, the reports and the summary) and what each part handed to whom. The plugin shows it live.

### Screenshots

**Task board** of a team run (Kanban by state, role filter, plans and sent-back tasks, the task's history):

![Task board in Kanban columns To do, In progress, Done and Dropped, with plan approval and sent-back badges](docs/images/task-board.png)

**Delegation run**: task split, sub-agent contexts, reports and the lead's summary:

![Delegation run report: three isolated sub-agents, the data flow into task split, sub-agent contexts, reports and summary](docs/images/run-report-delegation.png)

**Ensemble panel** in the right sidebar: the brief waiting for your confirmation, the data flow, and a page per component (task board, team board with read progress):

![Sidebar views: brief waiting for confirmation with data-flow cards, the task board page, and the team board timeline with inbox progress](docs/images/sidebar.png)

**Team editor** for `.agents/teams/*.team.json`:

![Visual team editor: collaboration mode cards, agent language, the lead's agent, model and effort, and fixed role cards with folders and instructions](docs/images/team-editor.png)

<sub>Some screenshots show a generated demo run; the Chinese ones below were taken in Orca during real runs.</sub>

### What you get in Orca

- **Ensemble panel** (right sidebar, robot icon): the focused workspace's team session, its mode (switch it, or see it locked), the brief waiting for your **Confirm**, the members with their live state (click to show a member's terminal), and the run's data-flow diagram with a page per component. Members are named after their role, and each shows its agent CLI's mark with the model's mark on the corner. The session card names its workspace, and says so when the session runs in another one (what you do in the panel then applies to it). **End session** asks first: it closes the session's run, so Ensemble stops coordinating it (the plugin no longer moves the run along or messages its members), and its agents stay open in Orca. **Show ended** lists ended sessions again.
  - **Start**: pick a team file of the project or a preset, write the request, choose this workspace or a **new worktree**, the mode and the language; or make an agent already running here the lead. A line above **Start team** says what starts: the lead now, the members only when the work needs them.
  - **Teams**: the project's team files (open one in the team editor), create a team, **plan a team with AI** (an agent reads the project, checks which agent CLIs you have and writes the team file), and the presets (**edit** one in the team editor, copy one to the project, rename or delete it). Editing a preset opens it through `.agents/runs/presets/<id>.team.json` in the focused checkout, next to the run report links the plugin keeps out of git; saving it there updates the preset, for every project. A name another preset has is refused (the preset keeps its name, and Orca tells you). The list follows the files: after you save a team in the editor, a renamed team shows here within a few seconds, and the refresh button reads the files again right away.
  - **Members in worktrees**: a member started for a task with its own worktree shows the worktree's name and branch, its issue (a link when the lead gave the issue's URL) and **Go there**; a worktree the lead released shows as removed. An ended session lists the member worktrees still on disk: ending a session removes none.
- **Team editor**: `.agents/teams/*.team.json` files open in a visual editor (Orca's Source view still shows the JSON): mode cards, language, the lead's agent/model/effort, fixed roles (folders, instructions) and the candidate pool (described by what each is good at and must not do), inline validation, undo/redo, **Save** (⌘S), **Save as preset**, **Start a session**. Edits reach Orca as you type; the file changes when you save it in Orca.
  - **Chat or terminal**: for an agent Orca can open as a chat, each runtime (lead, role, candidate) has an **Opens as** choice: **Chat (GUI)**, Orca's own chat client, or **Terminal (CLI)**. claude, codex, grok, cursor, kimi and copilot default to a chat; pi and opencode default to a terminal, because a pi chat starts and stays idle on Orca 1.4.261. Where Orca refuses a chat, the agent starts in a terminal instead and the run says so. A chat has no PATH from the launch hook, so its first message carries the `agent-team` command's full path, and the plugin's messages reach it as Orca mail.
  - **Models from Orca**: each model list offers the models Orca's own model picker shows for that agent, the ones of the account or gateway it runs on, with each model's name (for example `group/auto-claude-opus[1m]` · Claude Opus). The effort list follows the chosen model (Codex models that take `ultra` offer it). When Orca has no list for an agent yet, opening the list asks Orca to make one, as its picker does; an agent Orca can't list (not installed or signed in) keeps the plugin's suggestions, and the list says where it came from. Any model id can still be typed.
  - **pi models**: Orca passes pi only a `provider/id` model (`pi --list-models` lists them, with the provider). One provider's model can be written bare (`deepseek-v4.1-flash`) and is completed at start; the editor warns and names the choices otherwise. On an Orca that can't give pi a model at launch (before 1.4.261), a pi member starts in a terminal and the plugin adds pi's own `--model` and `--thinking` to its command line.
- **Run report**: a full-width tab per run: the data-flow diagram, members, a Kanban task board, the brief, plans, a chat-like team board with read progress, file claims; for delegation the split, sub-agent contexts, reports and summary. **Open in browser** (in the panel, or `orca-ensemble report <lead> --browser`) shows the same live report in a tab of your default browser, served by the plugin on 127.0.0.1 under a random key that changes when Orca restarts; there it can show the run and focus agents in Orca, nothing more.
- **CI of member PRs**: each worktree member's card shows the required checks of its PR, and the run report has a CI page: state, why a check waits for an instabox box, where a red run failed, and when a human must merge.
- **All sessions in the browser** (in the panel, or `orca-ensemble sessions --browser`): one live page with a card per session that has not ended, across every workspace: team, workspace, the lead's state, a brief waiting for you, the run's task progress and its members. Each card opens that run's report. Same server and key as the report, and it can only read sessions and focus agents.
- **`@team` in Orca's own new agent**: start any agent in terminal mode with a first prompt such as

  ```
  @team web auto
  Add a dark mode toggle to the settings page
  ```

  and it becomes the lead of the team `web` (a team file or preset name; optional when the project has one team), in the given mode (optional). Turn it off in Settings → Plugins → Ensemble.
- **Status bar**: active runs, working members and briefs waiting for you; click to open the latest run report.
- **Chinese or English**: set per team (or follow Orca's language): the plugin's instructions to the agents, their replies, briefs and board posts, and the plugin's own UI.

### Drive it from other agents (`orca-ensemble`)

Any agent or shell on the same Mac, inside Orca or not (Claude Code, Codex, a script), can run tasks through a team with the `orca-ensemble` command. Run **Ensemble: Install the orca-ensemble command** in Orca's command palette once: it writes `~/.local/bin/orca-ensemble`, which always runs the plugin Orca is running now, even after updates.

```sh
orca-ensemble projects                                   # Orca's projects, their teams, the presets
orca-ensemble presets                                    # the preset teams: lead, roles, candidates, mode
orca-ensemble presets save .agents/teams/web.team.json --no-roles   # keep a team file as a preset
orca-ensemble presets rm "Fast pair"                     # delete a preset (full name or id)
orca-ensemble start ~/code/app --team web "Add a dark mode toggle to the settings page" --wait
orca-ensemble start ~/code/app --preset "Fast pair" "Fix the flaky login test"
orca-ensemble wait <lead>          # until the lead replies, a brief waits for confirmation, or it needs a permission
orca-ensemble say <lead> "Keep the toggle in Appearance"     # answer the lead, as the person
orca-ensemble confirm <lead>       # confirm a team-mode brief (as the panel's Confirm)
orca-ensemble report <lead>        # the run: brief, tasks, what each member did
orca-ensemble report <lead> --browser   # the live run report in a browser tab
orca-ensemble sessions --browser        # every live session on one page in a browser tab
orca-ensemble sessions | status <lead> | mode <lead> <mode> | end <lead>
```

`start` takes `--preset` (a preset team, by name, id or a unique start of its name; it works in any project, even one without a team file), or `--team` (a team file of the project; a preset name also works when no team file has it), plus `--mode`, `--language` and `--worktree <name>` (a new worktree; a team file the project's checkout does not have, such as one merged on the remote but not pulled yet, is looked up in the new worktree, and a team found in neither removes the worktree again). Without either it uses the project's only team, else the "Default team for @team" setting; `<lead>` is the id `start` prints, and a prefix is enough. Add `--json` to any command for JSON. Sessions started this way are ordinary sessions: they show in the Ensemble panel and the run report. The command talks to the plugin over a socket only you can open, and it needs Orca running.

`presets save <team file>` keeps a team file as a preset, from the terminal: the path is relative to where you run it (or absolute), the file is checked as the team editor checks it (an invalid one is refused with its problems), and a preset of the same name (`--name`, else the team's name, else the file's) is updated instead of added twice. `--no-roles` leaves out the fixed roles, whose folders belong to one project, and keeps the lead and the candidates. `presets rm` deletes a preset named in full or by id; sessions started from it keep their copy of the team.

### How it works

Orca plugins can't give agents new tools, so the plugin puts a command, `agent-team`, on the PATH of every agent Orca starts (an `agent.launch.before` hook). The lead runs `agent-team status`, `agent-team delegate '<json>'`, `agent-team brief`, `agent-team kickoff`, `agent-team wait`, …; members run `agent-team read`, `task`, `post`, `claim`, `report`. Each call goes over a Unix socket to the plugin's worker, which knows the caller by its Orca terminal (`ORCA_TERMINAL_HANDLE`). The socket lives in `~/.orca-ensemble`, a folder only you can open (on Windows it is a named pipe), and `agent-team` and `orca-ensemble` only connect to a socket that belongs to you, so another user on the same machine can't answer in the plugin's place. `agent-team help [command]` lists the commands and their JSON fields.

- Members start with `orca agent launch` (a chat or a terminal, the role's model and effort) in the lead's checkout; the launch hook ties each launch to its terminal and gives Claude its standing instructions as an appended system prompt (other agents get them in their first message).
- Messages to idle agents are typed with `orca terminal send`, never into an agent mid-turn. Messages to a busy agent arrive in the output of its next `agent-team` command.
- The lead never waits in a command for its members: after handing out work it ends its turn, so its terminal or chat stays free while they work. The plugin messages it when it is needed: every member of a delegation batch has reported, a team round has finished, a plan waits for approval, a member writes to it, or a member waits for you on a permission prompt (it then tells you which one). `agent-team wait` returns at once with what has come in; a notice the lead was too busy for is sent when its turn ends, or by the minute sweep.
- A member whose turn ends while it still holds a team-mode task (it waits for another member, or for a background command) keeps the task, and its last reply goes on the board as an update, not as "done". The plugin reminds it twice; after that the lead hears which task is still held and wakes the member or gives the task to someone else. The review round starts only once every task is done. `agent-team board '{"task":"T1"}'` (members: `agent-team read`) shows one task in full, with its whole result.
- Turn ends come from Orca's agent status and, for Claude, its session transcript (`stop_reason: end_turn`), so an agent's idle status while it starts up is not taken for a finished turn.
- The plugin follows the PR of each worktree member's branch (found by its branch, in the repository of the task's `base` remote) and reads its required checks every sweep. When they finish on the latest commit it messages the lead, so the lead never waits in `gh pr checks --watch`. An infrastructure failure (a lost runner and the like) is rerun once by the plugin itself. PRs a human must merge (lockfiles, CI and deploy config, migrations, env files, agent instruction files, over 1500 changed lines) are flagged, and the lead does not merge them.
- Team mode's intake can't be skipped: `agent-team kickoff` needs your own words confirming the brief, found in the lead's transcript or on its screen after the brief was recorded, or your **Confirm** in the panel.
- State lives in `~/.orca-ensemble/<plugin>/` (sessions and runs). It and the socket belong to the plugin's install folder, not to one version, so updating the plugin keeps its sessions, and a running team's agents keep reaching it. The first start of 0.5.15 takes over the sessions an earlier version kept (as a copy), and serves the sockets the agents it started call. Team files live in the project, `.agents/teams/*.team.json`, shared through git. A run report opens on a small link file in `.agents/runs/`, which the plugin keeps out of git.

**Native delegation.** When the lead runs `agent-team delegate` or `kickoff`, the plugin has that command run `orca agent launch` in the lead's own shell, so Orca treats the lead as the one delegating: each member shows in the lead's chat as **Handed off to agent**, exactly as when an agent in Orca launches another one itself. In delegation mode each task is also an Orca task assigned to its member (`orchestration task-create` and `dispatch`, without injecting another turn); when the member runs `agent-team report`, the plugin sends Orca's `worker_done` from the member's own shell, so the result shows in the lead's chat as **Update from worker** and Orca settles the task. Team-mode members work many turns (claims, reviews, mentions) and are tracked by the plugin. On an older Orca without `orca orchestration`, the plugin launches and reads members itself.

**Parallel work in worktrees.** A delegated task can get its own child worktree of the lead's workspace. `agent-team delegate` takes, per task, `worktree` (its name), `base` (required with it: the remote branch the PR will merge into, such as `origin/main`, or the fork's remote in a fork; there is no default, because Orca's project can point at a fork's upstream), `issue` (the GitHub issue it delivers, preferably its URL, which names the right repository) and `paths` (the files or folders it expects to change). Such a task always starts a new member in the new worktree; the member commits on its branch and doesn't push. The plugin warns, without refusing, when claimed paths overlap another worktree task of the call or a member still working. For a request with several deliverables the lead follows an epic flow: a spec, an epic and sub-issues opened with `gh`, waves of at most 4 sub-issues whose dependencies are merged, one worktree task per sub-issue. When a member reports, the lead reviews its branch, pushes it, opens the PR with `Closes #<issue>`, waits for the repo's required checks and merges. `agent-team release '{"member":"<name>"}'` then removes the member's worktree with `orca worktree rm`, never forced and never deleting the branch: Orca refuses a worktree with uncommitted changes (its message comes back and nothing changes), and the result says whether the branch was pushed.

**Permissions.** A member the plugin starts in a terminal runs with full access (`--dangerously-skip-permissions` for Claude, `--dangerously-bypass-approvals-and-sandbox` for Codex, the same arguments Orca's own Full access uses), so delegated work never waits on a prompt. A chat's permission is Orca's per-agent setting (Settings → Agents), which a launch can't change: set the agents you delegate to as chats to **Full access** there, or choose **Terminal (CLI)** for them in the team.

**Model lists.** Orca gives plugins no method for its model lists, so the worker reads them as Orca's own `orca` CLI does: it reads `orca-runtime.json` in Orca's profile folder (the local socket and its token) and sends one request, `agentSession.modelCatalog`, over that socket. It sends nothing else with the token, keeps no copy of it, and only connects to a socket owned by you. This is an Orca-internal request: if an Orca update changes it, the editor quietly falls back to the plugin's own suggestions.

**Agents.** claude, codex, omp and grok open as chats by default; pi always runs in a terminal (its chat starts and does nothing). omp takes its own `provider/model` ids and roles; the team editor lists their models from Orca, like every agent's. When Orca has no list for omp or pi, it asks the agent itself: `omp models --json` (OMP 19; `omp --list-models` before it) and `pi --list-models`.

### Requirements

- **Orca 1.4.259 or later** (plugin host API 1.9). Older Orca can't load this plugin.
- Node.js on the PATH for the `agent-team` command (Orca's bundled runtime is used as a fallback).
- Agents in **terminal mode**. Orca's Chat UI sessions don't run launch hooks, so `@team` and `agent-team` work only in terminal agents; the panel always starts terminal agents.
- Local workspaces. SSH and remote Orca servers are not supported yet.
- `gh` installed and signed in, for the CI of member PRs. `instabox` is optional: it tells why a check waits.
- macOS, Linux or Windows. On Windows, set Orca's terminal shell to **Git Bash**: the plugin rewrites an agent's launch command as a POSIX shell command, and `agent-team` is a shell script, so neither runs in PowerShell or cmd yet. An agent that runs its own commands in PowerShell can't use `agent-team` yet either. Agents in WSL workspaces don't get `agent-team`, and the panel doesn't start teams there.

### Install

```sh
orca plugin install https://github.com/DueGin/orca-ensemble
```

or Orca → Settings → Plugins → install from the Git URL above. Review and enable it: it asks for workspace, agent, terminal, notification and storage access. `dist/` is committed, so a Git install needs no build.

From a folder (development):

```sh
npm install
npm run build
orca plugin dev load .        # asks you to approve its access once
```

### Team file

```json
{
  "version": 1,
  "name": "web",
  "goal": "Ship features in the web app end to end",
  "mode": "auto",
  "language": "en",
  "lead": { "agent": "claude", "model": "opus", "effort": "high" },
  "roles": [
    { "name": "frontend", "agent": "claude", "model": "sonnet", "folders": ["web/src"], "instructions": "Builds the React UI." },
    { "name": "backend", "agent": "codex", "model": "gpt-5.5-codex", "folders": ["api"], "instructions": "Owns the HTTP API." }
  ],
  "candidates": [
    { "name": "", "agent": "gemini", "model": "gemini-2.5-flash", "notes": "Good at: quick research, reading large files\nDo not give it: changes to the API" }
  ]
}
```

Roles own stable areas; candidates are a pool the lead assigns work to by their notes (and treats "do not give it" as a hard rule). Either may be empty, not both. `model` and `effort` are optional (the CLI's defaults). `language` is `zh`, `en`, or left out to follow Orca.

### Development

```sh
npm run typecheck && npm test   # unit tests, including a fake Orca that runs both modes end to end
npm run watch                    # rebuild dist/ on change; Orca reloads a development plugin
```

Layout: `src/worker/` (the plugin worker: hooks, the `agent-team` server, runs, the panel API), `src/cli/agent-team.ts` (the command), `src/shared/` (run model, task board, data flow, prompts in English and Chinese), `src/ui/` (panel, team editor and run report frames, React), `dev/` (static harnesses for the UI with a fake `window.orca`).

Versions: each release is a git tag `vX.Y.Z`, the version in `orca-plugin.json` and `package.json`. To release, bump both, run `npm run build`, commit, then tag and push the tag.

---

## 中文

**Ensemble** 在 [Orca](https://github.com/stablyai/orca) 里用一个智能体团队完成需求。你只和**协调器**对话；**成员**各自运行在自己的 Orca 终端里，每个角色用自己的 agent CLI 和模型（Claude、Codex、Gemini、OpenCode……）。协调器按下面的协作模式工作，也可以按需求自动选择：

| 模式 | 模式编号 | 过程 |
| --- | --- | --- |
| **团队** | MA-08，共享黑板 | 先需求对接：协调器复述需求、提问，再写出需求简报和任务计划，由你确认。成员共用任务板（依赖、原子认领、插件把就绪任务派给空闲成员），在团队黑板上提问、报告问题、回答，认领要改的文件，可选计划审批，最后一轮互相评审已完成的任务。 |
| **委派** | MA-04，编排者-执行者 | 协调器把需求拆成独立的任务包，每个角色一个；成员各自在自己的上下文里完成，只向协调器汇报，协调器汇总。 |
| **自动** | | 协调器按需求选择团队或委派；第一次运行后整个会话固定为该模式。 |
| **无** | | 不启动成员，协调器独自完成。 |

团队的每一步都会记录成**数据流**：谁写入了模式的哪个组件（需求简报、任务板、计划审批、黑板、文件认领；或任务拆分、子智能体上下文、结果汇报、汇总），以及组件交给了谁。插件实时展示。

### 截图

在 Orca 里打开的**运行报告**（一次真实的团队运行）：成员、数据流图、最近的数据流，下方按组件分页：

![Orca 中的运行报告：协调器和两个成员，数据流连到需求简报、共享任务板、计划审批、团队黑板和文件认领](docs/images/run-report-zh.png)

浅色主题下的运行报告：

![浅色主题的运行报告：需求简报、共享任务板、计划审批、团队黑板、文件认领和最近的数据流](docs/images/run-report-team-zh-light.png)

右侧边栏的**「智能体团队」面板**（Orca 中实拍）和**团队编辑器**：

<p>
<img src="docs/images/panel-zh.png" alt="智能体团队面板：会话、协作模式、成员和数据流" width="300">
<img src="docs/images/team-editor-zh.png" alt="团队编辑器：协作方式卡片、智能体语言、协调器和固定角色" width="520">
</p>

### 在 Orca 里能看到的

- **「智能体团队」面板**（右侧边栏，机器人图标）：当前工作区的团队会话、协作模式（可切换，自动模式确定后显示锁定）、等你**确认**的需求简报、成员及实时状态（点击可打开成员终端）、运行的数据流图，每个组件都能点进详情。会话卡片会写明所在的工作区；会话在别的工作区运行时会提示（这时面板里的操作都作用于它）。**结束会话**会先确认：它会关闭会话的运行，Ensemble 不再协调（插件不再推进这次运行，也不再给成员发消息），它的 agent 仍在 Orca 里保持打开。勾选**显示已结束**可再看到已结束的会话。
  - **开始**：选项目里的团队文件或预设，写需求，选择在当前工作区或**新建 worktree**、模式和语言；也可以把当前工作区里已经在运行的 agent 设为协调器。**开始**按钮上方有一行说明会启动什么：协调器立即启动，成员只在工作需要时才启动。
  - **团队**：项目里的团队文件（在团队编辑器里打开）、新建团队、**用 AI 规划团队**（一个 agent 阅读项目、查看你装了哪些 agent CLI，然后写出团队文件），以及预设（可在团队编辑器里**编辑**、复制到项目、重命名或删除）。编辑预设时，它通过当前检出目录里的 `.agents/runs/presets/<id>.team.json` 打开，和插件排除在 git 之外的运行报告链接放在一起；在那里保存就会更新预设，所有项目都生效。改成别的预设已有的名称不会生效（预设保留原名，Orca 会提示）。列表会跟着文件更新：在团队编辑器里保存之后，改过名的团队几秒内就会显示新名字；右上角的刷新按钮会立即重读文件。
  - **工作树里的成员**：为带有独立工作树的任务启动的成员，会显示工作树名和分支、它的 issue（协调器给的是 issue 的 URL 时可点击）以及**前往**按钮；协调器释放过的工作树显示为已删除。已结束的会话会列出仍留在磁盘上的成员工作树：结束会话不会删除任何工作树。
- **团队编辑器**：`.agents/teams/*.team.json` 会用可视化编辑器打开（Orca 的 Source 视图仍可看 JSON）：模式卡片、语言、协调器的 agent / 模型 / 推理强度、固定角色（目录、说明）和候选成员池（写清擅长什么、不要交给它什么），即时校验、撤销重做、**保存**（⌘S）、**另存为预设**、**开始会话**。编辑会实时交给 Orca，保存文件时才写入磁盘。
  - **图形界面或命令行**：对 Orca 能以聊天打开的智能体，协调器、角色和候选成员各有一个**打开方式**选项：**图形界面**（Orca 自带的聊天客户端）或**命令行**（终端）。claude、codex、grok、cursor、kimi、copilot 默认图形界面；pi 和 opencode 默认命令行，因为在 Orca 1.4.261 上 pi 的聊天会启动后不干活。选图形界面但 Orca 打不开时，会改用终端启动，运行结果里会写明。聊天没有启动钩子给的 PATH，所以它的第一条消息里带着 `agent-team` 的完整路径，插件给它的消息以 Orca 邮件送达。
  - **模型来自 Orca**：每个模型下拉列出的是 Orca 自己的模型选择器为该智能体显示的模型，也就是它所用账号或网关接入的模型，并附模型名称（例如 `group/auto-claude-opus[1m]` · Claude Opus）。推理强度跟随所选模型（支持 `ultra` 的 Codex 模型会多出这一档）。Orca 还没有某个智能体的列表时，打开下拉会请 Orca 去列，和它自己的选择器一样；Orca 列不出来的智能体（没装或没登录）保留插件自带的建议值，列表底部会注明来源。也可以直接输入任意模型 id。
  - **pi 的模型**：Orca 只把 `provider/id` 形式的模型交给 pi（`pi --list-models` 里有，前面是 provider）。只有一个 provider 有的模型可以只写模型名（如 `deepseek-v4.1-flash`），启动时自动补全；否则编辑器会提示并列出可选值。在无法在启动时给 pi 指定模型的 Orca（1.4.261 之前）上，pi 成员改用终端启动，插件把 pi 自己的 `--model` 和 `--thinking` 加到它的命令行上。
- **运行报告**：每次运行一个全宽页面：数据流图、成员、看板式任务板、需求简报、计划审批、带已读进度的聊天式黑板、文件认领；委派模式下是任务拆分、子智能体上下文、结果汇报和汇总。**在浏览器中打开**（面板里，或 `orca-ensemble report <lead> --browser`）在默认浏览器的标签页里显示同一份实时报告，由插件在 127.0.0.1 上提供，地址带一个随机密钥，Orca 重启后会变；在那里只能查看运行和在 Orca 里聚焦智能体。
- **PR 的 CI**：每个工作树成员的卡片显示它的 PR 要求的检查，运行报告里有一页 CI：状态、检查为什么在等 instabox 机器、红色运行失败在哪里、什么时候必须由人合并。
- **在浏览器中查看所有会话**（面板里，或 `orca-ensemble sessions --browser`）：一个实时页面，每个未结束的会话一张卡片，覆盖所有工作区：团队、工作区、协调器状态、等待你确认的需求简报、运行的任务进度和成员。每张卡片可打开该次运行的报告。与运行报告用同一个服务和密钥，只能查看会话和聚焦智能体。
- **在 Orca 自带的新建 agent 里用 `@team`**：以终端模式新建任意 agent，第一条消息这样写：

  ```
  @team web auto
  给设置页加一个深色模式开关
  ```

  它就会成为团队 `web`（团队文件或预设的名字；项目里只有一个团队时可省略）的协调器，模式可选。可在 设置 → 插件 → Ensemble 里关闭。
- **状态栏**：进行中的运行、工作中的成员、等你确认的简报；点击打开最新的运行报告。
- **中文或英文**：按团队设置（或跟随 Orca 的界面语言），影响插件给智能体的指令、它们的回复、简报和黑板帖子，以及插件自己的界面。

### 让其他 agent 来驱动（`orca-ensemble`）

同一台 Mac 上的任何 agent 或终端，无论在不在 Orca 里（Claude Code、Codex、脚本），都可以用 `orca-ensemble` 命令通过团队执行任务。在 Orca 命令面板里运行一次 **Ensemble: Install the orca-ensemble command**：它会写入 `~/.local/bin/orca-ensemble`，这个命令总是调用 Orca 当前运行的插件，插件更新后也不用重装。

```sh
orca-ensemble projects                                   # Orca 里的项目、各自的团队、预设
orca-ensemble presets                                    # 预设团队：协调器、角色、候选成员、模式
orca-ensemble presets save .agents/teams/web.team.json --no-roles   # 把团队文件存为预设
orca-ensemble presets rm "Fast pair"                     # 删除预设（完整名称或 id）
orca-ensemble start ~/code/app --team web "给设置页加一个暗色模式开关" --wait
orca-ensemble start ~/code/app --preset "Fast pair" "修复不稳定的登录测试"
orca-ensemble wait <lead>          # 等到协调器回复、简报待确认，或需要授权
orca-ensemble say <lead> "开关放在外观设置里"                 # 以用户身份回复协调器
orca-ensemble confirm <lead>       # 确认团队模式的需求简报（等同面板里的「确认」）
orca-ensemble report <lead>        # 运行情况：简报、任务、每个成员做了什么
orca-ensemble report <lead> --browser   # 在浏览器标签页里查看实时运行报告
orca-ensemble sessions --browser        # 在浏览器标签页里一页查看所有进行中的会话
orca-ensemble sessions | status <lead> | mode <lead> <模式> | end <lead>
```

`start` 用 `--preset` 指定预设团队（写名称、id 或能唯一区分的名称开头；任何项目都能用，没有团队文件的项目也可以），或用 `--team` 指定项目里的团队文件（没有同名团队文件时也接受预设名），另外支持 `--mode`、`--language` 和 `--worktree <名称>`（新建 worktree；项目检出目录里没有的团队文件，比如已合并到远端但还没拉取的，会到新 worktree 里找；两处都没有时会删掉刚建的 worktree）。两者都不写时，用项目里唯一的团队，否则用设置里的「@team 默认团队」；`<lead>` 是 `start` 打印的 id，写前缀即可。任何命令加 `--json` 输出 JSON。这样启动的会话和面板里启动的完全一样，会出现在 Ensemble 面板和运行报告里。命令通过只有你本人能打开的 socket 与插件通信，需要 Orca 正在运行。

`presets save <团队文件>` 在终端里把团队文件存为预设：路径相对于运行命令的目录（也可写绝对路径），文件按团队编辑器的规则校验（不合格会被拒绝并列出问题），已有同名预设（名称取 `--name`，否则取团队名，再否则取文件名）时更新它而不是再加一个。`--no-roles` 不保存固定角色（它们的目录只属于一个项目），保留协调器和候选成员。`presets rm` 删除用完整名称或 id 指定的预设；用它启动过的会话仍保留各自的团队副本。

### 原理

Orca 插件不能给 agent 加工具，所以插件通过 `agent.launch.before` 钩子把一个命令 `agent-team` 放进 Orca 启动的每个 agent 的 PATH。协调器运行 `agent-team status`、`agent-team delegate '<json>'`、`brief`、`kickoff`、`wait`……，成员运行 `read`、`task`、`post`、`claim`、`report`。每次调用经 Unix socket 发给插件的 worker，worker 按调用者所在的 Orca 终端（`ORCA_TERMINAL_HANDLE`）识别身份。socket 放在只有你本人能打开的 `~/.orca-ensemble` 目录里（Windows 上是命名管道），`agent-team` 和 `orca-ensemble` 只连接属于你本人的 socket，同一台机器上的其他用户无法冒充插件。`agent-team help [命令]` 列出命令和 JSON 字段。

- 成员用 `orca agent launch`（图形界面或终端、角色的模型和推理强度）启动在协调器的检出目录里；启动钩子把每次启动和它的终端对应起来，并以追加系统提示的方式给 Claude 常驻指令（其他 agent 在第一条消息里收到）。
- 给空闲 agent 的消息用 `orca terminal send` 输入，绝不打断进行中的回合；给忙碌 agent 的消息会附在它下一次 `agent-team` 命令的输出里。
- 协调器不会停在命令里等成员：派出工作后就结束本轮，成员工作期间它的终端或会话保持空闲。需要它时插件会给它发消息：委派的一批成员都已汇报、团队的一轮结束、有计划待审批、有成员给它留言，或有成员在等你处理权限请求（它会告诉你是哪一个）。`agent-team wait` 立即返回已收到的内容；协调器正忙时错过的通知，会在它这一轮结束或每分钟的巡检时补发。
- 团队模式下，成员在手上还有任务时结束回合（比如在等别的成员，或在等后台命令），任务仍归它，它的最后回复会作为 update 而不是 done 贴到黑板上。插件会提醒它两次；之后协调器会收到哪个任务还被占着的通知，由它叫醒成员或把任务交给别人。所有任务完成后才进入互评轮。`agent-team board '{"task":"T1"}'`（成员用 `agent-team read`）可读取单个任务的全文和完整结果。
- 回合结束依据 Orca 的 agent 状态，Claude 还会读取它的会话记录（`stop_reason: end_turn`），不会把启动时的空闲状态误当成完成。
- 插件按成员分支找到它的 PR（在任务 `base` 远程所在的仓库里），每次巡检都读取 PR 要求的检查。检查在最新提交上结束时，插件给协调器发消息，协调器不必停在 `gh pr checks --watch` 里等。基础设施故障（丢了 runner 之类）插件会自己重跑一次；需要人合并的 PR（锁文件、CI 和部署配置、迁移、环境文件、agent 指令文件、改动超过 1500 行）会被标出，协调器不会自己合并。
- 团队模式的需求对接不能跳过：`agent-team kickoff` 需要你在简报之后亲口确认的原话（从协调器的会话记录或屏幕里核对），或你在面板里按**确认**。
- 状态保存在 `~/.orca-ensemble/<plugin>/`。状态和 socket 属于插件的安装目录，而不是某个版本，所以更新插件后会话还在，正在运行的团队的 agent 也仍能连上插件。0.5.15 第一次启动时会接管旧版本保存的会话（复制一份），并继续服务旧版本启动的 agent 所用的 socket。团队文件保存在项目里的 `.agents/teams/*.team.json`，通过 git 共享。运行报告打开的是 `.agents/runs/` 下的小链接文件，插件会把它排除在 git 之外。

**原生委派。** 协调者运行 `agent-team delegate` 或 `kickoff` 时，插件让这个命令在协调者自己的 shell 里执行 `orca agent launch`，所以在 Orca 看来是协调者自己在委派：每个成员都会在协调者的聊天里显示为「**已移交给智能体**」，和在 Orca 里让一个 agent 直接启动另一个 agent 时完全一样。委派模式下，每个任务还会登记为 Orca 任务并派给对应成员（`orchestration task-create` 和 `dispatch`，不额外注入回合）；成员运行 `agent-team report` 时，插件从成员自己的 shell 发出 Orca 的 `worker_done`，结果会在协调者的聊天里显示为「**来自工作者的更新**」，Orca 同时把任务标记为完成。团队模式的成员会有很多回合（认领、互评、被 @），由插件跟踪。没有 `orca orchestration` 的旧版 Orca 上，仍由插件自己启动和读取成员。

**在工作树里并行工作。** 委派的任务可以有自己的工作树，作为协调器工作区的子工作树。`agent-team delegate` 的每个任务可以带 `worktree`（工作树名）、`base`（与它一起必填：PR 要合并进的远程分支，例如 `origin/main`，在 fork 中是 fork 的远程；没有默认值，因为 Orca 的项目可能指向 fork 的上游）、`issue`（任务要完成的 GitHub issue，最好填 URL，它会指明所属仓库）和 `paths`（任务预计会改动的文件或文件夹）。这样的任务总是在新工作树里启动一个新成员；成员在自己的分支上提交，不推送。声明的路径与本次调用中的其他工作树任务、或仍在工作的成员重叠时，插件会提醒（不会拒绝）。需求包含多个可以分别交付的部分时，协调器按 epic 流程进行：写需求说明，用 `gh` 开 epic 和子 issue，按依赖分波次（每波最多 4 个、依赖已合并的子 issue），每个子 issue 一个工作树任务。成员汇报后，协调器审查它的分支、推送、开 PR 并写上 `Closes #<issue>`，等仓库要求的检查通过后合并。之后 `agent-team release '{"member":"<成员名>"}'` 用 `orca worktree rm` 删除该成员的工作树，从不强制、也不删除分支：工作树里有未提交的改动时 Orca 会拒绝（返回它的消息，且不改变任何东西），结果会说明分支是否已推送。

**权限。** 插件以命令行（终端）启动的成员一律完全访问（Claude 加 `--dangerously-skip-permissions`，Codex 加 `--dangerously-bypass-approvals-and-sandbox`，与 Orca 自己的「完全访问」用的参数相同），委派的工作不会停下来等授权。图形界面（聊天）的权限是 Orca 里按智能体的设置（设置 → 智能体），启动时无法改变：把要以图形界面委派的智能体在那里设为「**完全访问**」，或者在团队里给它们选「命令行」。

**模型列表。** Orca 没有给插件提供读取模型列表的方法，所以 worker 按 Orca 自带的 `orca` 命令行的方式去读：读取 Orca 配置目录里的 `orca-runtime.json`（本地 socket 和它的 token），通过这个 socket 只发一个请求 `agentSession.modelCatalog`。插件不会用这个 token 发任何其他请求，也不保存它，只连接属于你本人的 socket。这是 Orca 的内部接口：如果 Orca 更新后它变了，编辑器会悄悄退回插件自带的建议值。

**智能体。** claude、codex、omp、grok 默认以图形界面打开；pi 一律用命令行（它的聊天启动后不干活）。omp 使用它自己的 `provider/model` 和角色写法；团队编辑器里它们的模型和其他智能体一样来自 Orca。Orca 没有 omp 或 pi 的列表时，直接问智能体本身：`omp models --json`（OMP 19；更早的版本用 `omp --list-models`）和 `pi --list-models`。

### 要求

- **Orca 1.4.259 或更新**（插件宿主 API 1.9）。旧版 Orca 无法加载。
- `agent-team` 命令需要 PATH 里有 Node.js（没有时用 Orca 自带的运行时）。
- agent 使用**终端模式**。Orca 的 Chat UI 会话不经过启动钩子，`@team` 和 `agent-team` 只在终端 agent 里可用；面板启动的总是终端 agent。
- 仅本地工作区。暂不支持 SSH 和远程 Orca 服务器。
- 要显示 PR 的 CI，需要安装并登录 `gh`；`instabox` 可选（用来说明检查为什么在排队）。
- macOS、Linux 或 Windows。在 Windows 上，请把 Orca 的终端 shell 设为 **Git Bash**：插件会把 agent 的启动命令改写成 POSIX shell 命令，而 `agent-team` 是 shell 脚本，两者暂时都无法在 PowerShell 或 cmd 中运行。在 PowerShell 里执行自身命令的 agent 也暂时用不了 `agent-team`。WSL 工作区里的 agent 用不了 `agent-team`，面板也不会在那里启动团队。

### 安装

```sh
orca plugin install https://github.com/DueGin/orca-ensemble
```

或在 Orca → 设置 → 插件 里用上面的 Git 地址安装，查看并启用（它会请求工作区、agent、终端、通知和存储权限）。`dist/` 已提交到仓库，从 Git 安装无需构建。

从本地目录安装（开发）：

```sh
npm install
npm run build
orca plugin dev load .        # 第一次需要批准权限
```

### 团队文件

格式见上方英文部分的 [Team file](#team-file)。固定角色负责项目中稳定的区域；候选成员是一个模型池，协调器按描述分工（"不要交给它"的工作一律不给）。两者可以只有其一，但不能都为空。`model` 和 `effort` 可省略（用该 CLI 的默认值）；`language` 填 `zh`、`en`，或省略以跟随 Orca。

### 开发

```sh
npm run typecheck && npm test   # 单元测试，包括用模拟的 Orca 把两种模式各跑一遍
npm run watch                    # 改动后重新构建 dist/；Orca 会重载开发中的插件
```

版本：每个发布版本都有对应的 git tag `vX.Y.Z`，与 `orca-plugin.json` 和 `package.json` 里的版本号一致。发布时同时改这两处的版本号，运行 `npm run build`，提交后打 tag 并推送。

## License

MIT
