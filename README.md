# Minion HQ

A status and diff view for your worktrees in VS Code. Open **Minion HQ** from the Activity Bar to see changes, test status, and running agents. Run CI and Git actions in the terminal; apart from each PR's agent and Case controls, the panel has no steering buttons.

For every repository / git worktree open in the workspace:

- Line totals exclude the repository's root `docs/` directory, CI and test paths, migration files, and identified vendor libraries in worktree, Staged / Changes, Vs master, and commit rows. They share the [complexity exclusions](CONTRACT.md#complexity), including each side of renames; application templates and styles still count. Excluded files remain visible with their individual counts and diffs; file and commit counts still include them. Line totals work without qlty.
- **Staged / Changes** — only for checkouts without a master comparison, such as `master` itself: each file with green `+added` / red `−deleted` line counts in aligned columns next to a colored git status letter (M/A/D/R/U). Staged files open HEAD ↔ index; Changes open index ↔ working tree. Untracked files count their lines as additions and open directly.
- **File groups** — Staged, Changes, Vs master and commit files appear in Rules, Code, Migrations, CI and tests, Scripts, Docs, Other and Vendor groups, each sorted by path and collapsible. A group row counts all lines of its files; the [file group contract](CONTRACT.md#file-groups) defines the groups.
- **Vs master** — for branches other than `master`, the only file list: how many commits the branch is **behind master** (red `↓N`, also after the name of a collapsed worktree row), total `+x −y` from the merge base to the working tree (so master moving ahead doesn't pollute the numbers, and committed and uncommitted work appear together), and a per-file drill-down; clicking opens a merge-base ↔ working-tree diff. Untracked files show as added. Opening a worktree row always opens this section.
- **Complexity** — a `cx +N` column on the Vs master rows: how much the branch raised (orange) or lowered (green) cognitive complexity, scored with [`qlty metrics`](https://qlty.sh) at the merge base and in the working tree. The branch total counts application code; its tooltip reports CI and test complexity separately, alongside absolute scores and cyclomatic deltas. CI and test files retain their individual scores in grey because they are excluded from the application total. CI/test-only changes show a neutral `cx 0` total. The [complexity contract](CONTRACT.md#complexity) defines the exclusions. Templates, docs, migration files and other files qlty does not score show no number. Needs the `qlty` CLI (`~/.qlty/bin/qlty`, PATH, or `scmDiffStats.qltyCommand`); without it the column stays away. Scoring happens in a scratch git repository under the OS temp dir, never in the project, and every file content is scored once and cached there by its git blob id.
- **Dependencies** — additions, updates, and removals of identified vendored libraries appear separately on Vs master and collapsed worktree rows, for example `+1 dependency · PDF.js · 7.1 MB`. Hover for versions and sizes before/after. Size is the uncompressed tracked footprint, including bundled fonts, images, and other assets; it is not a browser download estimate. Library files show `vendor` in grey and are excluded from both application and test complexity. Application integration code outside those directories stays counted. Dependency reporting works without `qlty` and reads committed Git data, with no registry requests; revision snapshots are cached in memory.
- **PR identity** — a `pr-N` row shows its three-word summary, prefixed with `#<case> - ` when a case is associated. Identity and readiness are read directly from CI state without command settings.
- **PR readiness** — each PR shows the status reported by Kylie CI, including missing agent sign-off, outdated review, failed or outdated checks, WIP, blocked, ready to land, testing, and landed. A PR with status `[wip]` shows `[queue]` while it waits in the automatic finish queue. When an agent takes it, the row shows the CI status again. Its tooltip contains check results, review details, and the responsible person’s next action. A passing test alone does not mean the PR is ready to land.
- **Custom PR label** — use `ci label 606 "Waiting for Simon"` (replace `606` with your PR), then refresh Minion HQ. `ci label 606` clears it. The custom label appears before the separate agent-managed status, which retains its readiness, colour and action tooltip. This requires the Kylie CI label command.
- **Claude per PR** — every PR row has a `✻` Claude control that opens the PR's session as `claude` in a VS Code terminal whose live title shows `◐` while Claude works and `✳` while it is idle or waiting for you. It focuses that terminal when it is open, even after its title changes; otherwise it resumes the newest Claude session `scripts/rename-session` titled `pr-N` (`claude --resume <id>`, in the folder the session started in, without a prompt, so it shows its last reply and runs no turn), or starts `claude` in the PR worktree, where your first prompt attaches the session to the PR. A session already running in another terminal is focused there rather than resumed twice. The separate Codex control opens Codex threads. After VS Code restarts, every Claude session that ran in the window's terminals resumes in a new terminal, in the same order, also a background session such as a `/fork-pr` fork whose PR has landed; a session you ended more than 30 seconds before the window closed, or started in the last seconds before you quit, does not come back. The `Minion HQ` output channel shows what was recorded and resumed. A terminal opened by an earlier release keeps its fixed `Claude pr-N` name until you exit Claude and reopen it from the PR's Claude control. Needs the `claude` CLI on PATH or in `~/.local/bin`.
- **New Claude session** — Ctrl+Shift+N (Cmd+Shift+N on a Mac), or `Minion HQ: New Claude Session` in the command palette, starts `claude` in a new terminal in the window's first folder, without a PR. In a terminal the key works only when `terminal.integrated.commandsToSkipShell` lists `scmDiffStats.claude.new`. Change the key in Keyboard Shortcuts (Ctrl+K Ctrl+S).
- **New Claude session with Fable** — Ctrl+Shift+F (Cmd+Shift+F on a Mac), or `Minion HQ: New Claude Session with Fable` in the command palette, does the same with the Fable model at xhigh effort. It replaces the VS Code key for Show Search; Ctrl+Shift+H still opens the search view. In a terminal the key needs `scmDiffStats.claude.newFable` in `terminal.integrated.commandsToSkipShell`.
- **Continue next PR** — Press Ctrl+Shift+J (Cmd+Shift+J on a Mac) or select `Minion HQ: Continue Next PR`. Each press moves to the next eligible blocked or ready PR in row order. A ready PR opens without a prompt. If Codex is open on that PR, the shortcut focuses its terminal even when it shows a spinner. Otherwise it resumes the last agent, or opens Claude when there is no session. It skips postponed PRs, open Claude terminals and blocked PRs with a live agent. An idle Claude session without a terminal in the window opens. In a terminal the key needs `scmDiffStats.claude.continueNext` in `terminal.integrated.commandsToSkipShell`.
- **Opening a PR row** — a click that opens a PR row also shows its first Claude terminal, or, without one, does what the row's `✻` Claude control does. A click that collapses the row opens nothing.
- **Commits** — outgoing commits when an upstream exists, otherwise the most recent ones, each with `+x −y` vs its parent. Expanding a commit lazy-loads its files; clicking opens the parent ↔ commit diff for that file.
- Visible files open independently of VS Code's Git repository discovery and panel refresh. Revision sides are read-only Git snapshots from the selected worktree; working files remain editable. Missing sides of added or deleted files are empty. Failed reads show an error instead of silently opening a different view.
- **Excluded worktrees** — `scmDiffStats.excludePaths` drops rows for checkouts that are nobody's work (an agent tool's scratch clones, a CI verify worktree). Patterns match the worktree's absolute path and its folder name, `*` inside one path segment and `**` across them; a pattern without a wildcard also excludes everything under it.
- Hover tooltips with `+x −y` on the **built-in** SCM rows (via a `FileDecorationProvider`).
- **Collapse All / Expand All** — panel title buttons close or open every worktree, section, and commit. Expanded commits load their files on demand; the view retains these choices alongside individual row toggles.
- **Postpone by drag** — drag a PR row, or a terminal row without a PR, onto the `postponed` header to postpone it; drag it onto another row to resume it.
- **Order terminals by drag** — drag a row of the `terminals` group onto another row of that group to put it before or after that row. Claude sessions and Codex terminals keep their place across a window restart.
- **Sort by PR Number / Group by App** — a panel title button switches the rows between their app groups and their PR number order; pinned, postponed and landed PRs keep their headers. The choice stays on this machine.
- **Show Flüstermiete / Hide Flüstermiete** — a panel title button shows or hides the section of the side project Flüstermiete, with its checkout and its Claude and Codex sessions, below all other rows. The choice stays on this machine.
- Auto-refreshes on git state changes and file saves; manual ↻ button in the panel title. Rows appear as each repository finishes; a spinning icon left of the title buttons shows while repositories without a row are read. Refreshes of shown rows show no loading indicator. Complexity scores follow after all basic rows are available, using the same working files as the displayed branch diff. Refreshes collect at most two repositories at once and combine requests received during a scan into one follow-up. Worktree discovery reads each shared list once per scan and combines concurrent requests into one follow-up. Rediscovering the same repositories in another order preserves the active scan and row order. Read-only Git queries leave the index untouched; untracked file reads are asynchronous.

Vendor discovery checks library subdirectories beneath `vendor`, `third_party`, `third-party`, and `staticfiles`, including nested copies of those directories and scoped npm packages. A library needs a `package.json` with a package name and version, or a `README.md` recording a versioned `registry.npmjs.org` archive. Directory names and file extensions alone never exclude code. Metadata identifies the library; it does not verify its integrity or security. Replacing a version is one update, and multiple copies of the same package count as one dependency with a combined footprint. For removed libraries the summary shows the removed size; for other changes it shows the size at HEAD.

Use the resource-scoped `scmDiffStats.vendorLibraries` setting for other vendored directories: `[{"name":"Example","path":"assets/example"}]`. Paths are exact repository-relative directories without wildcards or trailing slashes. Keep local adapters outside declared vendor directories. These declarations apply to both compared revisions; automatic metadata is read separately at each revision. Unidentified files retain normal complexity scoring.

The panel is a webview (custom HTML/CSS) — that is what allows colors and aligned columns, at the cost of the file-icon-theme glyphs a native tree would have.

## Codex in Minion HQ

Press Ctrl+Shift+C (Cmd+Shift+C on a Mac) to run `Minion HQ: New Codex Session`.
It focuses a new terminal in Kylie. With text selected in a terminal, the keys still copy.
Each Codex row shows its live title with a spinner while Codex works and `◆` when idle.
The same marks appear on PR rows. Idle Claude sessions keep `✳`.
In Kylie, type `$wait 1752` to wait for PR 1752. Minion HQ shows `⏰ PR 1752` until
the PR is ready to land, then `◆` so you can reach the terminal with the
idle terminal keys. Keep Codex open. The task resumes after the land.
Claude's `/wait 1752` shows the same target. For `/wait 10m` or `/wait 14:30`,
the clock shows the minutes left, rounded up. Hover over a compact mark on a
PR row for the full wait and terminal title.

The **Prompts** view in the secondary side bar follows the active Minion HQ
Codex terminal or Claude terminal. It shows each prompt in full, with its pasted
images. Click an image to open it in full size. Click a Claude or Codex prompt
to focus the terminal and scroll to that prompt. In fullscreen Codex, the
terminal can page through the transcript before it reaches the prompt.
The text that you typed is plain. Text that Claude wrote for a fork stands
in an orange block, and an automatic prompt
in a grey one. The view hides for plain shells. For
Claude, its bottom shows the background tasks at the last turn end. If two
Codex threads have the same title on a shared server, give the active thread a
unique title with `/rename` in Codex.

Use the >_ control on a PR to open its Codex conversation. Land the Kylie
support for `rename-session --codex-pr` first. From the command palette,
search for `Minion HQ` and `Codex` to start in Kylie, Minion HQ or Business
Operations, continue the next PR, or finish one eligible PR unattended.
For a follow-up, focus the Codex PR terminal and choose Toggle Codex
Continuation after Deployment. Keep the window and terminal open. Run
the command again to cancel. See [Codex sessions](CONTRACT.md#codex-sessions).

## Trace a terminal

In VS Code, open **View → Output** and select **Minion HQ**. Filter for
`terminal `. Follow the same `host` and `id` in one window, or the Codex
`pane` across restarts. Each line has a UTC timestamp.

A `create` event gives the Minion HQ source and requested operation.
For example, `codex.new.binding` carries the default shortcut marker.
`codex.new.command` has no marker and `codex.restore` attaches an existing
session. An `open` event without a matching `create` gives no launch source.
`show` records a request. `active` records the switch that VS Code reports.
`interaction` marks the first reported interaction without its contents.
`state` gives the activity and the reason for the PR match. A null PR with
`no-match` means that no launch assignment, title prefix or folder matched.

## Install

Run `./build.sh` to package and install locally with the profile checks described below. Use `./build.sh --package-only` only when a package without installation is needed.

Keep the VS Code window for the target profile open. The installation activates at the next VS Code start; then open **Minion HQ** from the Activity Bar.

Minion HQ updates the existing SCM Diff Stats installation. The extension ID `simon.scm-diff-stats` and `scmDiffStats.*` settings remain compatible with existing installations.

## Deploy

Keep the Kylie VS Code window open in its `minion-hq-minimal` profile. Run `/home/azrael/.local/bin/minion-hq-deploy` from any folder, optionally followed by a quoted commit message. It runs CI, commits all pending changes in its Minion HQ checkout, pushes that checkout's current branch to `origin`, and installs into the default profile and existing Minion HQ profiles in the target extension host.

Named WSL profiles are updated through their running windows. The headless WSL launcher ignores `--profile`, so its success message can leave the active profile on an older release. Deployment must verify the user's profile registration and installed files against the tested package; checking only the default profile or an existing version directory is insufficient. If a profile cannot be updated, open a VS Code window using that profile and rerun the deployment command.

The verified update activates at the next VS Code start. Do not use **Developer: Restart Extension Host** or **Developer: Reload Window** to activate it earlier: each restarts the Windows extension host, whose WSL launch owns the WSL server, and ends every Claude terminal. A failed check or push stops deployment; installation failure leaves the pushed commit available for retry. The command uses Node.js 24 from PATH or nvm; `NODE_BIN` overrides detection.

Install the command once from the desired checkout with `mkdir -p "$HOME/.local/bin"` and `ln -s "$PWD/deploy.sh" "$HOME/.local/bin/minion-hq-deploy"`. Keep that checkout on disk and include `$HOME/.local/bin` in PATH. The script follows the symlink to its checkout. Deployment accepts only worktrees of `/home/azrael/vscode-minion-hq`, the exact `git@github.com:Zymonick/vscode-minion-hq.git` origin, the existing release branch other than `master` or `main`, and the `simon.scm-diff-stats` extension. It pushes the current branch without merging it into another branch. Running `./deploy.sh` directly has the same behavior.

## Develop

Everything lives in `extension/extension.js` (plain JS, no build step, no dependencies).

Use Node.js 24, Python 3, and Bash. With nvm installed, run `nvm use` to select the project’s Node version. No npm dependencies are required.

```bash
./ci.sh                    # check syntax, run tests, and build the VSIX
./build.sh --package-only   # build without installing
./build.sh                 # build and install locally; then restart the extension host
```

Bump `version` in `extension/package.json` **and** in `extension.vsixmanifest` when releasing.

The same `./ci.sh` runs in GitHub Actions on every push and pull request. It only checks and packages the extension; it does not publish releases or install it. Locally, `NODE_BIN=/path/to/node ./ci.sh` selects a specific Node executable.

[AGENTS.md](AGENTS.md) defines the required completion workflow for agent changes. Generated `.vsix` files are ignored.
