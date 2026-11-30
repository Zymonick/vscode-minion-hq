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
A PR that `ci postpone` marks with `.ci/pr-N.postponed` leaves its group and
follows last, after `no group`, under one `postponed` header with its row
count. That header starts collapsed until the user opens it.
A PR whose squash commit is on `master` leaves its group and follows last,
after `postponed`, under one open `landed` header with its row count.
A click on a header collapses or opens its rows. Collapse All and Expand All
leave the headers as they are. Without any group, postponed or landed PR, no
header appears.

## Loading

While a repository without a row is read, the view title shows a spinning
loading icon to the left of its buttons. Refreshes of shown rows, including
the periodic poll, show no loading indicator. The row list shows no loading
message above its rows and keeps its layout during refreshes.

## Expansion

A `pr-N` worktree row starts collapsed until the user opens it; other rows start
open. Opening a worktree row also opens its Vs master section, whatever state that
section was left in. When the active terminal changes to a terminal of a PR
row (see Terminals in rows), or the PR row of the active terminal appears, that
row, its Vs master section and its header open once. At the next change of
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
screenshot control, the `[landed]` marker and the agent's estimate from
`docs/PR_N/cx_estimate.json` of the Kylie checkout. In place of Vs master, an
open `Landed (N)` section lists the files of the squash commit, with its short
hash and age. The collapsed row and the section show the estimate and the
commit's line totals, without a measured `cx`. A click on a file opens the
commit diff from the Kylie checkout. The row has no Claude or Codex control.
The repository scan reads these rows with Git in the Kylie checkout, only for
the PRs that a terminal names; it adds no polling.

## Narrow view

A row that does not fit truncates its parts with an ellipsis in this order:
the origin and custom labels and a file's folder, the conflicts and agent
markers, the task status marker or a file name, then the branch or CI label of
a worktree row. Section and worktree names, up to half the row, `↓N`, the
Claude, Codex, screenshot and Case controls, and the number columns keep their
full width.

Below 560 px each indent level is one character wide, and the gaps between
the parts of a row are narrower. PR rows show their number without `pr-`, also
in the origin marker, `ready to land` as `land`, and `conflicts 471` as
`c471`. The conflicts marker then gives way after the task status marker.
PR rows hide the Codex and screenshot controls. The number columns drop the `est` and `cx` words, become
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
exclude root `docs/` files and the same CI, test, migration, and identified
vendor paths as application complexity. Reuse the complexity path classifier and vendor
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

Identified vendor libraries and migration files, in a directory named
`migrations`, stay outside both totals and show no score; each side of a rename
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
Keep file and diff navigation, refresh, expansion, and Claude, Codex, screenshot and Case per PR controls.
Use the existing refresh lifecycle; do not add polling or background jobs for
readiness.

## Claude per PR

Every PR row with a worktree carries one Claude control while no Claude
terminal of the PR is open (see Terminals in rows); other rows have none. It opens the
PR's Claude session as the `claude` CLI in a VS Code terminal, never in the
Claude Code chat panel. Do not assign a fixed terminal name: Claude's live
title shows `◐`/`◑` while it works and `✳` while it is idle or waiting for input.
Associate each terminal with its PR path in `MINION_HQ_CLAUDE_PR` so title
changes do not open duplicate terminals:

- A running terminal of the PR is focused, including an existing `Claude pr-N`
  terminal.
- Otherwise the PR's newest Claude session resumes with
  `claude --resume <id> continue` in the folder it started in, so it continues
  its work at once. A session belongs to the PR when its id in
  `.ci/session-titles` has a title `scripts/rename-session` began with that
  `pr-N`, and its transcript lies in any Claude project directory, also of a
  folder outside Kylie such as the one of a Remote Control service. The folder
  it started in is the first `cwd` in the transcript's first 256 KB whose
  project directory holds the transcript. Codex threads in the same registry
  do not count.
- A session that is already running is never resumed a second time: the
  terminal whose process tree holds it is focused, its tmux session is
  attached in a new terminal of the PR, also on another tmux server named by
  the process's `TMUX` and `TMUX_PANE`, or else a message names its pid.
  Liveness comes from Claude's session record with a matching process start
  time.
- Without a session, `claude` starts in the PR worktree, so its first prompt
  attaches it to the PR.

`claude` is the terminal's process, not a command typed into a shell. Minion HQ
sends no prompt other than the `continue` of a click-resumed session or of a
restored session whose last turn did not finish, and starts no CI run or
agent work by itself. Clicking the
control never toggles the row; the terminal that it shows opens the row as
[Expansion](#expansion) describes. Look a PR's session up on click, never during
refresh, polling, or agent scans.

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
- VS Code does not restore the terminals of user-run commands and of Codex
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
  The sessions that the window's terminals show then take their places in the
  record in terminal order: the order in which the terminals opened. VS Code
  tells extensions nothing about a tab moved by hand.
  A window that opens another folder keeps the record. Until a scan writes the
  file, the workspace record of Minion HQ 0.13.59 and earlier stands in.
- For 15 seconds after a terminal opens or a command starts in a terminal, the
  scan runs each second on one timer, so a session started shortly before the
  window closes is recorded.
- A recorded session leaves the record after 30 seconds without its process.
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
  one without its transcript, does neither. Then each other tmux session of
  the socket that no client shows is attached, in start order. No terminal
  takes focus.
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
  `bash local` and `bash prd`, so both lead the terminal list of a window that
  VS Code restored nothing in. `bash local` opens in the default profile and
  shows the panel without focus. `bash prd` runs `bash -ic 'ssh prd; exec
  bash'`, so it connects again when VS Code restores it. A shell that a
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

## Terminals in rows

The Minion HQ rows show every terminal of the window, also plain shells, so the
terminal panel can hide its own tab list. They skip a terminal that an
extension created with `hideFromUser`, such as the `install` terminal in which
Remote-SSH holds the window's SSH connection on the laptop. A terminal belongs to a PR row when
that row's Claude or Codex control opened it, when its label starts with the
PR number, such as `✳ pr-7 …` or `Claude pr-7`, or when its folder is in the
PR worktree, also after `ci land` deleted it. A PR row shows a mark for each of its terminals before the Claude
control: the first symbol of the label, such as `✳` or `◐`, or `›_`; the
tooltip holds the label. While a terminal of the PR runs Claude, its mark
replaces the PR row's Claude control. A terminal runs Claude when the Claude
control opened it, when it shows a claude tmux session, or when its label
starts with `Claude` or with Claude's title glyph: `✳`, `◐`–`◓` or a Braille
spinner. Other terminals come first, in opening order, under a
collapsible `terminals (N)` group, each in a row with its label. A click on a
mark or a terminal row shows the terminal and gives it focus. The active
terminal's mark has an outline, and its PR row or terminal row is highlighted.
A terminal is idle unless its label starts with `◐`–`◓`, a Braille spinner,
`⏳` or `⏰`: Claude works, works in the background, or holds a kylie-waits
wait. Minion HQ reads the tmux pane titles before each choice below. When the
active terminal closes, Minion HQ shows the idle terminal of the next row
below and gives it focus, or of the nearest row above when no row below has
one, in place of VS Code's next terminal in its own tab order. When no row has
an idle terminal, it shows the terminal of the next row below, or of the
nearest row above.

A terminal's label is its name, or the name of its process when the name is
empty, and its folder is the folder its process runs in, read from `/proc`. A
terminal that shows a tmux pane has the pane's title and folder instead: VS
Code names a terminal that it restored after its process, or not at all, until
a title with «Claude Code» arrives, and a tmux server without `set-titles`
sends no title. Such a terminal is a claude tmux session that the agent scan
finds below the terminal's process, or a pane that the terminal's own process
attaches with `tmux attach-session` on any socket, read from its `/proc`
command line. VS Code reports no name change to extensions, so a visible
Minion HQ view compares the terminals and reads these panes with one `tmux
list-panes -a` for each socket each second, and posts only a change; a read
that still runs skips the next one. A hidden view runs no timer.

Minion HQ contributes the default `false` for
`terminal.integrated.tabs.enabled`, so the terminal panel hides its own tab
list, and the terminal gets its width; a user or Machine setting overrides it.
In a terminal of the panel, Ctrl+PageDown and Ctrl+PageUp (Cmd+Shift+] and
Cmd+Shift+[ on a Mac) run Minion HQ's `Focus Next Terminal` and `Focus Previous
Terminal`, which replace VS Code's group commands on these keys: they show the
next or previous idle terminal in the order of the rows, then the terminals
that the rows do not show yet in opening order, and wrap around. They skip a
`hideFromUser` terminal. Without an active terminal they start at the first
or last terminal. Without another idle terminal they change nothing. They
act at once on the pane titles of the last read when it ended less than 2
seconds ago, and read the panes first otherwise. A key that follows within 1
second, before VS Code reports the terminal that the last key showed,
continues from that terminal.

Ctrl+Alt+N (Cmd+Alt+N on a Mac) runs `New Claude Session` in any part of the
window. It starts `claude` as [Claude per PR](#claude-per-pr) does, without
`MINION_HQ_CLAUDE_PR`, in the first workspace folder (else the home folder),
and focuses the terminal. Without the `claude` CLI it shows an error and opens
no terminal. In a terminal, the key runs the command only when
`terminal.integrated.commandsToSkipShell` lists `scmDiffStats.claude.new`.

## Background Claude sessions

`claude --bg`, as `/fork-pr` runs it, starts a Claude session without a
terminal. The agent scan opens each such session that starts in a workspace
folder after the window activates in a new focused terminal, which runs
`claude attach <job id>` in the session's folder. Only a session whose name
ends with ` (Branch)` opens: Kylie's `scripts/fork-session` gives each fork
that name until the fork creates its PR. A session that Simon moved to the
background, as with «Move to background and exit» of `/exit`, or started in
`claude agents`, stays detached. Each session opens once per
window; a session that started earlier, or whose process start time does not
match its record, stays detached. `/exit` or ← in `claude attach` keeps the
session running and turns the process into `claude agents`, whose prompt
starts a new session. Within one second, Minion HQ then closes that attach
terminal. The `Minion HQ` output channel logs each opened and closed session.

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
- A `land` request runs at once. A `remove` request deletes a PR, so a modal
  dialog first asks `Run ci remove <words>?`. The run opens an unfocused
  terminal in the Kylie checkout that runs the verb, writes its output to
  `/tmp/kylie-pr/<verb>-<ms>.log` and its exit code to `<verb>-<ms>.rc`.
- A refused dialog runs nothing and writes exit code 130 with one log line.

## Codex per PR

Every PR row with a worktree also carries one small Codex terminal icon with a Codex tooltip,
except in a [narrow view](#narrow-view),
opening the interactive CLI in a VS Code terminal. Leave its name unset so
Codex's live title shows its activity indicator, including work and requests
for input. Set `tui.terminal_title` for this CLI invocation to `activity` followed
by `thread-title` for a resumed session, or `current-dir` for a new session.
The saved PR session title identifies resumed work even when its original
folder lies outside the PR worktree; a new session uses the PR folder name.
Do not change global settings, poll session state, or start background jobs.
Existing terminals retain fixed names until their name is cleared or they are
reopened from the PR control.
Associate each terminal with its PR path in `MINION_HQ_CODEX_PR` so title
updates and manual renames do not open duplicate terminals. Continue to
recognize existing `Codex pr-N` terminals. Focus that terminal when it is running;
otherwise resume the newest matching session with
`codex resume --remote unix:// --approve-for-me <id>` in its original folder.
Without a session, start `codex --remote unix:// --approve-for-me` in the PR
worktree. Prepare the same home's local server with the bounded, idempotent
`codex app-server daemon start` before opening the terminal; report startup
failure without opening a disconnected terminal. A later click may retry.
Use automatic approval review with the workspace-write sandbox for both launches.
Connect directly to the shared server so sessions open in the desktop app or
another window remain the same conversation. Do not restart the shared server
or change its feature settings to match the terminal.

Match the PR title in `.ci/session-titles` to an unarchived Codex rollout whose
metadata confirms the session id, an interactive CLI or IDE source, and the PR
worktree or a workspace folder. Claude associations, non-interactive runs,
subagents, and other projects do not count. Use `.ci/codex-runtimes` when present
to preserve the session's executable, `CODEX_HOME`, and `CODEX_SQLITE_HOME`;
otherwise use the current Codex home and CLI. If a recorded executable is no
longer available, use `codex` on PATH or in `~/.local/bin` with the same stores.

A CLI identified by its resume id or open rollout is focused in this window's
terminal. A CLI outside this window does not block opening a terminal connected
to the shared server. Background app servers do not identify an interactive
terminal. Legacy standalone terminals retain their writer until closed; do not
terminate them, remove writer locks, or fork the conversation automatically.
Concurrent clicks open only one terminal. Session lookup runs only on click and
reads bounded rollout metadata. The CLI is the terminal's process; send no prompt, start no CI run,
and never toggle the PR row when the control is clicked.

## Screenshots per PR

Outside a [narrow view](#narrow-view), a PR row carries a picture control
when `kylie-shots/PR_N` beside the worktrees folder, or one of its direct
subfolders, holds a PNG, WebP, JPEG or GIF image.
Its tooltip gives the image count and the `taken` time of `shots.json`, when
present. Detect the set within the existing repository scan; add no polling.

Clicking the control opens the set in a new window of the `KyliePreview`
Windows Chrome profile and never toggles the row. PowerShell `Start-Process`
requests a normal window, as `ci preview N open` does. Each click re-reads the set into a page in the extension
host's temporary folder; the set folder stays unchanged. The page shows CI's
`index.html` with its relative image links pointing into the set folder, then
every image of the set the page does not show, in natural path order. Without
`index.html` it shows all images. The page loads only images and runs no
script; links outside the set go nowhere. Clicking an image opens that file
full size in Chrome. A missing set or Chrome shows an error.

## Case per PR

A PR row carries a purple briefcase control, also in a narrow view, when
`.ci/pr-N.case`, which `ci case` records, holds a Case number that matches
`^[1-9][0-9]{0,6}$`. Its tooltip names the Case. Read the file within the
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

## Terminal

`terminal/minion-hq` attaches to or switches to the tmux session `kylie`,
creating it with a `shell` window in `/home/azrael/kylie`. The session holds at
most one sidebar pane, marked with the pane option `@minion_hq`, which runs
`terminal/hq.js`. On every `session-window-changed`, the sidebar moves to the
full-height left edge of the shown window, 46 columns wide, without taking
focus; a window left empty by the move closes. The session option `mouse` is
always on, so a click selects a pane and reaches the sidebar, and the wheel
scrolls. The launcher sets only session options and the window options of the
session's windows; global tmux options stay unchanged.

`terminal/hq.js` loads `extension/extension.js` unchanged with a stub `vscode`
module, as the extension tests do, and reuses its collectors, refresh order,
complexity export and session lookups. Rows are the worktrees of
`/home/azrael/kylie` except the checkout itself, filtered by
`scmDiffStats.excludePaths` from `~/.vscode-server/data/Machine/settings.json`,
in [repository order](#repository-order) without group headers. The scan runs
at start, every 15 seconds and on `r`; it reads readiness only through the
[PR readiness](#pr-readiness) report. The selected row's detail shows the
complete readiness reasons, the custom label, origin and conflicts.

`c` and `x` follow [Claude per PR](#claude-per-pr) and
[Codex per PR](#codex-per-pr) with tmux windows instead of VS Code terminals:
the agent is the window's process, the window has the PR's folder name, and
the pane options `@minion_pr` (worktree path) and `@minion_agent` (`claude` or
`codex`) identify it. A session that runs in another tmux pane is focused
there; a Claude session outside tmux shows a message with its pid. Every two
seconds the sidebar reads the agent pane titles and sets the window option
`@minion_glyph`: `✳` for a title that starts with `✳`, `◐` for one that starts
with another symbol. The status bar and the PR row show it. Diffs open in a
tmux popup with `git diff` from the merge base, including rename sources and
untracked files, paged by `less -R`.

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
