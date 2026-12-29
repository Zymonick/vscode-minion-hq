const vscode = require('vscode');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stripVTControlCharacters } = require('util');

const REPO_CONCURRENCY = 2;
const MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;

let gitApi = null;

function git(cwd, args) {
  return new Promise((resolve) => {
    // Read-only status checks must not rewrite the index and trigger Git watchers.
    cp.execFile('git', args, {
      cwd, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }, (err, stdout) => {
      resolve(err ? '' : stdout);
    });
  });
}

function gitFull(cwd, args) {
  return new Promise((resolve) => {
    cp.execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: stdout || '', err: stderr || '' });
    });
  });
}

// Empty-document scheme for diff sides that do not exist at a ref
// (file added or deleted between the two sides).
const EMPTY_SCHEME = 'scm-diff-stats-empty';
const emptyUri = (uri) => uri.with({ scheme: EMPTY_SCHEME });
const REVISION_SCHEME = 'scm-diff-stats-revision';

function readGit(repoPath, args) {
  return new Promise((resolve, reject) => {
    cp.execFile('git', ['--literal-pathspecs', ...args], {
      cwd: repoPath, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 15000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout, stderr) => {
      if (error) {
        error.message = error.killed ? 'Git read timed out.' : String(stderr || error.message).trim();
        reject(error);
      } else {
        resolve(stdout);
      }
    });
  });
}

async function revisionUri(repoPath, ref, relPath) {
  const uri = vscode.Uri.file(path.join(repoPath, relPath));
  if (ref === null) {
    return emptyUri(uri);
  }
  // Resolve to a blob now: even an index snapshot stays stable after another stage/commit.
  const index = ref === '';
  const output = await readGit(repoPath, index
    ? ['ls-files', '--stage', '-z', '--', relPath]
    : ['ls-tree', '-z', ref, '--', relPath]);
  const entry = output.toString().split('\0').find((line) => line.slice(line.indexOf('\t') + 1) === relPath);
  if (!entry) {
    return emptyUri(uri);
  }
  const fields = entry.slice(0, entry.indexOf('\t')).split(' ');
  if (index && fields[2] !== '0') {
    // A conflicted index has multiple stages; keep its working file accessible.
    return revisionUri(repoPath, 'HEAD', relPath);
  }
  if (!index && fields[1] !== 'blob') {
    throw new Error('This entry is not a file.');
  }
  return uri.with({ scheme: REVISION_SCHEME,
    query: JSON.stringify({ repoPath, blob: fields[index ? 1 : 2] }) });
}

function revisionSource(uri) {
  const source = JSON.parse(uri.query);
  if (!path.isAbsolute(source.repoPath) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.blob)) {
    throw new Error('Invalid revision.');
  }
  return source;
}

const revisionFileSystem = {
  watch() { return { dispose() {} }; },
  async stat(uri) {
    const { repoPath, blob } = revisionSource(uri);
    const size = Number((await readGit(repoPath, ['cat-file', '-s', blob])).toString());
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size };
  },
  readFile(uri) {
    const { repoPath, blob } = revisionSource(uri);
    return readGit(repoPath, ['cat-file', 'blob', blob]);
  },
  readDirectory() { throw vscode.FileSystemError.FileNotADirectory(); },
  createDirectory() { throw vscode.FileSystemError.NoPermissions(); },
  writeFile() { throw vscode.FileSystemError.NoPermissions(); },
  delete() { throw vscode.FileSystemError.NoPermissions(); },
  rename() { throw vscode.FileSystemError.NoPermissions(); },
};

async function workingUri(repoPath, relPath) {
  const uri = vscode.Uri.file(path.join(repoPath, relPath));
  try {
    await fs.promises.stat(uri.fsPath);
    return uri;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return emptyUri(uri);
    }
    throw error;
  }
}

function parseNumstat(out) {
  const files = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.*)$/);
    if (!m) continue;
    const binary = m[1] === '-';
    let p = m[3];
    const r = p.match(/^(.*)\{(.*) => (.*)\}(.*)$/) || p.match(/^(.*) => (.*)$/);
    const oldPath = r ? (r.length === 5 ? r[1] + r[2] + r[4] : r[1]) : null;
    if (r) {
      p = r.length === 5 ? r[1] + r[3] + r[4] : r[2];
    }
    files.push({ path: p, ...(oldPath ? { oldPath } : {}),
      add: binary ? null : +m[1], del: binary ? null : +m[2], binary });
  }
  return files;
}

function parseNameStatus(out) {
  // lines: "M\tpath" or "R100\told\tnew"
  const map = {};
  for (const line of out.split('\n')) {
    const m = line.match(/^([A-Z])\S*\t(.*)$/);
    if (!m) continue;
    const parts = m[2].split('\t');
    map[parts[parts.length - 1]] = m[1];
  }
  return map;
}

// the old path of every rename/copy in `--name-status --find-renames` output,
// keyed by the new path — the base-side name of a moved file
function parseRenames(out) {
  const map = {};
  for (const line of out.split('\n')) {
    const m = line.match(/^[RC]\d*\t(.*)\t(.*)$/);
    if (m) map[m[2]] = m[1];
  }
  return map;
}

// Root docs/ holds PR records and one-off analysis scripts, never application code.
function isDocsPath(filePath) {
  // Git quotes paths containing non-ASCII or special characters.
  return filePath.replace(/^"|"$/g, '').startsWith('docs/');
}

function isExcludedLinePath(filePath) {
  const normalized = filePath.replace(/^"|"$/g, '');
  return isDocsPath(normalized) || isVerificationPath(normalized) || isMigrationPath(normalized);
}

function sumFiles(files) {
  return files.reduce((total, file) => {
    if (!file.vendorHead && !isExcludedLinePath(file.path)) {
      total.add += file.add || 0;
    }
    if (!file.vendorBase && !isExcludedLinePath(file.oldPath || file.path)) {
      total.del += file.del || 0;
    }
    return total;
  }, { add: 0, del: 0 });
}

async function countLines(file) {
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) return null;
    const buf = await fs.promises.readFile(file);
    if (buf.includes(0)) return null;
    if (buf.length === 0) return 0;
    let n = 0;
    for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) n++;
    if (buf[buf.length - 1] !== 10) n++;
    return n;
  } catch {
    return null;
  }
}

async function collectRepo(repoPath, testing) {
  const [unstagedOut, stagedOut, untrackedOut, branchOut, statusOut] = await Promise.all([
    git(repoPath, ['diff', '--numstat']),
    git(repoPath, ['diff', '--numstat', '--cached']),
    git(repoPath, ['ls-files', '--others', '--exclude-standard']),
    git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(repoPath, ['status', '--porcelain']),
  ]);

  // status letters: index (staged) and worktree columns
  const idxLetter = {}, wtLetter = {};
  for (const line of statusOut.split('\n')) {
    if (line.length < 4) continue;
    let p = line.slice(3);
    const arrow = p.indexOf(' -> ');
    if (arrow >= 0) p = p.slice(arrow + 4);
    if (line[0] !== ' ' && line[0] !== '?') idxLetter[p] = line[0];
    if (line[1] !== ' ') wtLetter[p] = line[1] === '?' ? 'U' : line[1];
  }

  const branch = branchOut.trim();
  const withLetter = (files, letters, fallback) =>
    files.map((f) => ({ ...f, letter: letters[f.path] || fallback }));
  const unstaged = withLetter(parseNumstat(unstagedOut), wtLetter, 'M');
  const staged = withLetter(parseNumstat(stagedOut), idxLetter, 'M');
  const untracked = [];
  for (const p of untrackedOut.split('\n').filter(Boolean)) {
    const n = await countLines(path.join(repoPath, p));
    untracked.push({ path: p, add: n, del: n == null ? null : 0, binary: n == null, untracked: true, letter: 'U' });
  }
  const declarations = vendorDeclarations(repoPath);
  // Reuse metadata within this scan; index and working files can change between scans.
  const lineRoots = new Map();
  await markLineVendors(repoPath, 'HEAD', '', staged, declarations, lineRoots);
  await markLineVendors(repoPath, '', null, [...unstaged, ...untracked], declarations, lineRoots);

  let vsMaster = null;
  let masterSha = '';
  if (branch && branch !== 'master') {
    const refs = (await git(repoPath, ['rev-parse', '--quiet', 'master', 'HEAD'])).trim().split('\n');
    masterSha = refs[0];
    const headSha = refs[1];
    if (masterSha && headSha) {
      const [behindOut, aheadOut, mbOut] = await Promise.all([
        git(repoPath, ['rev-list', '--count', `${headSha}..${masterSha}`]),
        git(repoPath, ['rev-list', '--count', `${masterSha}..${headSha}`]),
        git(repoPath, ['merge-base', headSha, masterSha]),
      ]);
      const mergeBase = mbOut.trim();
      // The branch diff runs from the merge base to the working tree, so committed
      // and uncommitted work share one list; untracked files count as added.
      const [numstatOut, nameStatusOut] = await Promise.all([
        git(repoPath, ['diff', '--numstat', '--find-renames', mergeBase]),
        git(repoPath, ['diff', '--name-status', '--find-renames', mergeBase]),
      ]);
      const files = withLetter(parseNumstat(numstatOut), parseNameStatus(nameStatusOut), 'M');
      const dirty = new Set([...staged, ...unstaged].map((f) => f.path));
      for (const f of files) {
        if (dirty.has(f.path)) f.uncommitted = true;
      }
      files.push(...untracked.map((f) => ({ ...f, letter: 'A', uncommitted: true })));
      await markLineVendors(repoPath, mergeBase, null, files.filter((f) => f.uncommitted), declarations, lineRoots);
      const renames = parseRenames(nameStatusOut);
      const dependencies = await collectDependencies(repoPath, mergeBase, headSha, files, renames).catch((e) => {
        log('dependencies: ' + path.basename(repoPath) + ': ' + e.message);
        return null;
      });
      vsMaster = {
        behind: +behindOut.trim() || 0,
        ahead: +aheadOut.trim() || 0,
        mergeBase,
        headSha,
        files,
        totals: sumFiles(files),
        dependencies: dependencies ? dependencies.changes : null,
        vendorRoots: dependencies,
        renames,
        cx: null,
      };
    }
  }

  const aheadUpstreamOut = await git(repoPath, ['rev-list', '--count', '@{u}..HEAD']);
  const aheadUpstream = aheadUpstreamOut.trim() === '' ? null : +aheadUpstreamOut.trim();

  // branch repos: only commits not already on master; master itself: recent history
  const logOut = vsMaster
    ? await git(repoPath, ['log', '-n', '50', '--pretty=format:%x01%H%x02%h%x02%s%x02%cr', '--numstat', 'master..HEAD'])
    : await git(repoPath, ['log', '-n', '30', '--pretty=format:%x01%H%x02%h%x02%s%x02%cr', '--numstat']);

  const commits = [];
  const commitChanges = new Map();
  for (const entry of logOut.split('\x01')) {
    if (!entry.trim()) continue;
    const lines = entry.split('\n');
    const [hash, short, subject, when] = lines[0].split('\x02');
    const files = parseNumstat(lines.slice(1).join('\n'));
    commitChanges.set(hash, files);
    commits.push({ hash, short, subject, when, ...sumFiles(files), files: files.length });
  }
  const shownCommits = vsMaster
    ? commits
    : aheadUpstream != null && aheadUpstream > 0
      ? commits.slice(0, aheadUpstream)
      : commits.slice(0, 8);
  const commitsLabel = `Commits (${shownCommits.length})`;
  for (const commit of shownCommits) {
    const files = commitChanges.get(commit.hash);
    await markLineVendors(repoPath, commit.hash + '^', commit.hash, files, declarations, lineRoots);
    Object.assign(commit, sumFiles(files));
  }

  const totals = sumFiles([...staged, ...unstaged, ...untracked]);
  const ci = await collectCi(repoPath, branch);
  if (ci && testing && testing.has(ci.serial)) {
    ci.state = 'testing'; ci.reason = 'A CI operation is running'; ci.checkLabel = 'Checks running';
  }
  const pr = await collectPr(repoPath, masterSha, testing, ci);
  const name = path.basename(repoPath);
  return {
    repoPath,
    name,
    // `ci group` names a PR's Kylie app or area; Minion HQ's own checkouts are minion work.
    group: pr ? pr.group : name.startsWith('minion-') ? 'minion' : '',
    postponed: !!(pr && pr.postponed),
    side: inSide(repoPath),
    branch,
    staged,
    unstaged,
    untracked,
    totals,
    vsMaster,
    commits: shownCommits,
    commitsLabel,
    upstream: aheadUpstream != null,
    ci,
    pr,
  };
}

const SUMMARY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+){2}$/;
const CASE_NUMBER_RE = /^[1-9][0-9]{0,6}$/;
const GROUP_RE = /^[a-z][A-Za-z]{1,19}$/; // scripts/ci GROUP_RE

// ── Excluded worktrees ──────────────────────────────────────────────────────
// A repository's worktree list also carries checkouts that are nobody's work:
// scratch clones an agent tool made for itself, a CI verify worktree. Those
// rows are noise, and `scmDiffStats.excludePaths` drops them: each pattern is
// matched against the worktree's absolute path and against its folder name,
// with `*` (one path segment) and `**` (any) as the only wildcards; a pattern
// without a wildcard also excludes everything under it.
function globToRegExp(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*';
        i++;
        if (pattern[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + re + '$');
}

function excludedPath(p, patterns) {
  const base = path.basename(p);
  for (const raw of patterns) {
    const pat = String(raw).trim().replace(/\/+$/, '');
    if (!pat) continue;
    if (/[*?]/.test(pat)) {
      const re = globToRegExp(pat);
      if (re.test(p) || re.test(base)) return true;
    } else if (p === pat || base === pat || p.startsWith(pat + '/')) {
      return true;
    }
  }
  return false;
}

function excludePatterns() {
  const v = vscode.workspace.getConfiguration('scmDiffStats').get('excludePaths');
  return Array.isArray(v) ? v : [];
}

// ── PR identity ─────────────────────────────────────────────────────────────
// scripts/rename-session titles every agent session "pr-N [status]: <label>",
// composed from scripts/ci state alone. The panel reads the same state, so a
// PR row says exactly what the sessions working in it say. This is deliberately
// The label and status are files on disk, and a
// row should carry them whether or not the ci tool itself is wired up.

function ciStateDir(repoPath) {
  return path.join(path.dirname(repoPath), '.ci');
}

function readCiState(ciState, name) {
  try {
    return fs.readFileSync(path.join(ciState, name), 'utf8').trim();
  } catch {
    return null; // absent or unreadable sidecar: the PR simply lacks that fact
  }
}

// A PR's human label: the three-word summary, behind "#<case> - " when `ci case`
// recorded the Kylie case it works on. Null for a slug predating the summary
// rule — the same fallback scripts/ci and scripts/rename-session make.
function labelFrom(slug, caseNumber) {
  if (!slug || !SUMMARY_SLUG_RE.test(slug)) return null;
  const summary = slug.replace(/-/g, ' ');
  return CASE_NUMBER_RE.test(caseNumber || '') ? '#' + caseNumber + ' - ' + summary : summary;
}

// The PR a separate topic came from, as `ci new --from/--on` recorded it in
// pr-N.from; null for none or a malformed sidecar, as scripts/ci reads it.
function originFrom(value, serial) {
  return /^[1-9][0-9]*$/.test(value || '') && +value !== serial ? +value : null;
}

// Minion HQ editors go to the last editor group, which is in a floating window
// when the groups outnumber the main window's layout: floating groups follow
// the main groups, and the click makes the main window the active one. Without
// a floating window, one opens. The queue lets a second click use that window.
let editorColumnQueue = Promise.resolve();
function editorColumn() {
  const column = editorColumnQueue.then(async () => {
    const last = () => Math.max(vscode.ViewColumn.Active, ...vscode.window.tabGroups.all.map((group) => group.viewColumn));
    const leaves = (groups) => (groups || []).reduce((count, group) => count + (group.groups?.length ? leaves(group.groups) : 1), 0);
    const layout = await vscode.commands.executeCommand('vscode.getEditorLayout');
    if (last() <= Math.max(1, leaves(layout?.groups))) {
      await vscode.commands.executeCommand('workbench.action.newEmptyEditorWindow');
    }
    return last();
  });
  editorColumnQueue = column.catch(() => {});
  return column;
}

// The production page of the Kylie Case that `ci case` linked to a PR.
const CASE_URL = 'https://kylie.duett-boutiques.ch/case/';

// Serials whose "PR N — …" squash commit is on master, each with that commit.
// Worktrees share refs, so one log per master revision answers for every row in
// the window.
const landedCache = { sha: null, serials: new Map() };
async function landedSerials(repoPath, masterSha) {
  return squashSerials(repoPath, masterSha, landedCache);
}

async function squashSerials(repoPath, sha, cache) {
  if (!sha) return new Map();
  if (cache.sha === sha) return cache.serials;
  const r = await gitFull(repoPath, ['log', '--format=%H %s', '-1000', sha]);
  const serials = new Map();
  for (const m of r.out.matchAll(/^([0-9a-f]+) PR (\d+) [—–-]/gm)) if (!serials.has(+m[2])) serials.set(+m[2], m[1]);
  if (r.code === 0) Object.assign(cache, { sha, serials });
  return serials;
}

// A landed PR is deployed when the commit that prd runs contains its squash
// commit. prd's deploy.log names that commit: the last ./deploy.sh run whose
// "Code updated to <sha>" line is followed by "Deployment succeeded.". The
// observer's read-only kylie-logs shell serves the log. Only a landed row that
// is not known as deployed asks, at most every 14 s: a little less than the
// 15 s row poll, so each poll reads once and a deploy shows within about 17 s.
// Deployments only move forward, so a read without a success keeps the last
// known commit.
const DEPLOY_READ_MS = 14000;
const deployedCache = { sha: null, serials: new Map() };
let deployRead = { at: -Infinity, short: null, pending: null };

function readDeployLog() {
  return new Promise((resolve) => {
    cp.execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', 'kylie-logs', 'tail deploy.log 60'],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (err) log('deploy log: ' + (err.killed ? 'timed out' : String(err.message).split('\n')[0]));
        resolve(err ? null : stdout);
      });
  });
}

function deployedCommit(text) {
  let updated = null, deployed = null;
  for (const line of (text || '').split('\n')) {
    const m = line.match(/ Code updated to ([0-9a-f]{7,40})\s*$/);
    if (m) updated = m[1];
    else if (/ Deployment started\s*$/.test(line)) updated = null;
    else if (/ Deployment succeeded\.\s*$/.test(line) && updated) deployed = updated;
  }
  return deployed;
}

function deployedShort() {
  if (deployRead.pending) return deployRead.pending;
  if (Date.now() - deployRead.at < DEPLOY_READ_MS) return Promise.resolve(deployRead.short);
  const pending = readDeployLog().then((text) => {
    deployRead = { at: Date.now(), short: deployedCommit(text) || deployRead.short, pending: null };
    return deployRead.short;
  });
  deployRead.pending = pending;
  return pending;
}

async function isDeployed(repoPath, serial) {
  if (deployedCache.serials.has(serial)) return true;
  const short = await deployedShort();
  const sha = short && (await git(repoPath, ['rev-parse', '--verify', '--quiet', short + '^{commit}'])).trim();
  return (await squashSerials(repoPath, sha, deployedCache)).has(serial);
}

// PRs whose .ci/pr-N.lock a live process holds — a `ci test` / `ci land` run in
// flight. The kernel already publishes every held flock in /proc/locks, keyed by
// MAJOR:MINOR:INODE, so one small read plus a stat per PR row answers this: no
// walk over every process, and the lock files themselves are never opened here,
// so a starting ci run can never die on this probe. The presence of a lock file
// says nothing — scripts/ci never unlinks them, so .ci keeps one for every PR it
// has ever run; only the kernel's held set is evidence.
function scanTestingSerials(prWorktrees) {
  const held = new Set();
  if (!prWorktrees.length) return held;
  let text;
  try { text = fs.readFileSync('/proc/locks', 'utf8'); } catch { return held; }
  const locked = new Set();
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    // holders only: the kernel prefixes a blocked waiter's line with "-> "
    if (f[1] === 'FLOCK' && f[5]) locked.add(f[5]);
  }
  if (!locked.size) return held;
  for (const wt of prWorktrees) {
    const serial = +path.basename(wt).slice(3);
    let st;
    try { st = fs.statSync(path.join(ciStateDir(wt), 'pr-' + serial + '.lock')); } catch { continue; }
    const major = (st.dev >>> 8) & 0xfff;
    const minor = (st.dev & 0xff) | ((st.dev >>> 12) & 0xfff00);
    const key = major.toString(16).padStart(2, '0') + ':'
      + minor.toString(16).padStart(2, '0') + ':' + st.ino;
    if (locked.has(key)) held.add(serial);
  }
  return held;
}

// The agent's estimate of the smallest application complexity increase the
// PR's requests need, which the agent keeps in docs/PR_N/cx_estimate.json of
// the working tree; null when the file is missing or malformed.
function estimateSummary(repoPath, serial) {
  let e;
  try { e = JSON.parse(fs.readFileSync(path.join(repoPath, 'docs', 'PR_' + serial, 'cx_estimate.json'), 'utf8')); } catch { return null; }
  if (!e || !Number.isInteger(e.cx)) return null;
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  return { cx: e.cx, prompt: text(e.prompt, 40), reason: text(e.reason, 300) };
}

// The PR identity of a worktree: its serial, the label CI recorded for it, and
// its effective readiness. Landed and running CI operations take precedence;
// a stored test result alone never declares completion.
async function collectPr(repoPath, masterSha, testing, readiness) {
  const m = path.basename(repoPath).match(/^pr-(\d+)$/);
  if (!m) return null;
  const serial = +m[1];
  const facts = prFacts(repoPath, serial);
  const known = fs.existsSync(ciStateDir(repoPath)); // an unrelated repo named pr-N stays untagged
  let status = '', statusLabel;
  if ((await landedSerials(repoPath, masterSha)).has(serial)) {
    status = (await isDeployed(repoPath, serial)) ? 'deployed' : 'landed';
  }
  else if (testing && testing.has(serial)) status = 'testing';
  else if (readiness) { status = readiness.state; statusLabel = readiness.statusLabel; }
  else if (known) status = 'wip';
  return (facts.label || status) ? { ...facts, status, reason: readiness && readiness.reason,
    statusLabel, customLabel: readiness && readiness.customLabel,
    conflicts: (readiness && readiness.conflicts) || [], estimate: estimateSummary(repoPath, serial) } : null;
}

// What CI records for a PR in .ci beside the worktrees; all of it stays after
// the PR lands and its worktree is deleted.
function prFacts(repoPath, serial) {
  const ciState = ciStateDir(repoPath);
  const caseValue = readCiState(ciState, 'pr-' + serial + '.case');
  const group = readCiState(ciState, 'pr-' + serial + '.group');
  return { serial, label: labelFrom(readCiState(ciState, 'pr-' + serial + '.slug'), caseValue),
    caseNumber: CASE_NUMBER_RE.test(caseValue || '') ? +caseValue : null,
    origin: originFrom(readCiState(ciState, 'pr-' + serial + '.from'), serial),
    group: GROUP_RE.test(group || '') ? group : '',
    postponed: fs.existsSync(path.join(ciState, 'pr-' + serial + '.postponed')) }; // `ci postpone`
}

// The row of a landed PR whose worktree `ci land` deleted: its CI facts, the
// agent's estimate and the files of its squash commit, read in the Kylie checkout.
async function collectLandedRow(kylie, repoPath, serial, hash) {
  const files = await commitFilesOf(kylie, hash);
  const [short, when] = (await git(kylie, ['show', '-s', '--format=%h%x02%cr', hash])).trim().split('\x02');
  const status = (await isDeployed(kylie, serial)) ? 'deployed' : 'landed';
  return {
    repoPath, name: 'pr-' + serial, branch: '', group: '', postponed: false,
    staged: [], unstaged: [], untracked: [], totals: { add: 0, del: 0 }, vsMaster: null, commits: [],
    landed: { kylie, hash, short: short || hash.slice(0, 8), when: when || '', files, totals: sumFiles(files) },
    pr: { ...prFacts(repoPath, serial), status, conflicts: [], estimate: estimateSummary(kylie, serial) },
  };
}

// A commit's files with their status letters and vendor marks.
async function commitFilesOf(repoPath, hash) {
  const [numOut, nsOut] = await Promise.all([
    git(repoPath, ['show', '--numstat', '--format=', '--find-renames', hash]),
    git(repoPath, ['show', '--name-status', '--format=', '--find-renames', hash]),
  ]);
  const letters = parseNameStatus(nsOut);
  const files = parseNumstat(numOut).map((f) => ({ ...f, letter: letters[f.path] || 'M' }));
  await markLineVendors(repoPath, hash + '^', hash, files, vendorDeclarations(repoPath), new Map());
  return files;
}

// Import only the landed CI's read-only report. Never execute a worktree's CI
// entry point or maintain a second copy of its proof/completion policy here.
const KYLIE_PYTHON = '/home/azrael/kylie/env/bin/python';
const CI_STATUS_READER = String.raw`
import importlib.machinery
import importlib.util
import json
import sys
from pathlib import Path

loader = importlib.machinery.SourceFileLoader('minion_ci_status', '/home/azrael/kylie/scripts/ci')
spec = importlib.util.spec_from_loader(loader.name, loader)
ci = importlib.util.module_from_spec(spec)
loader.exec_module(ci)
worktree = Path(sys.argv[1]).resolve()
if worktree.parent != ci.WORKTREES.resolve() or not ci.re.fullmatch(r'pr-[0-9]+', worktree.name):
    raise ValueError('Not a canonical Kylie PR worktree')
print(json.dumps(ci.pr_status(int(worktree.name[3:]), worktree)))
`;

function validCiReport(report) {
  return report && typeof report === 'object' && !Array.isArray(report)
    && ['status', 'checks', 'review', 'next'].every((key) => typeof report[key] === 'string' && report[key])
    && Array.isArray(report.issues) && report.issues.every((issue) => issue && typeof issue === 'object'
      && ['status', 'detail', 'owner', 'action'].every((key) => typeof issue[key] === 'string' && issue[key]))
    && (report.display_label === undefined || typeof report.display_label === 'string')
    && (report.conflicts === undefined || Array.isArray(report.conflicts)
      && report.conflicts.every((serial) => Number.isInteger(serial) && serial > 0))
    && Array.isArray(report.operator_steps) && report.operator_steps.every((step) => typeof step === 'string' && step);
}

function readCiReport(repoPath) {
  return new Promise((resolve, reject) => {
    cp.execFile(KYLIE_PYTHON, ['-I', '-B', '-c', CI_STATUS_READER, repoPath], {
      cwd: repoPath, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout) => {
      if (error) {
        reject(new Error(error.killed ? 'CI status read timed out' : 'Cannot read the landed CI status'));
        return;
      }
      try {
        const report = JSON.parse(stdout);
        if (!validCiReport(report)) {
          throw new Error('Invalid CI status report');
        }
        resolve(report);
      } catch (error) {
        reject(new Error('Cannot read CI status report: ' + error.message));
      }
    });
  });
}

async function collectCi(repoPath, branch) {
  if (!branch || branch === 'master' || branch === 'main') return null;
  const m = path.basename(repoPath).match(/^pr-(\d+)$/);
  if (!m) return null;
  const serial = +m[1];
  if (!fs.existsSync(path.join(repoPath, 'docs', 'PR_' + serial))) return null;
  try {
    const report = await readCiReport(repoPath);
    const details = report.issues.map((issue) => issue.status + ': ' + issue.detail
      + '\n' + issue.owner + ': ' + issue.action);
    if (!details.length) {
      details.push(report.next);
    }
    details.push(...report.operator_steps.map((step) => 'Operator after landing: ' + step));
    return {
      serial, agentNext: report.next.startsWith('Agent:'), state: report.status.split(':')[0].split(' (')[0].replace(/ /g, '-'),
      statusLabel: report.status, customLabel: report.display_label || '', reason: details.join('\n'),
      checkLabel: report.checks, reviewLabel: report.review, conflicts: report.conflicts || [],
    };
  } catch (error) {
    return { serial, state: 'status-unavailable', statusLabel: 'status unavailable',
      reason: error.message + '\nAgent: inspect CI status; /home/azrael/kylie/scripts/ci status ' + serial,
      checkLabel: 'Checks unavailable', reviewLabel: 'Agent sign-off unavailable' };
  }
}

// The PR's models files that differ from the last commit that touched their
// app's migrations: the declarations a pending makemigrations reads. When master
// brought a newer migration of the same app, already migrated lines show too.
const MODELS_FILE = /^(.+?)\/models(?:\.py|\/[^/]+\.py)$/;

async function unmigratedModels(repoPath, vsMaster) {
  const changed = [];
  for (const f of vsMaster.files) {
    const app = (f.path.match(MODELS_FILE) || [])[1];
    if (!app || f.letter === 'D') continue;
    const base = (await git(repoPath, ['log', '-1', '--format=%H', 'HEAD', '--', app + '/migrations'])).trim()
      || vsMaster.mergeBase;
    if ((f.letter === 'A' && f.uncommitted)
        || (await git(repoPath, ['diff', '--name-only', base, '--', f.path])).trim()) {
      changed.push({ path: f.path, base });
    }
  }
  return changed;
}

// ── Vendored dependencies vs master ─────────────────────────────────────────
const VENDOR_CACHE_MAX = 64;
const VENDOR_METADATA_MAX = 128 * 1024;
const vendorCache = new Map();

function vendorLocation(filePath) {
  const match = /^(.*?(?:^|\/)(?:vendor|third_party|third-party|staticfiles))\/((?:@[^/]+\/)?[^/]+)\//.exec(filePath);
  return match ? { container: match[1], root: match[1] + '/' + match[2] } : null;
}

function vendorDeclarations(repoPath) {
  const settings = vscode.workspace.getConfiguration('scmDiffStats', vscode.Uri.file(repoPath));
  const entries = settings.get('vendorLibraries') || [];
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.filter((entry) => entry && typeof entry.name === 'string' && entry.name.trim()
    && typeof entry.path === 'string' && entry.path
    && !entry.path.startsWith('/') && !entry.path.includes('\\')
    && !entry.path.split('/').some((part) => !part || part === '.' || part === '..' || /[*?:]/.test(part)))
    .map((entry) => ({ path: entry.path, name: entry.name.trim(), id: entry.name.trim().toLowerCase() }));
}

function vendorIdentity(packageText, readme) {
  try {
    const metadata = JSON.parse(packageText);
    if (typeof metadata.name === 'string' && /^(@[\w.-]+\/)?[\w.-]+$/.test(metadata.name)
      && typeof metadata.version === 'string' && /^\d+\.\d+/.test(metadata.version)) {
      return { id: metadata.name, name: metadata.name, version: metadata.version };
    }
  } catch { /* A documented, pinned npm archive can identify a prebuilt bundle. */ }
  const archive = /https:\/\/registry\.npmjs\.org\/((?:@[\w.-]+\/)?[\w.-]+)\/-\/[\w.-]+-(\d+\.\d+\.\d+(?:-[\w.-]+)?)\.tgz/.exec(readme || '');
  if (!archive) {
    return null;
  }
  const title = /^(?:#\s*)?(.+?)\s+v?\d+\.\d+\.\d+/.exec(readme.trim());
  return { id: archive[1], name: title ? title[1] : archive[1], version: archive[2] };
}

function parseVendorTree(output) {
  const files = new Map();
  for (const entry of output.split('\0')) {
    const match = /^(100644|100755) blob ([0-9a-f]+)\s+(\d+)\t([^]*)$/.exec(entry);
    if (match) {
      files.set(match[4], { oid: match[2], bytes: Number(match[3]) });
    }
  }
  return files;
}

function vendorAt(filePath, roots) {
  return roots.find((root) => filePath.startsWith(root.path + '/'));
}

const lineVendorCache = new Map();

async function markLineVendors(repoPath, baseRef, headRef, files, declarations, cache) {
  for (const [side, ref] of [['Base', baseRef], ['Head', headRef]]) {
    for (const file of files) {
      if (!(side === 'Base' ? file.del : file.add)) {
        continue;
      }
      const name = side === 'Base' ? file.oldPath || file.path : file.path;
      if (vendorAt(name, declarations)) {
        file['vendor' + side] = true;
        continue;
      }
      const location = vendorLocation(name);
      if (!location) {
        continue;
      }
      const immutable = ref && /^[a-f0-9]{40,64}\^?$/.test(ref);
      const roots = immutable ? lineVendorCache : cache;
      const key = JSON.stringify([repoPath, ref, location.root]);
      if (!roots.has(key)) {
        const contents = [];
        for (const metadata of ['package.json', 'README.md']) {
          const metadataPath = location.root + '/' + metadata;
          let content = '';
          if (ref === null) {
            try {
              const absolute = path.join(repoPath, metadataPath);
              const stat = await fs.promises.stat(absolute);
              if (stat.isFile() && stat.size <= VENDOR_METADATA_MAX) {
                content = await fs.promises.readFile(absolute, 'utf8');
              }
            } catch { /* Missing metadata does not identify a library. */ }
          } else {
            content = await git(repoPath, ['show', ref + ':' + metadataPath]);
          }
          contents.push(Buffer.byteLength(content) <= VENDOR_METADATA_MAX ? content : '');
        }
        roots.set(key, !!vendorIdentity(...contents));
        while (roots.size > VENDOR_CACHE_MAX) {
          roots.delete(roots.keys().next().value);
        }
      }
      file['vendor' + side] = roots.get(key);
    }
  }
}

async function vendorSnapshot(repoPath, ref, containers, declarations) {
  const key = JSON.stringify([repoPath, ref, containers, declarations]);
  if (vendorCache.has(key)) {
    return vendorCache.get(key);
  }
  const snapshot = (async () => {
    const result = await gitFull(repoPath, ['ls-tree', '-r', '-l', '-z', ref, '--', ...containers.map((p) => ':(literal)' + p)]);
    if (result.code !== 0) {
      throw new Error('could not read dependency tree');
    }
    const files = parseVendorTree(result.out);
    const candidates = new Set(declarations.map((entry) => entry.path));
    for (const file of files.keys()) {
      const location = vendorLocation(file);
      if (location) {
        candidates.add(location.root);
      }
    }
    const metadata = new Map();
    for (const root of candidates) {
      for (const name of ['package.json', 'README.md']) {
        const file = files.get(root + '/' + name);
        if (file && file.bytes <= VENDOR_METADATA_MAX) {
          metadata.set(root + '/' + name, file.oid);
        }
      }
    }
    const blobs = await catBlobs(repoPath, [...new Set(metadata.values())]);
    if ([...metadata.values()].some((oid) => !blobs.has(oid))) {
      throw new Error('could not read dependency metadata');
    }
    const contents = (file) => blobs.get(metadata.get(file))?.toString('utf8') || '';
    const roots = [];
    for (const root of candidates) {
      const declared = declarations.find((entry) => entry.path === root);
      const identity = vendorIdentity(contents(root + '/package.json'), contents(root + '/README.md'));
      if (declared || identity) {
        roots.push({ ...identity, ...declared, path: root });
      }
    }
    // The most specific declaration owns a file when vendor directories nest.
    roots.sort((a, b) => b.path.length - a.path.length);
    const libraries = new Map();
    for (const [file, blob] of files) {
      const root = vendorAt(file, roots);
      if (!root) {
        continue;
      }
      const library = libraries.get(root.id) || { name: root.name, bytes: 0, versions: new Set(), signature: [] };
      library.bytes += blob.bytes;
      if (root.version) {
        library.versions.add(root.version);
      }
      library.signature.push(file + ':' + blob.oid);
      libraries.set(root.id, library);
    }
    for (const library of libraries.values()) {
      library.versions = [...library.versions].sort();
      library.signature = library.signature.sort().join('\n');
    }
    return { roots, libraries };
  })();
  vendorCache.set(key, snapshot);
  while (vendorCache.size > VENDOR_CACHE_MAX) {
    vendorCache.delete(vendorCache.keys().next().value);
  }
  try {
    return await snapshot;
  } catch (error) {
    vendorCache.delete(key);
    throw error;
  }
}

function dependencyChanges(base, head) {
  const changes = [];
  for (const id of new Set([...base.libraries.keys(), ...head.libraries.keys()])) {
    const before = base.libraries.get(id), after = head.libraries.get(id);
    if (before && after && before.signature === after.signature) {
      continue;
    }
    changes.push({
      name: (after || before).name,
      kind: !before ? 'added' : !after ? 'removed' : 'updated',
      baseBytes: before?.bytes || 0, headBytes: after?.bytes || 0,
      baseVersions: before?.versions || [], headVersions: after?.versions || [],
    });
  }
  return changes;
}

async function collectDependencies(repoPath, baseRef, headRef, files, renames) {
  const declarations = vendorDeclarations(repoPath);
  const containers = new Set(declarations.map((entry) => entry.path));
  for (const file of files) {
    for (const name of [file.path, renames[file.path]]) {
      const location = name && vendorLocation(name);
      if (location) {
        containers.add(location.container);
      }
    }
  }
  if (!containers.size || !baseRef || !headRef) {
    return { changes: [], baseRoots: [], headRoots: [] };
  }
  const paths = [...containers].sort();
  const [base, head] = await Promise.all([
    vendorSnapshot(repoPath, baseRef, paths, declarations),
    vendorSnapshot(repoPath, headRef, paths, declarations),
  ]);
  for (const file of files) {
    const headVendor = vendorAt(file.path, head.roots);
    const baseVendor = vendorAt(renames[file.path] || file.path, base.roots);
    // Working-copy metadata may already mark an uncommitted file.
    file.vendorHead = file.vendorHead || !!headVendor;
    file.vendorBase = file.vendorBase || !!baseVendor;
    const vendor = headVendor || baseVendor;
    if (vendor) {
      file.vendor = vendor.name;
    }
  }
  return { changes: dependencyChanges(base, head), baseRoots: base.roots, headRoots: head.roots };
}

// ── Complexity vs master ────────────────────────────────────────────────────
// `qlty metrics` (https://qlty.sh) scores changed application and test files at the
// merge base and in the working tree; the panel shows the difference, so a PR row says how
// much harder to read its code got, not only how much longer. qlty only runs
// inside a git repository carrying `.qlty/qlty.toml`, and the project must stay
// untouched, so the blobs are analysed in a private scratch repository under
// the OS temp dir. A blob's score never changes, so each git object id is
// scored once and kept in a cache file beside the scratch repo; a refresh with
// nothing new costs one `git ls-tree` call, reads of the changed working files
// and no qlty run.
const QLTY_EXTS = new Set(['py', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'java', 'rb', 'go', 'rs',
  'php', 'kt', 'kts', 'swift', 'cs', 'scala', 'c', 'cc', 'cpp', 'h', 'hpp']);
const QLTY_CACHE_MAX = 5000;
let logChannel = null;
let qltyRootPromise = null;
let qltyCache = null;
let qltyMissing = ''; // the command that failed to spawn; retried once the setting changes

function log(line) {
  if (logChannel) logChannel.appendLine(line);
}

function qltyCommandPath() {
  const set = (vscode.workspace.getConfiguration('scmDiffStats').get('qltyCommand') || '').trim();
  if (set) return set;
  const home = path.join(process.env.HOME || '', '.qlty', 'bin', 'qlty');
  return fs.existsSync(home) ? home : 'qlty';
}

// the extension a blob is scored under — qlty picks the language from it —
// or null for a file type qlty metrics does not score (templates, docs, …)
function qltyExt(p) {
  const m = /\.([A-Za-z0-9]+)$/.exec(p);
  const ext = m ? m[1].toLowerCase() : '';
  return QLTY_EXTS.has(ext) ? ext : null;
}

function qltyRoot() {
  if (!qltyRootPromise) {
    qltyRootPromise = (async () => {
      const root = path.join(os.tmpdir(), 'scm-diff-stats-qlty');
      fs.mkdirSync(path.join(root, '.qlty'), { recursive: true });
      const toml = path.join(root, '.qlty', 'qlty.toml');
      if (!fs.existsSync(toml)) fs.writeFileSync(toml, 'config_version = "0"\n');
      if (!fs.existsSync(path.join(root, '.git')) && (await gitFull(root, ['init', '-q'])).code !== 0) {
        throw new Error('git init failed in ' + root);
      }
      return root;
    })().catch((e) => {
      qltyRootPromise = null; // the next refresh tries again
      log('complexity: ' + e.message);
      return null;
    });
  }
  return qltyRootPromise;
}

function qltyCacheLoad(root) {
  if (qltyCache) return qltyCache;
  qltyCache = new Map();
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'cache.json'), 'utf8'));
    for (const [k, v] of Object.entries(saved)) qltyCache.set(k, v);
  } catch { /* no cache yet */ }
  return qltyCache;
}

function qltyCacheSave(root) {
  while (qltyCache.size > QLTY_CACHE_MAX) qltyCache.delete(qltyCache.keys().next().value);
  try {
    fs.writeFileSync(path.join(root, 'cache.json'), JSON.stringify(Object.fromEntries(qltyCache)));
  } catch { /* the cache is a convenience */ }
}

// The `qlty metrics` table — "name | classes | funcs | fields | cyclo | complex
// | LCOM | lines | LOC", one row per scored file, ANSI colour stripped (qlty
// emits it even when piped) — as a Map from the row's file name to its numbers.
function parseQltyTable(out) {
  const rows = new Map();
  let cols = null;
  for (const raw of out.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    if (!raw.includes('|')) continue;
    const cells = raw.split('|').map((c) => c.trim());
    if (!cols) {
      if (cells[0] === 'name') cols = cells;
      continue;
    }
    if (cells.length !== cols.length || cells[0] === 'TOTAL') continue;
    const row = {};
    for (let i = 1; i < cols.length; i++) row[cols[i]] = +cells[i];
    rows.set(path.basename(cells[0]), row);
  }
  return rows;
}

// object id of every listed path in a tree; absent paths are simply missing
async function treeBlobs(repoPath, tree, paths) {
  const map = new Map();
  if (!paths.length) return map;
  const out = await git(repoPath, ['ls-tree', '-z', tree, '--', ...paths]);
  for (const entry of out.split('\0')) {
    const m = entry.match(/^\d+ blob ([0-9a-f]+)\t([^]*)$/);
    if (m) map.set(m[2], m[1]);
  }
  return map;
}

// object id and content of every listed working file; absent paths are simply
// missing. The id is Git's blob id, so unchanged content reuses cached scores.
async function workingBlobs(repoPath, paths) {
  const map = new Map();
  for (const p of paths) {
    try {
      const content = await fs.promises.readFile(path.join(repoPath, p));
      const oid = crypto.createHash('sha1').update('blob ' + content.length + '\0').update(content).digest('hex');
      map.set(p, { oid, content });
    } catch { /* deleted or not a file */ }
  }
  return map;
}

// contents of many blobs from one `git cat-file --batch` call
function catBlobs(repoPath, oids) {
  return new Promise((resolve) => {
    const map = new Map();
    if (!oids.length) { resolve(map); return; }
    const chunks = [];
    const child = cp.spawn('git', ['cat-file', '--batch'], { cwd: repoPath });
    child.stdout.on('data', (b) => chunks.push(b));
    child.on('error', () => resolve(map));
    child.on('close', () => {
      const buf = Buffer.concat(chunks);
      let i = 0;
      while (i < buf.length) {
        const nl = buf.indexOf(10, i);
        if (nl < 0) break;
        const hdr = buf.toString('utf8', i, nl).split(' ');
        i = nl + 1;
        if (hdr[1] !== 'blob') continue; // "<oid> missing"
        const size = +hdr[2];
        map.set(hdr[0], buf.subarray(i, i + size));
        i += size + 1;
      }
      resolve(map);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(oids.join('\n') + '\n');
  });
}

function qltyRun(cmd, root, files) {
  return new Promise((resolve) => {
    cp.execFile(cmd, ['metrics', '--no-upgrade-check', '--quiet', ...files],
      { cwd: root, maxBuffer: 16 * 1024 * 1024, timeout: 120000 },
      (err, stdout, stderr) => resolve({ err, out: stdout || '', errOut: stderr || '' }));
  });
}

const CI_SUPPORT_PATHS = new Set([
  'scripts/ci', 'scripts/ci.bash', 'scripts/ci_settings.py',
  'scripts/audit_runner.py', 'scripts/quick_runner.py', 'scripts/quick_tests.py',
  'scripts/benchmark_request_timing.py',
  'scripts/land_checks.py', 'scripts/land_migrations.py', 'scripts/refresh-local-db',
  'kylie/management/commands/visual_baselines.py',
]);

function isVerificationPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  if (CI_SUPPORT_PATHS.has(normalized)) {
    return true;
  }
  const parts = normalized.split('/');
  const name = parts.pop();
  if (parts.some((part) => /^(?:(?:tests?|testing|specs?|ci)(?:[_-].+)?|__tests__|__mocks__|\.github|\.gitlab|\.circleci|\.buildkite)$/i.test(part))) {
    return true;
  }
  return /^(?:tests?|conftest)\.[^.]+$/i.test(name)
    || /^(?:tests?|specs?)_.+\.[^.]+$/i.test(name)
    || /[._](?:tests?|specs?)\.[^.]+$/i.test(name)
    || /(?:Test|Tests|TestCase|Spec|Specs)\.[^.]+$/.test(name);
}

// Generated schema history stays outside line totals and complexity.
function isMigrationPath(filePath) {
  return filePath.replace(/\\/g, '/').split('/').slice(0, -1).some((part) => /^migrations$/i.test(part));
}

// File lists show these groups in this order, each sorted by path.
const FILE_GROUPS = [
  ['rules', 'Rules'], ['code', 'Code'], ['migrations', 'Migrations'], ['checks', 'CI and tests'], ['scripts', 'Scripts'],
  ['docs', 'Docs'], ['other', 'Other'], ['vendor', 'Vendor'],
];
const CODE_EXTS = new Set([...QLTY_EXTS, 'html', 'htm', 'css', 'scss', 'sass', 'less',
  'vue', 'svelte', 'sql', 'jinja', 'j2']);

// Groups a file by its destination path; vendor libraries keep their own group.
function fileGroup(file) {
  if (file.vendor || file.vendorHead || file.vendorBase) {
    return 'vendor';
  }
  const normalized = file.path.replace(/^"|"$/g, '').replace(/\\/g, '/');
  const parts = normalized.split('/');
  const name = parts.pop();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  // Agent rules, skills and app contracts lead every file list, ahead of other documentation.
  const markdown = /^(?:md|markdown|rst)$/.test(ext);
  if (/^(?:AGENTS|CLAUDE|HARD_RULES|CONTRACT)\.md$/i.test(name)
    || markdown && (parts.some((part) => /^(?:rules|contracts)$/i.test(part))
      || parts[0] === '.agents' && parts[1] === 'skills')) {
    return 'rules';
  }
  if (parts[0] === 'docs' || markdown) {
    return 'docs';
  }
  if (isVerificationPath(normalized)) {
    return 'checks';
  }
  if (isMigrationPath(normalized)) {
    return 'migrations';
  }
  if (parts.some((part) => /^(?:scripts?|bin)$/i.test(part)) || /^(?:sh|bash|zsh|ps1|bat|cmd)$/.test(ext)) {
    return 'scripts';
  }
  return CODE_EXTS.has(ext) ? 'code' : 'other';
}

// Per-file deltas from the scored sides: `scored` holds one entry per file
// with its qlty row at HEAD and at the merge base (null where the file does
// not exist on that side or qlty produced no row). Files qlty scored on
// neither side get no `cx` and do not count; an added or deleted file counts
// from or to zero. CI and test scores stay separate from the application total;
// renames classify each side by its own path.
function complexityTotals(scored, renames = {}) {
  const total = { cognitive: 0, cyclo: 0, head: 0, base: 0, files: 0 };
  total.checks = { cognitive: 0, cyclo: 0, head: 0, base: 0, files: 0 };
  for (const { f, head, base } of scored) {
    if (!head && !base) {
      continue;
    }
    const h = head || { complex: 0, cyclo: 0 };
    const b = base || { complex: 0, cyclo: 0 };
    f.cx = { cognitive: h.complex - b.complex, cyclo: h.cyclo - b.cyclo, head: h.complex, base: b.complex };
    const headTotal = isVerificationPath(f.path) ? total.checks : total;
    const baseTotal = isVerificationPath(renames[f.path] || f.path) ? total.checks : total;
    f.cx.excluded = headTotal === total.checks;
    headTotal.cognitive += h.complex;
    headTotal.cyclo += h.cyclo;
    headTotal.head += h.complex;
    baseTotal.cognitive -= b.complex;
    baseTotal.cyclo -= b.cyclo;
    baseTotal.base += b.complex;
    if (head) {
      headTotal.files++;
    }
    if (base && (!head || baseTotal !== headTotal)) {
      baseTotal.files++;
    }
  }
  return total;
}

// Scores the branch's changed files at the merge base and in the working tree
// (the same two sides the +/- numbers compare), adds `cx` to each scored file and returns
// the totals — null when qlty is unavailable or the run failed, so the column
// simply stays away.
async function collectComplexity(repoPath, mergeBase, files, renames, dependencies) {
  const cmd = qltyCommandPath();
  if (!cmd || cmd === qltyMissing || !mergeBase) return null;
  const root = await qltyRoot();
  if (!root) return null;
  const wanted = [];
  for (const f of files) {
    delete f.cx;
    if (f.binary) continue;
    const ext = qltyExt(f.path);
    if (!ext) continue;
    const old = renames[f.path] || f.path;
    if (!f.vendorHead && !vendorAt(f.path, dependencies?.headRoots || []) && !isMigrationPath(f.path) && !isDocsPath(f.path)) {
      wanted.push({ f, side: 'head', path: f.path, ext });
    }
    if (!f.vendorBase && !vendorAt(old, dependencies?.baseRoots || []) && !isMigrationPath(old) && !isDocsPath(old)) {
      wanted.push({ f, side: 'base', path: old, ext: qltyExt(old) || ext });
    }
  }
  if (!wanted.length) return complexityTotals([]);
  const paths = (side) => [...new Set(wanted.filter((w) => w.side === side).map((w) => w.path))];
  const [headFiles, baseIds] = await Promise.all([
    workingBlobs(repoPath, paths('head')),
    treeBlobs(repoPath, mergeBase, paths('base')),
  ]);
  const working = new Map([...headFiles.values()].map((b) => [b.oid, b.content]));
  for (const w of wanted) {
    w.oid = (w.side === 'head' ? headFiles.get(w.path)?.oid : baseIds.get(w.path)) || null;
    w.key = w.oid ? w.oid + '.' + w.ext : null;
  }
  const cache = qltyCacheLoad(root);
  const missing = new Map();
  for (const w of wanted) if (w.key && !cache.has(w.key)) missing.set(w.key, w.oid);
  if (missing.size) {
    const run = path.join(root, 'blobs', process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
    fs.mkdirSync(run, { recursive: true });
    try {
      const blobs = await catBlobs(repoPath, [...new Set(missing.values())].filter((oid) => !working.has(oid)));
      const names = [];
      for (const [name, oid] of missing) {
        const content = working.get(oid) || blobs.get(oid);
        if (!content) continue;
        fs.writeFileSync(path.join(run, name), content);
        names.push(path.relative(root, path.join(run, name)));
      }
      if (names.length) {
        const r = await qltyRun(cmd, root, names);
        if (r.err && r.err.code === 'ENOENT') {
          qltyMissing = cmd;
          log('complexity: ' + cmd + ' not found — install qlty (https://qlty.sh) or set scmDiffStats.qltyCommand');
          return null;
        }
        if (r.err) {
          log('complexity: qlty failed in ' + path.basename(repoPath) + ' — ' + (r.errOut || r.err.message).trim().slice(0, 300));
          return null;
        }
        const rows = parseQltyTable(r.out);
        for (const rel of names) {
          const name = path.basename(rel);
          cache.set(name, rows.get(name) || null);
        }
        qltyCacheSave(root);
      }
    } finally {
      fs.rmSync(run, { recursive: true, force: true });
    }
  }
  const sides = new Map();
  for (const w of wanted) {
    const s = sides.get(w.f) || { f: w.f, head: null, base: null };
    s[w.side] = (w.key && cache.get(w.key)) || null;
    sides.set(w.f, s);
  }
  return complexityTotals([...sides.values()], renames);
}

// The rating a worktree row shows, as `<worktree folder>.json`, so an agent in
// a terminal can read the number the panel shows for its working tree; `head`
// names the commit under it. A file is rewritten when it changes and never
// deleted; an unscored refresh leaves the last rating in place.
const COMPLEXITY_EXPORT_DIR = path.join(os.homedir(), '.cache', 'minion-hq', 'complexity');

function exportComplexity(dir, repoPath, v) {
  if (!v.cx || !v.headSha) return;
  const { checks, ...application } = v.cx;
  const files = v.files.filter((f) => f.cx).map((f) => ({
    path: f.path, cognitive: f.cx.cognitive, cyclo: f.cx.cyclo, excluded: f.cx.excluded,
  }));
  const text = JSON.stringify({
    repo: repoPath, head: v.headSha, mergeBase: v.mergeBase, cx: application.cognitive,
    application, checks, files,
  }, null, 2) + '\n';
  const file = path.join(dir, path.basename(repoPath) + '.json');
  try {
    if (fs.readFileSync(file, 'utf8') === text) return;
  } catch { /* not written yet */ }
  try {
    fs.mkdirSync(dir, { recursive: true });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, file);
  } catch (e) {
    log('complexity export: ' + path.basename(repoPath) + ': ' + e.message);
  }
}

function getHtml(nonce) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { padding: 0; margin: 0; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); user-select: none; }
  .row { display: flex; align-items: center; height: 22px; cursor: pointer; white-space: nowrap; padding-right: 8px;
         padding-left: calc(4px + var(--depth) * 14px); }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .twist { width: 16px; flex: none; text-align: center; opacity: .8; font-size: .8em; }
  /* A narrow row gives way in order: origin, custom labels and file folders,
     then conflicts, then the status or a file name, then the branch
     or CI label of a worktree. Header names, ↓N, controls and numbers keep
     their width. Each tier's flex-shrink dwarfs the next, so it empties first.
     The last tier keeps the factor 1: flexbox shrinks items whose factors sum
     below 1 only by that fraction of the overflow, so the row would overflow. */
  .name { overflow: hidden; text-overflow: ellipsis; flex-shrink: 1e6; }
  .hdr .name { font-weight: 600; flex: none; max-width: 50%; }
  .grp .name { font-size: .85em; text-transform: uppercase; letter-spacing: .04em; opacity: .8; }
  .dim, .pr-origin, .pr-custom-label, .pr-conflicts, .prst { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .dim, .pr-origin, .pr-custom-label { flex-shrink: 1e18; }
  .pr-conflicts { flex-shrink: 1e12; }
  .prst { flex-shrink: 1e6; }
  .hdr .dim { flex-shrink: 1; }
  .short { display: none; }
  .dim { opacity: .6; margin-left: 7px; font-size: .9em; }
  .spacer { flex: 1; min-width: 8px; }
  .st { width: 1.4em; flex: none; text-align: center; font-weight: 600; }
  .add, .del { width: 3.6em; flex: none; text-align: right; font-variant-numeric: tabular-nums; }
  .add { color: var(--vscode-gitDecoration-addedResourceForeground); }
  .del { color: var(--vscode-gitDecoration-deletedResourceForeground); }
  .cx { width: 4.8em; flex: none; text-align: right; font-variant-numeric: tabular-nums; margin-right: 4px; }
  .cxl { opacity: .55; font-size: .85em; margin-right: 3px; }
  .cx-up { color: var(--vscode-charts-orange, #d18616); }
  .cx-down { color: var(--vscode-charts-green, #89d185); }
  .cx-over { color: var(--vscode-charts-red, #f14c4c); }
  .cx-zero { opacity: .6; }
  .cx-excluded, .cx-estimate { color: var(--vscode-descriptionForeground, #999); }
  .dependencies { font-size: .85em; margin-right: 8px; overflow: hidden; text-overflow: ellipsis; }
  .st-M { color: var(--vscode-gitDecoration-modifiedResourceForeground); }
  .st-A, .st-U { color: var(--vscode-gitDecoration-untrackedResourceForeground); }
  .st-D { color: var(--vscode-gitDecoration-deletedResourceForeground); }
  .st-R, .st-C { color: var(--vscode-gitDecoration-renamedResourceForeground); }
  .behind { color: var(--vscode-gitDecoration-deletedResourceForeground); }
  .behind-n { margin-left: 7px; flex: none; font-size: .85em; font-weight: 600; }
  .empty { padding: 8px; opacity: .6; }
  .codex { border: 0; padding: 0; background: none; color: var(--vscode-textLink-foreground); font: inherit; cursor: pointer; margin-left: 5px; flex: none; }
  .claude { color: var(--vscode-charts-orange, #d18616); margin-left: 8px; flex: none; opacity: .75; }
  .case { color: var(--vscode-charts-purple, #b180d7); margin-left: 8px; display: inline-flex; align-items: center; flex: none; opacity: .75; }
  .claude:hover, .case:hover, .pin:hover { opacity: 1; }
  .other-agent { color: var(--vscode-disabledForeground, #888); opacity: .5; }
  .other-agent:hover { opacity: .8; }
  .pin { color: var(--vscode-icon-foreground); margin-left: 8px; display: inline-flex; align-items: center; flex: none; opacity: .35; }
  .pin.pin-on { opacity: .9; }
  .term { margin-left: 8px; flex: none; padding: 0 3px; border-radius: 3px; opacity: .8; }
  /* Keep the clock and the number columns. The wait text gives way last. */
  .hdr:has(.wait) .dim { flex-shrink: 1e4; }
  .term:has(.wait) { display: inline-flex; align-items: center; flex-shrink: 1; min-width: 1.4em; }
  .marks:has(.wait), .mark:has(.wait) { flex-shrink: 1; min-width: 1.4em; }
  .wait { margin-left: 3px; font-size: .9em; overflow: hidden; text-overflow: ellipsis; }
  .marks { display: inline-flex; align-items: center; flex: none; margin-left: 8px; min-width: 0; }
  .marks > * { margin-left: 0; }
  .marks > * + * { margin-left: 3px; }
  .mark { display: inline-flex; align-items: center; justify-content: center; flex: none; box-sizing: border-box;
          min-width: 16px; height: 16px; border-radius: 4px; }
  .acts { display: none; align-items: center; flex: none; }
  /* The start controls, the Case and the pin of an unpinned row show under the mouse. */
  .row:hover .acts { display: inline-flex; }
  /* One mark for each agent session of a row: a star for Claude and a
     diamond for Codex, purple on Fable. A yellow frame shows work, a pale
     mark a wait for a prompt and a clock a wait for a PR or a time. */
  .name .mark { margin-right: 5px; vertical-align: -3px; }
  .mark-claude { color: var(--vscode-charts-orange, #d18616); }
  .mark-codex { color: var(--vscode-textLink-foreground); }
  .mark-fable { color: var(--vscode-charts-purple, #b180d7); }
  .mark-idle { opacity: .55; }
  .mark-work { background: color-mix(in srgb, var(--vscode-charts-yellow, #d7ba7d) 28%, transparent);
               box-shadow: inset 0 0 0 1px var(--vscode-charts-yellow, #d7ba7d); }
  .mark-wait { color: var(--vscode-descriptionForeground); }
  .marks .mark:hover { opacity: 1; background-color: var(--vscode-toolbar-hoverBackground); }
  .mark.term-on { opacity: 1; outline: 1px solid var(--vscode-focusBorder); }
  .wait-for { opacity: .7; }
  .term:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
  .term.term-on { opacity: 1; outline: 1px solid var(--vscode-focusBorder); }
  .row.term-on { background: var(--vscode-list-inactiveSelectionBackground); }
  .drop-new { display: none; }
  body.dragging .drop-new { display: block; }
  .drop.drop-on { background: var(--vscode-list-dropBackground); outline: 1px dashed var(--vscode-focusBorder); outline-offset: -1px; }
  .row.ins-before { box-shadow: inset 0 2px 0 var(--vscode-list-dropBetweenBackground, var(--vscode-focusBorder)); }
  .row.ins-after { box-shadow: inset 0 -2px 0 var(--vscode-list-dropBetweenBackground, var(--vscode-focusBorder)); }
  .prst, .pr-origin, .pr-custom-label, .pr-conflicts { margin-left: 7px; font-size: .85em; font-weight: 600; cursor: default; }  .pr-origin, .pr-custom-label { color: var(--vscode-descriptionForeground); }
  .pr-conflicts { color: var(--vscode-editorWarning-foreground, #cca700); }
  .prst-landed { color: var(--vscode-charts-blue, #75beff); }
  .prst-deployed { color: var(--vscode-charts-green, #89d185); }
  .prst-testing { color: var(--vscode-charts-yellow, #d7ba7d); }
  .prst-blocked, .prst-checks-outdated, .prst-checks-missing, .prst-agent-sign-off-missing,
  .prst-agent-review-outdated, .prst-agent-sign-off-incomplete, .prst-agent-sign-off-outdated,
  .prst-agent-documentation-incomplete, .prst-status-unavailable { color: var(--vscode-charts-yellow, #d7ba7d); }
  .prst-checks-failed { color: var(--vscode-gitDecoration-deletedResourceForeground); }
  .prst-ready, .prst-ready-to-land { color: var(--vscode-charts-green, #89d185); }
  .prst-open, .prst-queue { color: var(--vscode-descriptionForeground); }
  .prst-gone { color: var(--vscode-gitDecoration-deletedResourceForeground); }
  @media (max-width: 560px) {
    .row { padding-left: calc(4px + var(--depth) * 1ch); }
    .cx { width: 3em; margin-right: 2px; }
    .st { width: 1em; }
    .add, .del { width: 3em; }
    /* Short forms give the label room: no pr- prefix, est or cx word, short
       status and conflicts words, and narrow gaps. */
    .pfx, .cxl, .long { display: none; }
    .short { display: inline; }
    .pr-conflicts { flex-shrink: 1e3; }
    .dim, .prst, .pr-origin, .pr-custom-label, .pr-conflicts, .behind-n { margin-left: 3px; }
    .claude, .marks { margin-left: 4px; }
    .hdr:has(.wait) .pr-conflicts { flex-shrink: 1e5; }
    .marks:has(.wait), .marks:has(.wait) ~ .acts .case, .marks:has(.wait) ~ .acts .pin, .marks:has(.wait) ~ .pin { margin-left: 2px; }
    .term:has(.wait), .mark:has(.wait) { padding: 0; font-size: .85em; }
    .wait { margin-left: 1px; }
    .spacer { min-width: 4px; }
  }
  .prst-schema { cursor: pointer; }
  .prst-schema:hover { text-decoration: underline; }
  /* The Queue section stays at the bottom of the view, below the rows. */
  #root { min-height: 100vh; display: flex; flex-direction: column; }
  .queue { margin-top: auto; position: sticky; bottom: 0; padding-bottom: 4px;
           background: var(--vscode-sideBar-background, var(--vscode-editor-background));
           border-top: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border, rgba(128, 128, 128, .35))); }
  .queue .grp .dim { text-transform: none; letter-spacing: 0; }
  .ql { display: flex; padding: 1px 8px 1px 20px; font-size: .9em; line-height: 1.4; cursor: default; }
  .ql b { flex: none; width: 4.6em; font-weight: 600; opacity: .65; }
  .ql div { min-width: 0; overflow-wrap: anywhere; }
  .ql-busy div:first-line { color: var(--vscode-charts-yellow, #d7ba7d); }
</style>
</head>
<body>
<div id="root"><div class="empty">Loading repositories…</div></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
window.addEventListener('error', (e) => vscode.postMessage({ type: 'error', message: e.message }));
let repos = [];
let loading = true;
let agents = {};
let terminals = [];
let pins = {}; // the time of each pin, by repository path or session pin key
let byPr = false; // rows follow their PR number in place of their group
let queue = null; // the Queue section: { head, items }
let sentOrder = null;
let shownHtml = null;
let dragged = null; // the terminal or PR row that the user drags
let pendingHtml = null; // the rows that wait for the end of the drag
const commitFiles = {};
const pendingCommitFiles = new Set();
const state = vscode.getState() || { collapsed: {} };
state.collapsed = state.collapsed || {};

function esc(s) { return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

// A landed PR stays landed after prd deploys it.
const isLandedStatus = (status) => status === 'landed' || status === 'deployed';

// One task marker; checks, agent review and actions stay in its tooltip.
const PR_STATUS_TIP = {
  landed: 'landed — master carries the squash commit for this PR; prd does not run it yet',
  deployed: 'deployed — the last successful ./deploy.sh on prd put the squash commit of this PR live',
  testing: 'testing — a live ci test / ci land run holds the lock for this PR',
  ready: 'Completion and verification recorded for the current revision',
  wip: 'Work in progress; passed checks do not establish completion',
  blocked: 'Awaiting a decision or repair',
  'ready-to-land': 'Completion and verification recorded for the current revision',
  'status-unavailable': 'The CI status could not be read',
  open: 'open — the worktree exists; no green test record yet',
  gone: 'gone — CI knows this PR, but its worktree is gone',
};

// A narrow view shows these status labels short and drops the pr- prefix.
const PR_STATUS_SHORT = { 'ready to land': 'land' };
const PR_PREFIX = '<span class="pfx">pr-</span>';

// Task state accompanies its existing case number and summary.
// The status sits outside the dimmed label so its colour reads at full strength.
// CI's schema blocker opens the model changes that makemigrations reads.
function prTag(pr, ci, repoPath, waiting) {
  if (!pr || !pr.status) return '';
  if (pr.status === 'wip' && waiting.has(pr.serial)) {
    pr = { ...pr, status: 'queue', statusLabel: 'queue',
      reason: 'Waiting for an agent in the automatic finish queue.\\n' + (pr.reason || PR_STATUS_TIP.wip) };
  }
  const schema = pr.statusLabel === 'blocked: awaiting schema' && repoPath;
  const reason = isLandedStatus(pr.status) || pr.status === 'testing'
    ? PR_STATUS_TIP[pr.status]
    : [pr.reason || PR_STATUS_TIP[pr.status] || pr.status, ci?.checkLabel, ci?.reviewLabel,
      schema && 'Click: open the model changes after the last migration'].filter(Boolean).join('\\n');
  const origin = pr.origin ? '<span class="pr-origin">(-&gt;' + PR_PREFIX + esc(pr.origin) + ')</span>' : '';
  const custom = pr.customLabel
    ? '<span class="pr-custom-label" title="Custom label: ' + esc(pr.customLabel) + '">[' + esc(pr.customLabel) + ']</span>'
    : '';
  const conflicts = !isLandedStatus(pr.status) && pr.conflicts && pr.conflicts.length
    ? '<span class="pr-conflicts" title="Text conflict with open PRs"><span class="long">conflicts </span><span class="short">c</span>'
      + esc(pr.conflicts.join(', ')) + '</span>'
    : '';
  const label = pr.statusLabel || pr.status.replace(/-/g, ' ');
  const short = PR_STATUS_SHORT[label];
  return origin + custom + conflicts + '<span class="prst prst-' + esc(pr.status) + (schema ? ' prst-schema' : '')
    + '" title="' + esc(reason) + '"' + (schema ? ' data-schema="' + esc(repoPath) + '"' : '') + '>['
    + (short ? '<span class="long">' + esc(label) + '</span><span class="short">' + short + '</span>' : esc(label))
    + ']</span>';
}
function isCollapsed(id, dflt) { return state.collapsed[id] !== undefined ? state.collapsed[id] : dflt; }
function toggle(id, dflt) { state.collapsed[id] = !isCollapsed(id, dflt); vscode.setState(state); render(); }

function loadCommitFiles(repoPath, hash) {
  const key = repoPath + '|' + hash;
  if (commitFiles[key] || pendingCommitFiles.has(key)) { return; }
  pendingCommitFiles.add(key);
  vscode.postMessage({ type: 'expandCommit', repoPath, hash });
}

function setExpansion(mode) {
  const collapsed = mode === 'collapse';
  for (const r of repos) {
    state.collapsed['r|' + r.repoPath] = collapsed;
    for (const kind of ['staged', 'changes', 'vsmaster', 'landed', 'commits']) {
      state.collapsed['s|' + r.repoPath + '|' + kind] = collapsed;
    }
    // File groups reopen, so an opened section shows its files.
    for (const id of Object.keys(state.collapsed)) {
      if (id.startsWith('g|' + r.repoPath + '|')) delete state.collapsed[id];
    }
    for (const c of r.commits) {
      state.collapsed['c|' + r.repoPath + '|' + c.hash] = collapsed;
      if (!collapsed) { loadCommitFiles(r.repoPath, c.hash); }
    }
  }
  vscode.setState(state);
  render();
}

function cols(add, del, letter, binary) {
  const st = letter ? '<span class="st st-' + esc(letter) + '">' + esc(letter) + '</span>' : '<span class="st"></span>';
  const a = binary ? '<span class="add">bin</span>' : (add != null ? '<span class="add">+' + add + '</span>' : '<span class="add"></span>');
  const d = binary ? '<span class="del"></span>' : (del != null ? '<span class="del">−' + del + '</span>' : '<span class="del"></span>');
  return st + a + d;
}

// The qlty complexity change of one file or of the whole branch vs master:
// undefined → no cell (the branch was not scored), null → an empty cell (a file
// qlty does not score) so the +/- columns keep their place.
function signed(v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v); }
function cxCell(cx, estimate) {
  if (cx === undefined) return '';
  if (!cx) return '<span class="cx"></span>';
  const n = cx.cognitive;
  const over = !cx.excluded && estimate && n > estimate.cx;
  const cls = cx.excluded ? 'cx-excluded' : over ? 'cx-over' : n > 0 ? 'cx-up' : n < 0 ? 'cx-down' : 'cx-zero';
  const label = cx.excluded ? 'CI and test' : 'Application';
  let tip = label + ' cognitive complexity ' + cx.base + ' → ' + cx.head + ' (' + signed(n) + '), cyclomatic '
    + signed(cx.cyclo);
  if (cx.checks && cx.checks.files) {
    const t = cx.checks;
    tip += '; CI and tests: ' + t.base + ' → ' + t.head + ' (' + signed(t.cognitive) + '), cyclomatic '
      + signed(t.cyclo) + ' (excluded from application total)';
  } else if (cx.excluded) {
    tip += ' (excluded from application total)';
  }
  tip += ' — qlty metrics, merge base vs HEAD';
  if (over) tip += '; above the agent estimate ' + signed(estimate.cx);
  return '<span class="cx ' + cls + '" title="' + esc(tip) + '"><span class="cxl">cx</span>' + signed(n) + '</span>';
}

// The dependency, estimate, cx and line columns of a branch vs master. An
// estimate without a rating keeps an empty cx cell, so it stays in its column.
function vsMasterCols(v, estimate) {
  const cx = v.cx && (v.cx.files || v.cx.checks.files) ? v.cx : undefined;
  return dependencyCell(v.dependencies) + estimateCell(estimate)
    + (cx || !estimate ? cxCell(cx, estimate) : '<span class="cx"></span>') + cols(v.totals.add, v.totals.del, null, false);
}

// The agent's expected minimal cx of a PR, beside the measured one.
function estimateCell(e) {
  if (!e) return '';
  const tip = 'Agent estimate of the minimal application complexity increase: ' + signed(e.cx)
    + (e.prompt ? ', after the prompt of ' + e.prompt : '') + (e.reason ? ' — ' + e.reason : '');
  return '<span class="cx cx-estimate" title="' + esc(tip) + '"><span class="cxl">est</span>' + signed(e.cx) + '</span>';
}

function dependencySize(bytes) {
  if (bytes < 1000) return bytes + ' B';
  if (bytes < 1000000) return (bytes / 1000).toFixed(1) + ' kB';
  return (bytes / 1000000).toFixed(1) + ' MB';
}

function dependencyCell(changes) {
  if (changes === null) {
    return '<span class="dependencies" title="Dependency inspection failed; vendor exclusions are unavailable">Dependencies unavailable</span>';
  }
  if (!changes || !changes.length) return '';
  const count = changes.length;
  const kinds = new Set(changes.map((change) => change.kind));
  const noun = count === 1 ? 'dependency' : 'dependencies';
  const kind = kinds.size === 1 ? changes[0].kind : 'mixed';
  let label = kind === 'added' ? '+' + count + ' ' + noun
    : kind === 'removed' ? '−' + count + ' ' + noun
    : count + ' ' + noun + (kind === 'updated' ? ' updated' : ' changed');
  if (count === 1) label += ' · ' + changes[0].name;
  const bytes = changes.reduce((sum, change) => sum + (change.kind === 'removed' ? change.baseBytes : change.headBytes), 0);
  label += ' · ' + dependencySize(bytes);
  const details = changes.map((change) => change.name + ' (' + change.kind + '): '
    + (change.baseVersions.join(', ') || '—') + ' → ' + (change.headVersions.join(', ') || '—') + ', '
    + dependencySize(change.baseBytes) + ' → ' + dependencySize(change.headBytes)).join('; ');
  const tip = details + '. Uncompressed tracked vendor files, not browser transfer size. Vendor code is excluded from cx.';
  return '<span class="dependencies" title="' + esc(tip) + '">' + esc(label) + '</span>';
}

function vendorCell(name) {
  return '<span class="cx cx-excluded" title="' + esc(name + ': vendored dependency, excluded from application and test complexity') + '">vendor</span>';
}

function row(depth, opts) {
  const twist = opts.twist === undefined ? '<span class="twist"></span>'
    : '<span class="twist">' + (opts.twist ? '▸' : '▾') + '</span>';
  return '<div class="row ' + (opts.hdr ? 'hdr' : opts.grp ? 'grp' : '') + (opts.cls ? ' ' + opts.cls : '') + '"'
    + (opts.drag ? ' draggable="true" data-drag="' + esc(opts.drag) + '"' : '')
    + ' style="--depth:' + depth + '" data-act="' + esc(opts.act || '') + '">'
    + twist
    + '<span class="name">' + opts.name + '</span>'
    + (opts.tag || '')
    + (opts.dim ? '<span class="dim">' + opts.dim + '</span>' : '')
    + (opts.btns || '')
    + '<span class="spacer"></span>'
    + (opts.cols || '')
    + '</div>';
}

function fileRow(depth, repoPath, f, act, lead) {
  const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
  return row(depth, {
    name: esc(f.path.split('/').pop()),
    dim: esc(dir),
    cols: (lead || '') + cols(f.add, f.del, f.letter, f.binary),
    act,
  });
}

// One file list in its kind groups; group totals count every line of their files.
function groupedFiles(depth, repoPath, list, files, fileHtml) {
  const groups = {};
  for (const f of files) {
    const key = fileGroup(f);
    (groups[key] = groups[key] || []).push(f);
  }
  let h = '';
  for (const [key, label] of FILE_GROUPS) {
    const members = groups[key];
    if (!members) continue;
    members.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }));
    const gid = 'g|' + repoPath + '|' + list + '|' + key;
    const gc = isCollapsed(gid, false);
    const add = members.reduce((n, f) => n + (f.add || 0), 0);
    const del = members.reduce((n, f) => n + (f.del || 0), 0);
    h += row(depth, { grp: true, twist: gc, name: esc(label) + ' (' + members.length + ')',
      cols: cols(add, del, null, false), act: 't|' + gid + '|0' });
    if (!gc) for (const f of members) h += fileHtml(depth + 1, f);
  }
  return h;
}

// Once any row has a group, rows sit under one header per group in name order.
// Pinned PRs lead under their own header, the newest pin first; Kylie follows
// without a header; rows without a group follow under "no group".
// Postponed PRs and terminals follow under one header that starts collapsed,
// landed PRs after them, and the side project last.
// Sorted by PR, the other rows follow Kylie without a header in PR order.
const PINNED = '~pinned';
const POSTPONED = '~postponed';
const LANDED = '~landed';
const SIDE = '~side';
const HEADER_NAMES = { [PINNED]: 'pinned', [POSTPONED]: 'postponed', [LANDED]: 'landed', [SIDE]: 'Flüstermiete' };
const isLanded = (r) => !!(r.pr && isLandedStatus(r.pr.status));
const canDrag = (r) => r.pr && !isLanded(r);
function groupKey(r) {
  if (r.side || r.term?.side) return SIDE;
  if (r.term) return r.term.postponed ? POSTPONED : PINNED;
  if (r.name.toLowerCase() === 'kylie') return null;
  return r.pr && pins[r.repoPath] ? PINNED : isLanded(r) ? LANDED : r.postponed ? POSTPONED : byPr ? null : r.group || '';
}
const pinTime = (r) => (groupKey(r) === PINNED ? pins[r.repoPath] : 0);

function groupRank(r) {
  const key = groupKey(r);
  return key === PINNED ? '0' : key === null ? '1' : key === SIDE ? '6' : key === LANDED ? '5' : key === POSTPONED ? '4' : key ? '2' + key.toLowerCase() : '3';
}

// A refresh publishes each row as its scan ends, several times a second. Only
// a change replaces the rows: a new element under the pointer between
// mousedown and mouseup loses the click.
function show(root, h) {
  if (dragged) {
    pendingHtml = h;
    return;
  }
  if (h === shownHtml) return;
  shownHtml = h;
  root.innerHTML = h;
}

// The PR row of the active terminal opens, with its Vs master section and its
// header, once each time the active terminal or its PR row changes, so a row
// that the user collapses again stays collapsed. At the next change the row
// collapses again, and so does a header that only this opening opened.
let opened = null;
function openActiveRow() {
  const t = terminals.find((o) => o.active);
  const r = t && t.repoPath && repos.find((o) => o.pr && o.repoPath === t.repoPath);
  const id = r ? t.key + '|' + r.repoPath : null;
  if (id === (opened && opened.id)) return;
  if (opened) {
    state.collapsed['r|' + opened.repoPath] = true;
    if (opened.header) state.collapsed[opened.header] = true;
  }
  opened = null;
  if (r) {
    const header = 'p|' + groupKey(r);
    opened = { id, repoPath: r.repoPath, header: isCollapsed(header, groupKey(r) === POSTPONED) && header };
    state.collapsed['r|' + r.repoPath] = false;
    state.collapsed['s|' + r.repoPath + '|vsmaster'] = false;
    state.collapsed[header] = false;
  }
  vscode.setState(state);
}

// An agent can take a PR between two CI runs. Use the same list for the
// status markers and the Finish count, also while a group is collapsed.
function waitingToFinish() {
  const waiting = new Set(queue?.items.find((item) => item.finish)?.finish);
  if (!waiting.size) return waiting;
  const busy = new Set(terminals.filter(t => (t.claude || t.codex) && ${BUSY_TITLE}.test(t.name)).map(t => t.repoPath));
  for (const r of repos) {
    if (!waiting.has(r.pr?.serial)) continue;
    if (isLanded(r) || r.pr.status === 'testing' || r.pr.status === 'ready-to-land'
        || busy.has(r.repoPath) || agents[r.repoPath]?.some(a => !a.waiting)) waiting.delete(r.pr.serial);
  }
  return waiting;
}

function render() {
  const root = document.getElementById('root');
  const waiting = waitingToFinish();
  if (!repos.length) {
    show(root, '<div class="empty">' + (loading ? 'Loading repositories…' : 'No git repositories found.') + '</div>' + queueHtml(waiting));
    return;
  }
  // A landed PR without a worktree stays only while a terminal belongs to it.
  const rows = repos.filter((r) => !r.landed || terminals.some((t) => t.repoPath === r.repoPath));
  const rowPaths = new Set(rows.map((r) => r.repoPath));
  // Terminals without a PR row follow the pinned rows under their own header;
  // a pinned Claude session among them is a row of the pinned PRs, its pin key
  // in place of a path, a postponed terminal a row of the postponed PRs, and a
  // terminal of the side project a row of its section.
  const pinnedTerms = [], loose = [], postponedTerms = [], sideTerms = [];
  for (const t of terminals) if (!t.repoPath || !rowPaths.has(t.repoPath)) (t.side ? sideTerms : t.postponed ? postponedTerms : pins[t.pin] ? pinnedTerms : loose).push(t);
  const all = [...rows, ...[...pinnedTerms, ...postponedTerms, ...sideTerms].map((t) => ({ term: t, repoPath: t.pin }))];
  const grouped = all.some((r) => (r.group && !byPr) || r.postponed || r.side || r.term || isLanded(r) || pinTime(r));
  const shown = grouped ? [...all].sort((a, b) => groupRank(a).localeCompare(groupRank(b)) || pinTime(b) - pinTime(a)) : all;
  const pinned = shown.filter((r) => pinTime(r));
  let h = '';
  const termRow = (t) => row(1, { name: termLabel(t), drag: t.side ? '' : t.key,
    btns: !t.pin || t.postponed || t.side ? '' : pins[t.pin] ? pinControl(t.pin, true) : '<span class="acts">' + pinControl(t.pin, false) + '</span>',
    act: 'x|' + t.key, cls: t.active ? 'term-on' : '' });
  // A drop in the postponed rows postpones the dragged row. Without them, a drag
  // shows an empty postponed header in their place.
  let zone = !(loose.length || pinnedTerms.length || rows.some(canDrag));
  const dropZone = () => {
    zone = true;
    return '<div class="drop drop-new">' + row(0, { grp: true, name: 'postponed' }) + '</div>';
  };
  // The terminals that the user moved lead in their order; the others follow
  // in opening order. A drop inside the rows of the group moves a row.
  const place = (t) => t.at ?? 1e9;
  loose.sort((a, b) => place(a) - place(b));
  let looseHtml = '';
  if (loose.length) {
    const tc = isCollapsed('p|~terminals', false);
    looseHtml += row(0, { grp: true, twist: tc, name: 'terminals (' + loose.length + ')', act: 't|p|~terminals|0' });
    if (!tc) looseHtml += '<div class="order">' + loose.map(termRow).join('') + '</div>';
  }
  // Ctrl+PageDown and Ctrl+PageUp follow the terminals in the order of the
  // rows, and Continue Next PR the PR rows.
  const termsOf = (list) => list.flatMap((r) => (r.term ? [r.term] : terminals.filter((t) => t.repoPath === r.repoPath)));
  const order = { type: 'order', keys: [...termsOf(pinned), ...loose, ...termsOf(shown.slice(pinned.length))].map((t) => t.key),
    paths: shown.filter((r) => r.pr).map((r) => r.repoPath) };
  if (JSON.stringify(order) !== sentOrder) {
    sentOrder = JSON.stringify(order);
    vscode.postMessage(order);
  }
  let header = null;
  for (const r of shown) {
    const key = grouped ? groupKey(r) : null;
    if (key !== PINNED && looseHtml) {
      h += looseHtml;
      looseHtml = '';
    }
    const shut = key === POSTPONED ? 1 : 0;
    if (key !== null && key !== header) {
      if (header === POSTPONED) h += '</div>';
      if ((key === LANDED || key === SIDE) && !zone) h += dropZone();
      if (key === POSTPONED) {
        zone = true;
        h += '<div class="drop">';
      }
      header = key;
      const members = shown.filter((o) => groupKey(o) === key).length;
      h += row(0, { grp: true, twist: isCollapsed('p|' + key, !!shut),
        name: esc(HEADER_NAMES[key] || key || 'no group') + ' (' + members + ')',
        act: 't|p|' + key + '|' + shut });
    }
    if (key !== null && isCollapsed('p|' + key, !!shut)) continue;
    if (r.term) {
      h += termRow(r.term);
      continue;
    }
    const d = key === null ? 0 : 1; // rows under a group header indent one level
    const rid = 'r|' + r.repoPath;
    const rd = r.pr ? 1 : 0; // a PR row starts collapsed until it is toggled
    const rc = isCollapsed(rid, rd === 1);
    const t = r.totals;
    // One mark for each agent session of the PR; a click shows its terminal.
    // Another terminal of the PR keeps the first symbol of its label.
    const own = terminals.filter((t) => t.repoPath === r.repoPath);
    const termHtml = own.map((t) => {
      const attrs = ' data-term="' + esc(t.key) + '"', title = terminalName(t) + (t.fable ? ' · Fable' : '');
      return t.claude || t.codex ? agentMark(t, termState(t), attrs, title, t.wait ? waitText(t.wait) : '')
        : '<span class="term' + (t.active ? ' term-on' : '') + '"' + attrs + ' title="' + esc(title) + '">' + terminalMark(t) + '</span>';
    }).join('');
    // A session without a terminal in this window opens with the click of its kind.
    const away = r.pr ? awaySessions(agents[r.repoPath] || [], own) : [];
    const awayHtml = away.map((a) => agentMark({ codex: a.kind === 'codex', fable: a.fable }, a.waiting || a.idle ? 'idle' : a.wait ? 'wait' : 'work',
      ' data-' + a.kind + '="' + esc(r.repoPath) + '"', (a.kind === 'codex' ? 'Codex' : 'Claude') + (a.name ? ' “' + a.name + '”' : '')
        + ' (pid ' + a.pid + ')' + (a.fable ? ' · Fable' : '') + ': no terminal in this window; a click opens it', a.wait ? waitText(a.wait) : '')).join('');
    // Each PR opens its Claude session in a VS Code terminal. A kind with a mark
    // on the row has no start control: the mark opens its session.
    // The control of the agent that did not work last on the PR is grey (Simon, 2026-12-14).
    const last = r.pr && r.pr.lastAgent;
    const lastNote = last ? '. ' + (last.kind === 'codex' ? 'Codex' : 'Claude') + ' worked last on this PR, '
      + new Date(last.at).toLocaleString('de-CH', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
    const other = (kind) => (last && last.kind !== kind ? ' other-agent' : '');
    const codexHtml = r.pr && !r.landed && !isLandedStatus(r.pr.status) && !own.some(t => t.codex || t.claude) && !away.some((a) => a.kind === 'codex')
      ? '<span class="codex' + other('codex') + '" role="button" tabindex="0" data-codex="' + esc(r.repoPath) + '" title="' + esc('Open Codex for this PR' + lastNote)
      + '" aria-label="Open Codex for this PR">&gt;_</span>' : '';
    const claudeHtml = r.pr && !r.landed && !own.some((t) => t.claude || t.codex) && !away.some((a) => a.kind === 'claude') ? '<span class="claude' + other('claude') + '" data-claude="' + esc(r.repoPath) + '" title="'
      + esc('Claude: open the terminal for ' + r.name + ': show its session without a prompt, or start one' + lastNote) + '">✻</span>' : '';
    const startHtml = r.side ? '<span class="claude" data-claude="' + esc(r.repoPath) + '" title="New Claude session in ' + esc(r.name) + '">✻</span>'
      + '<span class="codex" role="button" tabindex="0" data-codex="' + esc(r.repoPath) + '" title="New Codex session in ' + esc(r.name) + '">&gt;_</span>' : '';
    // A PR that ci case linked to a Kylie Case opens the Case in the browser.
    const caseNumber = r.pr && r.pr.caseNumber;
    const caseHtml = caseNumber ? '<span class="case" data-case="' + esc(r.repoPath) + '" title="'
      + esc('Case #' + caseNumber + ': open it in the browser')
      + '"><svg width="14" height="14" viewBox="0 0 16 16" role="img" aria-label="Case">'
      + '<rect x="1.5" y="4.5" width="13" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/>'
      + '<path d="M5.5 4.5v-1.5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.5M1.5 8.5h13" fill="none" stroke="currentColor" stroke-width="1.3"/>'
      + '</svg></span>' : '';
    const pinned = !!pinTime(r);
    const pinHtml = r.pr && !r.postponed ? pinControl(r.repoPath, pinned) : '';
    // Under the mouse: the start controls, the Case and the pin of an unpinned row.
    const acts = startHtml + claudeHtml + codexHtml + caseHtml + (pinned ? '' : pinHtml);
    // A PR worktree's branch only ever repeats its folder name, so the row shows
    // the CI label instead — the same text the sessions working here are titled
    // with, collapsed or not. Everything else keeps naming its branch.
    let repoDim = esc(r.pr && r.pr.label ? r.pr.label : r.branch);
    // An open branch row leaves its totals to the Vs master or Landed row below it.
    let repoCols = !r.vsMaster && !r.landed && (t.add || t.del) ? cols(t.add, t.del, null, false) : '';
    let behindHtml = '';
    if (rc && r.landed) repoCols = vsMasterCols(r.landed, r.pr.estimate);
    if (rc && r.vsMaster) {
      const v = r.vsMaster;
      repoCols = vsMasterCols(v, r.pr && r.pr.estimate);
      // Beside the name, not in the label, which a narrow view truncates first.
      if (v.behind) behindHtml = '<span class="behind behind-n" title="' + v.behind
        + (v.behind === 1 ? ' commit' : ' commits') + ' behind master">↓' + v.behind + '</span>';
    }
    const prName = r.pr && /^pr-\\d+$/.test(r.name) ? PR_PREFIX + esc(r.name.slice(3)) : esc(r.name);
    h += row(d, { hdr: true, twist: rc, name: prName, tag: behindHtml + prTag(r.pr, r.ci, r.repoPath, waiting), dim: repoDim,
      btns: (termHtml || awayHtml ? '<span class="marks">' + termHtml + awayHtml + '</span>' : '')
        + (acts ? '<span class="acts">' + acts + '</span>' : '') + (pinned ? pinHtml : ''), cols: repoCols, act: 't|' + rid + '|' + rd,
      cls: own.some((t) => t.active) ? 'term-on' : '', drag: canDrag(r) ? r.repoPath : '' });
    if (rc) continue;

    // A branch lists uncommitted work inside Vs master instead.
    const sections = r.vsMaster ? [] : [
      ['staged', 'Staged', r.staged, false],
      ['changes', 'Changes', [...r.unstaged, ...r.untracked], false],
    ];
    for (const [kind, label, files, dflt] of sections) {
      if (!files.length) continue;
      const sid = 's|' + r.repoPath + '|' + kind;
      const sc = isCollapsed(sid, dflt);
      const st = sumFiles(files);
      h += row(d + 1, { hdr: true, twist: sc, name: esc(label) + ' (' + files.length + ')',
        cols: cols(st.add, st.del, null, false), act: 't|' + sid + '|' + (dflt ? 1 : 0) });
      if (!sc) h += groupedFiles(d + 2, r.repoPath, kind, files,
        (depth, f) => fileRow(depth, r.repoPath, f, (kind === 'staged' ? 's|' : 'w|') + r.repoPath + '|' + f.path));
    }

    if (r.vsMaster) {
      const v = r.vsMaster;
      const vid = 's|' + r.repoPath + '|vsmaster';
      const vc = isCollapsed(vid, false);
      const behind = v.behind
        ? '<span class="behind">↓' + v.behind + ' behind master</span>'
        : 'not behind master';
      h += row(d + 1, { hdr: true, twist: vc, name: 'Vs master (' + v.files.length + ')',
        dim: behind + ' · ↑' + v.ahead,
        cols: vsMasterCols(v, r.pr && r.pr.estimate),
        act: 't|' + vid + '|0' });
      if (!vc) h += groupedFiles(d + 2, r.repoPath, 'vsmaster', v.files,
        (depth, f) => fileRow(depth, r.repoPath, f, 'm|' + r.repoPath + '|' + v.mergeBase + '|' + f.path,
          f.vendor && !f.cx ? vendorCell(f.vendor) : v.cx ? cxCell(f.cx || null) : ''));
    }

    // A landed PR without a worktree lists the files of its squash commit.
    if (r.landed) {
      const l = r.landed;
      const lid = 's|' + r.repoPath + '|landed';
      const lc = isCollapsed(lid, false);
      h += row(d + 1, { hdr: true, twist: lc, name: 'Landed (' + l.files.length + ')', dim: esc(l.short + ' · ' + l.when),
        cols: vsMasterCols(l, r.pr.estimate), act: 't|' + lid + '|0' });
      if (!lc) h += groupedFiles(d + 2, r.repoPath, 'landed', l.files,
        (depth, f) => fileRow(depth, r.repoPath, f, 'k|' + r.repoPath + '|' + l.hash + '|' + f.path));
    }

    if (r.commits.length) {
      const cid = 's|' + r.repoPath + '|commits';
      const cc = isCollapsed(cid, true);
      h += row(d + 1, { hdr: true, twist: cc, name: esc(r.commitsLabel), act: 't|' + cid + '|1' });
      if (!cc) for (const c of r.commits) {
        const kid = 'c|' + r.repoPath + '|' + c.hash;
        const kc = isCollapsed(kid, true);
        h += row(d + 2, { twist: kc, name: esc(c.subject), dim: esc(c.short + ' · ' + c.when),
          cols: cols(c.add, c.del, null, false), act: 'e|' + kid + '|1' });
        if (!kc) {
          const key = r.repoPath + '|' + c.hash;
          const files = commitFiles[key];
          if (!files) {
            h += row(d + 3, { name: '<span class="dim">loading…</span>' });
          } else {
            h += groupedFiles(d + 3, r.repoPath, 'c:' + c.hash, files,
              (depth, f) => fileRow(depth, r.repoPath, f, 'k|' + r.repoPath + '|' + c.hash + '|' + f.path));
          }
        }
      }
    }
  }
  if (header === POSTPONED) h += '</div>';
  h += looseHtml; // every row is pinned
  if (!zone) h += dropZone();
  show(root, h + queueHtml(waiting));
}

// The Queue section: its header carries the short summary while it is collapsed.
function queueHtml(waiting) {
  if (!queue) return '';
  const c = isCollapsed('q|queue', false);
  let h = '<div class="queue">' + row(0, { grp: true, twist: c, name: 'queue', dim: c ? esc(queue.head) : '', act: 't|q|queue|0' });
  if (!c) {
    for (const item of queue.items) {
      let lines = item.lines;
      if (item.finish) {
        const count = waiting.size === 1 ? '1 PR' : waiting.size + ' PRs';
        const list = waiting.size ? ': ' + [...waiting].map(n => 'pr-' + n).join(', ') : '';
        lines = [[count + ' queued' + list, ...lines].join(' · ')];
      }
      h += '<div class="ql' + (item.busy ? ' ql-busy' : '') + '"><b>' + esc(item.label) + '</b><div>'
        + lines.map(esc).join('<br>') + '</div></div>';
    }
  }
  return h + '</div>';
}

// A PR or a Claude session without a PR row pins or unpins with its pin
// control, dim until the row is pinned.
const pinControl = (key, on) => '<span class="pin' + (on ? ' pin-on' : '') + '" data-pin="' + esc(key)
  + '" title="' + (on ? 'Unpin' : 'Pin to the top') + '">'
  + '<svg width="13" height="13" viewBox="0 0 16 16" role="img" aria-label="Pin"><g transform="rotate(45 8 8)">'
  + '<path d="M5 1.5h6V3h-1v4.5l2.5 2V11h-9V9.5L6 7.5V3H5zM7.4 11h1.2v4.5H7.4z" fill="currentColor"/></g></svg></span>';

// The first Claude terminal of a PR, or else what the PR's Claude control opens.
function openSession(repoPath) {
  const r = repos.find((o) => o.repoPath === repoPath);
  if (!r || !r.pr) return;
  const own = terminals.find((t) => t.repoPath === repoPath && (t.claude || t.codex));
  if (own) vscode.postMessage({ type: 'terminal', key: own.key });
  else if (!r.landed) vscode.postMessage({ type: 'claude', repoPath });
}

// One mark for each agent session: a star for Claude and a diamond for Codex,
// purple when the last reply of the Claude session came from a Fable model. A
// yellow frame shows work, a pale mark a wait for a prompt and a clock a wait
// for a PR or a time.
const MARK_SHAPES = {
  claude: '<svg width="11" height="11" viewBox="0 0 16 16" role="img" aria-label="Claude"><path d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  codex: '<svg width="10" height="10" viewBox="0 0 16 16" role="img" aria-label="Codex"><path d="M8 1 15 8 8 15 1 8z" fill="currentColor"/></svg>',
  wait: '<svg width="12" height="12" viewBox="0 0 16 16" role="img" aria-label="Wait"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.5"/>'
    + '<path d="M8 4.5V8l2.4 1.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
};
function agentMark({ codex, fable, active }, state, attrs, title, waitHtml = '') {
  return '<span class="mark mark-' + (codex ? 'codex' : fable ? 'fable' : 'claude') + ' mark-' + state + (active ? ' term-on' : '') + '"' + attrs
    + ' title="' + esc(title) + '">' + (state === 'wait' ? MARK_SHAPES.wait + waitHtml : MARK_SHAPES[codex ? 'codex' : 'claude']) + '</span>';
}

// An agent terminal holds a wait under a clock, works under a spinner or ⏳,
// and else waits for a prompt.
const termState = (t) => (t.wait || /^\\s*⏰/u.test(t.name) ? 'wait' : ${BUSY_TITLE}.test(t.name) ? 'work' : 'idle');

// The label of a terminal row. An agent's mark replaces the glyph of its title,
// and a wait names its PR or time first.
function termLabel(t) {
  if (!t.claude && !t.codex) return esc(terminalName(t));
  return agentMark(t, termState(t), '', terminalName(t) + (t.fable ? ' · Fable' : ''))
    + (t.wait ? '<span class="wait-for">' + esc(t.wait) + ' · </span>' : '')
    + esc(t.name.replace(/^\\s*(?:[✳✻◆◐-◓⠀-⣿⏳⏰]\\ufe0f?\\s*)+/u, ''));
}

// The scanned sessions of a PR without a terminal in this window, such as a
// background session, an automatic job or a Codex review. A terminal stands
// for the session of its process, or else for one session of its kind.
function awaySessions(scanned, own) {
  const shown = new Set(terminals.map((t) => t.pid).filter(Boolean));
  return ['claude', 'codex'].flatMap((kind) => scanned.filter((a) => a.kind === kind && !shown.has(a.pid))
    .slice(own.filter((t) => t[kind] && !scanned.some((a) => a.pid === t.pid)).length));
}

// The leading mark of another terminal's name, or a prompt.
function terminalName(t) {
  if (!t.wait) return t.name;
  const title = t.name.replace(/^\\s*⏰\\ufe0f?\\s*/u, '');
  return '⏰ ' + t.wait + (title ? ' · ' + title : '');
}

function waitText(wait) {
  const short = wait.replace(/^PR /, '').replace(/ min$/, 'm');
  return '<span class="wait"><span class="long">' + esc(wait) + '</span><span class="short">' + esc(short) + '</span></span>';
}

function terminalMark({ name, wait }) {
  if (wait) return '⏰' + waitText(wait);
  const m = /^\\s*([^\\p{L}\\p{N}\\s])/u.exec(name || '');
  return m ? esc(m[1]) : '›_';
}

document.addEventListener('keydown', (event) => {
  if (event.target.matches('.codex') && ['Enter', ' '].includes(event.key)) {
    event.preventDefault();
    event.target.click();
  }
});
document.addEventListener('click', (ev) => {
  const claude = ev.target.closest('[data-claude]');
  if (claude) {
    vscode.postMessage({ type: 'claude', repoPath: claude.dataset.claude });
    return;
  }
  const codex = ev.target.closest('[data-codex]');
  if (codex) {
    vscode.postMessage({ type: 'codex', repoPath: codex.dataset.codex });
    return;
  }
  const kase = ev.target.closest('.case');
  if (kase) {
    vscode.postMessage({ type: 'case', repoPath: kase.dataset.case });
    return;
  }
  const schema = ev.target.closest('.prst-schema');
  if (schema) {
    vscode.postMessage({ type: 'schema', repoPath: schema.dataset.schema });
    return;
  }
  const term = ev.target.closest('[data-term]');
  if (term) {
    vscode.postMessage({ type: 'terminal', key: term.dataset.term });
    return;
  }
  const pin = ev.target.closest('.pin');
  if (pin) {
    vscode.postMessage({ type: 'pin', key: pin.dataset.pin });
    return;
  }
  const el = ev.target.closest('.row');
  if (!el || !el.dataset.act) return;
  const act = el.dataset.act;
  const sep1 = act.indexOf('|');
  const type = act.slice(0, sep1);
  const rest = act.slice(sep1 + 1);
  if (type === 't' || type === 'e') {
    const i = rest.lastIndexOf('|');
    const id = rest.slice(0, i);
    const dflt = rest.slice(i + 1) === '1';
    if (type === 'e') {
      const [, repoPath, hash] = id.split('|');
      if (isCollapsed(id, dflt) && !commitFiles[repoPath + '|' + hash]) {
        loadCommitFiles(repoPath, hash);
      }
    }
    // Opening a worktree always shows its branch diff, even if Vs master was
    // closed before, and opening a PR also shows its first Claude session.
    if (id.startsWith('r|') && isCollapsed(id, dflt)) {
      state.collapsed['s|' + id.slice(2) + '|vsmaster'] = false;
      openSession(id.slice(2));
    }
    toggle(id, dflt);
  } else if (type === 'x') {
    vscode.postMessage({ type: 'terminal', key: rest });
  } else if (type === 'w' || type === 's') {
    const i = rest.indexOf('|');
    vscode.postMessage({ type: 'open', mode: type === 's' ? 'staged' : 'working', repoPath: rest.slice(0, i), path: rest.slice(i + 1) });
  } else if (type === 'm') {
    const [repoPath, mergeBase, ...p] = rest.split('|');
    vscode.postMessage({ type: 'open', mode: 'vsmaster', repoPath, mergeBase, path: p.join('|') });
  } else if (type === 'k') {
    const [repoPath, hash, ...p] = rest.split('|');
    vscode.postMessage({ type: 'open', mode: 'commit', repoPath, hash, path: p.join('|') });
  }
});

// What a drop at the pointer does: the element and the class that show it, and
// the message for the host. A row of the terminals group moves before another
// row of that group on its upper half, and after it on its lower half. Else a
// row postpones on the postponed rows, and a postponed row resumes outside
// them. Null where the dragged row cannot drop.
function dropAt(ev) {
  const over = ev.target.closest('.order .row');
  const rows = over ? [...document.querySelectorAll('.order .row')].map((el) => el.dataset.drag) : [];
  if (rows.includes(dragged.key)) {
    if (over.dataset.drag === dragged.key) return null;
    const box = over.getBoundingClientRect(), after = ev.clientY > box.top + box.height / 2;
    const keys = rows.filter((key) => key !== dragged.key);
    keys.splice(keys.indexOf(over.dataset.drag) + (after ? 1 : 0), 0, dragged.key);
    return { el: over, cls: after ? 'ins-after' : 'ins-before', message: { type: 'move', keys } };
  }
  const drop = ev.target.closest('.drop');
  if (!drop === !dragged.postponed) return null;
  return { el: drop, cls: 'drop-on', message: { type: 'postpone', key: dragged.key || dragged.repoPath, on: !!drop } };
}

// Shows the place of a drop: the postponed rows, or the line between two rows.
function markDrop(el, cls) {
  for (const o of document.querySelectorAll('.drop-on, .ins-before, .ins-after')) o.classList.remove('drop-on', 'ins-before', 'ins-after');
  if (el) el.classList.add(cls);
}

// A terminal or PR row drags to the postponed rows, which postpones it, or from
// them to another row, which resumes it. A row of the terminals group also
// drags to another place in that group. The rows stay in place while the drag runs.
document.addEventListener('dragstart', (ev) => {
  const el = ev.target.closest('[data-drag]');
  if (!el) return;
  dragged = terminals.find((t) => t.key === el.dataset.drag) || repos.find((r) => r.repoPath === el.dataset.drag) || null;
  ev.dataTransfer.effectAllowed = 'move';
  ev.dataTransfer.setData('text/plain', el.dataset.drag);
  document.body.classList.add('dragging');
});
document.addEventListener('dragover', (ev) => {
  if (!dragged) return;
  const at = dropAt(ev);
  markDrop(at && at.el, at && at.cls);
  if (!at) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = 'move';
});
document.addEventListener('drop', (ev) => {
  if (!dragged) return;
  ev.preventDefault();
  const at = dropAt(ev);
  if (at) vscode.postMessage(at.message);
});
document.addEventListener('dragend', () => {
  dragged = null;
  document.body.classList.remove('dragging');
  markDrop(null);
  if (pendingHtml !== null) show(document.getElementById('root'), pendingHtml);
  pendingHtml = null;
});

window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type === 'expansion') {
    setExpansion(m.mode);
  } else if (m.type === 'data') {
    loading = !!m.loading;
    agents = m.agents || {};
    terminals = m.terminals || [];
    pins = m.pins || {};
    byPr = !!m.byPr;
    if (m.queue) queue = m.queue;
    repos = m.repos;
    openActiveRow();
    render();
  } else if (m.type === 'queue') {
    queue = m.queue;
    render();
  } else if (m.type === 'terminals') {
    terminals = m.terminals;
    openActiveRow();
    render();
  }
  else if (m.type === 'commitFiles') {
    const key = m.repoPath + '|' + m.hash;
    pendingCommitFiles.delete(key);
    commitFiles[key] = m.files;
    render();
  }
});

const CI_SUPPORT_PATHS = new Set(${JSON.stringify([...CI_SUPPORT_PATHS])});
const FILE_GROUPS = ${JSON.stringify(FILE_GROUPS)};
const CODE_EXTS = new Set(${JSON.stringify([...CODE_EXTS])});
${isVerificationPath.toString()}
${isMigrationPath.toString()}
${fileGroup.toString()}
${isDocsPath.toString()}
${isExcludedLinePath.toString()}
${sumFiles.toString()}

vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

// The repo a live Claude session works in, and its name. A process without
// its own session record (~/.claude/sessions/<pid>.json) holds no session,
// such as a `claude attach` client, the daemon of background sessions or its
// hosts. A session whose name Kylie's renamer began with `pr-N` works in that
// PR, also in the background; a PR without a row shows it nowhere. Any other
// session works where a repo root dominates its transcript's tail, else in its
// process folder: the IDE starts every session at the workspace root.
function claudeSession(c, repoPaths) {
  const home = process.env.HOME || '';
  let meta;
  try { meta = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'sessions', c.pid + '.json'))); } catch { return null; }
  // pid-reuse guard: the record must describe this very process
  if (!meta.sessionId || !meta.cwd || (meta.procStart && String(meta.procStart) !== String(c.start))) return null;
  const name = meta.name || '';
  return { name, idle: meta.status === 'idle', wait: timerWait(meta.sessionId), fable: /fable/i.test(sessionModel({ id: meta.sessionId, cwd: meta.cwd }) || ''),
    repo: PR_TITLE.test(name) ? prRepo(name, repoPaths) : transcriptRepo(home, meta, repoPaths) || cwdRepo(c.cwd, repoPaths) };
}

// The transcript (~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl) records
// every tool call, so the repo root dominating its tail is where the work happens.
const TRANSCRIPT_TAIL = 256 * 1024;
function transcriptRepo(home, meta, repoPaths) {
  let tail;
  try {
    const proj = String(meta.cwd).replace(/[^a-zA-Z0-9]/g, '-');
    const fd = fs.openSync(path.join(home, '.claude', 'projects', proj, meta.sessionId + '.jsonl'), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const n = Math.min(size, TRANSCRIPT_TAIL);
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n);
      tail = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch {
    return null;
  }
  // mentions of each known repo root, boundary-checked so a root never
  // counts on a longer path (…/kylie on …/kylie-worktrees, pr-2 on pr-23);
  // the per-entry "cwd" field is bookkeeping, not work — subtract it
  const counts = [];
  for (const rp of repoPaths) {
    let n = 0;
    for (let i = tail.indexOf(rp); i !== -1; i = tail.indexOf(rp, i + rp.length)) {
      const ch = tail[i + rp.length];
      if (ch === undefined || !/[A-Za-z0-9_.-]/.test(ch)) n++;
    }
    const cwdField = '"cwd":"' + rp + '"';
    for (let i = tail.indexOf(cwdField); i !== -1; i = tail.indexOf(cwdField, i + cwdField.length)) n--;
    if (n > 0) counts.push({ rp, n });
  }
  counts.sort((a, b) => b.n - a.n);
  // a clear winner only: enough mentions, and dominant over the runner-up
  // (a session that merely lists all worktrees names them all about equally)
  const top = counts[0];
  return top && top.n >= 5 && (!counts[1] || top.n >= 2 * counts[1].n) ? top.rp : null;
}

function cwdRepo(cwd, repoPaths) {
  return repoPaths.find((rp) => cwd === rp || cwd.startsWith(rp + path.sep)) || null;
}

// The row of the worktree `pr-N` whose number a session title begins with.
const PR_TITLE = /^pr-(\d+)(?!\d)/;
function prRepo(title, repoPaths) {
  const pr = PR_TITLE.exec(title)?.[1];
  return (pr && repoPaths.find((rp) => path.basename(rp) === 'pr-' + pr && path.dirname(rp) === path.dirname(CI_DIR))) || null;
}

// A process's parent and starttime; the starttime matches a Claude session record's procStart.
function procStat(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`).toString();
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { ppid: +f[1], start: f[19] };
}

const KYLIE = '/home/azrael/kylie';
const WAIT_SCRIPT = KYLIE + '/.agents/skills/wait/scripts/wait.py';
const WAIT_START_MS = 30000; // Includes the next agent scan after a slow start.

// The live helper confirms a wait and keeps it active across later prompts.
function codexWait(cmd, environ, worktrees = path.dirname(CI_DIR)) {
  if (cmd.length !== 4 || cmd[1] !== '-I' || cmd[2] !== WAIT_SCRIPT) return null;
  const serial = /^(?:pr-)?([1-9]\d*)$/.exec(cmd[3])?.[1];
  if (!serial) return null;
  try {
    const id = /(?:^|\0)CODEX_THREAD_ID=([^\0]+)/.exec(fs.readFileSync(environ, 'utf8'))?.[1];
    if (!id) return null;
    const target = path.join(worktrees, 'pr-' + serial);
    return fs.existsSync(target) ? [id, target] : null;
  } catch { return null; } // the process or target has gone
}

// The claude and codex processes of the machine.
function agentProcesses(waits, hosts) {
  const candidates = [];
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch { return candidates; }
  for (const pid of pids) {
    let cwd, cmd, ppid = 0, start = '';
    try {
      cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      cmd = fs.readFileSync(`/proc/${pid}/cmdline`).toString().split('\0').filter(Boolean);
      ({ ppid, start } = procStat(pid));
    } catch { continue; }
    if (!cmd.length) continue;
    const exe = path.basename(cmd[0]);
    if (hosts && exe === 'node' && cmd.includes('--type=ptyHost')) hosts.set(+pid, cmd);
    let kind = null;
    // A background session renames its process, such as to `claude bg-spare`.
    if (/^claude(?: |$)/.test(exe) || cmd[0].includes('native-binary/claude')) kind = 'claude';
    else if (exe === 'codex') kind = 'codex';
    else {
      if (waits && exe === 'python3') {
        const wait = codexWait(cmd, '/proc/' + pid + '/environ');
        if (wait) waits.push(wait);
      }
      continue;
    }
    candidates.push({ pid: +pid, ppid, kind, cwd, start, server: cmd.includes('app-server') });
  }
  return candidates;
}

// `panes` are the tmux panes that terminalList read: a Codex terminal's pane
// title is its session name, after a spinner or mark.
function scanAgents(repoPaths, candidates = agentProcesses(), logs = codexLogs(candidates), panes = new Map()) {
  // the live agent sessions (claude/codex) by the repo they work in
  const map = {};
  // one Codex session = one badge: drop children whose parent is itself an agent process
  const agentPids = new Set(candidates.map((c) => c.pid));
  // An app server without a loaded thread, such as the helper that a Codex
  // review leaves behind after its Claude session ends, does not work.
  const loaded = new Set(logs.values());
  const titles = new Map([...panes.values()].map((p) => [p.pid, p.title.replace(/^[^\x00-\x7f]+\s*/u, '')]));
  for (const c of candidates) {
    const title = titles.get(c.pid) || '';
    const s = c.kind === 'claude' ? claudeSession(c, repoPaths)
      : agentPids.has(c.ppid) || (c.server && !loaded.has(c.pid)) ? null
        : { repo: PR_TITLE.test(title) ? prRepo(title, repoPaths) : cwdRepo(c.cwd, repoPaths), name: title };
    if (s && s.repo) (map[s.repo] = map[s.repo] || []).push({ pid: c.pid, kind: c.kind, name: s.name,
      ...(s.idle ? { idle: true } : {}), ...(s.wait ? { wait: s.wait } : {}), ...(s.fable ? { fable: true } : {}) });
  }
  // A Codex thread of a PR names its worktree, whatever folder Codex runs in.
  for (const [repo, threads] of Object.entries(codexThreads(logs, repoPaths))) {
    map[repo] = (map[repo] || []).filter((a) => a.kind !== 'codex').concat(threads);
  }
  return map;
}

// Codex keeps the log of each loaded thread open: the app server of a Codex
// TUI, or a `codex exec` run itself. The file name ends with the thread id.
const CODEX_LOG = /\/rollout-[^/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
function codexLogs(candidates) {
  const logs = new Map();
  for (const c of candidates) {
    if (c.kind !== 'codex') continue;
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${c.pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      try {
        const file = fs.readlinkSync(`/proc/${c.pid}/fd/${fd}`);
        if (CODEX_LOG.test(file) && !logs.has(file)) logs.set(file, c.pid);
      } catch { /* the fd closed */ }
    }
  }
  return logs;
}

// Kylie's `scripts/rename-session` records each session's title in
// `.ci/session-titles/<id>`; a title that begins with `pr-N` names the PR.
// A thread works while the last turn event of its log is a start.
const CODEX_TURN = /"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/g;
const codexTurns = new Map(); // log file → { size, working }: only new lines are read
function codexThreads(logs, repoPaths, titles = path.join(CI_DIR, 'session-titles')) {
  const map = {};
  for (const [file, pid] of logs) {
    let title;
    try { title = fs.readFileSync(path.join(titles, CODEX_LOG.exec(file)[1]), 'utf8').trim(); } catch { continue; }
    const repo = prRepo(title, repoPaths);
    if (repo) (map[repo] = map[repo] || []).push({ pid, kind: 'codex', name: title, waiting: !codexWorking(file) });
  }
  for (const file of codexTurns.keys()) if (!logs.has(file)) codexTurns.delete(file);
  return map;
}

function codexWorking(file) {
  let seen = codexTurns.get(file) || { size: 0, working: false };
  try {
    const size = fs.statSync(file).size;
    if (size < seen.size) seen = { size: 0, working: false };
    if (size > seen.size) {
      const buf = Buffer.alloc(size - seen.size);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buf, 0, buf.length, seen.size); } finally { fs.closeSync(fd); }
      const end = buf.lastIndexOf(10) + 1; // a partial last line waits for the next scan
      let last = null;
      for (const m of buf.toString('utf8', 0, end).matchAll(CODEX_TURN)) last = m[1];
      seen = { size: seen.size + end, working: last ? last === 'task_started' : seen.working };
    }
  } catch { return false; }
  codexTurns.set(file, seen);
  return seen.working;
}

// The agent that worked last on each PR row, by its path: { kind, at }. A
// session belongs to pr-N as on a Claude click; an id with a marker in
// `.ci/codex-session-titles` is a Codex thread. Its time is the newest
// timestamped line of its transcript or log: the title lines that Kylie adds
// to a Claude transcript at a status change have none.
function scanLastAgents(repoPaths, ciDir = CI_DIR, home = process.env.HOME || '') {
  const titles = path.join(ciDir, 'session-titles');
  let ids = [];
  try { ids = fs.readdirSync(titles); } catch { return {}; }
  const last = {};
  for (const id of ids) {
    const pr = /^pr-(\d+)(?!\d)/i.exec(readCiState(titles, id) || '')?.[1];
    const repo = pr && repoPaths.find((rp) => rp === path.join(path.dirname(ciDir), 'pr-' + pr));
    if (!repo) continue;
    const kind = fs.existsSync(path.join(ciDir, 'codex-session-titles', id)) ? 'codex' : 'claude';
    const at = lastActivity(sessionFile(id, kind, home));
    if (at > (last[repo]?.at || 0)) last[repo] = { kind, at };
  }
  return last;
}

// A Claude transcript lies in a project directory, a Codex log under the
// day folders of ~/.codex/sessions or in ~/.codex/archived_sessions. A found
// file is kept; a miss is looked up again after a minute.
const sessionFiles = new Map(); // id → path, or the time of the miss
function sessionFile(id, kind, home) {
  const known = sessionFiles.get(id);
  if (typeof known === 'string') return known;
  if (known && Date.now() - known < 60000) return null;
  const file = kind === 'codex'
    ? findFile(path.join(home, '.codex', 'sessions'), (n) => n.endsWith('-' + id + '.jsonl'), 3)
      || findFile(path.join(home, '.codex', 'archived_sessions'), (n) => n.endsWith('-' + id + '.jsonl'), 0)
    : findFile(path.join(home, '.claude', 'projects'), (n) => n === id + '.jsonl', 1);
  sessionFiles.set(id, file || Date.now());
  return file;
}

function findFile(dir, match, depth) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const file = path.join(dir, e.name);
    if (e.isFile() && match(e.name)) return file;
    const found = e.isDirectory() && depth > 0 && findFile(file, match, depth - 1);
    if (found) return found;
  }
  return null;
}

// The first read takes the last MB of a file, each later read only the lines
// added since.
const activities = new Map(); // file → { size, at }
function lastActivity(file) {
  if (!file) return 0;
  let seen = activities.get(file);
  try {
    const size = fs.statSync(file).size;
    if (!seen || size < seen.size) seen = { size: Math.max(0, size - 1048576), at: 0 };
    if (size > seen.size) {
      const buf = Buffer.alloc(size - seen.size);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buf, 0, buf.length, seen.size); } finally { fs.closeSync(fd); }
      const end = buf.lastIndexOf(10) + 1; // a partial last line waits for the next scan
      let at = seen.at;
      for (const m of buf.toString('utf8', 0, end).matchAll(/"timestamp":"([^"]+)"/g)) at = Math.max(at, Date.parse(m[1]) || 0);
      seen = { size: seen.size + end, at };
    }
  } catch { return 0; }
  activities.set(file, seen);
  return seen.at;
}

// ── Queue ───────────────────────────────────────────────────────────────────
// The Queue section at the bottom of the view tells what the automatic work of
// Kylie CI does: the Codex runs of the machine, the post-land queue of
// `ci postland` (kylie-postland.service) with its budgets, the master
// verification and the CI tests. It reads files, the service and /proc and
// starts nothing.
const CI_DIR = '/home/azrael/kylie-worktrees/.ci';
const POSTLAND_UNIT = 'kylie-postland.service';
const POSTLAND_PAUSE_S = 15 * 60; // kylie-postland.timer starts a run 15 min after the last one
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function readOut(cmd, args) {
  return new Promise((resolve) => cp.execFile(cmd, args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
    (err, stdout) => resolve(err ? null : stdout)));
}

// The arguments of the scripts/ci command that started a process, such as
// `review 1641`, from the process or one of its parents; null without one.
function ciCommand(pid) {
  for (let i = 0; i < 6 && pid > 1; i++) {
    let args;
    try {
      args = fs.readFileSync(`/proc/${pid}/cmdline`).toString().split('\0').filter(Boolean);
      pid = procStat(pid).ppid;
    } catch { return null; }
    const at = args.findIndex((a) => a === 'scripts/ci' || a.endsWith('/scripts/ci'));
    if (at >= 0) return args.slice(at + 1).join(' ');
  }
  return null;
}

// Each Codex run of the machine, named by its scripts/ci command or else by
// the folder that it works in. The app server of the Codex app waits for work
// and is no run.
function codexRuns(procs) {
  const pids = new Set(procs.map((p) => p.pid));
  return procs.filter((p) => p.kind === 'codex' && !p.server && !pids.has(p.ppid))
    .map((p) => ciCommand(p.ppid) || path.basename(p.cwd));
}

// A JSON file, parsed again only when its modification time changes.
function readJsonChanged(file, cache) {
  let mtime;
  try { mtime = fs.statSync(file).mtimeMs; } catch { return null; }
  if (cache[file] && cache[file].mtime === mtime) return cache[file].value;
  let value = null;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* a write in progress */ }
  cache[file] = { mtime, value };
  return value;
}

// Whether a post-land run works now, and when the last run started and ended.
async function postlandService() {
  const out = await readOut('systemctl', ['--user', 'show', POSTLAND_UNIT, '--timestamp=unix',
    '-p', 'ActiveState', '-p', 'ExecMainStartTimestamp', '-p', 'ExecMainExitTimestamp']);
  if (out === null) return null;
  const v = {};
  for (const line of out.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) v[line.slice(0, i)] = line.slice(i + 1).replace('@', '');
  }
  return { running: ['activating', 'active', 'deactivating'].includes(v.ActiveState),
    start: +v.ExecMainStartTimestamp || 0, exit: +v.ExecMainExitTimestamp || 0 };
}

// The step that a post-land run works on last and the states of the automatic
// todos, from the lines that the run printed.
function postlandRun(lines) {
  const step = [...lines].reverse().find((l) => /^(post-land job \d+:|finish job:|automatic todo «)/.test(l)) || '';
  const todos = {};
  const at = lines.findIndex((l) => l.startsWith('automatic todos: '));
  for (const l of at < 0 ? [] : lines.slice(at + 1)) {
    if (!l.startsWith('  ')) break;
    const status = l.slice(l.lastIndexOf(': ') + 2);
    todos[status] = (todos[status] || 0) + 1;
  }
  return { step, todos };
}

// Everything that the Queue section shows; `cache` keeps the parsed files and
// the last run between polls, so a poll reads the journal only while a run
// works or after a new run.
async function readQueue(cache, codex, testing) {
  const service = await postlandService();
  if (service && (service.running || service.start !== cache.start)) {
    const out = await readOut('journalctl', ['--user', '-u', POSTLAND_UNIT, '-o', 'cat', '--no-pager',
      '-n', '500', '--since', '@' + service.start]);
    if (out !== null) {
      cache.start = service.start;
      cache.run = postlandRun(out.split('\n'));
    }
  }
  return { state: readJsonChanged(path.join(CI_DIR, 'postland.json'), cache),
    verify: readJsonChanged(path.join(CI_DIR, 'verify.json'), cache),
    service, run: cache.run || null, codex, testing };
}

const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

// `14:36` today, `Mon 14:00` in the next or last six days, else the date.
function clockText(seconds, now) {
  const d = new Date(seconds * 1000), n = new Date(now * 1000);
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === n.toDateString()) return hm;
  if (Math.abs(seconds - now) < 6 * 86400) return WEEKDAYS[d.getDay()] + ' ' + hm;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// The lines of the Queue section: a short summary for its collapsed header and
// one entry per topic, each with its label, its text lines and whether it
// shows work in progress.
function queueSummary(q, now) {
  const at = (s) => clockText(s, now);
  const s = q.state || {};
  const run = q.service && q.service.running ? q.run : null;
  const items = [];
  const codex = q.codex.map((c) => (c === 'postland' && run && run.step.startsWith('post-land job') ? run.step : c));
  const budget = (agent) => {
    const b = (s.budgets || {})[agent];
    const wake = (s.wakes || {})[agent];
    return [b && `${Math.round(b.used * 100)} % of the week used on ${at(b.checked)}, ${Math.round(b.line * 100)} % allowed`,
      wake > now && `next job ${at(wake)}`].filter(Boolean).join(' · ');
  };
  items.push({ label: 'Codex', busy: codex.length > 0,
    lines: [codex.length ? 'running: ' + codex.join('; ') : 'idle', budget('codex')].filter(Boolean) });
  if (budget('claude')) items.push({ label: 'Claude', lines: [budget('claude')] });
  if (q.service) {
    items.push({ label: 'Run', busy: !!run, lines: run
      ? ['since ' + at(q.service.start) + (run.step && !codex.includes(run.step) ? ': ' + run.step : '')]
      : ['last ' + at(q.service.exit || q.service.start) + ' · next ' + at((q.service.exit || now) + POSTLAND_PAUSE_S)] });
  }
  const jobs = s.jobs || [], findings = s.findings || [];
  const fixes = jobs.filter((j) => j.kind === 'fix');
  const openPrs = new Set(findings.filter((f) => f.state === 'open').map((f) => f.fix_pr)).size;
  const count = (state) => findings.filter((f) => f.state === state).length;
  if (q.state) {
    const done = [['landed', count('landed')], ['rejected', count('rejected')], ['duplicate', count('duplicate')]]
      .filter(([, n]) => n).map(([word, n]) => n + ' ' + word);
    items.push({ label: 'Fixes', lines: [
      `${fixes.length} queued, ${fixes.filter((j) => j.needs_approval).length} need approval · ${plural(openPrs, 'fix PR')} open`,
      ...(done.length ? ['done: ' + done.join(', ')] : [])] });
    const sweeps = jobs.length - fixes.length;
    if (sweeps) items.push({ label: 'Sweep', lines: [sweeps + ' queued'] });
    const finish = s.finish;
    if (Array.isArray(finish?.queue)) {
      // CI records candidates before it picks one. The list lasts until
      // the next run, even after the chosen job has finished.
      const current = Number(/^finish job: pr-(\d+)\b/.exec(run?.step)?.[1]);
      const pending = finish.queue.filter(n => {
        const job = s.finished?.[n];
        const taken = job && (q.service?.start ? job.at >= q.service.start : !job.snapshot);
        return Number.isSafeInteger(n) && n > 0 && n !== current && !taken;
      });
      const skipped = Object.entries(finish.skipped || {}).filter(([, n]) => n).map(([why, n]) => n + ' ' + why);
      if (s.finish_wake_at > now) skipped.push('next ' + at(s.finish_wake_at));
      items.push({ label: 'Finish', finish: pending, lines: skipped });
    }
  }
  const todos = q.run && Object.entries(q.run.todos);
  if (todos && todos.length) items.push({ label: 'Todos', lines: [todos.map(([why, n]) => n + ' ' + why).join(', ')] });
  const v = q.verify;
  if (v && v.status) {
    const when = v.finished || v.started || v.requested;
    items.push({ label: 'Master', busy: v.status === 'running' || v.status === 'queued', lines: [
      [v.status, when && at(new Date(when.replace(' ', 'T')).getTime() / 1000), (v.master_sha || '').slice(0, 7)]
        .filter(Boolean).join(' · ')] });
  }
  if (q.testing.length) items.push({ label: 'Tests', busy: true, lines: [q.testing.map((n) => 'pr-' + n).join(', ')] });
  const head = [codex.length ? `Codex ${codex.length} running` : 'Codex idle',
    q.state && `${fixes.length} fixes queued`, q.state && `${plural(openPrs, 'fix PR')} open`].filter(Boolean).join(' · ');
  return { head, items };
}

// Codex runs in a separate tmux server. The PR number identifies the pane
// across a remote reconnect, even when the worktree has since been removed.
function promptsHtml() {
  const nonce = crypto.randomBytes(16).toString('hex');
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
body { padding: 0; margin: 0; font: var(--vscode-font-size) var(--vscode-font-family); color: var(--vscode-sideBar-foreground);
  min-height: 100vh; display: flex; flex-direction: column; }
#notice { margin: 12px; color: var(--vscode-descriptionForeground); }
ol { list-style: none; padding: 0; margin: 0; flex: 1 0 auto; }
ol > li { padding: 9px 12px 11px; border-bottom: 1px solid var(--vscode-widget-border, transparent); }
ol > li:hover { background: var(--vscode-list-hoverBackground); }
ol > .jump { cursor: pointer; }
ol > li:last-child { box-shadow: inset 2px 0 var(--vscode-focusBorder); }
footer { position: sticky; bottom: 0; padding: 6px 12px 8px; font-size: 0.92em; background: var(--vscode-sideBar-background);
  border-top: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, transparent)); }
footer p { margin: 0 0 2px; color: var(--vscode-descriptionForeground); }
footer ul { list-style: none; padding: 0; margin: 0; }
footer li { padding: 2px 0; }
footer span { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
footer .detail { color: var(--vscode-descriptionForeground); }
button { cursor: zoom-in; display: block; padding: 0; border: 0; margin-top: 6px; max-width: 100%; background: transparent; }
img { display: block; box-sizing: border-box; max-width: 100%; max-height: 240px; border: 1px solid var(--vscode-widget-border, transparent); }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 3px; }
.meta { display: flex; align-items: baseline; gap: 8px; font-size: 0.92em; color: var(--vscode-descriptionForeground);
  font-variant-numeric: tabular-nums; margin-bottom: 4px; }
.meta b { color: var(--vscode-textLink-foreground); }
.prompt { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
.block { margin-top: 8px; padding: 5px 8px 7px; border-left: 3px solid var(--by); color: var(--vscode-descriptionForeground);
  background: color-mix(in srgb, var(--by) 9%, transparent); }
.meta + .block { margin-top: 0; }
.block + .prompt { margin-top: 8px; }
.agent { --by: var(--vscode-charts-orange, #d18616); }
.auto { --by: var(--vscode-descriptionForeground); }
.block b { display: block; font-size: 0.92em; color: var(--by); margin-bottom: 2px; }
.block q { quotes: none; color: var(--vscode-sideBar-foreground); }
</style></head>
<body>
<p id="notice" role="status">Waiting for the session…</p>
<ol aria-label="Prompts"></ol>
<footer hidden aria-label="Background tasks"><p></p><ul></ul></footer>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const list = document.querySelector('ol'), notice = document.getElementById('notice');
const footer = document.querySelector('footer'), head = footer.querySelector('p'), taskList = footer.querySelector('ul');
const clock = new Intl.DateTimeFormat('en-GB', {day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'});
const time = new Intl.DateTimeFormat('en-GB', {hour:'2-digit', minute:'2-digit'});
const TASKS_SHOWN = 6;
const WRITERS = { agent: '✻ Written by Claude', auto: 'Automatic' };
function row({ text, at, images = [], blocks = [{ by: 'person', spans: [{ text }] }], uuid }, n) {
  const li = document.createElement('li'), meta = document.createElement('div'), number = document.createElement('b');
  meta.className = 'meta';
  number.textContent = '#' + n;
  meta.append(number, Number.isFinite(Date.parse(at)) ? clock.format(new Date(at)) : '');
  li.append(meta, ...blocks.map(block), ...images.map(image));
  if (uuid) {
    li.className = 'jump';
    meta.title = 'Show this prompt in the terminal';
    li.addEventListener('click', ({ target }) => {
      if (!target.closest('button') && getSelection().isCollapsed) vscode.postMessage({ jump: uuid });
    });
  }
  return li;
}
// The text that the person typed is plain. Other text stands in a coloured block with its writer.
function block({ by, spans }) {
  const div = document.createElement('div'), writer = document.createElement('b');
  div.className = 'prompt';
  if (WRITERS[by]) {
    div.classList.add('block', by);
    writer.textContent = WRITERS[by];
    div.append(writer);
  }
  for (const { text, typed } of spans) {
    const span = document.createElement(typed ? 'q' : 'span');
    span.textContent = text;
    div.append(span);
  }
  return div;
}
function image(src) {
  const button = document.createElement('button'), img = document.createElement('img');
  button.title = 'Open the image in full size';
  img.alt = 'Image';
  img.src = src;
  button.append(img);
  button.addEventListener('click', () => vscode.postMessage({ image: src }));
  return button;
}
function line(className, text) {
  const span = document.createElement('span');
  span.className = className;
  if (typeof text === 'string') span.textContent = span.title = text;
  return span;
}
function task({ type, status, description, detail }) {
  const li = document.createElement('li'), main = line('task'), kind = document.createElement('b');
  kind.textContent = type + ' ' + status;
  main.append(kind, ' ' + description);
  main.title = description;
  li.append(main);
  if (detail) li.append(line('detail', detail));
  return li;
}
// The background tasks of a Claude session at its last turn end; false hides them.
function tasks(snapshot) {
  footer.hidden = !snapshot;
  if (!snapshot) return;
  const n = snapshot.list.length;
  head.textContent = (n ? n + ' background task' + (n === 1 ? '' : 's') : 'No background tasks')
    + (Number.isFinite(snapshot.at) ? ' at ' + time.format(new Date(snapshot.at)) : '');
  taskList.replaceChildren(...snapshot.list.slice(0, TASKS_SHOWN).map(task));
  if (n > TASKS_SHOWN) taskList.append(line('detail', 'and ' + (n - TASKS_SHOWN) + ' more'));
}
window.addEventListener('message', ({data}) => {
  const follow = data.reset || document.documentElement.scrollHeight - window.scrollY - innerHeight < 32;
  if (data.reset) list.replaceChildren();
  if ('notice' in data) {
    notice.textContent = data.notice || '';
    notice.hidden = !data.notice;
  }
  for (const item of data.rows || []) list.append(row(item, list.childElementCount + 1));
  if ('tasks' in data) tasks(data.tasks);
  if (!follow) return;
  const end = () => window.scrollTo(0, document.documentElement.scrollHeight);
  end();
  // A new image has no height before it is decoded.
  Promise.allSettled([...document.images].filter(img => !img.complete).map(img => img.decode())).then(end);
});
vscode.postMessage('ready');
</script></body></html>`;
}

function codexPaneTitle(label) {
  return label.replace(/^[⠀-⣿]\s+/, '').replace(/ \| [^|]+$/, '');
}

// Codex can truncate a pane title after the PR number. For a wait mark
// the complete PR number identifies the row. Other titles must match in full.
function waitTitle(title) {
  return /^pr-[1-9]\d*\b/.exec(title)?.[0] || title;
}

function codexWaitThreads(waits, logs, index, titles, previous) {
  const threads = new Map(), byThread = new Map(waits);
  if (!logs.size) return threads;
  const names = promptNames(index);
  for (const [file, pid] of logs) {
    const id = CODEX_LOG.exec(file)[1];
    const key = pid || waitTitle(names.get(id));
    if (!key) continue;
    // Subagents inherit the PR title. Only the registered session owns the pane.
    if (!pid && /^pr-\d+$/.test(key) && waitTitle(readCiState(titles, id)) !== key) continue;
    const old = previous.get(key);
    const thread = old?.file === file ? old : { file, offset: 0 };
    thread.target = byThread.get(id);
    if (thread.target) {
      thread.pending = null;
      thread.confirmedAt = Date.now();
    }
    threads.set(key, threads.has(key) ? null : thread);
  }
  return threads;
}

// A short head start for an explicit command. Never infer a wait from quoted
// text, skill instructions, tool output or a mention in a longer prompt.
function waitEvent(thread, line) {
  if (!line.includes('"event_msg"') ||
      !/UserMessage|user_message|task_started|task_complete|turn_aborted|thread_rolled_back|CommandExecution/.test(line)) return;
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (event?.type !== 'event_msg') return;
  const p = event.payload;
  let text;
  if (p?.type === 'item_completed' && p.item?.type === 'UserMessage') {
    const parts = p.item.content;
    if (Array.isArray(parts) && parts.every(c => c?.type === 'text' || (c?.type === 'skill' && c.name === 'wait'))) {
      text = parts.filter(c => c.type === 'text').map(c => c.text).join('\n');
    }
  } else if (p?.type === 'user_message') {
    text = p.message;
  } else if (p?.type === 'item_completed' && p.item?.type === 'CommandExecution') {
    if (!Array.isArray(p.item.command) || !p.item.command.some(arg => String(arg).includes(WAIT_SCRIPT))) return;
  } else if (!['task_started', 'task_complete', 'turn_aborted', 'thread_rolled_back'].includes(p?.type)) return;
  thread.pending = null;
  const serial = typeof text === 'string' && /^[$/]wait[ \t]+(?:pr-)?([1-9]\d*)$/.exec(text.trim())?.[1];
  const at = Date.parse(event.timestamp);
  if (serial && at > (thread.confirmedAt || 0) && at <= Date.now()) {
    thread.pending = { target: path.join(path.dirname(CI_DIR), 'pr-' + serial), until: at + WAIT_START_MS };
  }
}

// Read complete new lines only, with a bounded first read even on a long thread.
function readWaitPrompt(thread) {
  try {
    const { size, ino } = fs.statSync(thread.file);
    if (ino !== thread.ino || size < thread.offset) {
      thread.ino = ino;
      thread.offset = 0;
      thread.pending = null;
    }
    if (size === thread.offset) return;
    const start = Math.max(thread.offset, size - 16384);
    const buf = Buffer.alloc(size - start);
    const fd = fs.openSync(thread.file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    const end = buf.lastIndexOf(10) + 1;
    const lines = buf.toString('utf8', 0, end).split('\n');
    if (start > thread.offset) lines.shift(); // the first line can be incomplete
    for (const line of lines) waitEvent(thread, line);
    thread.offset = start + end;
  } catch { thread.pending = null; }
}

// A dedicated Codex process holds its own rollout. A shared app server
// holds many, so require one exact thread name from the Codex index there.
function promptFile(pane, logs, names) {
  if (!pane?.pid || !logs.size) return null;
  const own = [...logs].filter(([, pid]) => pid === pane.pid);
  if (own.length === 1) return own[0][0];
  const title = codexPaneTitle(pane.title);
  if (!title) return null;
  const ids = [...names].filter(([, name]) => name === title);
  if (ids.length !== 1) return null;
  const candidates = own.length ? own : [...logs].filter(([, pid]) => pid === null);
  const matches = candidates.filter(([file]) => CODEX_LOG.exec(file)[1] === ids[0][0]);
  return matches.length === 1 ? matches[0][0] : null;
}

function promptNames(index) {
  const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'session_index.jsonl');
  try {
    const { mtimeMs, size } = fs.statSync(file);
    if (index.size !== size || index.mtimeMs !== mtimeMs) {
      const names = new Map();
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        try {
          const { id, thread_name } = JSON.parse(line);
          names.set(id, thread_name);
        } catch { /* a partial or damaged record */ }
      }
      Object.assign(index, { names, size, mtimeMs });
    }
    return index.names;
  } catch { return new Map(); }
}

// A pasted image as a data URI: Claude logs its bytes, Codex the path of its file.
const IMAGE_URI = /^data:image\/(png|jpeg|gif|webp);base64,/;
function promptImage(part) {
  let uri;
  if (part?.type === 'image') uri = `data:${part.source?.media_type};base64,${part.source?.data}`;
  else if (part?.type === 'local_image') {
    const type = path.extname(String(part.path)).slice(1).toLowerCase().replace('jpg', 'jpeg');
    try { uri = `data:image/${type};base64,` + fs.readFileSync(part.path, 'base64'); } catch { /* the file is gone */ }
  }
  return IMAGE_URI.test(uri) ? uri : null;
}

// Open a private copy, because a Claude image has no file of its own.
async function openPromptImage(uri) {
  const type = IMAGE_URI.exec(uri)?.[1];
  if (!type) return;
  const bytes = Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64');
  const dir = path.join(os.tmpdir(), 'minion-hq-prompts');
  const file = path.join(dir, crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16) + '.' + type);
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(file, bytes, { mode: 0o600 });
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file), await editorColumn());
  } catch (error) {
    log('prompt image: ' + error.message);
    vscode.window.showErrorMessage('Could not open the image: ' + error.message);
  }
}

// Prompts that a script, a mod or Minion HQ writes: ci, switch, the briefing and
// the output of makemigrations.
const AUTOMATIC_PROMPT = /^(?:Automatically requested by `|Automatic todo «|Work in \/\S+\. |PR \d+ has no \w+ session yet\. |I ran makemigrations in \/)/;
const automaticBlocks = text => [{ by: 'auto', spans: [{ text }] }];

// The blocks of a prompt that an agent wrote for a session that it started. A
// line or a quote is the person's when it equals a line of a typed prompt or
// repeats at least five words of one. The rest is the agent's.
const TYPED_WORDS = 5;
function agentBlocks(text, typed) {
  const words = s => s.replace(/\[Image #\d+\]/g, '').replace(/\s+/g, ' ').trim();
  // /fork-pr <task>: the task is the text after the command
  const prompts = typed.map(t => t.replace(/^\/[\w:-]+\s+/, ''));
  const known = prompts.map(words).join('\n');
  const lines = new Set(prompts.flatMap(t => t.split('\n').map(words)).filter(Boolean));
  const isTyped = s => lines.has(s) || s.split(' ').length >= TYPED_WORDS && known.includes(s);
  const quotes = [];
  for (const { index } of text.matchAll(/[«“"]/g)) {
    const from = index + 1;
    if (quotes.length && from <= quotes.at(-1).to) continue;
    // The longest quote first: a typed prompt can hold quotes of its own.
    const ends = [...text.slice(from).matchAll(/[»”"]/g)].map(end => from + end.index).reverse();
    const to = ends.find(end => isTyped(words(text.slice(from, end))));
    if (to) quotes.push({ from, to });
  }
  const blocks = [];
  let at = 0;
  for (const line of text.split('\n')) {
    const start = at, end = at += line.length;
    at++;
    const inside = quotes.filter(q => q.from < end && q.to > start);
    const by = !line.trim() && blocks.length ? blocks.at(-1).by : !inside.length && isTyped(words(line)) ? 'person' : 'agent';
    if (blocks.at(-1)?.by === by) blocks.at(-1).spans.push({ text: '\n' });
    else blocks.push({ by, spans: [] });
    const { spans } = blocks.at(-1);
    let done = start;
    for (const q of inside) {
      const from = Math.max(q.from, start), to = Math.min(q.to, end);
      spans.push({ text: text.slice(done, from) }, { text: text.slice(from, to), typed: true });
      done = to;
    }
    spans.push({ text: text.slice(done, end) });
  }
  // One span for the neighbours of one writer, without the blank lines at the end of a block.
  for (const block of blocks) {
    block.spans = block.spans.reduce((spans, { text, typed }) => {
      if (spans.length && spans.at(-1).typed === typed) spans.at(-1).text += text;
      else if (text) spans.push({ text, typed });
      return spans;
    }, []);
    const last = block.spans.at(-1);
    if (last) last.text = last.text.trimEnd();
  }
  return blocks;
}

// The commands of an assistant row that start forks of the session, each on its own lines.
function forkCommand(content) {
  return Array.isArray(content) ? content.map(part => part?.type === 'tool_use' && part.input?.command)
    .filter(command => typeof command === 'string' && command.includes('fork-session')).map(command => '\n' + command + '\n').join('') : '';
}

// Consume only complete records. A user-role response_item may be injected
// context or a duplicate of the human input, so it is never a prompt.
class PromptLog {
  constructor(file) {
    this.file = file;
    this.offset = 0;
    this.rows = [];
    this.reset = true;
  }

  record(line) {
    if (this.offset === 0 && line.includes('"session_meta"')) {
      try {
        const meta = JSON.parse(line);
        if (meta.type === 'session_meta' && (meta.payload?.source?.subagent || meta.payload?.thread_source === 'subagent')) {
          this.subagent = true;
        }
      } catch { /* malformed header */ }
    }
    if (this.subagent || !line.includes('"event_msg"') || !/"(UserMessage|user_message|thread_rolled_back)"/.test(line)) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type !== 'event_msg') return;
    const { payload: p, timestamp: at } = event;
    if (p?.type === 'thread_rolled_back' && Number.isSafeInteger(p.num_turns)) {
      for (let i = 0; i < p.num_turns && this.rows.length; i++) {
        const turn = this.rows.pop().turn;
        while (turn && this.rows.at(-1)?.turn === turn) this.rows.pop();
      }
      this.reset = true;
    } else if (p?.type === 'item_completed' && p.item?.type === 'UserMessage' && Array.isArray(p.item.content)) {
      const found = p.item.content.map(promptImage), images = found.filter(Boolean);
      const text = p.item.content.map((part, i) => part?.type === 'text' ? part.text
        : /image/i.test(part?.type) ? !found[i] && '[Image]' : part?.name).filter(Boolean).join('\n');
      this.rows.push({ uuid: crypto.randomUUID(), at, text: text || (images.length ? '' : '[Attachment]'), images, turn: p.turn_id,
        blocks: AUTOMATIC_PROMPT.test(text) ? automaticBlocks(text) : undefined });
    } else if (p?.type === 'user_message' && typeof p.message === 'string') {
      this.rows.push({ uuid: crypto.randomUUID(), at, text: p.message || '[Attachment]' });
    }
  }

  async read() {
    const { size, ino } = await fs.promises.stat(this.file);
    if (this.ino !== ino || size < this.offset) {
      this.ino = ino;
      this.restart();
    }
    const start = this.rows.length;
    if (size > this.offset) {
      let tail = '';
      const stream = fs.createReadStream(this.file, { start: this.offset, end: size - 1, encoding: 'utf8' });
      for await (const chunk of stream) {
        const lines = (tail + chunk).split('\n');
        tail = lines.pop();
        for (const line of lines) {
          this.record(line);
          this.offset += Buffer.byteLength(line) + 1;
        }
      }
    }
    if (!this.reset && this.rows.length === start) return null;
    const rows = this.rows.slice(this.reset ? 0 : start).map(({turn, ...row}) => row);
    const reset = this.reset;
    this.reset = false;
    return { reset, rows, notice: this.rows.length ? '' : 'No prompts yet.' };
  }

  restart() {
    this.subagent = false;
    this.rows = [];
    this.offset = 0;
    this.reset = true;
  }
}

// Claude Code adds blocks to a prompt that the person did not type.
const CLAUDE_INJECTED = /<(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|ide_opened_file|ide_selection)\b[^>]*>[\s\S]*?<\/\1>/g;

// The text of a Claude prompt row: a slash command as typed. The text names
// each image as [Image #n].
function claudePromptText(content) {
  const parts = typeof content === 'string' ? [content] : Array.isArray(content)
    ? content.map(part => part?.type === 'text' ? part.text : null) : [];
  let text = parts.filter(part => typeof part === 'string').join('\n');
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1].trim();
    return [command[1].trim(), args].filter(Boolean).join(' ');
  }
  text = text.replace(CLAUDE_INJECTED, '').replace(/<\/?pasted_content\b[^>]*>/g, '');
  const shell = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(text.trim());
  return (shell ? '! ' + shell[1] : text).trim();
}

// A Claude transcript has one row for each message, linked to the row before
// it. The person's prompts come from the person or a plugin that speaks for
// the person. A rewind continues from an earlier row: the prompts after the
// nearest earlier prompt are gone.
class ClaudePromptLog extends PromptLog {
  record(line) {
    if (!line.includes('"uuid"')) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (typeof row?.uuid !== 'string') return;
    this.parents.set(row.uuid, row.parentUuid ?? row.logicalParentUuid ?? null);
    if (row.type === 'assistant' && !row.isSidechain) this.forks += forkCommand(row.message?.content);
    // A prompt typed while Claude works is an attachment of the running turn.
    const queued = row.attachment?.type === 'queued_command' && row.attachment.commandMode === 'prompt' ? row.attachment : null;
    const { origin, isMeta } = queued || row;
    if (!queued && row.type !== 'user' || isMeta || row.isSidechain || row.isCompactSummary
      || !(origin?.kind === 'human' || origin?.kind === 'plugin' && origin.asUser === true)) return;
    const content = queued ? queued.prompt : row.message?.content;
    const text = claudePromptText(content);
    const images = [content].flat().map(promptImage).filter(Boolean);
    if (!text && !images.length) return;
    let id = this.parents.get(row.uuid);
    for (let steps = this.parents.size; id && !this.prompts.has(id) && steps > 0; steps--) id = this.parents.get(id);
    if (this.prompts.has(id)) {
      const removed = this.rows.splice(this.rows.findIndex(r => r.uuid === id) + 1);
      for (const r of removed) this.prompts.delete(r.uuid);
      if (removed.length) this.reset = true;
    }
    // Claude Code logs the first prompt of a fork as typed. The log of the fork
    // holds the call of its parent that wrote this prompt.
    let blocks;
    if (origin.kind === 'plugin' || AUTOMATIC_PROMPT.test(text)) blocks = automaticBlocks(text);
    else if (text && this.forks.includes('\n' + text + '\n')) {
      blocks = agentBlocks(text, this.rows.filter(r => !r.blocks).map(r => r.text));
    }
    this.forks = '';
    this.rows.push({ at: row.timestamp, text, images, blocks, uuid: row.uuid });
    this.prompts.add(row.uuid);
  }

  // A transcript appears with the first prompt.
  async read() {
    try {
      return await super.read();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (this.ino === null) return null;
      this.ino = null;
      return { reset: true, rows: [], notice: 'No prompts yet.' };
    }
  }

  restart() {
    super.restart();
    this.parents = new Map();
    this.prompts = new Set();
    this.forks = '';
  }
}

// Ctrl+Shift+Alt+F12. Claude Code lets a mod move the transcript only in answer
// to a key. The mod lean-view of business-operations takes this one and scrolls
// to the message that the file `jump` names.
const JUMP_KEY = '\x1b[24;8~';

// In fullscreen Codex the composer changes style immediately after the arrow.
// History styles the arrow and space together. Line zero can be a pinned
// copy of an earlier prompt or the last line of the preceding page.
function codexScreen(output) {
  const [state, ...lines] = (output || '').split('\n');
  const live = /^(%\d+) (\d+) codex 1 0 (.*)$/.exec(state);
  const composer = lines.findIndex(line => /^(?:\x1b\[[\d;]*m)*›\x1b\[/.test(line));
  if (!live || composer < 4) return null;
  const body = lines.slice(0, composer).map(stripVTControlCharacters);
  const prompts = [];
  for (let y = 1; y < body.length; y++) {
    if (body[y].startsWith('› ')) prompts.push({ y, text: body[y].slice(2).trim() });
  }
  const bottom = !body.some(line => /↓ (Back to bottom|Bottom)( · esc)?\s*$/.test(line) || line.trim() === '↓');
  return { pane: live[1], pid: Number(live[2]), title: live[3], prompts, bottom, body: body.join('\n') };
}

// Codex owns its scrollback. Page from the start so two identical prompts
// have distinct positions. The last page can overlap by more than one line,
// so count it from the end. Check the visible text against the selected row.
async function revealCodexPrompt(key, rows, index, current) {
  const tmux = agentExecutable('tmux');
  if (!tmux || !/^(pr-[1-9]\d*|new-[a-f0-9]+)$/.test(key)) return false;
  const run = (...args) => readOut(tmux, ['-L', CODEX_SOCKET, ...args]);
  const target = '=' + key + ':';
  const capture = async () => codexScreen(await run('display-message', '-p', '-t', target,
    '#{pane_id} #{pane_pid} #{pane_current_command} #{alternate_on} #{pane_in_mode} #{pane_title}',
    ';', 'capture-pane', '-ep', '-t', target));
  const until = Date.now() + 8000;
  async function move(screen, ...keys) {
    if (await run('send-keys', '-t', screen.pane, ...keys) === null) return null;
    // tmux acknowledges the key before Codex has redrawn the screen.
    for (let attempt = 0; attempt < 4; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 45));
      if (!current() || Date.now() >= until) return null;
      const next = await capture();
      if (!next || !current(next)) return null;
      if (next.body !== screen.body) return next;
    }
    return keys[0] === 'C-Home' ? screen : null;
  }
  const text = rows[index].text.trim();
  const matches = mark => mark?.text && text.startsWith(mark.text);
  let screen = await capture();
  if (!screen || !current(screen)) return false;
  if (!screen.bottom && index === rows.length - 1) screen = await move(screen, 'C-End');
  if (screen?.bottom && matches(screen.prompts.at(index - rows.length))) return true;
  let start = 0;
  if (screen) screen = await move(screen, 'C-Home');
  while (screen) {
    if (screen.bottom) start = rows.length - screen.prompts.length;
    const mark = screen.prompts[index - start];
    if (matches(mark)) {
      // Move the prompt near the top with wheel events. At the end Codex
      // already shows the entire available reply.
      if (mark.y <= 2 || screen.bottom) return true;
      const result = await move(screen, '-N', String(mark.y - 2), '-l', '\x1b[<65;3;3M');
      return !!result?.prompts.some(matches);
    }
    start += screen.prompts.length;
    if (screen.bottom || index < start) return false;
    screen = await move(screen, 'PageDown');
  }
  return false;
}

// The id predates the Claude prompts. VS Code keeps the place of the view by its id.
const PROMPTS_VIEW = 'scmDiffStats.codex.prompts';

function claudeWaitFile(name) {
  return path.join(process.env.HOME || '', '.claude', 'kylie-waits', name + '.json');
}

function minutesLeft(until) {
  const minutes = Math.ceil((until - Date.now()) / 60000);
  if (Number.isSafeInteger(minutes) && minutes > 0) return minutes + ' min';
}

// A one-time wakeup has a local minute, hour, day and month. Anchor the
// year to the record so an expired wakeup cannot jump to next year.
function scheduledWait(session, cache) {
  const file = claudeWaitFile(session.id + '.wakeups');
  const tasks = readJsonChanged(file, cache);
  if (!Array.isArray(tasks) || cache[file].mtime < session.started) return;
  const recorded = new Date(cache[file].mtime);
  let next = Infinity;
  for (const task of tasks) {
    if (task?.recurring !== false || typeof task.schedule !== 'string') continue;
    const fixed = /^(\d{1,2}) (\d{1,2}) (\d{1,2}) (\d{1,2}) \*$/.exec(task.schedule);
    if (!fixed) continue;
    const [, minute, hour, day, month] = fixed.map(Number);
    const year = recorded.getFullYear() + (month - 1 < recorded.getMonth() ? 1 : 0);
    const at = new Date(year, month - 1, day, hour, minute);
    if (at.getMonth() !== month - 1 || at.getDate() !== day || at.getHours() !== hour || at.getMinutes() !== minute) continue;
    if (at > Date.now()) next = Math.min(next, at.getTime());
  }
  return minutesLeft(next);
}

// kylie-waits records the moment that the background shells of a session sleep until.
function timerWait(id) {
  try { return minutesLeft(JSON.parse(fs.readFileSync(claudeWaitFile(id + '.timer'))).until * 1000); } catch { /* no shell sleeps */ }
}

// The helper keys a held wait by the Claude process, which can be below
// the terminal's shell. Its waiter must still be the session of that process.
function claudeWaitLabel(label, session, cache) {
  if (!/^\s*⏰/u.test(label)) return;
  const held = session?.pid && readJsonChanged(claudeWaitFile(session.pid), cache);
  const stale = Number.isFinite(held?.since) && held.since * 1000 < session.started;
  if (held && held.waiter === session.id && !stale) {
    if (held.kind === 'pr' && typeof held.serial === 'string' && /^[1-9]\d*$/.test(held.serial)) return 'PR ' + held.serial;
    if (held.kind === 'time' && Number.isFinite(held.until)) return minutesLeft(held.until * 1000);
  }
  const blocked = /\[blocked: awaiting pr ([1-9]\d*)\]/i.exec(label);
  if (blocked) return 'PR ' + blocked[1];
  if (session) return scheduledWait(session, cache) || timerWait(session.id);
}

class Prompts {
  constructor(provider) {
    this.provider = provider;
    this.logs = new Map();
    this.index = {};
    this.selection = 0;
  }

  // The server may hold logs for several terminals. Its pid is not a pane id.
  loaded(procs, logs, waits = [], titles = path.join(CI_DIR, 'session-titles')) {
    const servers = new Set(procs.filter(p => p.server).map(p => p.pid));
    this.logs = new Map();
    for (const [file, pid] of logs) this.logs.set(file, servers.has(pid) ? null : pid);
    const list = this.provider.terminalList;
    list.waitThreads = codexWaitThreads(waits, this.logs, this.index, titles, list.waitThreads);
    this.updateWaitMarks();
  }

  // The visible terminal tick also covers a truncated title and a closed Prompts view.
  refreshWaits() {
    const list = this.provider.terminalList;
    for (const terminal of userTerminals()) {
      const key = terminal.creationOptions?.env?.MINION_HQ_CODEX;
      const pane = key && list.panes.get('-L ' + CODEX_SOCKET + '\n=' + key);
      if (!pane || !/^[⠀-⣿]/u.test(pane.title)) continue;
      const thread = list.waitThread(pane);
      if (thread && !thread.target) readWaitPrompt(thread);
    }
    this.updateWaitMarks();
  }

  updateWaitMarks() {
    const { terminalList: list, data } = this.provider;
    for (const thread of list.waitThreads.values()) {
      if (!thread) continue;
      if (thread.pending?.until <= Date.now()) thread.pending = null;
      const target = thread.target || thread.pending?.target;
      const row = data.get(target);
      thread.mark = null;
      if (thread.target || row) thread.mark = row?.pr?.status === 'ready-to-land' ? CODEX_IDLE : '⏰';
      thread.wait = thread.mark === '⏰' ? 'PR ' + path.basename(target).slice(3) : undefined;
    }
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.onDidReceiveMessage(message => {
      if (view !== this.view) return;
      if (message === 'ready') {
        this.forget();
        this.refresh();
      } else if (message?.jump) this.jump(message.jump);
      else openPromptImage(message?.image);
    });
    view.onDidChangeVisibility(() => {
      if (!view.visible) this.forget();
      this.provider.updateTerminalWatch();
    });
    view.onDidDispose(() => {
      if (this.view !== view) return;
      this.view = null;
      this.forget();
      this.provider.updateTerminalWatch();
    });
    view.webview.html = promptsHtml();
    this.provider.updateTerminalWatch();
  }

  // A click names only a row in this log. Never use text from the webview as
  // terminal input, or let a delayed click reach a different session.
  jump(uuid) {
    const log = this.log;
    const index = log?.rows.findIndex(r => r.uuid === uuid) ?? -1;
    if (index < 0) return;
    if (this.key) return this.jumpCodex(log, index);
    fs.writeFileSync(path.join(path.dirname(restoreFile()), 'jump'), uuid);
    showTerminal(this.terminal, 'prompts.jump');
    this.terminal.sendText(JUMP_KEY, false);
  }

  async jumpCodex(log, index) {
    const { terminal, key } = this;
    const pid = this.provider.terminalList.panes.get('-L ' + CODEX_SOCKET + '\n=' + key)?.pid;
    const request = this.jumping = Symbol();
    const rows = log.rows.slice();
    const current = screen => this.jumping === request && this.log === log
      && log.rows.length === rows.length && log.rows[index] === rows[index]
      && this.view?.visible && vscode.window.activeTerminal === terminal && !terminal.exitStatus
      && (!screen || (screen.pid === pid && promptFile(screen, this.logs, promptNames(this.index)) === log.file));
    if (!current()) return;
    showTerminal(terminal, 'prompts.jump');
    if (!await revealCodexPrompt(key, rows, index, current) && current()) {
      vscode.window.showInformationMessage('Minion HQ: Cannot find this prompt in the active Codex transcript.');
    }
  }

  // The agent of a terminal: its Codex key, or its Claude session at the last scan.
  async select(terminal) {
    const selection = ++this.selection;
    this.terminal = terminal;
    this.key = terminal?.creationOptions?.env?.MINION_HQ_CODEX;
    this.claude = this.key ? null : terminalSessions.get(terminal);
    this.forget();
    this.clear();
    const shown = !!(this.key || this.claude);
    await vscode.commands.executeCommand('setContext', 'scmDiffStats.promptsActive', shown);
    if (!shown || selection !== this.selection) return;
    if (!this.view?.visible) {
      await vscode.commands.executeCommand(PROMPTS_VIEW + '.focus', { preserveFocus: true });
    }
    this.refresh();
  }

  // A scan can find the Claude session of the selected terminal after its
  // selection, its end, or a new session after /clear.
  rescan() {
    const terminal = this.terminal;
    if (!terminal || this.key) return;
    const session = terminalSessions.get(terminal);
    if (session?.id !== this.claude?.id) this.select(terminal);
    else this.claude = session;
  }

  forget() {
    this.log = null;
    this.tasks = undefined;
  }

  clear() {
    if (this.view?.visible) this.view.webview.postMessage({ reset: true, rows: [], tasks: false,
      notice: this.key ? 'Waiting for a unique Codex thread…' : 'Waiting for the Claude session…' });
  }

  async refresh() {
    if (!this.view?.visible || !(this.key || this.claude)) return;
    const file = this.key
      ? promptFile(this.provider.terminalList.panes.get('-L ' + CODEX_SOCKET + '\n=' + this.key), this.logs, promptNames(this.index))
      : claudeTranscript(this.claude);
    if (file !== (this.log?.file || null)) {
      if (this.log) this.clear();
      this.forget();
      this.log = file ? new (this.key ? PromptLog : ClaudePromptLog)(file) : null;
      if (file) terminalTrace?.thread(this.terminal, file);
    }
    const log = this.log;
    if (!log || log.reading) return;
    log.reading = true;
    try {
      const update = await log.read();
      if (log !== this.log || !this.view?.visible) return;
      if (update) this.view.webview.postMessage(update);
      if (this.claude) await this.postTasks(log, this.claude);
    } catch {
      if (log === this.log) {
        this.forget();
        this.clear();
      }
    } finally { log.reading = false; }
  }

  // Tasks of an earlier process of a resumed session ended with that process.
  async postTasks(log, session) {
    let tasks = { at: null, list: [] };
    try {
      const { at, tasks: list } = JSON.parse(await fs.promises.readFile(claudeWaitFile(session.id + '.tasks'), 'utf8'));
      if (Number.isFinite(at) && Array.isArray(list) && !(at < session.started)) {
        tasks = { at, list: list.map(t => ({ type: String(t?.type), status: String(t?.status), description: String(t?.description ?? ''),
          detail: t?.command ?? t?.agent_type ?? t?.name ?? [t?.server, t?.tool].filter(Boolean).join(' ') })) };
      }
    } catch { /* no turn of this session ended with a background task */ }
    const text = JSON.stringify(tasks);
    if (text === this.tasks || log !== this.log || !this.view?.visible) return;
    this.tasks = text;
    this.view.webview.postMessage({ tasks });
  }
}

const CODEX_SOCKET = 'minion-codex';
const CODEX_IDLE = '◆';
const openingCodex = new Set();

// The remote extension host can start before the shell initializes nvm.
function codexExecutable() {
  const installed = agentExecutable('codex');
  if (installed) return installed;
  const nvm = process.env.NVM_DIR || path.join(process.env.HOME || '', '.nvm');
  try {
    const major = fs.readFileSync(path.join(nvm, 'alias', 'default'), 'utf8').trim().replace(/^v/, '');
    if (!/^[0-9]+$/.test(major)) return null;
    const versions = path.join(nvm, 'versions', 'node');
    for (const name of fs.readdirSync(versions).filter(v => /^v[0-9]+[.][0-9]+[.][0-9]+$/.test(v)
      && v.startsWith('v' + major + '.')).sort((a, b) => b.localeCompare(a, 'en', {numeric: true}))) {
      const file = path.join(versions, name, 'bin', 'codex');
      try { fs.accessSync(file, fs.constants.X_OK); return file; } catch { /* next version */ }
    }
  } catch { /* no default nvm installation */ }
  return null;
}

function codexTerminal(key) {
  return vscode.window.terminals.find(t => !t.exitStatus && t.creationOptions?.env?.MINION_HQ_CODEX === key);
}

function codexPane(key, cwd, args, source, mode, background = false) {
  const tmux = agentExecutable('tmux');
  if (!tmux) throw new Error('tmux is missing');
  const pr = /^pr-[1-9]\d*$/.test(key);
  const env = { MINION_HQ_CODEX: key };
  if (pr) env.MINION_HQ_CODEX_PR = path.join(path.dirname(CI_DIR), key);
  const name = 'Codex ' + (pr ? key : path.basename(cwd));
  const shellArgs = ['-L', CODEX_SOCKET, ...args];
  const t = createTerminal(source, mode, { name, cwd, env, shellPath: tmux, shellArgs, isTransient: true });
  showTerminal(t, source, background);
}

async function restoreCodex(disconnected) {
  const tmux = await readTmuxState(CODEX_SOCKET);
  for (const { name: key } of restorableSessions(tmux, disconnected)) {
    if (/^(pr-[1-9]\d*|new-[a-f0-9]+)$/.test(key) && !codexTerminal(key) && !openingCodex.has(key)) {
      codexPane(key, KYLIE, ['attach-session', '-t', '=' + key], 'codex.restore', 'attach', true);
    }
  }
}

async function lookupCodex(serial) {
  const raw = await readOut('python3', ['-B', path.join(KYLIE, 'scripts', 'rename-session'), '--codex-pr', String(serial)]);
  if (!raw) throw new Error('Could not check the PR owner');
  const result = JSON.parse(raw);
  if (result.error) throw new Error(result.error);
  if (result.thread !== null && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(result.thread)) {
    throw new Error('Invalid Codex thread');
  }
  return result.thread;
}

async function openCodex(repo, cwd = KYLIE, source = repo ? 'codex.pr' : 'codex.new.command', { resumeOnly = false } = {}) {
  const key = repo ? 'pr-' + repo.pr.serial : 'new-' + crypto.randomBytes(8).toString('hex');
  const existing = codexTerminal(key);
  if (existing) return showTerminal(existing, source);
  if (openingCodex.has(key)) return;
  openingCodex.add(key);
  try {
    const codex = codexExecutable();
    if (!codex) throw new Error('Cannot find the Codex CLI');
    const thread = repo && await lookupCodex(repo.pr.serial);
    if (resumeOnly) {
      if (!thread) throw new Error(`No recorded Codex thread for ${key}.`);
      // Closing a terminal leaves its pane alive. A pane created before
      // the PR does not have the pr-N name that new-session -A reuses.
      const tmux = await readTmuxState(CODEX_SOCKET);
      const matches = tmux.sessions.filter(s => /^new-[a-f0-9]{16}$/.test(s.name)
        && waitTitle(codexPaneTitle(s.title || '')) === key);
      if (matches.length > 1) throw new Error(`Multiple Codex terminals match ${key}.`);
      if (matches.length) {
        const pane = matches[0].name;
        const terminal = codexTerminal(pane);
        if (terminal) return showTerminal(terminal, source);
        return codexPane(pane, cwd, ['attach-session', '-t', '=' + pane], source, 'attach');
      }
    }
    const args = thread ? ['resume', thread] : ['-C', cwd];
    if (source === 'codex.finish') {
      args.push('Work in ' + repo.repoPath + '. Read its handoff and check the PR status and owner first. '
        + 'Finish this PR unattended with kylie-ci through review and the final gate. Stop if already ready, '
        + 'another owner is active, or Simon must decide. Record any new blocker. Never land, remove or deploy.');
    } else if (repo && !thread) args.push(briefingPrompt(repo.pr.serial, 'Codex'));
    // Keep the process in Kylie so that the trusted hooks work and landing
    // the PR cannot remove the working directory of the terminal.
    codexPane(key, cwd, ['new-session', '-A', '-s', key, '-c', cwd, '--', codex, ...args],
      source, thread ? 'resume' : 'start');
  } catch (error) {
    vscode.window.showErrorMessage('Minion HQ: ' + error.message);
  } finally {
    openingCodex.delete(key);
  }
}

// A user arms a one-shot follow-up for the open PR. Only the normal
// deployment check can release it. Never infer success from worktree deletion.
const deploymentWaits = new Map();

async function toggleCodexWait() {
  const key = vscode.window.activeTerminal?.creationOptions?.env?.MINION_HQ_CODEX;
  if (!/^pr-[1-9]\d*$/.test(key)) return vscode.window.showInformationMessage('Focus a Minion HQ Codex PR terminal first.');
  if (deploymentWaits.delete(key)) return vscode.window.showInformationMessage('Cancelled Codex continuation for ' + key);
  try {
    const thread = await lookupCodex(Number(key.slice(3)));
    if (!thread) throw new Error('This PR has no recorded Codex thread yet');
    deploymentWaits.set(key, thread);
    vscode.window.showInformationMessage('Codex will continue ' + key + ' after deployment in this window. Run again to cancel.');
  } catch (error) {
    vscode.window.showErrorMessage('Minion HQ: ' + error.message);
  }
}

function deliverCodexWaits(rows) {
  for (const row of rows) {
    if (row.pr?.status !== 'deployed') continue;
    const key = 'pr-' + row.pr.serial;
    const thread = deploymentWaits.get(key);
    if (!thread) continue;
    deploymentWaits.delete(key);
    const message = key + ' landed and its deployment succeeded. Continue only its previously requested post-deployment work.';
    const codex = codexExecutable();
    if (!codex) {
      vscode.window.showErrorMessage('Codex unavailable. Continue ' + key + ' manually.');
      continue;
    }
    cp.execFile(codex, ['queue', '--thread', thread, '--resume', '--message', message], { cwd: KYLIE, timeout: 30000 },
      (err, out, stderr) => {
        if (err || /warn|failed|error/i.test(stderr || '')) {
          vscode.window.showWarningMessage('Check the Codex queue for ' + key + '. Automatic continuation is unconfirmed.');
        } else log('Codex continuation queued for ' + key);
      });
  }
}

// ── Claude per PR ───────────────────────────────────────────────────────────
// Every PR row carries a Claude prompt: `claude` in a VS Code terminal.
// scripts/rename-session records each agent session's PR title in
// .ci/session-titles/<id>; Codex threads share that directory, so only ids with
// a Claude transcript count, in any Claude project directory. A session resumes
// in the folder it started in. Looked up on click, never during a refresh.
function claudeSessionForPr(repoPath, serial) {
  const titles = path.join(ciStateDir(repoPath), 'session-titles');
  const projects = path.join(process.env.HOME || '', '.claude', 'projects');
  const own = new RegExp('^pr-' + serial + '(?![0-9])', 'i');
  let ids, dirs;
  try { ids = fs.readdirSync(titles); dirs = fs.readdirSync(projects); } catch { return null; }
  let newest = null;
  for (const id of ids) {
    if (!own.test(readCiState(titles, id) || '')) continue;
    for (const dir of dirs) {
      const file = path.join(projects, dir, id + '.jsonl');
      let mtime;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      if (!newest || mtime > newest.mtime) newest = { id, file, mtime };
    }
  }
  const cwd = newest && transcriptCwd(newest.file, repoPath);
  return cwd ? { id: newest.id, cwd, mtime: newest.mtime } : null;
}

// The folder a Claude transcript started in: the PR worktree when the
// transcript lies in the worktree's project directory, else the first cwd in
// its first 256 KB whose project directory holds the transcript. A /fork-pr
// fork's transcript starts with its parent's history, in the parent's folder.
function transcriptCwd(file, worktree) {
  const dir = path.basename(path.dirname(file));
  const projectDir = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (projectDir(worktree) === dir) return worktree;
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(262144);
      head = buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  for (const match of head.matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)) {
    let cwd;
    try { cwd = JSON.parse(match[1]); } catch { continue; }
    if (projectDir(cwd) === dir) return cwd;
  }
  return null;
}

// The tmux socket and pane of a process that runs in a tmux pane, from its
// environment, or null.
function tmuxPaneOf(pid) {
  let env;
  try { env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'); } catch { return null; }
  const value = (name) => (env.find((e) => e.startsWith(name + '=')) || '').slice(name.length + 1);
  const socket = value('TMUX').split(',')[0], pane = value('TMUX_PANE');
  return socket && pane ? { socket, pane } : null;
}

// The record of a Claude session's live process, from Claude's session records.
// A pid that now names another process no longer matches the record's procStart.
function claudeSessionRecord(sessionId) {
  const dir = path.join(process.env.HOME || '', '.claude', 'sessions');
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, name)));
      if (meta.sessionId === sessionId && procStat(meta.pid).start === String(meta.procStart)) return meta;
    } catch { /* not a session record, or its process has exited */ }
  }
  return null;
}

// pid and its ancestors, added to tree.
function ancestors(pid, tree = new Set()) {
  for (let p = pid; p > 1 && !tree.has(p);) {
    tree.add(p);
    try { p = procStat(p).ppid; } catch { break; }
  }
  return tree;
}

// The window's terminal whose process tree holds pid, or a client of the
// claude tmux session whose pane process is pid.
async function terminalRunning(pid, tmux = NO_TMUX) {
  const tree = ancestors(pid);
  const pane = tmux.sessions.find((s) => s.pid === pid);
  for (const client of tmux.clients) if (pane && client.name === pane.name) ancestors(client.pid, tree);
  for (const terminal of vscode.window.terminals) {
    if (tree.has(await terminal.processId)) return terminal;
  }
  return null;
}

function agentExecutable(command) {
  const dirs = [...(process.env.PATH || '').split(path.delimiter), path.join(process.env.HOME || '', '.local', 'bin')];
  for (const file of dirs.filter(Boolean).map((dir) => path.join(dir, command))) {
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch { /* not in this directory */ }
  }
  return null;
}

// Focus the PR's Claude terminal, or attach its tmux session that no terminal
// of this window shows, also on another tmux server; else resume its newest session without a
// prompt, so it shows its last reply and runs no turn, or start one in its
// worktree with a briefing prompt, which also attaches it to the PR. A session already
// running elsewhere is never resumed a second time; a background one opens in
// `claude attach`.
async function openClaude(repo, source = 'claude.pr') {
  const name = 'Claude ' + repo.name;
  const own = vscode.window.terminals.find((t) => {
    if (t.exitStatus) return false;
    const owner = t.creationOptions?.env?.MINION_HQ_CLAUDE_PR;
    return owner ? owner === repo.repoPath : t.name === name || t.creationOptions?.name === name;
  });
  if (own) return showTerminal(own, source);
  const session = claudeSessionForPr(repo.repoPath, repo.pr.serial);
  const record = session && claudeSessionRecord(session.id);
  const tmux = await readTmuxState('claude');
  // A background session, such as a /fork-pr fork, runs without a terminal:
  // the `claude attach` in tmux that shows it stands for it.
  const job = record?.kind === 'bg' && attachJob(record);
  const pid = job ? tmux.sessions.find((s) => paneSession(s)?.id === session.id)?.pid : record?.pid;
  if (pid) {
    const running = await terminalRunning(pid, tmux);
    if (running) return showTerminal(running, source);
    const pane = tmux.sessions.find((s) => s.pid === pid);
    if (pane) return showTerminal(attachClaudeTmux(pane.name, source), source);
    // Another tmux server, such as the one of a Remote Control service.
    const other = tmuxPaneOf(pid);
    if (other && agentExecutable('tmux')) {
      return showTerminal(createTerminal(source, 'attach', { cwd: repo.repoPath, env: { MINION_HQ_CLAUDE_PR: repo.repoPath },
        shellPath: agentExecutable('tmux'), shellArgs: ['-S', other.socket, 'attach-session', '-t', other.pane] }), source);
    }
    vscode.window.showInformationMessage(`The Claude session for ${repo.name} is already running outside this window's terminals (pid ${pid}).`);
    return;
  }
  if (!agentExecutable('claude')) throw new Error('the claude CLI is not on PATH or in ~/.local/bin');
  // A fixed VS Code terminal name hides Claude's live title, whose ◐/◑ prefix
  // marks a working session and ✳ one that is idle or waiting for input.
  const readyShortcut = repo.pr.status === 'ready-to-land' && source.startsWith('claude.next.');
  const args = job ? ['attach', job] : session ? ['--resume', session.id] : [];
  if (!session && !readyShortcut) args.push(briefingPrompt(repo.pr.serial));
  const terminal = claudeTerminal(session ? session.cwd : repo.repoPath, args,
    { MINION_HQ_CLAUDE_PR: repo.repoPath }, source);
  showTerminal(terminal, source);
}

// The first prompt of a new PR session, so that the click always shows what
// the PR waits for, such as a PR that `ci postland` created.
// A blocker that an agent owns is fixed at once instead of reported.
function briefingPrompt(serial, agent = 'Claude') {
  const scope = agent === 'Codex' ? 'Work in /home/azrael/kylie-worktrees/pr-' + serial + '. ' : '';
  return scope + `PR ${serial} has no ${agent} session yet. Read docs/PR_${serial}/handoff.md if it exists, `
    + `else docs/PR_${serial}/spec_short.md and docs/PR_${serial}/prompts.md, and check its scripts/ci status. `
    + 'If the PR is blocked, the status names Agent as the owner of the blocker, and no ci postland or ci audit job '
    + 'still works in the PR, bring the PR to ready to land with the kylie-ci PR sequence. Ask me only for a step that needs me. '
    + 'Otherwise tell me only the next decision or action that it needs from me, '
    + 'and do not change anything yet.';
}

// ── Claude session restore ──────────────────────────────────────────────────
// Over SSH, the shell runs each interactive claude in its own tmux session on
// the socket `claude` (agent-config shell/claude.sh), so the session outlives
// the window. Elsewhere, quitting VS Code ends every terminal. The agent scan
// records the host's Claude sessions in a file, so a window that opens another
// folder keeps the record. At activation, one window of the host attaches each
// tmux session that no client shows and resumes each recorded session that no
// longer runs. A session leaves the record only after RESTORE_GRACE_MS without
// its process: a closing window ends this extension host first, so its
// sessions stay recorded.
const RESTORE_KEY = 'claudeTerminalSessions'; // the workspace record of Minion HQ 0.13.59 and earlier
const RESTORE_GRACE_MS = 30000;
const RESTORE_CLAIM_MS = 10000;
const RESTORE_WATCH_S = 15;
const RESTORE_SETTLE_MS = 2000;
const RESTORE_SETTLE_MAX_MS = 10000;
const NO_TMUX = { sessions: [], clients: [] };
const tmuxTerminals = new WeakMap(); // terminal → the claude tmux session it shows

const restoreFile = () => path.join(process.env.HOME || '', '.local', 'state', 'minion-hq', 'claude-sessions.json');

function readRestoreRecord() {
  try {
    const record = JSON.parse(fs.readFileSync(restoreFile(), 'utf8'));
    return Array.isArray(record) ? record : null;
  } catch { return null; }
}

function writeRestoreRecord(record) {
  const file = restoreFile(), tmp = `${file}.${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(record) + '\n');
  fs.renameSync(tmp, file);
}

// The first window that activates restores. Another one that activates within
// RESTORE_CLAIM_MS, while the first one's extension host runs, does not.
function claimRestore(now = Date.now()) {
  const lock = restoreFile() + '.lock';
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    try {
      const owner = +fs.readFileSync(lock, 'utf8');
      if (now - fs.statSync(lock).mtimeMs < RESTORE_CLAIM_MS && fs.existsSync(`/proc/${owner}`)) return false;
    } catch { /* no claim yet */ }
    fs.writeFileSync(lock, String(process.pid));
    return true;
  } catch { return false; }
}

// An update can leave terminals on the old VS Code server for three hours.
// A reconnect supersedes an earlier disconnect. Never take over a client.
function disconnectedServer(cmd, current = process.execPath) {
  const root = path.join(process.env.HOME || '', '.vscode-server');
  const servers = path.join(root, 'cli', 'servers');
  const at = cmd.indexOf('--logsPath');
  const logs = at >= 0 && cmd[at + 1];
  if (!logs || cmd[0] === current
    || ![cmd[0], current].every(file => /^Stable-[a-f0-9]{40}\/server\/node$/.test(path.relative(servers, file)))) return false;
  return serverLeft(logs);
}

// True when the VS Code server that writes `logs` has no connected window:
// at least one window waits for a reconnect, and each other one has gone.
function serverLeft(logs) {
  const root = path.join(process.env.HOME || '', '.vscode-server');
  if (!logs || path.dirname(logs) !== path.join(root, 'data', 'logs') || !/^\d{8}T\d{6}$/.test(path.basename(logs))) return false;
  try {
    const file = path.join(logs, 'remoteagent.log');
    if (fs.statSync(file).size > 1024 * 1024) return false;
    const connections = new Map();
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('[ManagementConnection]')) continue;
      const match = /\[([a-f0-9]{8})\]\[ManagementConnection\] (.*)/.exec(line);
      if (!match) return false;
      if (match[2] === 'Unknown reconnection token (never seen).') continue;
      connections.set(match[1], match[2]);
    }
    const last = [...connections.values()];
    return last.some(msg => msg.startsWith('The client has disconnected, will wait for reconnection'))
      && last.every(msg => msg.startsWith('The client has disconnected')
        || /^The reconnection (short )?grace time of .+ has expired,/.test(msg));
  } catch { return false; }
}

// The terminal hosts, by pid, whose VS Code server is of another build and has no window.
function disconnectedHosts(hosts, current) {
  return new Set([...hosts].filter(([, cmd]) => disconnectedServer(cmd, current)).map(([pid]) => pid));
}

function restorableSessions({ sessions, clients }, disconnected) {
  return sessions.filter(s => {
    if (s.attached === 0) return true;
    if (!disconnected?.size) return false;
    const viewers = clients.filter(c => c.name === s.name);
    return viewers.length === s.attached && viewers.every(c =>
      [...ancestors(c.pid)].some(pid => disconnected.has(pid)));
  });
}

// The tmux sessions of a socket with their pane process, their title and
// whether they started with `claude attach`, and the clients that show them.
// Without tmux or its server, both lists are empty.
function readTmuxState(socket) {
  const tmux = agentExecutable('tmux');
  if (!tmux) return Promise.resolve(NO_TMUX);
  const args = ['-L', socket, 'list-panes', '-a', '-F',
    'S\t#{session_name}\t#{session_created}\t#{session_attached}\t#{pane_pid}'
      + '\t#{m:*claude attach *,#{pane_start_command}}\t#{pane_title}',
    ';', 'list-clients', '-F', 'C\t#{session_name}\t#{client_pid}\t#{client_tty}'];
  return new Promise((resolve) => cp.execFile(tmux, args, { env: process.env, timeout: 3000 }, (err, stdout) => {
    const state = { sessions: [], clients: [] };
    for (const line of err ? [] : stdout.split('\n')) {
      const [kind, name, ...f] = line.split('\t');
      if (kind === 'S' && !state.sessions.some((s) => s.name === name)) {
        state.sessions.push({ name, created: +f[0], attached: +f[1], pid: +f[2],
          attach: f[3] === '1', title: f.slice(4).join('\t') });
      } else if (kind === 'C') state.clients.push({ name, pid: +f[0], tty: f[1] });
    }
    resolve(state);
  }));
}

// The folder in which a terminal that shows the claude tmux session name
// waits (business-operations agent-config shell/claude.sh). VS Code restores a
// terminal in the folder of its process, so the restored terminal attaches
// the same session at its old tab place.
const tmuxMarks = () => path.join(process.env.HOME || '', '.local', 'state', 'claude-tmux');

// A terminal that shows the claude tmux session name.
function attachClaudeTmux(name, source = 'claude.restore') {
  const cwd = path.join(tmuxMarks(), name);
  try { fs.mkdirSync(cwd, { recursive: true }); } catch { /* the terminal then opens in the workspace */ }
  const terminal = createTerminal(source, 'attach', { cwd, shellPath: agentExecutable('tmux'),
    shellArgs: ['-L', 'claude', 'attach-session', '-t', '=' + name] });
  tmuxTerminals.set(terminal, name);
  return terminal;
}

// The plain shells that lead the terminal list of the restoring window. The
// prd shell starts ssh itself, so a terminal that VS Code restores connects
// again; after ssh it is a local shell. dobby shows the runs of the WhatsApp
// bot live (business-operations agent-config ~/.local/bin/dobby); after Ctrl+C
// it is a local shell.
const SHELL_TERMINALS = [{ name: 'bash local' },
  { name: 'bash prd', shellPath: '/bin/bash', shellArgs: ['-ic', 'ssh prd; exec bash'] },
  { name: 'dobby', shellPath: '/bin/bash', shellArgs: ['-ic', 'dobby; exec bash'] }];

const SHELL_RECONNECT_MS = 60000;
const SHELL_RECONNECT_CHECK_MS = 1000;

// Each shell that no terminal of this window has by name opens; the local one
// opens in the default profile and shows the panel without focus. VS Code can
// reconnect the shells of an earlier window after the terminals settled; such
// a shell closes the new one of its name, so each shell stays once. VS Code
// names a reconnected terminal only after it opened, and no event reports the
// name, so the names are compared each second.
function openShellTerminals(watch = SHELL_RECONNECT_MS, every = SHELL_RECONNECT_CHECK_MS) {
  const opened = new Map();
  for (const shell of SHELL_TERMINALS) {
    if (vscode.window.terminals.some((t) => t.name === shell.name)) continue;
    const terminal = createTerminal('shell.' + shell.name.split(' ').pop(), 'start', shell);
    if (!shell.shellPath) showTerminal(terminal, 'shell.local', true);
    opened.set(shell.name, terminal);
    log(`shell restore: opened ${shell.name}`);
  }
  if (!opened.size) return;
  const stop = () => { clearInterval(check); clearTimeout(end); };
  const check = setInterval(() => {
    for (const [name, own] of opened) {
      if (!vscode.window.terminals.some((t) => t !== own && t.name === name)) continue;
      opened.delete(name);
      terminalTrace?.write('dispose', own, { source: 'shell.duplicate' });
      own.dispose();
      log(`shell restore: closed the new ${name}, VS Code reconnected the earlier one`);
    }
    if (!opened.size) stop();
  }, every);
  const end = setTimeout(stop, watch);
}

// A terminal that starts claude in an interactive shell, whose claude function
// decides where the session runs.
function claudeTerminal(cwd, args, env, source = 'claude.restore') {
  const line = ['claude', ...args].map((a) => /^[\w.-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`).join(' ');
  return createTerminal(source, { '--resume': 'resume', attach: 'attach' }[args[0]] || 'start',
    { cwd, ...(env && { env }), shellPath: '/bin/bash', shellArgs: ['-ic', line] });
}

// New Claude Session (Ctrl+Shift+N): a new claude in the window's first folder,
// with no PR, so its first prompt decides the PR. The side project's control
// starts one in its checkout. args are flags of the claude CLI.
function newClaudeSession(source, cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir(), args = []) {
  if (!agentExecutable('claude')) {
    vscode.window.showErrorMessage('Minion HQ: the claude CLI is not on PATH or in ~/.local/bin');
    return;
  }
  showTerminal(claudeTerminal(cwd, args, undefined, source), source);
}

// The process start time of pid in clock ticks after boot, or null.
function startTicks(pid) {
  try { return +procStat(pid).start; } catch { return null; }
}

const reattachedClients = new Set(); // pids of tmux clients this window replaced
const CLOCK_TICKS = 100; // USER_HZ of Linux: the unit of process start times
const REATTACH_AGE_S = 30;

// The claude tmux session that each terminal of this window shows: the
// terminal's process is a client of the socket, or a client runs below it.
// A client that started REATTACH_AGE_S or more before this extension host
// belongs to a terminal that came back from an earlier window, as after a lost
// connection: VS Code no longer shows what that client draws, although keys
// still reach Claude. The session gets a new terminal, and the old client
// detaches, so its terminal ends by itself and the session keeps running. A
// terminal that VS Code restores at the window start runs a new client, which
// stays.
async function mapTmuxTerminals(tmux) {
  const clients = tmux.clients.map((c) => ({ ...c, tree: ancestors(c.pid) }));
  const host = startTicks(process.pid);
  for (const terminal of vscode.window.terminals) {
    if (terminal.exitStatus) continue;
    const pid = await terminal.processId;
    const client = pid && clients.find((c) => c.tree.has(pid));
    if (!client) {
      tmuxTerminals.delete(terminal);
      continue;
    }
    tmuxTerminals.set(terminal, client.name);
    const start = startTicks(client.pid);
    if (host === null || start === null || host - start < REATTACH_AGE_S * CLOCK_TICKS
      || reattachedClients.has(client.pid)) continue;
    reattachedClients.add(client.pid);
    attachClaudeTmux(client.name, 'claude.reconnect');
    cp.execFile(agentExecutable('tmux'), ['-L', 'claude', 'detach-client', '-t', client.tty], { env: process.env }, () => {});
    log(`claude tmux: attached ${client.name} again, its terminal came back from an earlier window`);
  }
}

function endClaudeTmux(name, reason) {
  const tmux = agentExecutable('tmux');
  if (!tmux) return;
  cp.execFile(tmux, ['-L', 'claude', 'kill-session', '-t', '=' + name], { env: process.env }, () => {});
  log(`claude tmux: ended ${name}, ${reason}`);
}

// Closing a terminal yourself ends the claude tmux session it shows. A window
// that closes or opens another folder leaves the session running.
function closeClaudeTmux(terminal) {
  const name = tmuxTerminals.get(terminal);
  if (!name || !vscode.TerminalExitReason || terminal.exitStatus?.reason !== vscode.TerminalExitReason.User) return;
  endClaudeTmux(name, 'its terminal was closed');
}

// The interactive Claude CLI session whose process is pid, from Claude's session record.
function claudeRecord(pid) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(process.env.HOME || '', '.claude', 'sessions', pid + '.json')));
    if (meta.pid !== pid || meta.entrypoint !== 'cli' || typeof meta.sessionId !== 'string'
      || typeof meta.cwd !== 'string' || procStat(pid).start !== String(meta.procStart)) return null;
    return { id: meta.sessionId, cwd: meta.cwd, started: meta.startedAt, pid };
  } catch { return null; }
}

// A terminal's Claude session: its own process, or claude started below its shell.
function claudeInTree(pid, depth = 3) {
  const own = claudeRecord(pid);
  if (own || !depth) return own;
  let children;
  try { children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(' ').filter(Boolean); } catch { return null; }
  for (const child of children) {
    const session = claudeInTree(+child, depth - 1);
    if (session) return session;
  }
  return null;
}

// The background session that process pid shows with `claude attach <job id>`.
function attachedSession(pid) {
  const dir = path.join(process.env.HOME || '', '.claude', 'sessions');
  try {
    const [, verb, job] = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (verb !== 'attach' || !job) return null;
    for (const name of fs.readdirSync(dir)) {
      let meta;
      try { meta = JSON.parse(fs.readFileSync(path.join(dir, name))); } catch { continue; }
      const session = meta.kind === 'bg' && attachJob(meta) === job && claudeRecord(meta.pid);
      if (session) return { ...session, job };
    }
  } catch { /* the process has exited, or Claude has no session records */ }
  return null;
}

// The Claude session of a claude tmux session; a `claude attach` gives its background session.
const paneSession = (s) => claudeRecord(s.pid) || (s.attach ? attachedSession(s.pid) : null);

// The Claude sessions that this window's terminals show, in terminal order: the
// claude tmux session that a terminal attaches, or claude below its process. A
// background session that a terminal attaches also has its job id: Claude stops
// it after an hour that no `claude attach` shows it.
async function claudeTerminalSessions(tmux = NO_TMUX) {
  const sessions = [];
  for (const terminal of vscode.window.terminals) {
    if (terminal.exitStatus) continue;
    const pane = tmux.sessions.find((s) => s.name === tmuxTerminals.get(terminal));
    const pid = pane ? pane.pid : await terminal.processId;
    const session = pid && (claudeInTree(pid) || attachedSession(pid));
    if (session) terminalSessions.set(terminal, session);
    else terminalSessions.delete(terminal);
    if (session && !sessions.some((s) => s.id === session.id)) sessions.push(session);
  }
  return sessions;
}

// The host's Claude sessions in tmux in start order, then the others that this
// window's terminals show.
function claudeSessions(tmux, shown) {
  const sessions = [];
  const add = (session) => { if (session && !sessions.some((s) => s.id === session.id)) sessions.push(session); };
  [...tmux.sessions].sort((a, b) => a.created - b.created).forEach((s) => add(paneSession(s)));
  shown.forEach(add);
  return sessions;
}

// The record after a scan: the recorded sessions in their order, then new live
// ones. A recorded session leaves after the grace period without its process.
// The sessions that this window's terminals show take their places in the
// record in terminal order, so the next start opens them in that order.
function nextRestoreRecord(recorded, live, absent, now, shown = []) {
  const ids = new Set(live.map((s) => s.id));
  for (const id of ids) absent.delete(id);
  const kept = recorded.filter((s) => {
    if (ids.has(s.id)) return true;
    const since = absent.get(s.id) ?? now;
    absent.set(s.id, since);
    if (now - since < RESTORE_GRACE_MS) return true;
    absent.delete(s.id);
    return false;
  });
  const added = live.filter((s) => !kept.some((k) => k.id === s.id));
  // A session that Simon resumed outside the background has no job any more.
  const next = [...kept.map((k) => live.find((s) => s.id === k.id) || k), ...added]
    .map(({ id, cwd, job }) => ({ id, cwd, ...(job && { job }) }));
  const order = shown.map((s) => next.find((n) => n.id === s.id)).filter(Boolean);
  const slots = next.flatMap((s, i) => order.includes(s) ? [i] : []);
  slots.forEach((slot, k) => { next[slot] = order[k]; });
  return next;
}

// The claude tmux sessions in whose folder (tmuxMarks) a terminal of this
// window waits: VS Code restored the terminal, and its shell attaches the
// session.
async function markedTmuxSessions() {
  const names = new Set();
  for (const terminal of vscode.window.terminals) {
    if (terminal.exitStatus) continue;
    const pid = await terminal.processId;
    let cwd;
    try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { continue; }
    if (path.dirname(cwd) === tmuxMarks()) names.add(path.basename(cwd));
  }
  return names;
}

// VS Code restores the terminals of the window while the window starts: this
// resolves when no terminal has opened for RESTORE_SETTLE_MS, at the latest
// RESTORE_SETTLE_MAX_MS after the call.
function terminalsSettled(quiet = RESTORE_SETTLE_MS, max = RESTORE_SETTLE_MAX_MS) {
  return new Promise((resolve) => {
    let timer = null;
    const done = () => { clearTimeout(timer); clearTimeout(limit); opened.dispose(); resolve(); };
    const wait = () => { clearTimeout(timer); timer = setTimeout(done, quiet); };
    const opened = vscode.window.onDidOpenTerminal(wait);
    const limit = setTimeout(done, max);
    wait();
  });
}

// Claude's tools that wait for the user's answer: a session that ends while
// one waits has finished its turn.
const CLAUDE_WAITING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const CLAUDE_FINISHED_TEXT = /^\s*(?:\[Request interrupted by user|<command-name>|<local-command-stdout>)/;

// Whether one transcript line is the last message of a turn that did not
// finish (true), of a finished turn (false), or no message of the conversation
// (null). Claude's own notes, such as «No response requested.» at a resume
// without a prompt, are no message.
function claudeTurnState(line) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (!entry || (entry.type !== 'user' && entry.type !== 'assistant') || entry.isSidechain || entry.isMeta) return null;
  const message = entry.message || {};
  if (message.model === '<synthetic>') return null;
  const blocks = Array.isArray(message.content) ? message.content : [];
  if (entry.type === 'assistant') {
    if (message.stop_reason === 'end_turn' || message.stop_reason === 'stop_sequence') return false;
    const tools = blocks.filter((b) => b && b.type === 'tool_use').map((b) => b.name);
    return !(tools.length && tools.every((name) => CLAUDE_WAITING_TOOLS.has(name)));
  }
  if (entry.isCompactSummary) return false;
  const texts = typeof message.content === 'string' ? [message.content]
    : blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '');
  return !texts.some((text) => CLAUDE_FINISHED_TEXT.test(text));
}

// The first value other than null that pick gives for the lines of a
// transcript from its end, or null. The file is read from its end, in parts
// that grow from tail bytes until pick gives a value.
function fromTranscriptEnd(transcript, pick, tail = 1 << 18) {
  let fd = null;
  try {
    fd = fs.openSync(transcript, 'r');
    const size = fs.fstatSync(fd).size;
    for (; ; tail *= 4) {
      const start = Math.max(0, size - tail);
      const buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8').split('\n');
      if (start > 0) lines.shift();
      for (let i = lines.length - 1; i >= 0; i--) {
        const value = pick(lines[i]);
        if (value !== null) return value;
      }
      if (start === 0) return null;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// Whether the last turn of a Claude transcript did not finish: its process
// ended while Claude answered, ran a tool or waited for the API.
function claudeTurnUnfinished(transcript) {
  return fromTranscriptEnd(transcript, claudeTurnState) === true;
}

// The model of one transcript line that is Claude's reply in the conversation,
// or null. Subagent replies and Claude's own notes have no model of the session.
function claudeReplyModel(line) {
  if (!line.includes('"model"')) return null;
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (!entry || entry.type !== 'assistant' || entry.isSidechain) return null;
  const model = entry.message && entry.message.model;
  return typeof model === 'string' && model !== '<synthetic>' ? model : null;
}

// The Claude session that each terminal of this window showed at the last scan,
// also the background session of a `claude attach` terminal.
const terminalSessions = new WeakMap(); // terminal → { id, cwd, started, pid }

function claudeTranscript(session) {
  return path.join(process.env.HOME || '', '.claude', 'projects',
    session.cwd.replace(/[^a-zA-Z0-9]/g, '-'), session.id + '.jsonl');
}
const replyModels = new Map(); // transcript → { size, model }

// The model of the last reply in the transcript of a Claude session, or null
// before the first reply. A /model choice shows with the next reply. The
// transcript is read again only after it grew.
function terminalModel(terminal) {
  const session = terminalSessions.get(terminal);
  return session ? sessionModel(session) : null;
}

function sessionModel(session) {
  const transcript = claudeTranscript(session);
  let size;
  try { size = fs.statSync(transcript).size; } catch { return null; }
  const known = replyModels.get(transcript);
  if (known && known.size === size) return known.model;
  const model = fromTranscriptEnd(transcript, claudeReplyModel, 1 << 16);
  replyModels.set(transcript, { size, model });
  return model;
}

// In record order, attach available sessions outside restored terminals
// (marked), including those on a disconnected build. A session that no longer
// runs resumes in its folder, with continue when its last turn did not finish;
// a background session opens in `claude attach`, which starts it when it was stopped.
// Then the other such tmux sessions are attached,
// in start order. No terminal takes focus.
function restoreClaudeSessions(recorded, tmux, marked = new Set(), disconnected) {
  const available = new Set(restorableSessions(tmux, disconnected).filter(s => !marked.has(s.name)));
  const panes = new Map();
  for (const s of tmux.sessions) {
    const session = paneSession(s);
    if (session) panes.set(session.id, s);
  }
  const attach = (s) => {
    available.delete(s);
    attachClaudeTmux(s.name);
    log(`claude restore: attached ${s.name}`);
  };
  for (const session of recorded) {
    const { job } = session, pane = panes.get(session.id);
    if (available.has(pane)) {
      attach(pane);
      continue;
    }
    const saved = job ? path.join(process.env.HOME || '', '.claude', 'jobs', job) : claudeTranscript(session);
    const kept = pane || (!job && claudeSessionRecord(session.id)) ? 'it runs already'
      : !fs.existsSync(saved) ? `its ${job ? 'job' : 'transcript'} is gone`
        : !agentExecutable('claude') && 'the claude CLI is not on PATH or in ~/.local/bin';
    if (kept) {
      log(`claude restore: ${session.id} not resumed, ${kept}`);
      continue;
    }
    const unfinished = !job && claudeTurnUnfinished(saved);
    claudeTerminal(session.cwd, job ? ['attach', job] : ['--resume', session.id, ...(unfinished ? ['continue'] : [])]);
    log(`claude restore: resumed ${session.id} in ${session.cwd}${unfinished ? ' with continue, its last turn did not finish' : ''}`);
  }
  const rest = [...available].sort((a, b) => a.created - b.created);
  rest.forEach(attach);
  if (!recorded.length && !rest.length) log('claude restore: nothing recorded');
}

// ── Background Claude sessions ──────────────────────────────────────────────
// `claude --bg` (/fork-pr) starts a session without a terminal. Each one that
// starts in a workspace folder after the window activates opens once, in a new
// terminal that runs `claude attach <job id>` in the session's folder. Like an
// interactive session, it runs in tmux and outlives the window: Claude stops a
// background session after an hour that no `claude attach` shows it. The
// terminal stays in the background: a fork can start while Simon reads or types
// in another terminal, so neither the focus nor the visible terminal changes.
// Only a /fork-pr session opens. Kylie's scripts/fork-session names it with
// FORK_NAME_SUFFIX until it creates its PR. A session that Simon moved to the
// background or started in `claude agents` already has his attention there.
const FORK_NAME_SUFFIX = ' (Branch)';

// The id that `claude attach` takes for a background session's record.
const attachJob = (meta) => meta.jobId || meta.sessionId.slice(0, 8);

function attachBackgroundSessions(attached, since) {
  const dir = path.join(process.env.HOME || '', '.claude', 'sessions');
  const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, name)));
      if (meta.kind !== 'bg' || attached.has(meta.sessionId)) continue;
      if (!(meta.startedAt >= since && typeof meta.name === 'string' && meta.name.endsWith(FORK_NAME_SUFFIX))) continue;
      if (!folders.some((f) => meta.cwd === f || meta.cwd.startsWith(f + path.sep))) continue;
      if (procStat(meta.pid).start !== String(meta.procStart)) continue;
    } catch { continue; /* not a session record, or its process has exited */ }
    if (!agentExecutable('claude')) return log('claude attach: the claude CLI is not on PATH or in ~/.local/bin');
    attached.add(meta.sessionId);
    claudeTerminal(meta.cwd, ['attach', attachJob(meta)], undefined, 'claude.background');
    log(`claude attach: opened ${attachJob(meta)} in ${meta.cwd}`);
  }
}

// Whether process pid is `claude agents`.
function showsAgentView(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[1] === 'agents'; } catch { return false; }
}

// `/exit` or ← in `claude attach` leaves the session running in the background
// and turns the process into `claude agents`, whose prompt starts a new session
// with what Simon types. Its tmux session ends then, so its terminal closes as
// the terminal of an ended interactive session does. Without it in the state,
// the scan does not attach the ended session again.
function endLeftTmuxAttaches(tmux) {
  for (const s of tmux.sessions.filter((s) => s.attach && showsAgentView(s.pid))) {
    endClaudeTmux(s.name, 'its `claude attach` left the session');
    tmux.sessions = tmux.sessions.filter((other) => other !== s);
    tmux.clients = tmux.clients.filter((c) => c.name !== s.name);
  }
}

// ── User-run CI requests ────────────────────────────────────────────────────
// `ci land` and `ci remove` run only in a terminal that no agent started. The
// kylie-pr mod's /land and /remove write `<verb>-<ms>.json` with the verb's
// words to USER_RUN_REQUESTS. The agent scan of the window with the Kylie
// checkout takes each request. `land` runs at once, as /land did through a
// PowerShell window before Windows interop was turned off: the Kylie agent
// guard refuses every agent call that names the request folder. `remove`
// deletes a PR, so it runs only after Simon approves it in a modal dialog.
// The output goes to `<base>.log` and the exit code to `<base>.rc`, which the
// mod shows.
const USER_RUN_DIR = '/tmp/kylie-pr';
const USER_RUN_MAX_AGE_MS = 60000;
// The log folder of this window's VS Code server, data/logs/<start>, set at activation.
let serverLogs = null;
const USER_RUN_WORD = {
  land: /^(?:--force|--notest|all|(?:pr-)?\d+|[a-z0-9]+(?:-[a-z0-9]+){2})$/,
  remove: /^(?:--force|(?:pr-)?\d+)$/,
};

// The request in file `name` with content `text`, or null when it is not one.
function userRunRequest(name, text, dir = USER_RUN_DIR) {
  const m = /^(land|remove)-(\d+)\.json$/.exec(name);
  if (!m) return null;
  let words;
  try { words = JSON.parse(text).words; } catch { return null; }
  if (!Array.isArray(words) || !words.length) return null;
  if (!words.every((w) => typeof w === 'string' && USER_RUN_WORD[m[1]].test(w))) return null;
  return { verb: m[1], words, base: path.join(dir, `${m[1]}-${m[2]}`) };
}

// The terminal's bash line; the words are validated, so none needs quoting.
function userRunLine({ verb, words, base }, kylie = KYLIE) {
  return `${kylie}/scripts/ci ${verb} ${words.join(' ')} 2>&1 | tee ${base}.log` +
    ` && echo 0 > ${base}.rc || echo $? > ${base}.rc`;
}

// A request is taken by deleting it, so only one window asks; an old request
// (its /land has given up) is deleted without a dialog. A window whose VS Code
// server has lost its client, as the old build after an update, takes none:
// its terminal would never start.
function takeUserRunRequests(dir = USER_RUN_DIR, kylie = KYLIE, now = Date.now(), logs = serverLogs) {
  if (!(vscode.workspace.workspaceFolders || []).some((f) => f.uri.fsPath === kylie)) return;
  const requests = path.join(dir, 'requests');
  let names;
  try { names = fs.readdirSync(requests); } catch { return; }
  if (names.length && serverLeft(logs)) return;
  for (const name of names) {
    const file = path.join(requests, name);
    let text, age;
    try {
      text = fs.readFileSync(file, 'utf8');
      age = now - fs.statSync(file).mtimeMs;
      fs.unlinkSync(file);
    } catch { continue; /* another window took it */ }
    const request = userRunRequest(name, text, dir);
    if (!request) log(`user run: deleted ${name}, not a land or remove request`);
    else if (age > USER_RUN_MAX_AGE_MS) log(`user run: deleted ${name}, older than ${USER_RUN_MAX_AGE_MS / 1000} s`);
    else void runUserRequest(request, kylie);
  }
}

async function runUserRequest(request, kylie = KYLIE) {
  const command = `ci ${request.verb} ${request.words.join(' ')}`;
  if (request.verb === 'remove' &&
      await vscode.window.showWarningMessage(`Run ${command}?`, { modal: true }, 'Remove') !== 'Remove') {
    try {
      fs.writeFileSync(request.base + '.log', `${command}: not approved in VS Code\n`);
      fs.writeFileSync(request.base + '.rc', '130\n');
    } catch (error) { log(`user run: ${error.message}`); }
    return log(`user run: ${command} not approved`);
  }
  // isTransient: VS Code never restores the terminal, so the command never runs twice.
  createTerminal('ci.request', 'start', { name: command, cwd: kylie, shellPath: '/bin/bash', isTransient: true,
    shellArgs: ['-o', 'pipefail', '-lc', userRunLine(request, kylie)] });
  log(`user run: started ${command}`);
}

// ── Agent switch ────────────────────────────────────────────────────────────
// The command `switch` of business-operations agent-config moves a PR to the
// other agent and starts its session without a terminal. It then writes
// `<ms>.json` with the agent and the PR number; `open` shows that session as a
// click on the control of the agent does. A request starts no other command.
const switchRequests = () => path.join(process.env.HOME || '', '.local', 'state', 'agent-switch', 'open');

function takeSwitchRequests(open, dir = switchRequests(), now = Date.now(), logs = serverLogs) {
  if (!(vscode.workspace.workspaceFolders || []).some((f) => f.uri.fsPath === KYLIE)) return;
  let names;
  try { names = fs.readdirSync(dir); } catch { return; /* never switched on this host */ }
  if (names.length && serverLeft(logs)) return;
  for (const name of names) {
    const file = path.join(dir, name);
    let request, age;
    try {
      age = now - fs.statSync(file).mtimeMs;
      request = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* another window took it, or it is no JSON */ }
    try { fs.unlinkSync(file); } catch { continue; }
    const valid = ['claude', 'codex'].includes(request?.agent) && Number.isInteger(request.pr) && request.pr > 0;
    if (!valid || age > USER_RUN_MAX_AGE_MS) { log(`switch: deleted ${name}, invalid or too old`); continue; }
    log(`switch: PR ${request.pr} opens in ${request.agent}`);
    open(request.agent, request.pr);
  }
}

// Claude writes its session record a few seconds after it starts, and the next
// poll may come after the window closes. While a terminal may be starting
// claude, the record scan runs each second: start() begins or extends a watch
// of RESTORE_WATCH_S seconds on one timer.
function claudeSessionWatch(record) {
  let ticks = 0, timer = null;
  const stop = () => { clearInterval(timer); timer = null; };
  return {
    start() {
      ticks = 0;
      if (timer) return;
      timer = setInterval(() => (++ticks > RESTORE_WATCH_S ? stop() : record()), 1000);
    },
    dispose: stop,
  };
}

function compareRepoPaths(a, b) {
  const aName = path.basename(a);
  const bName = path.basename(b);
  const rank = (name) => name.toLowerCase() === 'kylie' ? 0 : /^pr-\d+$/.test(name) ? 1 : 2;
  return rank(aName) - rank(bName)
    || aName.localeCompare(bName, undefined, { numeric: true })
    || a.localeCompare(b);
}

// Simon's side project: its checkout and its sessions have their own section,
// which a title button shows and hides.
const SIDE = { path: '/home/azrael/fluestermiete', title: /fl(?:ü|u\u0308|ue)stermiete/i };
const SIDE_OFF_KEY = 'minionHq.sideOff'; // the section is hidden
const inSide = (dir) => dir === SIDE.path || dir.startsWith(SIDE.path + '/');

const PINS_KEY = 'minionHq.pins';
const BY_PR_KEY = 'minionHq.byPr'; // the rows follow their PR number in place of their group
const SESSION_PIN = 'session:'; // a Claude session's pin key, before its id
const CODEX_HOLD = 'codex:'; // a Codex terminal's postpone key, before its tmux session name
const POSTPONED_TERMINALS_KEY = 'minionHq.postponedTerminals'; // the keys of the postponed Claude sessions and Codex terminals without a PR row
const TERMINAL_ORDER_KEY = 'minionHq.terminalOrder'; // the keys of the Claude sessions and Codex terminals of the terminals group, in the order the user gave them
const pinnedSession = (key) => key.startsWith(SESSION_PIN) && key.slice(SESSION_PIN.length);

class StatsViewProvider {
  constructor() {
    this.view = null;
    this.repos = [];
    this.reposKnown = false;
    this.data = new Map();
    this.landed = new Map(); // landed PRs without a worktree, by their former worktree path
    this.fileStats = new Map();
    this.agents = {};
    this.rowOrder = []; // the paths of the PR rows in the order the view shows them
    this.lastContinuedPr = null;
    this.testing = []; // the PRs whose CI operation runs, as numbers
    this.queue = null; // what the Queue section shows
    this.queueCache = {};
    this.waitCache = {};
    this.queueReading = false;
    this.terminalList = null; // gives each terminal its key, label and folder
    this.store = null; // the extension's global state, which keeps the pins
    this.terminalsSent = null;
    this.terminalRows = new Map(); // the PR row of each terminal at the last push, by terminal key
    this.postponedShells = new Set(); // the keys of the postponed terminals without a Claude session
    this.terminalOrder = null; // the terminals of the terminals group in the order of the last move in this window, also its plain shells
    this.terminalTimer = null;
    this.refreshPromise = null;
    this.refreshPending = false;
    this.loading = true;
    this.channel = vscode.window.createOutputChannel('Minion HQ');
    logChannel = this.channel;
  }

  setExpansion(mode) {
    if (this.view) {
      this.view.webview.postMessage({ type: 'expansion', mode });
    }
  }

  setLoading(loading) {
    if (loading !== this.loading) {
      this.loading = loading;
      vscode.commands.executeCommand('setContext', 'scmDiffStats.loading', loading);
    }
  }

  setRepos(paths) {
    // Git discovers siblings in a different order from `worktree list`.
    // Keep the active scan and row order when membership has not changed.
    const known = new Set(this.repos);
    if (this.reposKnown && paths.length === known.size && paths.every((p) => known.has(p))) {
      return;
    }
    this.reposKnown = true;
    this.repos = [...paths].sort(compareRepoPaths);
    this.setLoading(this.repos.some((r) => !this.data.has(r)));
    this.refresh();
  }

  refresh() {
    this.refreshPending = true;
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = Promise.resolve().then(async () => {
      // Changes during collection request one follow-up, never another parallel scan.
      while (this.refreshPending) {
        this.refreshPending = false;
        const repos = this.repos;
        const current = () => repos === this.repos;
        this.agents = scanAgents(repos, undefined, undefined, this.terminalList?.panes);
        const lastAgents = scanLastAgents(repos);
        const testing = scanTestingSerials(
          repos.filter((r) => /^pr-\d+$/.test(path.basename(r))));
        this.testing = [...testing].sort((a, b) => a - b);
        const results = new Array(repos.length);
        const publish = () => {
          if (!current()) {
            return;
          }
          // Keep previous rows usable while refreshing; a failed scan removes its stale row.
          this.data = new Map(repos.map((r, i) =>
            [r, results[i] === undefined ? this.data.get(r) : results[i]]).filter(([, d]) => d));
          // Only repositories without a row are loading; refreshing shown rows stays silent.
          this.setLoading(repos.some((r, i) => results[i] === undefined && !this.data.has(r)));
          this.fileStats.clear();
          for (const d of this.data.values()) {
            for (const f of [...d.staged, ...d.unstaged, ...d.untracked]) {
              this.fileStats.set(path.join(d.repoPath, f.path), f);
            }
          }
          this.push();
        };
        const collect = async (visit) => {
          let next = 0;
          await Promise.all(Array.from({ length: Math.min(REPO_CONCURRENCY, repos.length) }, async () => {
            while (current() && next < repos.length) {
              await visit(next++);
            }
          }));
        };
        await collect(async (i) => {
          results[i] = await collectRepo(repos[i], testing).catch((e) => {
            log('collect: ' + repos[i] + ': ' + (e.stack || e.message));
            return null;
          });
          if (results[i] && results[i].pr) results[i].pr.lastAgent = lastAgents[repos[i]] || null;
          const v = results[i] && results[i].vsMaster;
          const previous = this.data.get(repos[i])?.vsMaster;
          if (v && previous && v.headSha && v.headSha === previous.headSha && v.mergeBase === previous.mergeBase) {
            v.cx = previous.cx;
            const scores = new Map(previous.files.map((f) => [f.path, f.cx]));
            for (const f of v.files) {
              f.cx = scores.get(f.path);
            }
          }
          publish();
        });
        if (!repos.length) {
          publish();
        }
        if (await this.collectLanded(repos)) publish();
        if (current() && deploymentWaits.size) deliverCodexWaits([...this.data.values(), ...this.landed.values()]);

        // Complexity can take much longer than Git status. Publish every basic row first.
        await collect(async (i) => {
          const d = results[i];
          if (!d || !d.vsMaster) {
            return;
          }
          const v = d.vsMaster;
          v.cx = await collectComplexity(d.repoPath, v.mergeBase, v.files, v.renames, v.vendorRoots).catch((e) => {
            log('complexity: ' + path.basename(d.repoPath) + ': ' + e.message);
            return null;
          });
          exportComplexity(COMPLEXITY_EXPORT_DIR, d.repoPath, v);
          publish();
        });
      }
    }).catch((e) => log('refresh: ' + e.message)).finally(() => {
      this.refreshPromise = null;
      if (this.refreshPending) return this.refresh();
    });
    return this.refreshPromise;
  }

  // Each landed PR whose worktree is gone keeps a row while a terminal of the
  // window belongs to it; the view hides the row once no terminal does. True
  // when there were or are such rows to publish.
  async collectLanded(repos) {
    const had = this.landed.size > 0;
    const kylie = repos.find((r) => path.basename(r).toLowerCase() === 'kylie');
    const list = this.terminalList;
    if (!kylie || !list) {
      this.landed = new Map();
      return had;
    }
    const master = (await git(kylie, ['rev-parse', '--verify', '--quiet', 'master'])).trim();
    const live = new Set(repos.map((r) => path.basename(r)));
    const worktrees = path.join(path.dirname(kylie), 'kylie-worktrees'); // scripts/ci WORKTREES
    const gone = [...(await landedSerials(kylie, master))].filter(([serial]) => !live.has('pr-' + serial))
      .map(([serial, hash]) => ({ repoPath: path.join(worktrees, 'pr-' + serial), pr: { serial }, hash }));
    const named = new Set(userTerminals().map((t) => terminalPr(t, list.look(t), gone)));
    const landed = new Map();
    for (const g of gone.filter((r) => named.has(r.repoPath))) {
      const r = await collectLandedRow(kylie, g.repoPath, g.pr.serial, g.hash).catch((e) => {
        log('landed: pr-' + g.pr.serial + ': ' + e.message);
        return null;
      });
      if (r) landed.set(g.repoPath, r);
    }
    if (repos !== this.repos) return false;
    this.landed = landed;
    return had || landed.size > 0;
  }

  // The pin time of each PR row that is not postponed, by its path, and of
  // each recorded Claude session, by its pin key: a PR loses its pin when its
  // row goes or when it is postponed, a session when it leaves the record.
  pins() {
    const all = (this.store && this.store.get(PINS_KEY)) || {};
    let recorded = null;
    return Object.fromEntries(Object.entries(all).filter(([key]) => {
      const id = pinnedSession(key);
      if (id) {
        recorded = recorded || new Set((readRestoreRecord() || []).map((s) => s.id));
        return recorded.has(id);
      }
      const r = this.row(key);
      return (this.repos.includes(key) || this.landed.has(key)) && (!r || (r.pr && !r.postponed));
    }));
  }

  byPr() {
    return !!(this.store && this.store.get(BY_PR_KEY));
  }

  // The section of the side project shows until its title button hides it; the
  // choice stays in the global state on this machine.
  side() {
    return !!this.store && !this.store.get(SIDE_OFF_KEY);
  }

  async showSide(on) {
    await this.store.update(SIDE_OFF_KEY, !on);
    vscode.commands.executeCommand('setContext', 'scmDiffStats.side', on);
  }

  // The title button switches the rows between their groups and their PR
  // order; the choice stays in the global state on this machine.
  async sortByPr(on) {
    if (this.store) await this.store.update(BY_PR_KEY, on);
    vscode.commands.executeCommand('setContext', 'scmDiffStats.byPr', on);
    this.push();
  }

  // A pin keeps a PR row, or a Claude session that a terminal of the window
  // shows, at the top, as a pinned chat in WhatsApp; any number of rows can
  // be pinned.
  async togglePin(key) {
    const r = this.row(key), id = pinnedSession(key);
    const pinnable = id ? userTerminals().some((t) => terminalSessions.get(t)?.id === id) : r && r.pr && !r.postponed;
    if (!this.store || !pinnable) return;
    const pins = this.pins();
    if (pins[key]) delete pins[key];
    else pins[key] = Date.now();
    await this.store.update(PINS_KEY, pins);
    this.push();
  }

  // A pin follows the Claude session of a terminal. A landed row without a
  // worktree goes when its last terminal leaves it, as when the session opens
  // its next PR; its pin passes to that terminal's session. A pinned session
  // whose terminal joins a PR row hands its pin to that row, which stays pinned
  // in the same place; a postponed PR takes no pin. True when a pin moved.
  passPins(terminals) {
    const all = (this.store && this.store.get(PINS_KEY)) || {};
    const pins = { ...all }, shown = new Set(terminals.map((t) => t.repoPath));
    for (const t of terminals) {
      if (!t.pin) continue;
      const left = this.terminalRows.get(t.key);
      if (left && pins[left] && !shown.has(left) && !this.repos.includes(left)) {
        pins[t.pin] = pins[t.pin] || pins[left];
        delete pins[left];
      }
      if (pins[t.pin] && t.repoPath && !this.row(t.repoPath)?.postponed) {
        pins[t.repoPath] = pins[t.repoPath] || pins[t.pin];
        delete pins[t.pin];
      }
    }
    this.terminalRows = new Map(terminals.map((t) => [t.key, t.repoPath]));
    if (JSON.stringify(pins) === JSON.stringify(all)) return false;
    this.store.update(PINS_KEY, pins);
    return true;
  }

  // A drop on the postponed rows postpones a terminal without a PR row, and a
  // drop on another row resumes it. A Claude session stays postponed while the
  // record holds it, and a Codex terminal while its tmux session runs, also
  // across a window restart; a postponed session loses its pin. A plain shell
  // stays postponed while it is open.
  async postponeTerminal(key, on) {
    if (!this.terminalList || !this.store) return;
    const t = userTerminals().map(this.terminalLookup()).find((o) => o.key === key);
    if (!t) return;
    if (!t.hold) {
      if (on) this.postponedShells.add(key);
      else this.postponedShells.delete(key);
    } else {
      const live = new Set([...(readRestoreRecord() || []).map((s) => SESSION_PIN + s.id),
        ...(await readTmuxState(CODEX_SOCKET)).sessions.map((s) => CODEX_HOLD + s.name)]);
      const kept = (this.store.get(POSTPONED_TERMINALS_KEY) || []).filter((k) => k !== t.hold && live.has(k));
      await this.store.update(POSTPONED_TERMINALS_KEY, on ? [...kept, t.hold] : kept);
      if (on) await this.dropPin(t.pin);
    }
    this.push();
  }

  // A drop inside the terminals group gives its terminals their order. A Claude
  // session and a Codex terminal keep their place across a window restart; a
  // plain shell keeps it until the window restarts.
  async moveTerminals(keys) {
    if (!this.terminalList || !this.store || !Array.isArray(keys)) return;
    const shown = new Map(userTerminals().map(this.terminalLookup()).map((t) => [t.key, t]));
    const moved = keys.map((key) => shown.get(key)).filter(Boolean);
    this.terminalOrder = moved.map((t) => t.hold || t.key);
    await this.store.update(TERMINAL_ORDER_KEY, moved.map((t) => t.hold).filter(Boolean));
    this.pushTerminals();
  }

  // A drop of a PR row runs `ci postpone` or `ci resume`, whose mark every
  // listing reads; a postponed PR loses its pin. A failure shows an error.
  async postponePr({ repoPath, name, pr }, on) {
    if (!pr) return;
    const verb = on ? 'postpone' : 'resume';
    const error = await new Promise((resolve) => cp.execFile(KYLIE + '/scripts/ci', [verb, String(pr.serial)],
      { cwd: KYLIE, timeout: 15000 }, (err, stdout, stderr) => resolve(err && (stderr.trim() || err.message))));
    if (error) {
      log(verb + ': ' + name + ': ' + error);
      vscode.window.showErrorMessage(`Could not ${verb} ${name}: ${error}`);
      return;
    }
    if (on) await this.dropPin(repoPath);
    const row = this.row(repoPath);
    if (row) row.postponed = on; // the row moves before the scan reads the mark
    this.push();
    this.refresh();
  }

  async dropPin(key) {
    const { [key]: pin, ...pins } = this.store.get(PINS_KEY) || {};
    if (pin) await this.store.update(PINS_KEY, pins);
  }

  // What the Claude control of a PR row does; a failure shows an error.
  async claudeControl(repo, source) {
    try {
      await openClaude(repo, source);
    } catch (error) {
      log('claude: ' + repo.name + ': ' + error.message);
      vscode.window.showErrorMessage(`Could not open Claude for ${repo.name}: ${error.message}`);
    }
  }

  // A ready Codex terminal stays eligible even when it waits for another PR.
  // An idle Claude session without a terminal in this window, such as a
  // background session after a window restart, waits for Simon: it opens.
  // Advance past the last choice so repeated presses reach the other rows.
  continueNextPr(agent = 'auto', arg) {
    const terminals = this.terminals();
    const paths = [...new Set([...this.rowOrder, ...this.repos])];
    const start = agent === 'auto' ? paths.indexOf(this.lastContinuedPr) + 1 : 0;
    for (const repoPath of [...paths.slice(start), ...paths.slice(0, start)]) {
      const repo = this.data.get(repoPath);
      const status = repo?.pr?.status;
      if (repo?.postponed || !['blocked', 'ready-to-land'].includes(status)) continue;
      const own = terminals.filter(t => t.repoPath === repoPath && (t.claude || t.codex));
      const agents = this.agents[repoPath] || [];
      const ready = agent === 'auto' && status === 'ready-to-land';
      const codex = ready && own.find(t => t.codex);
      if (!codex && own.length) continue;
      const opens = a => a.kind === 'codex' ? ready : agent === 'auto' && a.idle;
      if (!codex && !agents.every(opens)) continue;
      if (agent === 'codex') return openCodex(repo, KYLIE, 'codex.next');
      this.lastContinuedPr = repoPath;
      // A terminal opened before its PR keeps its new-* key.
      if (codex) return this.showTerminalByKey(codex.key, commandSource('codex.next', arg));
      if (agents.some(a => a.kind === 'codex') || (!agents.length && repo.pr.lastAgent?.kind === 'codex')) {
        return openCodex(repo, KYLIE, commandSource('codex.next', arg), { resumeOnly: true });
      }
      return this.claudeControl(repo, commandSource('claude.next', arg));
    }
    vscode.window.showInformationMessage('Minion HQ: no blocked or ready-to-land PR is available.');
  }

  showTerminalByKey(key, source) {
    if (!this.terminalList || !key) return;
    const terminal = userTerminals().find(t => !t.exitStatus && this.terminalList.ids.get(t) === key);
    if (terminal) return showTerminal(terminal, source);
  }

  async finishCodex() {
    const eligible = r => r?.pr && !r.landed && !r.postponed && r.ci?.agentNext
      && !['testing', 'landed', 'deployed', 'ready-to-land'].includes(r.pr.status)
      && !this.agents[r.repoPath]?.length && !this.terminals().some(t => t.repoPath === r.repoPath && (t.claude || t.codex));
    const items = [...this.data.values()].filter(eligible)
      .map(repo => ({ label: repo.name, description: repo.pr.label, repo }));
    if (!items.length) return vscode.window.showInformationMessage('No idle PR is available to finish.');
    const item = await vscode.window.showQuickPick(items, { title: 'Finish one PR with Codex' });
    if (!item) return;
    const repo = this.data.get(item.repo.repoPath);
    if (eligible(repo)) await openCodex(repo, KYLIE, 'codex.finish');
    else vscode.window.showInformationMessage('This PR is no longer available to finish.');
  }

  // A row of the view: a repository, or a landed PR without a worktree.
  row(repoPath) {
    return this.data.get(repoPath) || this.landed.get(repoPath);
  }

  push() {
    if (!this.view) return;
    const repos = [...this.repos.filter((r) => this.data.has(r)).map((r) => this.data.get(r)), ...this.landed.values()];
    const terminals = this.terminals();
    this.passPins(terminals);
    this.terminalsSent = JSON.stringify(terminals);
    this.view.webview.postMessage({
      type: 'data', repos, loading: this.loading,
      agents: this.agents, terminals, pins: this.pins(), byPr: this.byPr(), queue: this.queue,
    });
  }

  // Reads the Queue section again and posts it when it changes.
  async refreshQueue(procs) {
    if (this.queueReading) return;
    this.queueReading = true;
    try {
      const queue = queueSummary(await readQueue(this.queueCache, codexRuns(procs), this.testing), Date.now() / 1000);
      if (JSON.stringify(queue) === JSON.stringify(this.queue)) return;
      this.queue = queue;
      if (this.view) this.view.webview.postMessage({ type: 'queue', queue });
    } catch (error) {
      log('queue: ' + error.message);
    } finally {
      this.queueReading = false;
    }
  }

  // The rows and cycling keys use the same PR match. A terminal in a PR
  // follows that row's status, even if its session was postponed on its own.
  terminalLookup() {
    const list = this.terminalList;
    const prs = [...this.data.values(), ...this.landed.values()].filter((r) => r.pr);
    const postponed = new Set([...((this.store && this.store.get(POSTPONED_TERMINALS_KEY)) || []), ...this.postponedShells]);
    const moved = this.terminalOrder || (this.store && this.store.get(TERMINAL_ORDER_KEY)) || [];
    return (t) => {
      const key = list.track(t), look = list.look(t), session = terminalSessions.get(t);
      const pin = session ? SESSION_PIN + session.id : null;
      const codex = t.creationOptions?.env?.MINION_HQ_CODEX;
      const hold = pin || (codex ? CODEX_HOLD + codex : null); // keeps the postpone across a window restart
      const match = terminalMatch(t, look, prs);
      const side = !match.row && match.via !== 'shell' && (inSide(look.cwd || '') || SIDE.title.test(look.label));
      return { key, look, pin, hold, match, side, at: moved.findIndex((k) => k === hold || k === key),
        postponed: match.row ? match.row.postponed : side ? !this.side() : postponed.has(hold || key) };
    };
  }

  // The window's terminals in opening order, each with its label and its PR
  // row, if any, without those of the hidden side project.
  terminals() {
    if (!this.terminalList) return [];
    const lookup = this.terminalLookup();
    const active = vscode.window.activeTerminal;
    return userTerminals().flatMap((t) => {
      const { key, look, pin, match, side, at, postponed } = lookup(t);
      if (side && postponed) return [];
      const codex = !!t.creationOptions?.env?.MINION_HQ_CODEX;
      const claude = !codex && runsClaude(t, look);
      const wait = codex ? look.wait : claudeWaitLabel(look.label, terminalSessions.get(t), this.waitCache);
      terminalTrace?.state(t, match, codex ? 'codex' : claude ? 'claude' : 'other', look.label);
      return { key, name: look.label, ...(wait ? { wait } : {}), repoPath: match.row?.repoPath ?? null, active: t === active,
        claude, ...(codex ? { codex } : {}),
        fable: claude && /fable/i.test(terminalModel(t) || ''), ...(claude && terminalSessions.get(t) ? { pid: terminalSessions.get(t).pid } : {}), pin, ...(side ? { side } : {}), ...(postponed ? { postponed: true } : {}), ...(at < 0 ? {} : { at }) };
    });
  }

  pushTerminals() {
    if (!this.view) return;
    const terminals = this.terminals();
    if (this.passPins(terminals)) return this.push();
    const sent = JSON.stringify(terminals);
    if (sent === this.terminalsSent) return;
    this.terminalsSent = sent;
    this.view.webview.postMessage({ type: 'terminals', terminals });
  }

  // Both views share one read per socket, even if only the prompts are visible.
  watchTerminals(view) {
    view.onDidChangeVisibility?.(() => this.updateTerminalWatch());
    this.updateTerminalWatch();
  }

  updateTerminalWatch() {
    clearInterval(this.terminalTimer);
    this.terminalTimer = null;
    if (!this.view?.visible && !this.prompts?.view?.visible) return;
    const tick = () => {
      this.terminalList?.readPanes(() => {
        if (this.view?.visible) {
          this.prompts?.refreshWaits();
          this.pushTerminals();
        }
        this.prompts?.refresh();
      });
      if (this.view?.visible) this.pushTerminals();
    };
    tick();
    this.terminalTimer = setInterval(tick, TERMINAL_NAMES_MS);
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    view.webview.html = getHtml(nonce);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    this.watchTerminals(view);
  }

  async onMessage(m) {
    if (m.type === 'error') {
      log('webview: ' + m.message);
    } else if (m.type === 'ready') {
      this.push();
    } else if (m.type === 'expandCommit') {
      const files = await commitFilesOf(m.repoPath, m.hash);
      if (this.view) this.view.webview.postMessage({ type: 'commitFiles', repoPath: m.repoPath, hash: m.hash, files });
    } else if (m.type === 'terminal') {
      this.showTerminalByKey(m.key, 'row');
    } else if (m.type === 'order') {
      if (this.terminalList && Array.isArray(m.keys)) this.terminalList.order = m.keys.filter((k) => typeof k === 'string');
      if (Array.isArray(m.paths)) this.rowOrder = m.paths;
    } else if (m.type === 'codex') {
      const repo = this.row(m.repoPath);
      if (repo?.side) await openCodex(null, repo.repoPath, 'codex.side');
      else if (repo?.pr && !repo.landed && !this.terminals().some(t => t.repoPath === m.repoPath && t.claude)) {
        await openCodex(repo);
      }
    } else if (m.type === 'claude') {
      const repo = this.row(m.repoPath);
      if (repo?.side) newClaudeSession('claude.side', repo.repoPath);
      else if (repo && repo.pr && !repo.landed) await this.claudeControl(repo);
    } else if (m.type === 'pin') {
      await this.togglePin(m.key);
    } else if (m.type === 'move') {
      await this.moveTerminals(m.keys);
    } else if (m.type === 'postpone') {
      const row = this.row(m.key);
      await (row ? this.postponePr(row, !!m.on) : this.postponeTerminal(m.key, !!m.on));
    } else if (m.type === 'case') {
      const repo = this.row(m.repoPath);
      if (!repo || !repo.pr || !repo.pr.caseNumber) return;
      const opened = await vscode.env.openExternal(vscode.Uri.parse(CASE_URL + repo.pr.caseNumber));
      if (!opened) vscode.window.showErrorMessage(`Could not open Case #${repo.pr.caseNumber} of ${repo.name}.`);
    } else if (m.type === 'schema') {
      const repo = this.data.get(m.repoPath);
      if (!repo || !repo.vsMaster) return;
      try {
        const files = await unmigratedModels(m.repoPath, repo.vsMaster);
        if (!files.length) {
          vscode.window.showInformationMessage(`${repo.name}: no model change after the last migration`);
        }
        for (const f of files) {
          const [left, right] = await Promise.all([
            revisionUri(m.repoPath, f.base, f.path), workingUri(m.repoPath, f.path),
          ]);
          await vscode.commands.executeCommand('vscode.diff', left, right,
            `${path.basename(f.path)} (migration ${f.base.slice(0, 7)} ↔ working tree)`, { viewColumn: await editorColumn() });
        }
      } catch (error) {
        log('schema: ' + repo.name + ': ' + error.message);
        vscode.window.showErrorMessage(`Could not open the model changes of ${repo.name}: ${error.message}`);
      }
    } else if (m.type === 'open') {
      if (m.mode === 'commit' && this.landed.has(m.repoPath)) m = { ...m, repoPath: this.landed.get(m.repoPath).landed.kylie };
      const uri = vscode.Uri.file(path.join(m.repoPath, m.path));
      const base = path.basename(m.path);
      try {
        if (m.mode === 'working' || m.mode === 'staged') {
          let ref = '';
          let basePath = m.path;
          if (m.mode === 'staged') {
            try {
              ref = (await readGit(m.repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])).toString().trim();
            } catch (error) {
              if (error.code !== 1) {
                throw error;
              }
              ref = null; // An unborn branch has no HEAD side.
            }
            const names = await readGit(m.repoPath, ['diff', '--cached', '--name-status', '--find-renames']);
            basePath = parseRenames(names.toString())[m.path] || m.path;
          }
          const [left, right] = await Promise.all([
            revisionUri(m.repoPath, ref, basePath),
            m.mode === 'staged' ? revisionUri(m.repoPath, '', m.path) : workingUri(m.repoPath, m.path),
          ]);
          if (m.mode === 'working' && left.scheme === EMPTY_SCHEME && right.scheme === 'file') {
            await vscode.commands.executeCommand('vscode.open', right, await editorColumn());
          } else {
            await vscode.commands.executeCommand('vscode.diff', left, right,
              `${base} (${m.mode === 'staged' ? 'HEAD ↔ index' : 'index ↔ working tree'})`, { viewColumn: await editorColumn() });
          }
        } else if (m.mode === 'vsmaster') {
          const basePath = this.data.get(m.repoPath)?.vsMaster?.renames?.[m.path] || m.path;
          const [left, right] = await Promise.all([
            revisionUri(m.repoPath, m.mergeBase, basePath), workingUri(m.repoPath, m.path),
          ]);
          await vscode.commands.executeCommand('vscode.diff', left, right, `${base} (master ↔ branch)`,
            { viewColumn: await editorColumn() });
        } else if (m.mode === 'commit') {
          const revisions = (await readGit(m.repoPath, ['rev-list', '--parents', '-n', '1', m.hash])).toString().trim().split(' ');
          const [left, right] = await Promise.all([
            revisionUri(m.repoPath, revisions[1] || null, m.path), revisionUri(m.repoPath, revisions[0], m.path),
          ]);
          await vscode.commands.executeCommand('vscode.diff', left, right, `${base} @ ${m.hash.slice(0, 7)}`,
            { viewColumn: await editorColumn() });
        } else {
          await vscode.commands.executeCommand('vscode.open', uri, await editorColumn());
        }
      } catch (error) {
        log('open: ' + m.repoPath + '/' + m.path + ': ' + error.message);
        vscode.window.showErrorMessage(`Could not open ${base}: ${error.message}`);
      }
    }
  }
}

// The window's terminals in the Minion HQ rows, so the terminal panel can hide
// its own tab list. TerminalList gives each terminal its key, label and folder;
// StatsViewProvider places it in a PR row. VS Code reports no title change to
// extensions, so a visible Minion HQ view compares the terminals each second.
const TERMINAL_NAMES_MS = 1000;
// A change of the active terminal at most this long before a close belongs to the close.
const CLOSE_SWITCH_MS = 1000;
// The age up to which the cycling keys use the pane titles of the last read.
const PANES_FRESH_MS = 2 * TERMINAL_NAMES_MS;
// The time in which VS Code reports the terminal that a cycling key showed.
const SWITCH_REPORT_MS = 1000;
// The fields of a tmux pane that a label shows; the title comes last, as it may hold tabs.
const TMUX_PANE_FORMAT = '#{session_name}\t#{pane_id}\t#{window_active}#{pane_active}:#{pane_pid}\t#{pane_current_path}\t#{pane_title}';

// The tmux pane that a tmux client attaches, from its command line: the socket
// arguments before the command and the target, or null for another process.
function tmuxAttachOf(argv) {
  if (path.basename(argv[0] || '') !== 'tmux') return null;
  const at = argv.findIndex((a) => a === 'attach-session' || a === 'attach');
  const t = argv.indexOf('-t', at);
  return at > 0 && t > at && argv[t + 1] ? { socket: argv.slice(1, at), target: argv[t + 1] } : null;
}

// The terminals that the user works in. An extension can create a terminal
// with hideFromUser, such as the «install» terminal in which Remote-SSH holds
// the window's SSH connection on the laptop; the rows and the cycling skip it.
// Write only fixed event names, identifiers and state to the existing output
// channel. A VS Code open event alone carries no reliable launch source.
let terminalTrace;
class TerminalTrace {
  constructor(list) {
    this.list = list;
    this.states = new WeakMap();
    this.interacted = new WeakSet();
    this.threads = new WeakMap();
    for (const t of userTerminals()) this.open(t, 'present');
  }

  open(t, event) {
    const interacted = t.state?.isInteractedWith;
    if (interacted) this.interacted.add(t);
    this.write(event, t, { active: t === vscode.window.activeTerminal, interacted });
  }

  interaction(t) {
    if (!t.state?.isInteractedWith || this.interacted.has(t)) return;
    this.interacted.add(t);
    this.write('interaction', t);
  }

  thread(t, file) {
    const thread = CODEX_LOG.exec(file)?.[1];
    if (!t || !thread || this.threads.get(t) === thread) return;
    this.threads.set(t, thread);
    this.write('thread', t, { thread });
  }

  id(t) {
    return t && !t.creationOptions?.hideFromUser ? this.list.key(t) : null;
  }

  write(event, t, fields) {
    if (t?.creationOptions?.hideFromUser) return;
    const key = t?.creationOptions?.env?.MINION_HQ_CODEX;
    const pane = /^(new-[0-9a-f]{16}|pr-[1-9]\d*)$/.test(key) ? key : undefined;
    try {
      log('terminal ' + JSON.stringify({ at: new Date().toISOString(), host: process.pid,
        event, id: this.id(t), pane, ...fields }));
    } catch { /* A closed output channel must not interrupt a terminal action. */ }
  }

  state(t, match, agent, label) {
    const pr = match.row?.pr.serial ?? null;
    const activity = BUSY_TITLE.test(label) ? 'busy' : 'idle';
    const signature = [agent, pr, match.via, activity].join('/');
    if (this.states.get(t) === signature) return;
    this.states.set(t, signature);
    this.write('state', t, { agent, pr, via: match.via, activity });
  }
}

// The manifest tags only our default bindings. An untagged command might
// come from the palette, another extension or a custom binding.
function commandSource(name, arg) {
  return name + (arg?.minionShortcut === true ? '.binding' : '.command');
}

function createTerminal(source, mode, options) {
  const from = terminalTrace?.id(vscode.window.activeTerminal);
  let t;
  try {
    t = vscode.window.createTerminal(options);
  } catch (error) {
    terminalTrace?.write('create-failed', null, { source, mode, from });
    throw error;
  }
  terminalTrace?.write('create', t, { source, mode, from, focused: vscode.window.state?.focused });
  return t;
}

function showTerminal(t, source, preserveFocus) {
  terminalTrace?.write('show', t, { source, preserveFocus: !!preserveFocus,
    from: terminalTrace.id(vscode.window.activeTerminal) });
  return t.show(preserveFocus);
}

function userTerminals() {
  return vscode.window.terminals.filter((t) => !(t.creationOptions && t.creationOptions.hideFromUser));
}

class TerminalList {
  constructor() {
    this.pids = new WeakMap();
    this.attaches = new WeakMap(); // the tmux pane that a terminal's own process attaches, or null
    this.waitThreads = new Map();
    this.panes = new Map(); // socket arguments + '\n' + target → { title, cwd }
    this.reading = false;
    this.readAt = 0; // when the last read of the panes ended
    this.waiting = []; // the done callbacks of reads that a running read skipped
    this.switched = null; // the terminals that the cycling keys showed in a row, and when the last one showed
    this.ids = new WeakMap();
    this.count = 0;
    this.order = []; // the terminal keys in the order the Minion HQ rows show them
    this.active = vscode.window.activeTerminal;
    this.left = null; // the terminal that the last change of the active terminal left, and when
  }

  waitThread(pane) {
    const key = this.waitThreads.has(pane.pid) ? pane.pid : waitTitle(codexPaneTitle(pane.title));
    return this.waitThreads.get(key);
  }

  activeChanged(terminal) {
    this.left = { terminal: this.active, at: Date.now() };
    this.active = terminal;
  }

  // A terminal is idle unless its label starts with a mark of a session that
  // works or that the user waits for.
  idle(terminal) {
    return !BUSY_TITLE.test(this.look(terminal).label);
  }

  // When the active terminal closes, VS Code shows the next terminal in its
  // own tab order; Minion HQ shows the idle terminal of the next row below
  // instead, or of the nearest row above when no row below has one, and the
  // next row's terminal when no row has an idle one. Postponed rows do not
  // count. VS Code can report its own choice of active terminal just before
  // the close.
  closed(terminal, provider) {
    const left = this.left && this.left.terminal === terminal && Date.now() - this.left.at < CLOSE_SWITCH_MS;
    if (vscode.window.activeTerminal !== terminal && !left) return;
    const at = this.order.indexOf(this.ids.get(terminal));
    if (at < 0) return;
    this.withPanes(() => {
      const lookup = provider.terminalLookup();
      const all = userTerminals();
      const row = (key) => all.find((t) => t !== terminal && this.ids.get(t) === key);
      const rows = [...this.order.slice(at + 1), ...this.order.slice(0, at).reverse()].map(row).filter((t) => t && !lookup(t).postponed);
      const next = rows.find((t) => this.idle(t)) || rows[0];
      if (next) showTerminal(next, 'after-close');
    });
  }

  key(terminal) {
    if (!this.ids.has(terminal)) this.ids.set(terminal, 'terminal-' + ++this.count);
    return this.ids.get(terminal);
  }

  // A terminal's key; the first call also asks for its process id.
  track(terminal) {
    if (!this.pids.has(terminal)) {
      this.pids.set(terminal, 0);
      Promise.resolve(terminal.processId).then((pid) => this.pids.set(terminal, pid || 0), () => {});
    }
    return this.key(terminal);
  }

  // Keep postponed terminals in row order as starting positions only.
  // Check each candidate, including terminals the view has yet to show.
  // VS Code reports the new active terminal only after a round trip to the
  // window, so a key before that report continues from the terminal that the
  // last key showed.
  focusNext(step, provider) {
    this.withPanes(() => {
      const lookup = provider.terminalLookup();
      const all = userTerminals();
      const shown = this.order.map((key) => all.find((t) => this.ids.get(t) === key)).filter(Boolean);
      const rows = [...shown, ...all.filter((t) => !shown.includes(t))];
      const active = vscode.window.activeTerminal, s = this.switched;
      const unreported = s && Date.now() - s.at < SWITCH_REPORT_MS && s.path.includes(active);
      const from = unreported ? s.path[s.path.length - 1] : active;
      const at = rows.indexOf(from);
      const start = at < 0 ? (step > 0 ? -1 : rows.length) : at;
      for (let i = 1; i <= rows.length; i++) {
        const t = rows[(((start + step * i) % rows.length) + rows.length) % rows.length];
        if (t === from) continue;
        const { look, postponed } = lookup(t);
        if (postponed || BUSY_TITLE.test(look.label)) continue;
        this.switched = { path: [...(unreported ? s.path : [active]), t], at: Date.now() };
        return showTerminal(t, step > 0 ? 'next' : 'previous');
      }
    });
  }

  paneOf(terminal) {
    // New Codex terminals run new-session -A, which tmuxAttachOf cannot see.
    // Both new and restored terminals have the exact session key.
    const codex = terminal.creationOptions?.env?.MINION_HQ_CODEX;
    if (codex) return { socket: ['-L', CODEX_SOCKET], target: '=' + codex };
    const session = tmuxTerminals.get(terminal);
    if (session) return { socket: ['-L', 'claude'], target: '=' + session };
    const pid = this.pids.get(terminal);
    if (!pid) return null;
    if (!this.attaches.has(terminal)) {
      let argv = [];
      try { argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch {}
      this.attaches.set(terminal, tmuxAttachOf(argv));
    }
    return this.attaches.get(terminal);
  }

  // A terminal that shows a tmux pane has the pane's title and folder: VS Code
  // names a terminal that it restored after its process, or not at all, until
  // a title with «Claude Code» arrives, and a tmux server without set-titles
  // sends no title. Another terminal has its name, or its process name when
  // the name is empty, and the folder its process runs in.
  look(terminal) {
    const shown = this.paneOf(terminal);
    const pane = shown && this.panes.get(shown.socket.join(' ') + '\n' + shown.target);
    const pid = this.pids.get(terminal);
    let label = (pane && pane.title) || terminal.name, cwd = (pane && pane.cwd) || '', wait;
    // Codex drops its spinner when idle. Leave the launch name alone until a title arrives.
    if (pane?.title && terminal.creationOptions?.env?.MINION_HQ_CODEX) {
      // Codex ends its title with the name of its folder, which the sessions share.
      const folder = ' | ' + path.basename(cwd);
      if (cwd && label.endsWith(folder)) label = label.slice(0, -folder.length);
      if (/^[⠀-⣿]/u.test(label)) {
        const thread = this.waitThread(pane);
        if (thread?.mark) label = thread.mark + label.slice(1);
        wait = thread?.wait;
      }
      if (!BUSY_TITLE.test(label) && !label.startsWith(CODEX_IDLE)) {
        label = CODEX_IDLE + ' ' + label.replace(/^✳\s*/, '');
      }
    }
    if (pid) {
      if (!cwd) try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch {}
      if (!label) try { label = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch {}
    }
    return { label: label || 'terminal', cwd, ...(wait ? { wait } : {}) };
  }

  // Call done at once while the visible view's read each second keeps the pane
  // titles fresh, else after a new read.
  withPanes(done) {
    if (Date.now() - this.readAt < PANES_FRESH_MS) done();
    else this.readPanes(done);
  }

  // Read the panes of each tmux socket that a terminal shows, with one tmux
  // call per socket, then call done. A read that still runs skips the next one
  // and calls its done at its own end.
  readPanes(done = () => {}) {
    const sockets = new Map();
    for (const terminal of vscode.window.terminals) {
      const shown = this.paneOf(terminal);
      if (shown) sockets.set(shown.socket.join(' '), shown.socket);
    }
    const tmux = agentExecutable('tmux');
    if (!sockets.size || !tmux) return done();
    if (this.reading) return this.waiting.push(done);
    this.reading = true;
    const panes = new Map();
    let left = sockets.size;
    for (const [key, socket] of sockets) {
      cp.execFile(tmux, [...socket, 'list-panes', '-a', '-F', TMUX_PANE_FORMAT], { env: process.env, timeout: 3000 }, (err, stdout) => {
        for (const line of err ? [] : stdout.split('\n')) {
          const [session, id, state, cwd, ...title] = line.split('\t');
          if (!id) continue;
          const [active, pid] = state.split(':');
          const pane = { title: title.join('\t'), cwd, pid: Number(pid) };
          panes.set(key + '\n' + id, pane);
          if (active === '11') panes.set(key + '\n' + session, pane).set(key + '\n=' + session, pane);
        }
        if (--left) return;
        this.panes = panes;
        this.readAt = Date.now();
        this.reading = false;
        done();
        this.waiting.splice(0).forEach((next) => next());
      });
    }
  }

  commands(provider) {
    return [
      vscode.commands.registerCommand('scmDiffStats.terminal.focusNext', () => this.focusNext(1, provider)),
      vscode.commands.registerCommand('scmDiffStats.terminal.focusPrevious', () => this.focusNext(-1, provider)),
    ];
  }
}

// A terminal that runs Claude: the Claude control opened it, it shows a claude
// tmux session, or its label is Claude's title, which starts with ✳ while
// Claude is idle and with a spinner glyph while it works.
const CLAUDE_TITLE = /^\s*(?:[✳◐-◓⠀-⣿]|claude\b)/iu;
// Claude and Codex show a spinner while they work. kylie-waits shows
// ⏳ for work in the background and ⏰ for a wait.
const BUSY_TITLE = /^\s*[◐-◓⠀-⣿⏳⏰]/u;

function runsClaude(terminal, look) {
  const env = (terminal.creationOptions && terminal.creationOptions.env) || {};
  return !!env.MINION_HQ_CLAUDE_PR || tmuxTerminals.has(terminal) || CLAUDE_TITLE.test(look.label || '');
}

// The PR row of a terminal: the PR whose Claude control opened it,
// whose number its label starts with, as scripts/rename-session titles a PR's
// session, or in whose worktree it runs. The window's shells have none, so they
// stay in the terminal rows.
function terminalPr(terminal, look, prs) {
  return terminalMatch(terminal, look, prs).row?.repoPath ?? null;
}

function terminalMatch(terminal, look, prs) {
  if (SHELL_TERMINALS.some((s) => s.name === terminal.name)) return { via: 'shell' };
  const env = (terminal.creationOptions && terminal.creationOptions.env) || {};
  const opened = env.MINION_HQ_CLAUDE_PR || env.MINION_HQ_CODEX_PR;
  const owner = opened && prs.find((r) => r.repoPath === opened);
  if (owner) return { row: owner, via: 'launch' };
  const m = /^[^\p{L}\p{N}]*(?:(?:claude|codex)\s+)?pr[- ]?(\d+)\b/iu.exec(look.label || '');
  const named = m && prs.find((r) => r.pr.serial === +m[1]);
  if (named) return { row: named, via: 'title' };
  const cwd = look.cwd && look.cwd.replace(/ \(deleted\)$/, ''); // the folder of a landed PR is gone
  const home = cwd && prs.find((r) => cwd === r.repoPath || cwd.startsWith(r.repoPath + '/'));
  if (home) return { row: home, via: 'folder' };
  return { via: opened || m ? 'missing-row' : 'no-match' };
}

function registerTerminals(context, provider) {
  const terminalList = provider.terminalList;
  terminalTrace = new TerminalTrace(terminalList);
  if (vscode.window.onDidChangeTerminalState) {
    context.subscriptions.push(vscode.window.onDidChangeTerminalState(t => terminalTrace.interaction(t)));
  }
  const prompts = provider.prompts = new Prompts(provider);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(PROMPTS_VIEW, prompts));
  prompts.select(vscode.window.activeTerminal);
  context.subscriptions.push(...terminalList.commands(provider),
    vscode.window.onDidOpenTerminal(t => {
      terminalTrace.open(t, 'open');
      provider.pushTerminals();
    }),
    vscode.window.onDidCloseTerminal(t => {
      const exit = t.exitStatus;
      terminalTrace.write('close', t, { reason: vscode.TerminalExitReason?.[exit?.reason] ?? exit?.reason, code: exit?.code });
      deploymentWaits.delete(t.creationOptions?.env?.MINION_HQ_CODEX);
      terminalList.closed(t, provider);
      provider.pushTerminals();
    }),
    vscode.window.onDidChangeActiveTerminal(t => {
      terminalTrace.write('active', t, { from: terminalTrace.id(terminalList.active) });
      terminalList.activeChanged(t);
      prompts.select(t);
      provider.pushTerminals();
    }),
    { dispose: () => clearInterval(provider.terminalTimer) });
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.claude.new', arg => newClaudeSession(commandSource('claude.new', arg))));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.claude.newFable',
    arg => newClaudeSession(commandSource('claude.newFable', arg), undefined, ['--model', 'fable', '--effort', 'xhigh'])));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.codex.finish', () => provider.finishCodex()));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.codex.new',
    arg => openCodex(null, KYLIE, commandSource('codex.new', arg))));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.codex.continueNext', () =>
    provider.continueNextPr('codex')));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.codex.wait', toggleCodexWait));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.codex.minion', () => openCodex(null, '/home/azrael/vscode-minion-hq', 'codex.minion')));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.codex.business', () => openCodex(null, '/home/azrael/business-operations', 'codex.business')));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.claude.continueNext', arg =>
    provider.continueNextPr('auto', arg)));
  return prompts;
}

function activate(context) {
  if (context.logUri) serverLogs = path.dirname(path.dirname(context.logUri.fsPath));
  const provider = new StatsViewProvider();
  provider.terminalList = new TerminalList();
  provider.store = context.globalState;
  const prompts = registerTerminals(context, provider);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('scmDiffStats', provider));
  vscode.commands.executeCommand('scmDiffStats.focus', { preserveFocus: true });
  vscode.commands.executeCommand('setContext', 'scmDiffStats.loading', provider.loading);
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.loading', () => {}));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.refresh', () => provider.refresh()));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.collapseAll', () => provider.setExpansion('collapse')));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.expandAll', () => provider.setExpansion('expand')));
  vscode.commands.executeCommand('setContext', 'scmDiffStats.byPr', provider.byPr());
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.sortByPr', () => provider.sortByPr(true)));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.sortByGroup', () => provider.sortByPr(false)));
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(EMPTY_SCHEME, {
      provideTextDocumentContent: () => '',
    })
  );
  const revisionEmitter = new vscode.EventEmitter();
  context.subscriptions.push(revisionEmitter);
  context.subscriptions.push(vscode.workspace.registerFileSystemProvider(REVISION_SCHEME, {
    ...revisionFileSystem, onDidChangeFile: revisionEmitter.event,
  }, { isReadonly: true, isCaseSensitive: true }));

  const decoEmitter = new vscode.EventEmitter();
  context.subscriptions.push(
    vscode.window.registerFileDecorationProvider({
      onDidChangeFileDecorations: decoEmitter.event,
      provideFileDecoration(uri) {
        const f = provider.fileStats.get(uri.fsPath);
        if (!f || f.binary) return undefined;
        return { tooltip: `+${f.add} −${f.del}` };
      },
    })
  );

  const showSide = async (on) => {
    await provider.showSide(on);
    await syncRepos();
    provider.push();
  };
  vscode.commands.executeCommand('setContext', 'scmDiffStats.side', provider.side());
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.showSide', () => showSide(true)));
  context.subscriptions.push(vscode.commands.registerCommand('scmDiffStats.hideSide', () => showSide(false)));

  let timer;
  let discoveryPromise = null;
  let discoveryPending = false;
  const syncRepos = () => {
    discoveryPending = true;
    if (discoveryPromise) {
      return discoveryPromise;
    }
    discoveryPromise = Promise.resolve().then(async () => {
      while (discoveryPending) {
        discoveryPending = false;
        const paths = gitApi && gitApi.repositories.length
          ? gitApi.repositories.map((r) => r.rootUri.fsPath)
          : await workspaceRepos();
        provider.setRepos(await expandWorktrees(paths));
      }
    }).catch((error) => log('discovery: ' + error.message)).finally(() => {
      discoveryPromise = null;
      if (discoveryPending) {
        return syncRepos();
      }
    });
    return discoveryPromise;
  };
  const scheduleRefresh = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      provider.refresh().then(() => decoEmitter.fire(undefined));
    }, 700);
  };

  // every worktree of every known repo gets a row, even when it is not a
  // workspace folder (ci new creates worktrees without touching the workspace)
  const expandWorktrees = async (paths) => {
    const side = provider.side();
    if (side && fs.existsSync(path.join(SIDE.path, '.git'))) paths = [...paths, SIDE.path];
    const all = new Set(paths);
    const discovered = new Set();
    for (const p of paths) {
      if (discovered.has(p)) {
        continue;
      }
      const out = await git(p, ['worktree', 'list', '--porcelain']);
      discovered.add(p);
      for (const line of out.split('\n')) {
        if (line.startsWith('worktree ')) {
          const wt = line.slice(9).trim();
          if (wt && fs.existsSync(wt)) {
            all.add(wt);
            discovered.add(wt);
          }
        }
      }
    }
    const patterns = excludePatterns();
    return [...all].filter((p) => !excludedPath(p, patterns) && (side || !inSide(p)));
  };

  const wireGitApi = async () => {
    const gitExt = vscode.extensions.getExtension('vscode.git');
    if (!gitExt) return false;
    gitApi = (await gitExt.activate()).getAPI(1);
    context.subscriptions.push(gitApi.onDidOpenRepository((repo) => {
      context.subscriptions.push(repo.state.onDidChange(scheduleRefresh));
      syncRepos();
    }));
    context.subscriptions.push(gitApi.onDidCloseRepository(syncRepos));
    for (const repo of gitApi.repositories) {
      context.subscriptions.push(repo.state.onDidChange(scheduleRefresh));
    }
    return gitApi.repositories.length > 0;
  };

  const workspaceRepos = () => {
    const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    return Promise.all(
      folders.map(async (f) => ((await git(f, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true' ? f : null))
    ).then((rs) => rs.filter(Boolean));
  };

  wireGitApi().then(syncRepos);

  // worktrees outside the workspace get no git-extension change events;
  // a slow poll keeps their rows (and the land-readiness state) current
  const repoPoll = setInterval(() => {
    if (gitApi && gitApi.repositories.length) {
      const previous = provider.repos;
      syncRepos().then(() => {
        if (provider.repos === previous) {
          scheduleRefresh();
        }
      });
    } else {
      scheduleRefresh();
    }
  }, 15000);
  context.subscriptions.push({ dispose: () => clearInterval(repoPoll) });

  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(scheduleRefresh));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    // a changed exclude list changes which worktrees have rows at all
    if (e.affectsConfiguration('scmDiffStats.excludePaths')) syncRepos();
    else if (e.affectsConfiguration('scmDiffStats')) provider.refresh();
  }));

  // Until a scan writes the host's record, the record of this workspace stands in.
  const restore = readRestoreRecord() || context.workspaceState.get(RESTORE_KEY, []);
  const hosts = claimRestore() ? new Map() : null;
  if (hosts) {
    terminalsSettled().then(async () => {
      const tmux = await readTmuxState('claude');
      const marked = await markedTmuxSessions();
      for (const name of marked) log(`claude restore: ${name} is in a terminal that VS Code restored`);
      openShellTerminals();
      const disconnected = disconnectedHosts(hosts);
      restoreClaudeSessions(restore, tmux, marked, disconnected);
      restoreCodex(disconnected).catch(e => log('Codex restore: ' + e.message));
    });
  } else log('claude restore: another window restores');
  const attached = new Set(), activated = Date.now();
  const absent = new Map();
  let recording = false, tmux = NO_TMUX;
  const recordClaudeSessions = async () => {
    if (recording) return;
    recording = true;
    try {
      tmux = await readTmuxState('claude');
      endLeftTmuxAttaches(tmux);
      await mapTmuxTerminals(tmux);
      const stored = readRestoreRecord(), recorded = stored || [];
      const shown = await claudeTerminalSessions(tmux);
      prompts.rescan();
      const next = nextRestoreRecord(recorded, claudeSessions(tmux, shown), absent, Date.now(), shown);
      if (!stored || JSON.stringify(next) !== JSON.stringify(recorded)) {
        writeRestoreRecord(next);
        log('claude restore: recorded ' + (next.map((s) => s.id).join(', ') || 'no session'));
      }
    } catch (error) {
      log('claude restore: ' + error.message);
    } finally {
      recording = false;
    }
  };

  const scanProcesses = (hosts) => {
    const waits = [];
    const procs = agentProcesses(waits, hosts);
    provider.refreshQueue(procs);
    const logs = codexLogs(procs);
    prompts.loaded(procs, logs, waits);
    return { procs, logs };
  };
  scanProcesses(hosts);
  const agentPoll = setInterval(() => {
    const { procs, logs } = scanProcesses();
    const a = scanAgents(provider.repos, procs, logs, provider.terminalList?.panes);
    if (JSON.stringify(a) !== JSON.stringify(provider.agents)) {
      provider.agents = a;
      provider.push();
    }
    recordClaudeSessions();
    attachBackgroundSessions(attached, activated);
    takeUserRunRequests();
    takeSwitchRequests((agent, serial) => {
      const repo = provider.repos.find((r) => r.pr?.serial === serial);
      if (!repo) return log(`switch: PR ${serial} has no row`);
      Promise.resolve(agent === 'codex' ? openCodex(repo, KYLIE, 'switch') : openClaude(repo, 'switch'))
        .catch((error) => log('switch: ' + error.message));
    });
  }, 7000);
  context.subscriptions.push({ dispose: () => clearInterval(agentPoll) });
  // Each second, so that a terminal closes before Simon types into the agent view.
  const attachPoll = setInterval(() => endLeftTmuxAttaches(tmux), 1000);
  context.subscriptions.push({ dispose: () => clearInterval(attachPoll) });
  // A terminal that opens, or a command that starts in one, may be claude.
  const watch = claudeSessionWatch(recordClaudeSessions);
  context.subscriptions.push(watch, vscode.window.onDidOpenTerminal(watch.start),
    vscode.window.onDidCloseTerminal(closeClaudeTmux));
  if (vscode.window.onDidStartTerminalShellExecution) {
    context.subscriptions.push(vscode.window.onDidStartTerminalShellExecution(watch.start));
  }
}

function deactivate() {}

module.exports = { activate, deactivate };
