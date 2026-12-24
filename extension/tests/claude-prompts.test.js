const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const id = n => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const SESSION = 'aaaaaaaa-1111-4222-8333-444444444444';

// One transcript row; each row follows the one before it unless parent says otherwise.
function transcript() {
  let n = 0, last = null;
  const row = (fields, parent = last) => {
    const uuid = id(++n);
    last = uuid;
    return JSON.stringify({ parentUuid: parent, uuid, timestamp: '2026-12-17T15:00:00Z', isSidechain: false, ...fields }) + '\n';
  };
  const prompt = (content, extra = {}, parent) =>
    row({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content }, ...extra }, parent);
  const reply = text => row({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  return { row, prompt, reply, uuid: k => id(k), get last() { return last; } };
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-prompts-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = '/home/user/kylie';
  const dir = path.join(home, '.claude', 'projects', '-home-user-kylie');
  const tasksDir = path.join(home, '.claude', 'kylie-waits');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  const file = path.join(dir, SESSION + '.jsonl');
  const commands = [], posted = [];
  const vscode = {
    window: { terminals: [], createOutputChannel() {}, tabGroups: { all: [{ viewColumn: 1 }, { viewColumn: 2 }] } },
    commands: { async executeCommand(...args) { commands.push(plain(args)); return { groups: [{}] }; } },
    ViewColumn: { Active: -1 }, Uri: { file: fsPath => ({ fsPath }) },
  };
  const context = {
    module: { exports: {} }, Buffer, process: { env: { HOME: home } },
    require: name => name === 'vscode' ? vscode : require(name),
    setInterval: fn => fn, clearInterval() {},
  };
  const api = vm.runInNewContext(source +
    '\n({ Prompts, ClaudePromptLog, briefingPrompt, claudePromptText, terminalSessions, StatsViewProvider, TerminalList });', context);
  const provider = new api.StatsViewProvider();
  provider.terminalList = new api.TerminalList();
  provider.terminalList.readPanes = done => done();
  const panel = provider.prompts = new api.Prompts(provider);
  panel.view = { visible: true, webview: { postMessage(m) { posted.push(plain(m)); } } };
  const terminal = { name: 'claude' };
  const session = { id: SESSION, cwd, started: Date.parse('2026-12-17T14:00:00Z') };
  const writeTasks = (at, tasks) => fs.writeFileSync(path.join(tasksDir, SESSION + '.tasks.json'), JSON.stringify({ at, tasks }));
  return { ...api, home, file, commands, posted, panel, terminal, session, writeTasks };
}

// The view of the panel; gives the function that a message of its page calls.
function messages(panel) {
  let receive;
  panel.resolveWebviewView({ visible: true, onDidChangeVisibility() {}, onDidDispose() {},
    webview: { postMessage() {}, onDidReceiveMessage(handler) { receive = handler; } } });
  return receive;
}

const texts = update => plain(update.rows).map(r => r.text);

test('only the prompts of the person, as typed, without the blocks that Claude Code adds', async t => {
  const { ClaudePromptLog, file } = fixture(t);
  const tr = transcript();
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'summary', summary: 'a row without uuid' }) + '\n',
    tr.prompt('First\nsecond line<system-reminder>context</system-reminder>'),
    tr.reply('Answer'),
    tr.prompt([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }], { origin: undefined }),
    tr.prompt('<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } }),
    tr.prompt('Another session sent a message', { origin: { kind: 'peer' }, isMeta: true }),
    tr.prompt('<command-message>postpone</command-message>\n<command-name>/postpone</command-name>\n<command-args>471</command-args>'),
    tr.prompt('<local-command-stdout>(no content)</local-command-stdout>'),
    tr.prompt('I ran makemigrations', { origin: { kind: 'plugin', asUser: true } }),
    tr.prompt('The kylie-pr plugin sent a message', { origin: { kind: 'plugin' } }),
    tr.prompt([{ type: 'text', text: 'Look [Image #1]' }, { type: 'image', source: {} }]),
    tr.prompt('\n\n<pasted_content id="7861">\nlog line\n</pasted_content>'),
    tr.prompt('<bash-input>git status</bash-input>'),
    tr.prompt('Summary of the earlier conversation', { isCompactSummary: true }),
    tr.prompt('A subagent task', { isSidechain: true }),
    'not json\n',
  ].join(''));
  const update = await new ClaudePromptLog(file).read();
  assert.equal(update.reset, true);
  assert.deepEqual(texts(update), ['First\nsecond line', '/postpone 471', 'I ran makemigrations',
    'Look [Image #1]', 'log line', '! git status']);
});

test('a prompt carries its pasted images, and a click opens one in the floating window', async t => {
  const { ClaudePromptLog, file, panel, commands } = fixture(t);
  const tr = transcript();
  const bytes = require('node:crypto').randomBytes(24), data = bytes.toString('base64');
  const image = media_type => ({ type: 'image', source: { type: 'base64', media_type, data } });
  fs.writeFileSync(file, tr.prompt([{ type: 'text', text: '[Image #1] look' }, image('image/png'), image('image/jpeg')])
    + tr.prompt([image('image/webp')]) + tr.prompt([{ type: 'text', text: 'vector' }, image('image/svg+xml')]) + tr.prompt('none'));
  const { rows } = plain(await new ClaudePromptLog(file).read());
  assert.deepEqual(rows.map(r => [r.text, r.images]), [
    ['[Image #1] look', ['data:image/png;base64,' + data, 'data:image/jpeg;base64,' + data]],
    ['', ['data:image/webp;base64,' + data]], ['vector', []], ['none', []]]);

  const receive = messages(panel);
  receive({ image: 'file:///etc/passwd' });
  receive({ image: rows[0].images[0] });
  const opened = () => commands.filter(([name]) => name === 'vscode.open');
  await t.waitFor(() => assert.equal(opened().length, 1));
  const [, uri, column] = opened()[0];
  t.after(() => fs.rmSync(uri.fsPath, { force: true }));
  assert.equal(column, 2);
  assert.match(uri.fsPath, /\/minion-hq-prompts\/[0-9a-f]{16}\.png$/);
  assert.deepEqual(fs.readFileSync(uri.fsPath), bytes);
  assert.equal(fs.statSync(uri.fsPath).mode & 0o777, 0o600);
});

test('a click on a prompt names it in the jump file, then sends the jump key to its terminal', async t => {
  const { ClaudePromptLog, file, home, panel, terminal } = fixture(t);
  const tr = transcript(), jumpFile = path.join(home, '.local', 'state', 'minion-hq', 'jump'), calls = [];
  fs.mkdirSync(path.dirname(jumpFile), { recursive: true });
  fs.writeFileSync(file, tr.prompt('First') + tr.reply('Answer') + tr.prompt('Second'));
  panel.log = new ClaudePromptLog(file);
  const { rows } = plain(await panel.log.read());
  assert.deepEqual(rows.map(r => r.uuid), [tr.uuid(1), tr.uuid(3)]);
  panel.terminal = Object.assign(terminal, { show: focus => calls.push(['show', focus]),
    sendText: (...args) => calls.push([...args, fs.readFileSync(jumpFile, 'utf8')]) });
  const receive = messages(panel);
  receive({ jump: tr.uuid(2) });
  receive({ jump: '../other' });
  assert.deepEqual(calls, []);
  receive({ jump: tr.uuid(1) });
  assert.deepEqual(calls, [['show', undefined], ['\x1b[24;8~', false, tr.uuid(1)]]);
});

test('a prompt that Claude wrote for its fork shows which words the person typed', async t => {
  const { ClaudePromptLog, file } = fixture(t);
  const tr = transcript();
  const call = command => tr.row({ type: 'assistant', message: { role: 'assistant',
    content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command } }] } });
  const task = 'Open a PR for the «Sale» page.\n\nSimon chose B: «B. Mark first». He wrote: «the page is «slow» and I want it fast».\n\nScope: only the page.';
  const launch = texts => call(texts.map(text => "scripts/fork-session <<'FORK_PR_TASK'\n" + text + '\nFORK_PR_TASK').join('\n'));
  fs.writeFileSync(file, tr.prompt('[Image #1] Open a PR for the «Sale» page.\nPlease assess this.')
    + tr.prompt('the page is «slow»\nand I want it fast, soon') + tr.prompt('B')
    + launch(['Another task', task]) + tr.prompt(task) + tr.reply('a') + tr.prompt('Scope: only the page.'));
  const { rows } = plain(await new ClaudePromptLog(file).read());
  assert.deepEqual(rows.map(r => r.blocks?.map(b => b.by)), [undefined, undefined, undefined, ['person', 'agent'], undefined]);
  const [own, agent] = rows[3].blocks;
  assert.deepEqual(own.spans, [{ text: 'Open a PR for the «Sale» page.' }]);
  assert.deepEqual(agent.spans, [{ text: 'Simon chose B: «B. Mark first». He wrote: «' },
    { text: 'the page is «slow» and I want it fast', typed: true }, { text: '».\n\nScope: only the page.' }]);
});

test('the parent of a fork keeps its next prompt as typed', async t => {
  const { ClaudePromptLog, file } = fixture(t);
  const tr = transcript();
  fs.writeFileSync(file, tr.prompt('two PRs') + tr.row({ type: 'assistant', message: { role: 'assistant',
    content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: "scripts/fork-session <<'T'\nPart A\nT" } }] } })
    + tr.prompt('A'));
  const { rows } = plain(await new ClaudePromptLog(file).read());
  assert.deepEqual(rows.map(r => [r.text, r.blocks]), [['two PRs', undefined], ['A', undefined]]);
});

test('a prompt of a plugin, a script or Minion HQ is automatic', async t => {
  const { ClaudePromptLog, briefingPrompt, file } = fixture(t);
  const tr = transcript();
  const automatic = ['Automatically requested by `ci postland`: fix it.', briefingPrompt('7'), briefingPrompt('7', 'Codex')];
  fs.writeFileSync(file, tr.prompt('PR 7 has landed. Continue.', { origin: { kind: 'plugin', asUser: true } })
    + automatic.map(text => tr.prompt(text)).join('') + tr.prompt('PR 7 has landed, check it'));
  const { rows } = plain(await new ClaudePromptLog(file).read());
  assert.deepEqual(rows.map(r => r.blocks?.map(b => b.by)), [['auto'], ['auto'], ['auto'], ['auto'], undefined]);
});

test('a prompt typed while Claude works is a prompt; a notification in the queue is none', async t => {
  const { ClaudePromptLog, file } = fixture(t);
  const tr = transcript();
  const queued = (prompt, extra) => tr.row({ type: 'attachment',
    attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt, ...extra } });
  fs.writeFileSync(file, tr.prompt('one') + queued('two') + queued('from a session', { origin: { kind: 'peer' }, isMeta: true })
    + queued('done', { commandMode: 'task-notification', origin: { kind: 'task-notification' } }) + tr.reply('a') + tr.prompt('three'));
  assert.deepEqual(texts(await new ClaudePromptLog(file).read()), ['one', 'two', 'three']);
});

test('a rewind drops the prompts after the row it continues from; a compaction drops none', async t => {
  const { ClaudePromptLog, file } = fixture(t);
  const tr = transcript();
  fs.writeFileSync(file, tr.prompt('one') + tr.reply('a') + tr.prompt('two') + tr.reply('b') + tr.prompt('three'));
  const log = new ClaudePromptLog(file);
  assert.deepEqual(texts(await log.read()), ['one', 'two', 'three']);
  // The rewind continues from the reply to «one».
  fs.appendFileSync(file, tr.prompt('two again', {}, tr.uuid(2)));
  const rewound = await log.read();
  assert.equal(rewound.reset, true);
  assert.deepEqual(texts(rewound), ['one', 'two again']);
  fs.appendFileSync(file, tr.row({ type: 'system', subtype: 'compact_boundary', logicalParentUuid: tr.last }, null)
    + tr.prompt('summary', { isCompactSummary: true }) + tr.prompt('four'));
  const compacted = await log.read();
  assert.equal(compacted.reset, false);
  assert.deepEqual(texts(compacted), ['four']);
});

test('a session without a transcript shows no prompts until its first prompt', async t => {
  const { ClaudePromptLog, file } = fixture(t);
  const log = new ClaudePromptLog(file);
  assert.deepEqual(plain(await log.read()), { reset: true, rows: [], notice: 'No prompts yet.' });
  assert.equal(await log.read(), null);
  fs.writeFileSync(file, transcript().prompt('hello'));
  const first = await log.read();
  assert.equal(first.reset, true);
  assert.deepEqual(texts(first), ['hello']);
});

test('a Claude terminal shows its prompts and the background tasks of its last turn end', async t => {
  const { panel, terminal, session, terminalSessions, commands, posted, file, writeTasks } = fixture(t);
  fs.writeFileSync(file, transcript().prompt('hello'));
  await panel.select(terminal);
  assert.deepEqual(commands, [['setContext', 'scmDiffStats.promptsActive', false]], 'not found by a scan yet');
  terminalSessions.set(terminal, session);
  panel.rescan();
  await t.waitFor(() => assert.ok(posted.some(m => m.rows?.length)));
  assert.deepEqual(commands.slice(1), [['setContext', 'scmDiffStats.promptsActive', true]], 'a visible view takes no focus');
  assert.deepEqual(posted.flatMap(m => m.rows || []).map(r => r.text), ['hello']);
  await t.waitFor(() => assert.ok(posted.some(m => m.tasks)));
  assert.deepEqual(posted.at(-1), { tasks: { at: null, list: [] } }, 'no file: no background tasks');

  const at = session.started + 60000;
  writeTasks(at, [{ id: 'b1', type: 'shell', status: 'running', description: 'Wait for CI', command: 'scripts/ci test 7' },
    { id: 'a1', type: 'subagent', status: 'running', description: 'Review', agent_type: 'Explore' },
    { id: 'm1', type: 'monitor', status: 'running', description: 'Watch', server: 'easel', tool: 'chart' }]);
  posted.length = 0;
  await panel.refresh();
  assert.deepEqual(posted, [{ tasks: { at, list: [
    { type: 'shell', status: 'running', description: 'Wait for CI', detail: 'scripts/ci test 7' },
    { type: 'subagent', status: 'running', description: 'Review', detail: 'Explore' },
    { type: 'monitor', status: 'running', description: 'Watch', detail: 'easel chart' }] } }]);
  await panel.refresh();
  assert.equal(posted.length, 1, 'an unchanged snapshot is not sent again');

  writeTasks(session.started - 1, [{ id: 'b1', type: 'shell', status: 'running', description: 'old' }]);
  await panel.refresh();
  assert.deepEqual(posted.at(-1), { tasks: { at: null, list: [] } }, 'tasks of an earlier process ended with it');
});

test('a scan that finds another session or none selects the terminal again; Codex has no tasks', async t => {
  const { panel, terminal, session, terminalSessions, commands, posted } = fixture(t);
  terminalSessions.set(terminal, session);
  await panel.select(terminal);
  terminalSessions.set(terminal, { ...session, started: session.started + 1 });
  commands.length = 0;
  panel.rescan();
  assert.deepEqual(commands, [], 'the same session stays selected');
  terminalSessions.delete(terminal);
  panel.rescan();
  await t.waitFor(() => assert.deepEqual(commands.at(-1), ['setContext', 'scmDiffStats.promptsActive', false]));
  posted.length = 0;
  await panel.select({ creationOptions: { env: { MINION_HQ_CODEX: 'new-1' } } });
  assert.equal(posted[0].tasks, false);
  assert.match(posted[0].notice, /Codex/);
});
