const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const sourcePath = process.env.MINION_TEST_SOURCE || path.join(__dirname, '..', 'extension.js');
const source = fs.readFileSync(sourcePath, 'utf8');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-readiness-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'pr-7');
  fs.mkdirSync(path.join(repo, 'docs/PR_7'), { recursive: true });
  const state = path.join(root, '.ci');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'pr-7.slug'), 'clear-review-status');
  const report = { status: 'ready to land', checks: 'checks passed', review: 'agent sign-off current',
    issues: [], next: 'User: scripts/ci land 7', operator_steps: [] };
  const calls = [];
  let failure = null, raw;
  const api = vm.runInNewContext(source + `
    landedSerials = async () => new Set();
    git = async (_, args) => args.join(' ') === 'rev-parse --abbrev-ref HEAD' ? 'pr-7' : '';
    ({ collectCi, collectPr, collectRepo, getHtml });
  `, {
    module: { exports: {} }, process, Buffer,
    require: (name) => {
      if (name === 'vscode') return { window: { createOutputChannel: () => ({}) },
        workspace: { getConfiguration: () => ({ get: (_, fallback) => fallback }) }, Uri: { file: (value) => value } };
      if (name === 'child_process') return { execFile(command, args, options, callback) {
        calls.push({ command, args: Array.from(args), options });
        callback(failure, raw === undefined ? JSON.stringify(report) : raw);
      } };
      return require(name);
    },
  });
  return { ...api, repo, report, calls,
    fail: (error) => { failure = error; }, raw: (value) => { raw = value; },
    collect: () => api.collectCi(repo, 'pr-7') };
}

test('a PR row carries the agent estimate from its working tree and ignores a malformed one', async (t) => {
  const f = fixture(t);
  const file = path.join(f.repo, 'docs/PR_7/cx_estimate.json');
  assert.equal((await f.collectPr(f.repo, 'master', new Set(), null)).estimate, null);
  fs.writeFileSync(file, JSON.stringify({ cx: 6, prompt: ' 2026-10-19 10:12 ', reason: 'x'.repeat(400) }));
  const pr = await f.collectPr(f.repo, 'master', new Set(), null);
  assert.deepEqual(JSON.parse(JSON.stringify(pr.estimate)), { cx: 6, prompt: '2026-10-19 10:12', reason: 'x'.repeat(300) });
  for (const bad of ['{', JSON.stringify({ cx: 2.5 }), JSON.stringify({ cx: '6' }), 'null']) {
    fs.writeFileSync(file, bad);
    assert.equal((await f.collectPr(f.repo, 'master', new Set(), null)).estimate, null, bad);
  }
});

function issue(status, detail, action) {
  return { status, detail, owner: 'Agent', action };
}

test('missing sign-off is named instead of the generic verification warning', async (t) => {
  const f = fixture(t);
  f.report.status = f.report.review = 'agent sign-off missing';
  f.report.issues = [issue('agent sign-off missing', 'missing docs/PR_7/completion.json', 'record focused review evidence')];
  const result = await f.collect();
  assert.equal(result.state, 'agent-sign-off-missing');
  assert.equal(result.statusLabel, 'agent sign-off missing');
  assert.equal(result.checkLabel, 'checks passed');
  assert.match(result.reason, /Agent: record focused review evidence/);
  assert.doesNotMatch(result.reason, /verification needed/);
});

test('current CI readiness is used without a hard-coded proof policy', async (t) => {
  const f = fixture(t);
  const result = await f.collect();
  assert.equal(result.state, 'ready-to-land');
  assert.equal(result.reviewLabel, 'agent sign-off current');
  const identity = await f.collectPr(f.repo, 'master', new Set(), result);
  assert.equal(identity.status, 'ready-to-land');
  assert.equal(identity.statusLabel, 'ready to land');
  const call = f.calls[0];
  assert.equal(call.command, '/home/azrael/kylie/env/bin/python');
  assert.deepEqual(call.args.slice(0, 3), ['-I', '-B', '-c']);
  assert.match(call.args[3], /\/home\/azrael\/kylie\/scripts\/ci/);
  assert.match(call.args[3], /ci\.pr_status\(/);
  assert.equal(call.args[4], f.repo);
  assert.equal(call.options.env.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(call.options.timeout, 5000);
});

test('outdated checks do not hide missing sign-off or its next action', async (t) => {
  const f = fixture(t);
  f.report.status = f.report.checks = 'checks outdated';
  f.report.review = 'agent sign-off missing';
  f.report.issues = [issue('checks outdated', 'master moved', 'scripts/ci test 7'),
    issue('agent sign-off missing', 'completion record missing', 'record the review')];
  const result = await f.collect();
  assert.equal(result.state, 'checks-outdated');
  assert.match(result.reason, /master moved/);
  assert.match(result.reason, /Agent: scripts\/ci test 7/);
  assert.match(result.reason, /completion record missing/);
  assert.match(result.reason, /Agent: record the review/);
});

test('CI review, failure and work states retain their exact descriptions', async (t) => {
  const f = fixture(t);
  for (const status of ['agent review outdated', 'agent sign-off incomplete', 'agent sign-off outdated',
    'agent documentation incomplete', 'checks failed', 'checks missing', 'wip', 'blocked: awaiting choice']) {
    f.report.status = status;
    f.report.issues = [issue(status, 'Concrete reason', 'Concrete next action')];
    const result = await f.collect();
    assert.equal(result.statusLabel, status);
    assert.equal(result.state, status.split(':')[0].replaceAll(' ', '-'));
  }
});

test('later operator actions remain separate from completed PR work', async (t) => {
  const f = fixture(t);
  f.report.operator_steps = ['Install the reviewed service units after landing'];
  const result = await f.collect();
  assert.equal(result.state, 'ready-to-land');
  assert.match(result.reason, /Operator after landing: Install/);
});

test('unavailable, timed out and malformed reports cannot imply readiness', async (t) => {
  const f = fixture(t);
  for (const error of [new Error('missing runtime'), { killed: true }]) {
    f.fail(error);
    const result = await f.collect();
    assert.equal(result.state, 'status-unavailable');
    assert.match(result.reason, /Agent: inspect CI status/);
  }
  f.fail(null);
  for (const raw of ['{', 'null', '[]', '{}', JSON.stringify({ ...f.report, issues: [null] }),
    JSON.stringify({ ...f.report, display_label: { text: 'Invalid' } })]) {
    f.raw(raw);
    assert.equal((await f.collect()).state, 'status-unavailable');
  }
});

test('testing overrides obsolete readiness labels', async (t) => {
  const f = fixture(t);
  f.report.status = 'agent sign-off missing';
  f.report.display_label = 'Manual label';
  const result = await f.collectRepo(f.repo, new Set([7]));
  assert.equal(result.ci.state, 'testing');
  assert.equal(result.pr.status, 'testing');
  assert.equal(result.pr.statusLabel, undefined);
  assert.equal(result.pr.customLabel, 'Manual label');
});

test('rendered rows show one task marker with check, review and action details', (t) => {
  const f = fixture(t);
  const root = { innerHTML: '' };
  let receive;
  const script = f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({}), postMessage() {} }),
    document: { getElementById: () => root, addEventListener() {} },
    window: { addEventListener: (_, handler) => { receive = handler; } },
  });
  for (const state of ['ready-to-land', 'wip', 'blocked', 'checks-outdated', 'checks-failed',
    'agent-sign-off-missing', 'agent-review-outdated', 'status-unavailable', 'testing', 'landed']) {
    const label = state === 'agent-sign-off-missing' ? 'agent sign-off missing' : state.replaceAll('-', ' ');
    receive({ data: { type: 'data', repos: [{
      repoPath: f.repo, name: 'pr-7', branch: 'pr-7', totals: { add: 0, del: 0 },
      staged: [], unstaged: [], untracked: [], commits: [],
      pr: { serial: 7, status: state, statusLabel: label, label: 'Requested change', reason: 'Agent: record <review>' },
      ci: { serial: 7, state, checkLabel: 'Checks passed', reviewLabel: 'Agent review current' },
    }] } });
    assert.ok(root.innerHTML.includes(state === 'ready-to-land'
      ? '[<span class="long">ready to land</span><span class="short">land</span>]' : '[' + label + ']'));
    const visible = root.innerHTML.replace(/<[^>]*>/g, '');
    assert.ok(!visible.includes('Checks passed'), 'check details must not form a second visible status');
    const markers = [...root.innerHTML.matchAll(/<span class="prst [^"]+" title="([^"]*)">/g)];
    assert.equal(markers.length, 1);
    const tooltip = markers[0][1];
    if (state === 'landed' || state === 'testing') {
      assert.doesNotMatch(tooltip, /Agent: record|Checks passed/);
    } else {
      assert.match(tooltip, /Agent: record &lt;review&gt;/);
      assert.match(tooltip, /Checks passed/);
      assert.match(tooltip, /Agent review current/);
    }
    assert.doesNotMatch(root.innerHTML, /<button\b|<input\b/);
  }
});


test('manual labels render separately before readiness and retain its actions', async (t) => {
  const f = fixture(t);
  const root = { innerHTML: '' };
  let receive;
  const script = f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({}), postMessage() {} }),
    document: { getElementById: () => root, addEventListener() {} },
    window: { addEventListener: (_, handler) => { receive = handler; } },
  });
  f.report.display_label = 'Prüfung <tomorrow> & "later"';
  for (const status of ['ready to land', 'checks failed', 'blocked: awaiting input']) {
    f.report.status = status;
    f.report.issues = status === 'ready to land' ? [] : [issue(status, 'Concrete reason', 'Concrete next action')];
    const ci = await f.collect();
    assert.equal(ci.statusLabel, status);
    assert.equal(ci.customLabel, f.report.display_label);
    assert.equal(ci.state, status.split(':')[0].replaceAll(' ', '-'));
    const pr = await f.collectPr(f.repo, 'master', new Set(), ci);
    receive({ data: { type: 'data', repos: [{
      repoPath: f.repo, name: 'pr-7', branch: 'pr-7', totals: { add: 0, del: 0 },
      staged: [], unstaged: [], untracked: [], commits: [], pr, ci,
    }] } });
    const custom = '[Prüfung &lt;tomorrow&gt; &amp; &quot;later&quot;]';
    assert.ok(root.innerHTML.includes(custom));
    const shown = status === 'ready to land'
      ? '[<span class="long">ready to land</span><span class="short">land</span>]' : '[' + status + ']';
    assert.ok(root.innerHTML.includes(shown));
    assert.ok(root.innerHTML.indexOf(custom) < root.innerHTML.indexOf(shown));
    assert.ok(root.innerHTML.includes('<span class="name"><span class="pfx">pr-</span>7</span>'));
    assert.equal([...root.innerHTML.matchAll(/<span class="pr-custom-label"/g)].length, 1);
    assert.equal([...root.innerHTML.matchAll(/<span class="prst /g)].length, 1);
    assert.ok(root.innerHTML.includes(status === 'ready to land' ? f.report.next : 'Concrete next action'));
  }
  for (const status of ['testing', 'landed', 'deployed']) {
    const ci = await f.collect();
    const pr = await f.collectPr(f.repo, 'master', new Set([7]), ci);
    pr.status = status;
    receive({ data: { type: 'data', repos: [{
      repoPath: f.repo, name: 'pr-7', branch: 'pr-7', totals: { add: 0, del: 0 },
      staged: [], unstaged: [], untracked: [], commits: [], pr, ci,
    }] } });
    assert.match(root.innerHTML, /\[Prüfung &lt;tomorrow&gt; &amp; &quot;later&quot;\]<\/span><span class="prst /);
    assert.ok(root.innerHTML.includes('[' + status + ']'));
    const tooltip = root.innerHTML.match(/<span class="prst [^"]+" title="([^"]*)">/)[1];
    assert.doesNotMatch(tooltip, /Concrete next action|checks passed|agent sign-off current/);
  }
  f.report.display_label = '';
  const ci = await f.collect();
  assert.equal(ci.statusLabel, f.report.status);
  const pr = await f.collectPr(f.repo, 'master', new Set(), ci);
  receive({ data: { type: 'data', repos: [{
    repoPath: f.repo, name: 'pr-7', branch: 'pr-7', totals: { add: 0, del: 0 },
    staged: [], unstaged: [], untracked: [], commits: [], pr, ci,
  }] } });
  assert.doesNotMatch(root.innerHTML, /<span class="pr-custom-label"/);
  assert.ok(root.innerHTML.includes('[' + f.report.status + ']'));
});

test('a recorded origin PR renders before the custom label', async (t) => {
  const f = fixture(t);
  const root = { innerHTML: '' };
  let receive;
  const script = f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({}), postMessage() {} }),
    document: { getElementById: () => root, addEventListener() {} },
    window: { addEventListener: (_, handler) => { receive = handler; } },
  });
  const from = path.join(path.dirname(f.repo), '.ci', 'pr-7.from');
  f.report.display_label = 'waiting';
  for (const [value, origin] of [['5', 5], ['7', null], ['x', null], ['05', null]]) {
    fs.writeFileSync(from, value);
    const ci = await f.collect();
    const pr = await f.collectPr(f.repo, 'master', new Set(), ci);
    assert.equal(pr.origin, origin);
    receive({ data: { type: 'data', repos: [{
      repoPath: f.repo, name: 'pr-7', branch: 'pr-7', totals: { add: 0, del: 0 },
      staged: [], unstaged: [], untracked: [], commits: [], pr, ci,
    }] } });
    if (origin) {
      assert.match(root.innerHTML, /<span class="pr-origin">\(-&gt;<span class="pfx">pr-<\/span>5\)<\/span><span class="pr-custom-label"/);
    } else {
      assert.doesNotMatch(root.innerHTML, /pr-origin">/);
    }
  }
});

test('a recorded group reaches the PR row and a malformed one reads as none', async (t) => {
  const f = fixture(t);
  const file = path.join(path.dirname(f.repo), '.ci', 'pr-7.group');
  assert.equal((await f.collectPr(f.repo, 'master', new Set(), null)).group, '');
  for (const [value, group] of [['wawiData', 'wawiData'], [' invoice\n', 'invoice'], ['in voice', ''], ['Invoice', ''], ['x', '']]) {
    fs.writeFileSync(file, value);
    assert.equal((await f.collectPr(f.repo, 'master', new Set(), null)).group, group, value);
  }
  fs.writeFileSync(file, 'invoice');
  assert.equal((await f.collectRepo(f.repo)).group, 'invoice');
  const minion = path.join(path.dirname(f.repo), 'minion-x');
  fs.mkdirSync(minion);
  assert.equal((await f.collectRepo(minion)).group, 'minion');
});

test('a postponed mark reaches the PR row', async (t) => {
  const f = fixture(t);
  assert.equal((await f.collectPr(f.repo, 'master', new Set(), null)).postponed, false);
  assert.equal((await f.collectRepo(f.repo)).postponed, false);
  fs.writeFileSync(path.join(path.dirname(f.repo), '.ci', 'pr-7.postponed'), '');
  assert.equal((await f.collectPr(f.repo, 'master', new Set(), null)).postponed, true);
  assert.equal((await f.collectRepo(f.repo)).postponed, true);
});

test('open-PR conflicts render after the custom label and a malformed list is unavailable', async (t) => {
  const f = fixture(t);
  const root = { innerHTML: '' };
  let receive;
  const script = f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({}), postMessage() {} }),
    document: { getElementById: () => root, addEventListener() {} },
    window: { addEventListener: (_, handler) => { receive = handler; } },
  });
  f.report.display_label = 'waiting';
  for (const conflicts of [[802, 805], [], undefined]) {
    f.report.conflicts = conflicts;
    const ci = await f.collect();
    const pr = await f.collectPr(f.repo, 'master', new Set(), ci);
    receive({ data: { type: 'data', repos: [{
      repoPath: f.repo, name: 'pr-7', branch: 'pr-7', totals: { add: 0, del: 0 },
      staged: [], unstaged: [], untracked: [], commits: [], pr, ci,
    }] } });
    if (conflicts && conflicts.length) {
      assert.match(root.innerHTML, /\[waiting\]<\/span><span class="pr-conflicts" title="Text conflict with open PRs"><span class="long">conflicts <\/span><span class="short">c<\/span>802, 805<\/span><span class="prst/);
    } else {
      assert.doesNotMatch(root.innerHTML, /pr-conflicts"/);
    }
  }
  for (const conflicts of [[0], ['802'], 802]) {
    f.report.conflicts = conflicts;
    assert.equal((await f.collect()).state, 'status-unavailable');
  }
});
