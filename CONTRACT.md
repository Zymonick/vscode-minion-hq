# Minion HQ contract

## Repository order

Kylie appears first, followed by `pr-N` worktrees in ascending numeric order.
Other worktrees follow in natural folder-name order, with their full paths
breaking ties. This order applies during incremental loading, refreshes, and
repository additions or removals, regardless of Git's discovery order.
Rediscovering the same repositories in a different order must not restart
their active scan.

A PR's group is the word in `.ci/pr-N.group` that `ci group` records, the
Kylie app or area the PR works on; a word that does not match
`^[a-z][A-Za-z]{1,19}$` reads as no group. Worktrees whose folder name starts
with `minion-` belong to `minion`. Once any row has a group, every row except
Kylie appears under one header for each group, with the group name and its row
count. Headers follow group names in case-insensitive order, and rows without a
group follow last under `no group`; inside a header, rows keep the order above
and indent one level, with everything they open.
A PR row carries a pin control, as a chat in WhatsApp can be pinned; this
includes a landed row, and excludes a postponed PR. So does the row of a
terminal without a PR row while it shows a Claude session (see Terminals in
rows); the pin belongs to the session's id. The control of an unpinned row
shows only while the mouse is on the row, and a pinned row always shows it
(Simon, 2026-12-21). A
click pins or unpins the row and never toggles it. Any number of rows can be
pinned. Pins are kept in the extension's
global state on this machine. A pinned PR leaves its group, also the `landed`
group, and a pinned session leaves the `terminals` group; both come first,
before the terminals without a PR row and before Kylie, under one open
`pinned` header with its row count; the newest pin comes first. A PR keeps
its pin when it lands. It loses its pin when its row disappears, such as when
the last terminal of a landed PR without a worktree closes, when it is removed
without landing, or when it is postponed. A session keeps its pin while the
host's record of Claude sessions (see Claude session restore) holds it, also
across a window restart, and loses it when it leaves the record. When the
terminal of a pinned session joins a PR row, as when the session opens a PR,
the PR row takes the session's pin with its pin time and keeps its place; a
postponed PR takes no pin, and the session keeps it. When the last terminal of
a pinned landed row without a worktree leaves it, as when its session opens
its next PR, that terminal's session takes the pin with its pin time, and so
does the next PR row that the terminal joins.
A PR that `ci postpone` marks with `.ci/pr-N.postponed` leaves its group and
follows last, after `no group`, under one `postponed` header with its row
count. That header starts collapsed until the user opens it.
The user drags a terminal row without a PR row (Simon, 2026-12-21) or a PR row
that has not landed (Simon, 2026-12-27) onto the `postponed` header or its rows
to postpone it, and a postponed row onto any other row to resume it. For a PR
row, the drop runs `ci postpone` or `ci resume`; a failure shows an error and
the row stays. While a drag runs, the rows do not change, and without a
`postponed` header an empty one shows in its place as the drop target. A
postponed terminal row follows the postponed PRs under that header, in opening
order, without a pin control; a pinned session loses its pin. A
Claude session stays postponed while the host's record of Claude sessions
holds it, and a Codex terminal while its tmux session runs, also across a
window restart, in the extension's global state on this machine; a plain shell
stays postponed while it is open.
The user also drags a row of the `terminals` group onto another row of that
group to change the order of the group (Simon, 2026-12-27). A drop on the upper
half of a row puts the dragged row before it, and a drop on the lower half
after it; a line shows the place during the drag. The group keeps the order of
its terminals at the last drop, and each other terminal follows them in opening
order. A Claude session and a Codex terminal keep their place across a window
restart, in the extension's global state on this machine; a plain shell keeps
it until the window restarts. Only the `terminals` group has this order.
A PR whose squash commit is on `master` leaves its group and follows last,
after `postponed`, under one open `landed` header with its row count.
A click on a header collapses or opens its rows. Collapse All and Expand All
leave the headers as they are. Without any group, pinned, postponed or landed
row, no header appears.
A title button switches the rows between their groups and their PR order.
Sorted by PR, the rows that a group header would hold follow Kylie without a
header, in the order above; the pinned, postponed and landed headers stay.
The button shows the other order: Sort by PR Number or Group by App. The
choice is kept in the extension's global state on this machine.

## Side project

Flüstermiete is a side project of Simon with a lower priority than Kylie. It
has its own section that he can show and hide (Simon, 2026-12-24). The section
follows last, after `landed`, under one open `Flüstermiete` header with its
row count, also when the rows are sorted by PR. It holds:

- the checkout `/home/azrael/fluestermiete` and its worktrees, once the
  checkout exists; it needs no workspace folder;
- each terminal without a PR row whose folder is in that checkout, or whose
  label contains `Flüstermiete` or `Fluestermiete`. The shells `bash local`,
  `bash prd` and `dobby` stay in the `terminals` group. These rows have no pin
  control and no drag, and they do not count as `terminals`.

Under the mouse, the checkout row shows a Claude and a Codex control. Each
click starts a new session in the checkout, without a prompt.

A title button hides and shows the section: an open eye while it shows, a
closed eye while it is hidden. While it is hidden, its rows do not appear, its
checkout is not scanned, and the terminal keys and the choice after a closed
terminal skip its terminals. Its sessions keep running and are restored after
a window restart. The choice is kept in the extension's global state on this
machine; at first the section shows.

## Loading

At activation, the side bar shows the Minion HQ view. The keyboard focus
stays where VS Code put it.

While a repository without a row is read, the view title shows a spinning
loading icon to the left of its buttons. Refreshes of shown rows, including
the periodic poll, show no loading indicator. The row list shows no loading
message above its rows and keeps its layout during refreshes.

## Expansion

A `pr-N` worktree row starts collapsed until the user opens it; other rows start
open. Opening a worktree row also opens its Vs master section, whatever state that
section was left in. When the active terminal changes to a terminal of a PR
row (see Terminals in rows), or the PR row of the active terminal appears, that
row, its Vs master section and its header open once. A click that opens a PR
row also shows its first agent terminal, or, without one, does what its
[Claude control](#claude-per-pr) does; a landed row without a Claude terminal
opens nothing, and a click that collapses a row opens nothing. At the next change of
the active terminal the row collapses again, and so does its header when this
opening opened it. A row that the user collapses while its terminal is active
stays collapsed until the active terminal changes; other rows keep their state. Collapse All and Expand All set every worktree, section,
and commit at once; expanded commits load their files once.

## Sections

A worktree with a `master` comparison shows one Vs master section: the diff
from its merge base with `master` to the working tree, including staged,
unstaged, and untracked files. Untracked files show as added. No row marks
whether a file is committed. These worktrees show no Staged or Changes section, and their
expanded row shows no line totals. A checkout without a `master` comparison,
such as `master` itself, shows Staged and Changes sections.

A collapsed worktree row behind `master` shows a red `↓N` directly after its
name, N being the master commits missing from the branch, with a tooltip. A
narrow view never truncates it. A row not behind shows nothing.

## Landed PRs

After `ci land` deletes the worktree of a PR, the PR keeps its row under the
`landed` header while a terminal of the window belongs to it (see Terminals in
rows). The row disappears when its last terminal closes. It shows what CI and
the Kylie checkout keep: the label, origin and Case control from `.ci`, the
`[landed]` marker and the agent's estimate from
`docs/PR_N/cx_estimate.json` of the Kylie checkout. In place of Vs master, an
open `Landed (N)` section lists the files of the squash commit, with its short
hash and age. The collapsed row and the section show the estimate and the
commit's line totals, without a measured `cx`. A click on a file opens the
commit diff from the Kylie checkout. The row has no Claude control.
The repository scan reads these rows with Git in the Kylie checkout, only for
the PRs that a terminal names; it adds no polling.

A landed PR, with or without its worktree, shows `[deployed]` in place of
`[landed]` when the commit that prd runs contains its squash commit. That commit
is the last `Code updated to <sha>` line of prd's `deploy.log` that a
`Deployment succeeded.` line of the same `./deploy.sh` run follows. The scan
reads the last 60 lines with `ssh kylie-logs 'tail deploy.log 60'`, at most
every 14 s and only while a landed row is not known as deployed, so each 15 s
poll of the rows reads it once and a successful deployment shows within about
17 s. A failed
read, or a read without such a run, keeps the last known commit. The deployed
row stays under the `landed` header.

## Narrow view

A row that does not fit truncates its parts with an ellipsis in this order:
the origin and custom labels and a file's folder, the conflicts and agent
markers, the task status marker or a file name, then the branch or CI label of
a worktree row. Section and worktree names, up to half the row, `↓N`, the
Claude and Case controls, and the number columns keep their full width.

Below 560 px each indent level is one character wide, and the gaps between
the parts of a row are narrower. PR rows show their number without `pr-`, also
in the origin marker, `ready to land` as `land`, and `conflicts 471` as
`c471`. The conflicts marker then gives way after the task status marker.
The number columns drop the `est` and `cx` words, become
narrower and stay aligned across rows; an estimate without a measured `cx`
keeps an empty `cx` column.

## File groups

Staged, Changes, Vs master, and commit file lists show their files in groups,
in this order: Rules, Code, Migrations, CI and tests, Scripts, Docs, Other, Vendor. A
group appears only when it has files and lists them in natural path order. Each
file goes to the first group that matches its destination path:

- Vendor: identified vendor library files on either side.
- Rules: `AGENTS.md`, `CLAUDE.md`, `HARD_RULES.md`, and `CONTRACT.md` files,
  and `.md`, `.markdown`, or `.rst` files in a directory named `rules` or
  `contracts` or under root `.agents/skills/`.
- Docs: root `docs/` files and `.md`, `.markdown`, or `.rst` files.
- CI and tests: the CI and test paths of [Complexity](#complexity).
- Migrations: files in a directory named `migrations`.
- Scripts: files in a `script`, `scripts`, or `bin` directory, and shell or
  batch files.
- Code: source, template, and style files.
- Other: all remaining files.

A group row shows its file count and all lines of its files, without the
line-total exclusions. Each group collapses separately. Collapse All and Expand
All reopen every group, so an opened section shows its files.

## Line totals

Worktree, Staged, Changes, Vs master, collapsed worktree, and commit line totals
exclude the same root `docs/`, CI, test, migration, and identified vendor
paths as application complexity. Reuse the complexity path classifier and vendor
identification rules. Application templates, styles, and other unscored file
types still contribute their changed lines.

Classify additions by their destination path and revision, and deletions by
their source path and revision, including renames. Staged changes compare
HEAD with the index; unstaged changes compare the index with working files.
Untracked additions and uncommitted Vs master additions use working-copy
vendor metadata. Reuse immutable vendor
metadata across refreshes; index and working metadata must remain current.
Line totals must work without qlty. Individual file counts, file visibility,
diffs, file counts, and commit counts retain excluded files.

## Complexity

The branch `cx` rating measures application code complexity. For Kylie, only
Kylie application code contributes. All CI and testing code is excluded,
including runners, checks, settings, fixtures, helpers, visual-test tools,
and CI orchestration. CI and test additions or removals must neither increase
nor offset the application rating.

CI and test scores remain visible in grey on individual files and in a separate
`CI and tests` total in the branch tooltip. Changes confined to CI and tests
show a neutral `cx 0` in expanded and collapsed worktree rows.

Classification applies to each revision's path, including renames:

- Directories named `test`, `tests`, `testing`, `spec`, `specs`, or `ci`,
  including underscore or hyphen suffixes, and `__tests__`, `__mocks__`,
  `.github`, `.gitlab`, `.circleci`, and `.buildkite`, contain excluded code.
- Test filenames include `test.*`, `tests.*`, `conftest.*`, `test_*`, `tests_*`, `spec_*`, `specs_*`,
  and names ending in `.test`, `.tests`, `.spec`, `.specs`, `_test`, `_tests`,
  `_spec`, or `_specs` before the extension, or capitalized `Test`, `Tests`,
  `TestCase`, `Spec`, or `Specs` suffixes.
- Kylie CI support paths also include `scripts/ci`, `scripts/ci.bash`,
  `scripts/ci_settings.py`, `scripts/audit_runner.py`, `scripts/quick_runner.py`,
  `scripts/quick_tests.py`, `scripts/land_checks.py`, `scripts/land_migrations.py`,
  `scripts/refresh-local-db`, `scripts/benchmark_request_timing.py`, and
  `kylie/management/commands/visual_baselines.py`.

New CI or test support paths must join these exclusions. Business code outside
these paths remains counted, including application CLI code. Directory or file
names that merely contain `ci`, `test`, or `audit` do not establish an exclusion.
Tests embedded in application files are not separated from their file's score.

Identified vendor libraries, root `docs/` files (PR records and one-off
analysis scripts), and migration files, in a directory named `migrations`,
stay outside both totals and show no score; each side of a rename
is classified by its own path. Scores compare the merge
base with the same working files used by the branch diff; unscored files show
no score.

Each scored refresh writes the worktree row's rating to
`~/.cache/minion-hq/complexity/<worktree folder>.json` for agents: repository
path, `head`, `mergeBase`, `cx` (the shown application rating), the
`application` and `checks` totals, and the cognitive and cyclomatic change of
each scored file with its exclusion. A file is rewritten only when its content
changes and is never deleted; it rates the working tree, and `head` names the
commit under it.

A PR row also shows the agent's estimate of the smallest application
complexity increase that the PR's requests need, as a neutral `est +N` before
`cx` on the collapsed worktree row and the Vs master row. The agent keeps it in
`docs/PR_N/cx_estimate.json` of the working tree: an integer `cx`, with an
optional `prompt` time and `reason` for the tooltip. Read the file within the
existing repository scan; a missing or malformed file shows no estimate.
A measured application `cx` above the estimate shows in red in both rows.

## PR readiness

Show one task status marker per PR using the landed Kylie's `pr_status` report.
Read the report through the integration runtime and `scripts/ci`, never through
an unlanded worktree copy. Do not duplicate proof-policy versions or completion
validation in the extension. Use a bounded, read-only subprocess within the
existing repository scan, with optional Git locks and Python bytecode writes
disabled. An unavailable runtime or malformed report shows `status unavailable`.

Preserve CI's specific labels for missing sign-off, outdated review, failed or
outdated checks, WIP, blocked work and ready-to-land work. Show the complete
readiness reasons, check result, agent review, owners and next actions in the
single marker's tooltip. Later operator steps remain separate from unfinished
PR work. Do not render a second check-result indicator. Landed and running CI
states take precedence and use their own tooltip, without superseded readiness
or check details. A stored green test file alone never means ready.

Show `[queue]` in place of `[wip]` while the PR waits in the automatic
finish queue. Keep the CI details in its tooltip. This changes only the
display. A PR without a session needs a queue entry to show `[queue]`.

An optional `display_label` from CI appears as a separate neutral label before
the task status marker. Render custom text as escaped plain text, with its own
tooltip. The task marker retains its calculated text, colour, checks, review
and next actions. Landed and running CI states affect only the task marker;
the custom label remains while supplied by CI. Missing or empty labels add
no marker. `ci label TARGET TEXT` sets the label in the terminal; omitting
`TEXT` clears it. Reuse the existing readiness read and refresh lifecycle.

A PR origin that `ci new --from M` or `--on M` records in `.ci/pr-N.from`
appears as a neutral `(->pr-M)` marker before the custom label, as in the
session title. A missing or malformed file, or one that names the PR itself,
adds no marker.

An optional `conflicts` list in the `pr_status` report names the open PRs whose
own changes conflict with this PR's. It appears as a warning-coloured
`conflicts 802, 805` marker after the custom label and before the task status.
An empty or missing list adds no marker, a landed row shows none, and a list
with anything other than positive integers makes the report malformed.

A click on the `blocked: awaiting schema` marker opens one diff for each
changed models file of the PR. The diff runs from the last commit that changed
the `migrations/` folder of that app to the working tree. Without such a commit,
it runs from the merge base. An uncommitted new models file always opens. When
no file differs, a message tells that no model change follows the last
migration. Git runs only on the click; the marker tooltip names the click.

Minion HQ displays CI state without controls to create PRs, start previews,
run tests, land, commit, push, or launch repair agents. Run those actions in
the terminal. Legacy action messages and command settings do not enable them.
Keep file and diff navigation, refresh, expansion, and agent and Case per PR controls.
Use the existing refresh lifecycle; do not add polling or background jobs for
readiness.

## Codex sessions

Each open PR without a Claude or Codex terminal also has a Codex control.
Open sessions replace both controls. The Claude and the Codex control show
while the mouse is on the row, and a kind with a mark on the row has no
control: its mark opens the session (Simon, 2026-12-21; see Agents at work). Opening a row prefers its open agent
terminal. The default for a row without a terminal is Claude.
Continue Next PR with Codex uses the same order and skips
both types of open session.

The control of the agent that did not work last on the PR is grey; it stays
clickable, and the tooltip of each control names the last agent and its time
(Simon, 2026-12-14). A PR without a session keeps both controls bright. The
sessions of a PR are those of the Claude click; an id with a marker in
`.ci/codex-session-titles` is a Codex thread, whose log lies in
`~/.codex/sessions` or `~/.codex/archived_sessions`. The time of a session is
the newest timestamped line of its transcript or log, so a title line that
Kylie adds to a Claude transcript at a status change does not count. Each
refresh reads the session titles once and only the lines that a transcript or
log got since the last refresh.

On a Codex click, ask the landed Kylie session registry for the thread of
the PR. Refuse an ownership conflict or a failed lookup. Resume by UUID
without a prompt. For a first session give the worktree path and the same
handoff and status checks as for Claude. Start in Kylie so that its trusted
hooks apply and the terminal survives removal of the worktree. One pane
per PR in the minion-codex tmux server survives a disconnect. At window
restore, attach its detached panes and those that only a
[disconnected VS Code server](#claude-session-restore) shows, without focus. A closed terminal
detaches the pane. Exit Codex to end its session.

Ctrl+Shift+C (Cmd+Shift+C on a Mac) runs New Codex Session anywhere in
the window (Simon, 2026-12-15). In a focused terminal with selected text,
the keys keep copying the selection. The shortcut replaces the VS Code
default that opens an external terminal. Each use opens and focuses a new
Codex terminal in Kylie without a PR or a prompt.

The Minion HQ and Business Operations variants start in their own
repositories. Each command uses normal Codex permissions.
If PATH and ~/.local/bin lack Codex, try the default numeric nvm major.
Finish One PR with Codex lists only idle, unpostponed PRs whose next action
belongs to the agent. Check eligibility again after selection. A single
request asks the session to work until ready or blocked. It never starts
the periodic queue or lands a PR.

Toggle Codex Continuation after Deployment arms one follow-up in the
active Codex PR terminal. It needs a recorded thread. Run again to cancel.
Closing the window or terminal cancels the wait. Keep both open until the deployed marker
confirms that the release contains the PR. Consume the request before
queueing the prompt in the original thread. A failure requires a manual
check. The window holds no timer or permanent wait record for this action.

### Prompts

When the active terminal is a new or restored Minion HQ Codex terminal, or
shows a Claude session at the last agent scan, show Prompts in the secondary
side bar and keep focus in the terminal. Clear the list on a switch. Hide this
view for shells and no active terminal. Leave other views alone.

For Codex, use the pane process to identify one loaded thread. For a shared
server, require a unique exact thread name in the Codex index and a loaded log.
Never pick the newest log or use a partial title. While the choice is
unclear, show no prompts. For Claude, read the transcript of the session that
the scan found for the terminal. A scan that finds another session or none
selects the terminal again. Use the existing agent scan and the terminal
timer, shared by both visible views. A hidden prompts view reads no log.

List the user prompts of the thread or session in order, with numbers and
local times. Show each prompt in full. Show its pasted images below the text, at
most as wide as the view and 240 px high. A click opens the image in full size
under [Editor placement](#editor-placement), from a private copy in the
temporary folder. Show `[Image]` for a Codex image whose file is gone. Load
images only from the log. Treat text as plain text. Send only the navigation
input below on a prompt click. Keep the draft intact.
Exclude instructions, replies, tool results and subagent logs. For Claude, a
prompt has the origin human, or a plugin that speaks as the person; show a
slash command as typed and leave out the blocks that Claude Code adds. A
prompt typed while Claude works is a prompt of the list. Follow
new prompts at the end, and keep the position of a reader above the end.
Read complete new records after the initial read. A rewind removes the
reverted turns. Keep the list in memory only.

A click on a prompt scrolls the terminal to that prompt and gives the
terminal focus. A click on an image or a text selection does not scroll.

For Claude, write the message ID to `~/.local/state/minion-hq/jump`, then
send Ctrl+Shift+Alt+F12: Claude Code lets a mod move the transcript only in
answer to a key. The mod `lean-view` of business-operations `agent-config` takes
the key, so it changes no draft, and scrolls to the message. While Claude shows
a question or a dialog, the click does not scroll. The mod shows a message when
it cannot scroll: Claude did not answer the key within 50 ms, or it restarted
after a compaction and no longer has the earlier prompts.

For fullscreen Codex, use the position of the prompt in the active log and
check its visible text in the same tmux pane. Ignore the pinned prompt at
the top and the draft. Count from the start of the transcript, or from the
end on the last page. Use only Ctrl+Home, Page Down, Ctrl+End and wheel
events. Read the pane only for the click. Keep no screen content after it.
Stop on a new click, a terminal or thread change, or a change to the list.
If the prompt is unavailable or the search takes more than eight seconds,
show a notice. Never type a search term or submit a prompt.

Show who wrote each text (Simon, 2026-12-24). The text that the person typed
is plain. Show other text in a coloured block with its writer:

- «Written by Claude»: the first prompt of a fork that `scripts/fork-session`
  started. Claude Code logs it as typed, so compare it with the command of the
  parent in the same log. A line of it that equals a line of an earlier typed
  prompt, or repeats at least five words of one, is plain outside the block. A
  quote of such words keeps the text colour of the person inside the block.
- «Automatic»: a prompt of a plugin, of `scripts/ci`, of the command `switch`,
  of the makemigrations command, or the briefing of Minion HQ.

The PR summary page applies the rules of «Written by Claude» in
`~/kylie-mods/kylie-pr/bin/fork_prompts.py`. Change both together.

For Claude, show the background tasks below the prompts, fixed at the bottom of
the view: their number and the time of the last turn end, then at most six
tasks with type, status, description and command, agent type, workflow or tool.
The kylie-waits mod writes them to `~/.claude/kylie-waits/<session>.tasks.json`
at each turn end of a session that had a background task. No file, or a file
from before the start of the session process, means no background tasks. Codex
logs no running background terminal, so the Codex view has no tasks section.

## Claude per PR

Every PR row with a worktree carries one Claude control while no Claude or Codex
terminal of the PR is open (see Terminals in rows); other rows have none. It opens the
PR's Claude session as the `claude` CLI in a VS Code terminal, never in the
Claude Code chat panel. Do not assign a fixed terminal name: Claude's live
title shows `◐`/`◑` while it works and `✳` while it is idle or waiting for input.
Associate each terminal with its PR path in `MINION_HQ_CLAUDE_PR` so title
changes do not open duplicate terminals:

- A running terminal of the PR is focused, including an existing `Claude pr-N`
  terminal.
- Otherwise the PR's newest Claude session resumes with
  `claude --resume <id>` in the folder it started in, without a prompt. It
  shows its last reply and runs no turn until the user sends a prompt or a
  command. A session belongs to the PR when its id in
  `.ci/session-titles` has a title `scripts/rename-session` began with that
  `pr-N`, and its transcript lies in any Claude project directory, also of a
  folder outside Kylie such as the one of a Remote Control service. The folder
  it started in is the PR worktree when the transcript lies in the worktree's
  project directory, also for a `/fork-pr` fork whose transcript starts with
  its parent's history; else it is the first `cwd` in the transcript's first
  256 KB whose project directory holds the transcript. Codex threads in the
  same registry do not count.
- A session that is already running is never resumed a second time: the
  terminal whose process tree holds it is focused, its tmux session is
  attached in a new terminal of the PR, also on another tmux server named by
  the process's `TMUX` and `TMUX_PANE`, or else a message names its pid.
  Liveness comes from Claude's session record with a matching process start
  time.
- A running [background session](#background-claude-sessions), such as a
  `/fork-pr` fork whose attach terminal closed, focuses the terminal whose tmux
  session shows it with `claude attach <job id>`, attaches that tmux session, or
  else opens one in a new terminal of the PR.
- Without a session, a click starts `claude` in the PR worktree with a briefing
  prompt: read `docs/PR_N/handoff.md` (else `spec_short.md` and `prompts.md`)
  and the PR's `scripts/ci status`. When the PR is blocked, the status names
  `Agent` as the owner of the blocker and no `ci postland` or `ci audit` job
  works in it, the session brings the PR to ready to land and asks Simon only
  for a step that needs him (Simon, 2026-12-08). Otherwise it reports only the
  next decision or action for Simon (Simon, 2026-12-11), and changes nothing
  yet. A click thus
  never opens an empty session, also for a PR that `ci postland` or Codex
  created, and the prompt attaches the session to the PR at once.

`claude` is the terminal's process, not a command typed into a shell. Minion HQ
sends no prompt other than this briefing and the `continue` of a
[restored session](#claude-session-restore) whose last turn did not finish,
and starts no CI run or agent work by itself. Clicking the
control never toggles the row; the terminal that it shows opens the row as
[Expansion](#expansion) describes. Look up the session to resume on click, never
during refresh, polling, or agent scans.

## Claude session restore

Over SSH, the shell function `claude` of business-operations
`agent-config/shell/claude.sh` starts each interactive session in its own tmux
session on the socket `claude`. Such a session keeps running when its
terminal, the window or the SSH connection ends. Elsewhere, quitting VS Code
ends every terminal. At its next start, the window brings back the same
Claude sessions at their tab places:

- The Machine setting `terminal.integrated.persistentSessionReviveProcess`
  `onExitAndWindowClose` of business-operations `agent-config` makes VS Code
  restore each terminal at its tab place, also a tab moved by hand. VS Code
  runs the terminal's start command again, in the folder that the terminal's
  process had when the window closed.
- A terminal that shows a tmux session waits in the folder
  `~/.local/state/claude-tmux/<session>`: the `claude` function changes to it
  before it attaches, and Minion HQ opens its attach terminals in it. A shell
  that starts in such a folder attaches the session when no client shows it
  and closes after it, and closes at once when the session has ended. When a
  client shows the session, as in a split of its terminal, the shell stays
  open in the session's folder.
- VS Code does not restore the terminals of user-run commands
  (`isTransient`), so a command never runs twice.

- Minion HQ starts Claude through that function: `/bin/bash -ic` with the
  `claude` command line, also for the Claude control of a PR row.
- The agent scan records the host's Claude sessions in
  `~/.local/state/minion-hq/claude-sessions.json`: each tmux session of the
  socket whose pane process is an interactive `claude` CLI session, then each
  such session whose process is a terminal's process or runs at most three
  generations below it. Each entry keeps the session id and the folder the
  session started in. The id comes from Claude's session record with a
  matching process start time. Entries keep their order; new ones come last.
  A `claude attach` gives its [background session](#background-claude-sessions),
  recorded with its job id, also when its PR has landed or is deployed
  (Simon, 2026-12-23).
  The sessions that the window's terminals show then take their places in the
  record in terminal order: the order in which the terminals opened. VS Code
  tells extensions nothing about a tab moved by hand.
  A window that opens another folder keeps the record. Until a scan writes the
  file, the workspace record of Minion HQ 0.13.59 and earlier stands in.
- For 15 seconds after a terminal opens or a command starts in a terminal, the
  scan runs each second on one timer, so a session started shortly before the
  window closes is recorded.
- A recorded session leaves the record after 30 seconds without its process,
  a background session after 30 seconds without its `claude attach`: Simon typed
  `/exit` or closed its terminal.
  A closing window ends the extension host first, so its sessions stay recorded.
- At activation, the first window of the host restores. A window that
  activates within 10 seconds while that window's extension host runs does
  not. The restore starts when no terminal has opened for 2 seconds, at the
  latest 10 seconds after activation, so VS Code has restored its terminals.
  A session in whose folder a terminal of the window waits stays with that
  terminal. In record order, each other session in a tmux session that no
  client shows gets a new terminal that attaches to it. A session that no longer runs resumes
  with `claude --resume <id>` in its folder. When its last turn did not
  finish, `continue` follows the id, so the lost step runs again: the last
  message of the transcript is a prompt, a tool call or a tool result without
  Claude's reply. A reply that ends the turn, a question to the user
  (`AskUserQuestion`, `ExitPlanMode`), an interrupt by the user, a compaction
  and a local command finish a turn. Claude's own notes, such as «No response
  requested.» after a resume without a prompt, and subagent and meta entries
  are no message. A session that runs elsewhere, or
  one without its transcript, does neither. A background session whose
  `claude attach` ended, as after a restart of the server, opens in
  `claude attach` again, unless its job was removed. It starts with its last
  reply and runs no turn. Then each other tmux session of
  the socket that no client shows is attached, in start order. No terminal
  takes focus.
- After a VS Code update, a disconnected server can keep its terminal
  clients for three hours. At startup, use the first process scan to find
  terminal hosts of another VS Code Stable build. Check the connection log
  of each such server once. It must show a client that waits for a
  reconnect and no connected window. If all clients of a Claude or Codex
  session belong to such hosts, attach it as a detached session. Leave the
  old tmux clients alone: tmux draws each client at its own size. A client
  of unknown origin prevents this action.
- The Claude control of a PR row focuses the terminal of a tmux client that
  shows the PR's session, or attaches the session when no client shows it.
- Closing a terminal yourself ends the tmux session that it shows. A terminal
  that ends because the window closes or opens another folder leaves its
  session running.
- A terminal whose tmux client started 30 seconds or more before the window's
  extension host came back from an earlier window, as after a lost connection.
  A terminal that VS Code restores at the window start runs a new client. VS Code then shows
  nothing that the client draws, although keys still reach Claude. The agent
  scan attaches that session in a new terminal without focus and detaches the
  old client once, so the old terminal ends by itself and the session keeps
  running. The `Minion HQ` output channel logs each such session.
- Before it restores Claude sessions, the restoring window opens the shells
  `bash local`, `bash prd` and `dobby`, so they lead the terminal list of a window
  that VS Code restored nothing in. `bash local` opens in the default profile and
  shows the panel without focus. `bash prd` runs `bash -ic 'ssh prd; exec
  bash'`, so it connects again when VS Code restores it. `dobby` runs `bash
  -ic 'dobby; exec bash'`: the command `dobby` of business-operations
  `agent-config` shows the runs of the WhatsApp bot Dobby live, and after
  Ctrl+C the terminal is a local shell (Simon, 2026-12-22). A shell that a
  terminal of the window has by name stays as it is. VS Code can reconnect
  the shells of an earlier window some seconds after the terminals settled,
  as after a lost connection, and give them their names only later. For one
  minute, Minion HQ compares the names each second: a shell of the window
  with the name of a new shell closes the new one, so each shell stays once.
  The Machine setting
  `terminal.integrated.hideOnStartup` `whenEmpty` of business-operations
  `agent-config` stops VS Code's own default terminal ahead of them. VS Code
  restores other plain shells at their places, with a new process.
- The `Minion HQ` output channel logs each change of the record and, at
  activation, each session attached, resumed or not resumed with the reason.

## Terminal diagnostics

Use the existing Minion HQ output channel and its retention. Each terminal
event has the prefix `terminal ` and one JSON object with a UTC timestamp,
the extension host process ID and a terminal ID for this window. Include the
Codex pane key across window restarts. When the prompts view identifies the
thread, link its ID to the terminal. Exclude hidden terminals, titles, paths,
prompts, shell arguments, clipboard data, key presses and terminal contents.

Record terminals present at activation. Distinguish a Minion HQ request to
create, show or dispose of a terminal from the open, active and close events
that VS Code reports. Record the previous active terminal, the launch source,
the requested start, resume or attach operation, and any request to preserve
focus. Only the default shortcuts carry a binding marker. An unmarked command
has no known input method. An open event alone has no known source.

Record the first interaction that VS Code reports and the exit reason and
code when available. At each existing row comparison, record a change of
agent type, idle or busy state, PR number or match reason. A spinner frame
alone is no change. Use no new poll, process, file read or restore action.

## Terminals in rows

The Minion HQ rows show every terminal of the window, also plain shells, so the
terminal panel can hide its own tab list. They skip a terminal that an
extension created with `hideFromUser`, such as the `install` terminal in which
Remote-SSH holds the window's SSH connection on the laptop. A terminal belongs to a PR row when
that row's Claude control opened it, when its label starts with the
PR number, such as `✳ pr-7 …` or `Claude pr-7`, or when its folder is in the
PR worktree, also after `ci land` deleted it. The shells `bash local`,
`bash prd` and `dobby` never belong to a PR row, also with Claude in them or in a PR
worktree. A PR row shows a mark for each of its terminals after its label;
the tooltip holds the terminal's label. A terminal that runs Claude or Codex
has the mark of its agent (see Agents at work): the label tells whether it
works, waits for a prompt or holds a wait. Another terminal has the first
symbol of its label, or `›_`. The row of an agent terminal starts with the
same mark, and the mark replaces the glyph at the start of the label. When
the last reply of a terminal's Claude session came from a Fable model, its
mark is purple and the mark's tooltip ends with `· Fable`. The agent scan
finds the session of each terminal; the session of a `claude attach` terminal
is its background session, with the same prompts, pin, postpone, wait and
model as another session. The model comes from the last reply in the session's
transcript, so a `/model` choice shows with the next reply.
While a terminal of the PR runs Claude, its mark
replaces the PR row's Claude control. A terminal runs Claude when the Claude
control opened it, when it shows a claude tmux session, or when its label
starts with `Claude` or with Claude's title glyph: `✳`, `◐`–`◓` or a Braille
spinner. Other terminals come first after the pinned rows, under a
collapsible `terminals (N)` group, each in a row with its label, unless they
are pinned or postponed. They follow opening order until the user moves a row
of the group (see [Repository order](#repository-order)). A click on a
mark or a terminal row shows the terminal and gives it focus. The active
terminal's mark has an outline, and its PR row or terminal row is highlighted.
A terminal is idle unless its label starts with `◐`–`◓`, a Braille spinner,
`⏳` or `⏰`. The agent works, works in the background, or holds a kylie-waits
wait. Minion HQ reads the tmux pane titles before each choice below. When the
active terminal closes, Minion HQ shows the idle terminal of the next row
below and gives it focus, or of the nearest row above when no row below has
one, in place of VS Code's next terminal in its own tab order. When no row has
an idle terminal, it shows the terminal of the next row below, or of the
nearest row above. It never shows a postponed terminal row or a terminal of a
postponed PR. When only such terminals remain, VS Code's choice stays.

A terminal's label is its name, or the name of its process when the name is
empty, and its folder is the folder its process runs in, read from `/proc`. A
terminal that shows a tmux pane has the pane's title and folder instead: VS
Code names a terminal that it restored after its process, or not at all, until
a title with «Claude Code» arrives, and a tmux server without `set-titles`
sends no title. Such a terminal is a claude tmux session that the agent scan
finds below the terminal's process, a Codex session that Minion HQ opens or
restores, or a pane that the terminal's own process attaches with
`tmux attach-session` on any socket, read from its `/proc` command line.
Minion HQ uses `MINION_HQ_CODEX` to find the exact session on the
`minion-codex` socket, also for a new terminal that runs `tmux new-session -A`.
The row keeps the terminal name until the pane supplies a title. Its label
has the Codex spinner at work and one `◆` before the title at idle. A Codex
title that starts with `✳` or `◆` has only one `◆`. Claude keeps `✳`. A
Codex title ends with ` | ` and the name of its folder; the label leaves
this end out (Simon, 2026-12-21).

On terminal rows and PR rows, a clock shows the target PR or the minutes
left, rounded up. A narrow PR row shortens `PR 1752` to `1752` and `7 min`
to `7m`. Its tooltip keeps the full text. The detail disappears with the
clock. It changes neither the terminal title nor the PR that owns the row.

For Claude, use the current session's PR or time from
`~/.claude/kylie-waits/<pid>.json`, then an explicit `[blocked: awaiting pr N]`
in the title, then the next fixed one-time wakeup in `<session>.wakeups.json`,
then the time in `<session>.timer.json`, until which the background shells of
the session only sleep (Simon, 2026-12-29).
For Codex, use the target of the command or live helper below. A clock without
a known target or time stays alone. Use the existing terminal refresh.

When Codex records an exact `$wait N`, `$wait pr-N` or `/wait N` command
for a current Kylie PR, replace the spinner with `⏰` on the next visible
terminal refresh. For each busy Codex terminal without a confirmed wait,
read up to 16 KiB of new log data. Use only complete user commands.
The Prompts view can stay closed. Add no timer or process scan.

The clock has 30 seconds for the agent scan to confirm the live helper.
Before confirmation, clear it on a new prompt, turn change, cancellation,
rollback, helper exit or timeout. The live helper takes precedence and can
also start the clock after the timeout. When it exits, the pane title
controls the mark again. Never reuse the prompt of a confirmed wait.

Only a `ready to land` status in the target PR row changes the mark to `◆`
so the idle terminal keys reach it. If checks become outdated, the clock
returns. The helper still waits for the land.
The existing agent scan matches the live wait script and its `CODEX_THREAD_ID`
to a loaded thread. Use the pane process for a dedicated thread. On a shared
server, match a PR number at the start of the title only to a loaded
thread that owns the same PR in `.ci/session-titles`. A subagent can inherit
the title. For other panes match the full title. Leave ambiguous marks alone.
This changes only the Minion HQ terminal mark and navigation. It sends no
prompt and changes no PR status.

VS Code reports no name change to extensions, so a visible
Minion HQ view compares the terminals and reads these panes with one `tmux
list-panes -a` for each socket each second, and posts only a change; a read
that still runs skips the next one. A hidden view runs no timer.

Minion HQ contributes the default `false` for
`terminal.integrated.tabs.enabled`, so the terminal panel hides its own tab
list, and the terminal gets its width; a user or Machine setting overrides it.
In a terminal of the panel, Ctrl+PageDown and Ctrl+PageUp (Cmd+Shift+] and
Cmd+Shift+[ on a Mac) run Minion HQ's `Focus Next Terminal` and `Focus Previous
Terminal`. These commands replace VS Code's group commands. They move to the
next or previous idle terminal in row order, then through terminals without
rows in opening order, and wrap around. They skip hidden (`hideFromUser`)
terminals, postponed terminal rows and all terminals of postponed PRs, even
when the postponed header is open. From a postponed terminal they start at
its position. Without an active terminal they start at the first or last
eligible terminal. Without another eligible terminal they change nothing. They
act at once on the pane titles of the last read when it ended less than 2
seconds ago, and read the panes first otherwise. A key that follows within 1
second, before VS Code reports the terminal that the last key showed,
continues from that terminal.

Ctrl+Shift+N (Cmd+Shift+N on a Mac) runs `New Claude Session` in any part of the
window, in place of the VS Code key for a new window. Ctrl+Alt+N is not used:
on Windows, Ctrl+Alt is AltGr, and the layout United States-International
types ñ with AltGr+N, so VS Code never sees the key. It starts `claude` as [Claude per PR](#claude-per-pr) does, without
`MINION_HQ_CLAUDE_PR`, in the first workspace folder (else the home folder),
and focuses the terminal. Without the `claude` CLI it shows an error and opens
no terminal. In a terminal, the key runs the command only when
`terminal.integrated.commandsToSkipShell` lists `scmDiffStats.claude.new`.

Ctrl+Shift+F (Cmd+Shift+F on a Mac) runs `New Claude Session with Fable`, which
does the same with `--model fable --effort xhigh` (Simon, 2026-12-27). It
replaces the VS Code key for Show Search; Ctrl+Shift+H still opens the search
view. In a terminal, the key needs `scmDiffStats.claude.newFable` in
`terminal.integrated.commandsToSkipShell`.

Ctrl+Shift+J (Cmd+Shift+J on a Mac) runs `Continue Next PR` in any part of
the window. It visits `blocked` and `ready to land` PRs with a worktree in
view order, then [repository order](#repository-order) for rows the view
has yet to show. Each press starts after the last choice and wraps around.
It skips postponed PRs, PRs with an open Claude terminal and blocked PRs
with live agents. An idle Claude session without a terminal in this window
does not count as live: the shortcut opens it, such as a background session
that stayed detached after a window restart (Simon, 2026-12-22).

On a ready PR, the shortcut focuses its open Codex terminal even if Codex
shows a spinner or Claude is also open (Simon, 2026-12-21). Otherwise it
skips PRs with a Claude session that works. For other rows it resumes Codex if
the PR has a live Codex thread, or if no agent is live and Codex worked on
it last. It checks the
[Codex session registry](#codex-sessions) before a resume. It can reattach
a pane that predates the PR by the exact PR number at the start of its title.
An ambiguous match or a missing thread shows an error.

The shortcut opens [Claude](#claude-per-pr) for the remaining PRs. It sends
no prompt for a ready PR, even when Claude starts for the first time.
A blocked PR without a session gets the usual Claude briefing.

If no PR qualifies, a message says so. In a terminal, the key needs
`scmDiffStats.claude.continueNext` in
`terminal.integrated.commandsToSkipShell`.

In a terminal, Shift+Enter sends Esc and Enter, the bytes of Alt+Enter, so
Claude adds a line break to its prompt and does not send it. Without this key,
VS Code sends a plain Enter for Shift+Enter, and Claude in tmux cannot see the
Shift. In a plain shell, the key does nothing.

## Background Claude sessions

`claude --bg`, as `/fork-pr` runs it, starts a Claude session without a
terminal. The agent scan opens each such session that starts in a workspace
folder after the window activates in a new terminal, which runs
`claude attach <job id>` in the session's folder. That command runs in its own
tmux session `claude-attach-<job id>` of the socket `claude`, so it goes on when
the window closes: Claude stops a background session about an hour after its
last `claude attach` ended. A second `claude attach <job id>` shows the same
tmux session. A background session has one screen size for all its attach
clients, so a second one of another width breaks its lines. The terminal opens in the
background: the focus and the visible terminal stay, because a fork can start
while Simon reads or types in another terminal. The Minion HQ rows list it. Only a session whose name
ends with ` (Branch)` opens: Kylie's `scripts/fork-session` gives each fork
that name until the fork creates its PR. A session that Simon moved to the
background, as with «Move to background and exit» of `/exit`, or started in
`claude agents`, stays detached. Each session opens once per
window. A session that started earlier opens only by the
[restore](#claude-session-restore). A session whose process start time does not
match its record always stays detached. `/exit` or ← in `claude attach` keeps the
session running and turns the process into `claude agents`, whose prompt
starts a new session. Within one second, Minion HQ then ends the Claude tmux
session that started with `claude attach`, also after a window restart
(Simon, 2026-12-22). Its terminal closes with it. A `claude agents`
that Simon starts himself stays open. The `Minion HQ` output channel logs each
opened and closed session.

## Agents at work

A PR row shows one mark for each live agent session of the PR, after its
label (Simon, 2026-12-21). The mark is a star for Claude and a diamond for
Codex, and purple when the last reply of the Claude session came from a Fable
model. A yellow frame shows that the agent works. A pale mark shows that it
waits for a prompt. A clock shows a wait for a PR or a time. No mark pulses,
no word names the kind, and no row gives a count of sessions; the number of
marks is the number of agents. A narrow row keeps its marks.

A terminal of this window is the mark of its session; a click shows the
terminal (see Terminals in rows). A scanned session without a terminal in
this window has its own mark, such as a background session, an automatic job
or a Codex review: its tooltip names the session and its process, and a click
is the Claude or the Codex click of the PR. A Claude terminal stands for the
scanned session of its session process, and a `claude attach` terminal for its
background session. A terminal without such a process, such as a Codex
terminal, stands for one scanned session of its kind. A Claude session waits for a prompt when its
session record has the status `idle`, and waits for a time while its
`<session>.timer.json` names a later one. The row `kylie` shows no mark: the
terminal rows show its sessions.

Each session marks only its PR:

- A Claude session is a process with its own session record whose start time
  matches. A `claude attach` client, the daemon of background sessions and
  its hosts have none, so they mark no row.
- A Claude session whose name Kylie's renamer began with `pr-N` marks the row
  of the worktree `pr-N`, also as a background session. When that PR has no
  row, the session marks none.
- A Codex terminal whose tmux pane title, after its spinner or mark, begins
  with `pr-N` marks the row of `pr-N`.
- Another session marks the worktree that the last 256 KB of its Claude
  transcript name most, else the worktree of its process folder; the
  integration checkout counts as the row `kylie`.

A Codex app server without a loaded thread does not work, such as the helper
that a Codex review leaves behind after its Claude session ends (Simon, 2026-12-17).

A Codex thread marks its PR also when Codex runs in another folder, such as
`/home/azrael/kylie` (Simon, 2026-12-14). Codex keeps the log of each loaded
thread open, and the log's file name ends with the thread id. When Kylie's
`.ci/session-titles/<thread id>` begins with `pr-N`, the thread belongs to the
row of the worktree `pr-N` and replaces a Codex process in that worktree. The
thread works while the last turn event of its log is `task_started`; after
`task_complete` or `turn_aborted` it waits for a prompt. Each scan
reads only the lines that a log got since the last scan.

## Queue

A `queue` section at the bottom of the view tells what the automatic work of
Kylie CI does (Simon, 2026-12-10). It stays at the bottom while the rows
scroll and starts open. A click on its header collapses it to one line: the
number of Codex runs, the queued fixes and the open fix PRs. The webview keeps
this state. Its lines, each only when it has content:

- Codex: each running Codex run, named by the `scripts/ci` arguments of the
  process that started it, such as `review 1641`, or else by its folder; a run
  of `ci postland` takes the job line that the run printed last. The Codex app
  server is no run. Below: the week use, the allowed use and the next job time
  from `.ci/postland.json`. Claude: the same budget line.
- Run: the start and last step of a running `kylie-postland.service`, or its
  last end and its next start 15 minutes later.
- Fixes, Sweep and Finish: the queued fix jobs and those that need approval,
  the open fix PRs, the counts of done findings, the queued sweeps, and the
  finish queue with its skip counts and its next start.
- Todos: the automatic todos by the status that the last run printed.
- Master: the status, time and commit of `.ci/verify.json`.
- Tests: the PRs whose CI lock a process holds.

Lines with work in progress show their first line in yellow. The agent scan
reads the section every 7 s: one `systemctl --user show` call, the state files
only when their modification time changes, and the service's journal only
during a run or after a new run. It starts nothing.

The Finish count, its list and the PR markers use the same queue. CI saves
the candidates before it selects a job. Omit the job that the latest run
took, also after it ends. A later run can queue it again. Omit PRs with a
busy agent or agent terminal and PRs under test, ready to land or landed.
An idle Codex thread alone does not remove a PR from the queue.

## User-run CI requests

`ci land` and `ci remove` run only in a terminal that no agent started. The
kylie-pr mod's `/land` and `/remove` write `/tmp/kylie-pr/requests/<verb>-<ms>.json`
with the verb's words. The agent scan of a window with the workspace folder
`/home/azrael/kylie` takes each request by deleting it, so only one window
acts on it. Any process can write a request; the Kylie agent guard refuses
every agent tool call that names the request folder, as it refused agent
commands that named `ci land` when `/land` opened a PowerShell window:

- A request with another verb, a word outside the verb's documented target and
  flag forms, or an age over 60 s is deleted and logged; nothing runs.
- A window whose VS Code server has no connected client takes no request,
  because its terminal never starts: its server's `remoteagent.log` shows a
  client that waits for a reconnect and no connected client, as on the old
  build for three hours after a VS Code update. The request stays for a
  connected window.
- A `land` request runs at once. A `remove` request deletes a PR, so a modal
  dialog first asks `Run ci remove <words>?`. The run opens an unfocused
  terminal in the Kylie checkout that runs the verb, writes its output to
  `/tmp/kylie-pr/<verb>-<ms>.log` and its exit code to `<verb>-<ms>.rc`.
- A refused dialog runs nothing and writes exit code 130 with one log line.

## Agent switch

The command `switch` of business-operations `agent-config` moves a PR from
Claude to Codex or back (Simon, 2026-12-24). It ends the old session, starts the
new one without a terminal and writes `~/.local/state/agent-switch/open/<ms>.json`
with the agent and the PR number. The agent scan of a window with the workspace
folder `/home/azrael/kylie` takes each request by deleting it, then opens and
focuses the session as a click on the control of that agent does. A request
can only open a session: it starts no `ci` command. A request with another agent, no PR
number or an age over 60 s is deleted and logged. As with a user-run CI request,
a window whose VS Code server has no connected client takes none.

## Case per PR

A PR row carries a purple briefcase control, also in a narrow view, when
`.ci/pr-N.case`, which `ci case` records, holds a Case number that matches
`^[1-9][0-9]{0,6}$`. It shows while the mouse is on the row (Simon, 2026-12-21).
Its tooltip names the Case. Read the file within the
existing repository scan. Clicking the control opens
`https://kylie.duett-boutiques.ch/case/N` with `vscode.env.openExternal`, so
the browser of the machine that runs the VS Code window shows it. The click
never toggles the row; a refused open shows an error.

## Editor placement

Files, diffs, and images open in a floating editor window, in its last group,
and leave the main window's layout unchanged. Floating windows hold the last
groups, so the last group is floating when the editor groups outnumber the main
window's layout. Without a floating window, the click opens one. Clicks wait for
each other, so a second click uses that window and does not open another.

## Installation

Deployment scripts and installer tests must support Python 3.8, including
when the caller has activated Kylie's virtual environment.

Deployment updates the default VS Code profile and each existing profile that
already registers Minion HQ in the target extension host. In WSL, use the VS Code
server profile registry and the live window CLI for named profiles; the
headless WSL launcher does not select them. Only use window connections that
already report Minion HQ installed. Inactive profiles must be opened before
retrying a deployment that cannot update them. Resolve profile names from VS Code metadata before
installation; missing names fail deployment. Use the VS Code CLI for all writes. A shell that
outlived its window, such as a Claude session in tmux, names the closed CLI
socket of that window; the CLI then uses the newest socket that a running window
serves, and without one deployment fails.
Verify each target profile registers the released version and its installed
files match the tested package, excluding only installer-added manifest metadata.
An existing version directory alone does not prove installation.
