const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const manifest = require('../package.json');
const ids = ['a', 'b'].map(c => c.repeat(8) + '-1111-2222-3333-444444444444');
const plain = value => JSON.parse(JSON.stringify(value));
const record = payload => JSON.stringify({type:'event_msg', timestamp:'2026-12-17T15:00:00Z', payload}) + '\n';
const user = (text, turn_id, extra=[]) => record({type:'item_completed', turn_id,
  item:{type:'UserMessage',content:[{type:'text',text}, ...extra]}});

function fixture(t, clock = Date) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-prompts-'));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const files = ids.map(id => path.join(home, 'rollout-2026-12-17-' + id + '.jsonl'));
  const commands = [], posted = [], intervals = new Set();
  const vscode = {
    window: { terminals: [], createOutputChannel() {} },
    commands: { async executeCommand(...args) { commands.push(plain(args)); } },
  };
  const context = {
    module: {exports:{}}, Buffer, Date:clock, process:{env:{CODEX_HOME:home}},
    require: name => name === 'vscode' ? vscode : require(name),
    setInterval: fn => { intervals.add(fn); return fn; }, clearInterval: fn => intervals.delete(fn),
  };
  const api = vm.runInNewContext(source +
    '\n({ Prompts, PromptLog, promptFile, promptNames, StatsViewProvider, TerminalList, PROMPTS_VIEW, codexWait });', context);
  const provider = new api.StatsViewProvider();
  provider.terminalList = new api.TerminalList();
  provider.terminalList.readPanes = done => done();
  const panel = provider.prompts = new api.Prompts(provider);
  const view = { visible:true, webview:{
    postMessage(m) { posted.push(plain(m)); }, onDidReceiveMessage(handler) { this.receive = handler; }
  }, onDidChangeVisibility(handler) { this.change = handler; }, onDidDispose(handler) { this.dispose = handler; } };
  const terminals = files.map((file,i) => {
    const key = 'new-' + i;
    provider.terminalList.panes.set('-L minion-codex\n=' + key, {title:'shared',pid:i+1});
    return {creationOptions:{env:{MINION_HQ_CODEX:key}}};
  });
  panel.loaded([], new Map(files.map((f,i) => [f,i+1])));
  return {...api, context, window:vscode.window, commands, home, files, view, panel, posted, terminals, provider, intervals};
}

test('only Minion HQ Codex terminals reveal the secondary sidebar, without focus or a stale reveal', async t => {
  const { panel, commands, terminals, PROMPTS_VIEW } = fixture(t);
  const {views,viewsContainers} = manifest.contributes;
  const container = viewsContainers.secondarySidebar[0];
  assert.equal(views[container.id][0].id, PROMPTS_VIEW);
  const key = views[container.id][0].when;
  await panel.select(terminals[0]);
  assert.deepEqual(commands, [['setContext',key,true], [PROMPTS_VIEW + '.focus',{preserveFocus:true}]]);
  commands.length = 0;
  for (const term of [{creationOptions:{env:{MINION_HQ_CLAUDE_PR:'pr-7'}}}, {name:'bash'}, undefined]) {
    await panel.select(term);
    assert.deepEqual(commands.pop(), ['setContext',key,false]);
  }
  await Promise.all([panel.select(terminals[0]), panel.select({name:'Claude'})]);
  assert.ok(commands.every(([cmd]) => cmd === 'setContext'));
});

test('an exact pane process wins, shared servers require one exact current name', t => {
  const {files:[a,b], panel, promptNames, promptFile, home} = fixture(t);
  const index = path.join(home, 'session_index.jsonl');
  const cache = {};
  const rename = (i, thread_name) => fs.appendFileSync(index, JSON.stringify({id:ids[i],thread_name})+'\n');
  const pane = {pid:1, title:'⠹ Check invoice | kylie'};
  const resolve = () => promptFile(pane, panel.logs, promptNames(cache));
  assert.equal(resolve(), a);
  panel.loaded([{pid:7,server:true}], new Map([[a,7],[b,7]]));
  assert.equal(resolve(), null);
  rename(0,'Check invoices');
  assert.equal(resolve(), null, 'no prefix match');
  rename(1,'Check invoice');
  assert.equal(resolve(), b);
  rename(0,'Check invoice');
  assert.equal(resolve(), null, 'same title must not choose a neighbour');
  rename(1,'Renamed');
  assert.equal(resolve(), a);
  panel.loaded([],new Map([[a,9]]));
  assert.equal(resolve(), null, 'another terminal with a matching name');
});

test('a prompt of a script or of Minion HQ is automatic', async t => {
  const {PromptLog,files:[file]} = fixture(t);
  fs.writeFileSync(file, user('Work in /home/user/pr-7. You own this PR now.','t1')
    + user('I ran makemigrations in /home/user/pr-7:\n\nNo changes','t2') + user('I ran makemigrations','t3'));
  const {rows} = plain(await new PromptLog(file).read());
  assert.deepEqual(rows.map(r=>r.blocks?.map(b=>b.by)),[['auto'],['auto'],undefined]);
});

test('user input only, with multiline text, attachments, malformed and split records and no duplicates', async t => {
  const {PromptLog,files:[file]} = fixture(t);
  const log = new PromptLog(file);
  const line = Buffer.from(user('Grüezi\nsecond line','t2',[{type:'image'}]));
  const split = line.indexOf('ü') + 1;
  fs.writeFileSync(file, 'bad\n'+ JSON.stringify({type:'response_item',payload:{role:'user',content:'instructions'}})+'\n'
    + record({type:'item_completed',item:{type:'AgentMessage'}})
    + record({type:'user_message',message:'legacy'}) + record({type:'tool',output:user('quoted')}));
  fs.appendFileSync(file,line.subarray(0,split));
  const first = await log.read();
  assert.equal(first.reset,true);
  assert.deepEqual(plain(first.rows).map(r=>r.text),['legacy']);
  assert.equal(await log.read(),null);
  fs.appendFileSync(file,line.subarray(split));
  const next = await log.read();
  assert.equal(next.reset,false);
  assert.deepEqual(plain(next.rows).map(r=>r.text),['Grüezi\nsecond line\n[Image]']);
  assert.equal(await log.read(),null);
  fs.writeFileSync(file,user('new','t3'));
  const reset = await log.read();
  assert.equal(reset.reset,true);
  assert.deepEqual(plain(reset.rows).map(r=>r.text),['new']);
});

test('a pasted image comes from its file; a lost file leaves a mark', async t => {
  const {PromptLog,home,files:[file]} = fixture(t);
  const image = path.join(home,'codex-clipboard-a.JPG'), lost = path.join(home,'codex-clipboard-b.png');
  fs.writeFileSync(image,'bytes');
  const local = name => ({type:'local_image',path:name});
  fs.writeFileSync(file, user('[Image #1] both','t1',[local(image),local(lost)]) + user('','t2',[local(image)]));
  const uri = 'data:image/jpeg;base64,' + Buffer.from('bytes').toString('base64');
  assert.deepEqual(plain((await new PromptLog(file).read()).rows).map(r=>[r.text,r.images]),
    [['[Image #1] both\n[Image]',[uri]], ['',[uri]]]);
});

test('a revert drops all user inputs of the reverted turn and renumbers its replacement', async t => {
  const {PromptLog,files:[file]} = fixture(t);
  const log = new PromptLog(file);
  fs.writeFileSync(file,user('first','one') + user('second','two') + user('steer','two'));
  await log.read();
  fs.appendFileSync(file,record({type:'thread_rolled_back',num_turns:1}) + user('replacement','three'));
  const update = await log.read();
  assert.equal(update.reset,true);
  assert.deepEqual(plain(update.rows).map(r=>r.text),['first','replacement']);
});

const frame = (body, state = '%17 1 codex 1 0 shared') =>
  state + '\n' + body + '\n\n\x1b[1m›\x1b[0m unsent draft\n';
const latest = frame('› Ok\n  answer\n\n› last\n  answer');
const first = frame('  OpenAI Codex\n\n\x1b[1;2m› \x1b[0mOk\n  answer\n  ↓ Back to bottom · esc');
const next = frame('› Ok\n  answer\n\n› two lines\n  second\n\n› Ok\n  ↓ Back to bottom · esc');

async function jumpFixture(t) {
  const { context, panel, terminals, window, files, view, posted } = fixture(t);
  const screens = [], sent = [], notices = [], focused = [];
  context.setTimeout = done => done();
  context.agentExecutable = cmd => cmd;
  context.readOut = async (cmd, args) => {
    assert.equal(cmd, 'tmux');
    assert.deepEqual(plain(args.slice(0, 2)), ['-L','minion-codex']);
    if (args[2] === 'display-message') {
      assert.equal(args[5], '=new-0:');
      assert.deepEqual(plain(args.slice(-4)), ['capture-pane','-ep','-t','=new-0:']);
      assert.ok(screens.length, 'unexpected capture');
      return screens.shift();
    }
    assert.deepEqual(plain(args.slice(2, 5)), ['send-keys','-t','%17']);
    sent.push(plain(args.slice(5)));
    return '';
  };
  window.showInformationMessage = message => notices.push(message);
  window.activeTerminal = terminals[0];
  terminals[0].show = preserveFocus => focused.push(preserveFocus);
  fs.writeFileSync(files[0], record({type:'user_message',message:'Ok'}) + user('two lines\nsecond','b')
    + user('Ok','c') + user('last','d'));
  panel.resolveWebviewView(view);
  await panel.select(terminals[0]);
  await t.waitFor(() => assert.equal(posted.at(-1).rows.length,4));
  const ids = posted.at(-1).rows.map(row => row.uuid);
  return { panel, ids, screens, sent, notices, focused, window, terminals, view, files };
}

test('a Codex jump counts duplicate prompts once, skips the pinned header and never sends prompt text', async t => {
  const {panel, ids, screens, sent, notices, focused} = await jumpFixture(t);
  assert.equal(new Set(ids).size, 4);
  screens.push(latest, first, first, next, frame('› two lines second\n\n› Ok\n  answer\n  ↓ Back to bottom · esc'));
  await panel.jump(ids[2]);
  assert.deepEqual(sent, [['C-Home'], ['PageDown'], ['-N','4','-l','\x1b[<65;3;3M']]);
  screens.push(first, latest);
  await panel.jump(ids[3]);
  assert.deepEqual(sent.at(-1), ['C-End']);
  screens.push(latest);
  await panel.jump(ids[3]);
  assert.equal(sent.length, 4);
  assert.deepEqual(focused, [undefined, undefined, undefined]);
  assert.deepEqual(notices, []);
});

test('a click cannot jump to an old row, a shell, a dialog or a replacement pane', async t => {
  const {panel, ids, screens, sent, notices, focused, files, view} = await jumpFixture(t);
  fs.appendFileSync(files[0], record({type:'thread_rolled_back', num_turns:1}) + user('replacement','d'));
  await panel.refresh();
  view.webview.receive({jump:ids[3]});
  view.webview.receive({jump:'untrusted'});
  assert.deepEqual(focused, []);
  screens.push(frame('one\ntwo\nthree','%17 1 bash 1 0 shared'), '%17 1 codex 1 0 shared\nquestion\n',
    frame('one\ntwo\nthree','%18 2 codex 1 0 shared'), null);
  for (let i = 0; i < 4; i++) await panel.jump(ids[0]);
  assert.deepEqual(sent, []);
  assert.equal(notices.length,4);
});

test('a terminal switch or another click cancels pending Codex navigation', async t => {
  const {panel, ids, screens, sent, notices, window, terminals} = await jumpFixture(t);
  screens.push(latest, latest, latest);
  await Promise.all([panel.jump(ids[0]), panel.jump(ids[3])]);
  const pending = panel.jump(ids[0]);
  window.activeTerminal = terminals[1];
  await pending;
  assert.deepEqual(sent, []);
  assert.deepEqual(notices, []);
});

test('a delayed read cannot show an earlier terminal, or leak into Claude', async t => {
  const {panel, files, terminals, view, posted} = fixture(t);
  fs.writeFileSync(files[0],user('old','one'));
  fs.writeFileSync(files[1],user('current','two'));
  panel.view = view;
  await panel.select(terminals[0]);
  await panel.select(terminals[1]);
  await t.waitFor(() => assert.ok(posted.some(m=>m.rows.length)));
  assert.deepEqual(posted.flatMap(m=>m.rows).map(r=>r.text),['current']);
  const pending = panel.refresh();
  await panel.select({name:'Claude'});
  await pending;
  assert.deepEqual(posted.at(-1).rows,[]);
  assert.equal(panel.log,null);
});

test('two visible views share one timer, no reads after hiding both, re-open restores the list', async t => {
  const {provider, panel, terminals, view, files, posted, intervals} = fixture(t);
  fs.writeFileSync(files[0],user('first','t1'));
  const stats = provider.view = {visible:true,webview:{postMessage(){}}};
  provider.watchTerminals(stats);
  panel.resolveWebviewView(view);
  assert.equal(intervals.size,1);
  assert.deepEqual(plain(view.webview.options.localResourceRoots),[]);
  assert.match(view.webview.html,/default-src 'none'/);
  await panel.select(terminals[0]);
  await t.waitFor(() => assert.ok(posted.some(m=>m.rows.length)));
  stats.visible = false;
  provider.updateTerminalWatch();
  assert.equal(intervals.size,1);
  view.visible = false;
  view.change();
  assert.equal(intervals.size,0);
  assert.equal(panel.log,null);
  posted.length = 0;
  view.visible = true;
  view.change();
  view.webview.receive('ready');
  await t.waitFor(() => assert.ok(posted.some(m=>m.rows.length)));
  assert.deepEqual(posted.at(-1).rows.map(r=>r.text),['first']);
  view.dispose();
  assert.equal(intervals.size,0);
});

test('a subagent log never supplies prompts even if it is the only open log', async t => {
  const {PromptLog, files:[file]} = fixture(t);
  const header = JSON.stringify({type:'session_meta',payload:{source:{subagent:{}},thread_source:'subagent'}});
  fs.writeFileSync(file,header+'\n'+user('task for the child','t1'));
  const log = new PromptLog(file);
  assert.deepEqual(plain((await log.read()).rows),[]);
});

test('new and restored panes keep their pid, path and tabs in the title', async t => {
  const {provider, terminals} = fixture(t);
  const list = provider.terminalList;
  const context = {
    module: {exports:{}}, Buffer, process,
    require: name => name === 'vscode' ? {window:{terminals}} : name === 'child_process'
      ? {execFile(file, args, options, done) {
          assert.match(args.at(-1), /#\{pane_pid\}/);
          done(null,'new-0\t%0\t11:123\t/home/user\tA\tB\nnew-1\t%4\t11:456\t/home/user\tAgain\n');
        }} : require(name)
  };
  const {TerminalList} = vm.runInNewContext(source+'\nagentExecutable = x => x; ({ TerminalList })',context);
  const active = new TerminalList();
  await new Promise(done => active.readPanes(done));
  assert.deepEqual(plain(active.panes.get('-L minion-codex\n=new-0')), {pid:123,cwd:'/home/user',title:'A\tB'});
  assert.equal(active.panes.get('-L minion-codex\n=new-1').pid,456);
  assert.deepEqual(plain(active.paneOf(terminals[0])),plain(list.paneOf(terminals[0])));
});

test('a Codex PR wait follows the target and ends with the helper', t => {
  const {codexWait, home, panel, files, provider, terminals} = fixture(t);
  const list = provider.terminalList;
  const pane = list.panes.get('-L minion-codex\n=new-0');
  pane.title = '⠙ pr-1778 goodsin (->pr-1752) [checks outdated]... | kylie';
  const second = list.panes.get('-L minion-codex\n=new-1');
  second.title = '⠙ Assess PR-1752 deployment safety | kylie';
  const index = path.join(home, 'session_index.jsonl');
  const rename = (i, thread_name) => fs.appendFileSync(index, JSON.stringify({id:ids[i],thread_name})+'\n');
  rename(0, 'pr-1778 goodsin (->pr-1752) [checks outdated] piece code seasons');
  rename(1, 'Assess PR-1752 deployment safety');
  const titles = path.join(home, 'session-titles');
  fs.mkdirSync(titles);
  fs.writeFileSync(path.join(titles, ids[0]), 'pr-1778: piece code seasons');
  const marks = () => terminals.map(term => list.look(term).label[0]);
  const scan = (waits, shared=true) => panel.loaded(shared ? [{pid:7,server:true}] : [],
    new Map(files.map((file,i) => [file, shared ? 7 : i+1])), waits, titles);
  const script = '/home/azrael/kylie/.agents/skills/wait/scripts/wait.py';
  const target = path.join(home, 'pr-1752');
  fs.mkdirSync(target);
  const env = path.join(home,'environ');
  fs.writeFileSync(env, 'OTHER=a\0CODEX_THREAD_ID=' + ids[0] + '\0');
  const wait = (args, file=env) => codexWait(['python3','-I',...args], file, home);
  assert.equal(wait([script, '1752', '2']), null);
  assert.equal(wait(['other.py', '1752']), null);
  assert.equal(wait([script, '../1752']), null);
  assert.equal(wait([script, '17520']), null, 'no remaining worktree');
  assert.equal(wait([script, '1752'], env + '.missing'), null);
  const first = wait([script, '1752']);
  const row = {pr:{serial:1752, status:'checks-outdated'}};
  provider.data.set(target, row);
  rename(1, 'pr-1778 goodsin (->pr-1752) [wip] piece code seasons');
  scan([first]);
  assert.deepEqual(marks(), ['⏰','⠙'], 'a subagent inherits the PR name but does not own its terminal');
  assert.equal(list.look(terminals[0]).wait, 'PR 1752');
  fs.writeFileSync(path.join(titles, ids[1]), 'pr-1778: second owner');
  scan([first]);
  assert.deepEqual(marks(), ['⠙','⠙'], 'two registered owners are ambiguous');
  assert.equal(list.look(terminals[0]).wait, undefined);
  fs.unlinkSync(path.join(titles, ids[1]));
  rename(1, 'Assess PR-1752 deployment safety');
  scan([first]);
  assert.deepEqual(marks(), ['⏰','⠙']);
  assert.equal(list.idle(terminals[0]), false);
  fs.writeFileSync(path.join(target,'status_ready'), '');
  scan([wait([script, 'pr-1752'])]);
  assert.deepEqual(marks(), ['⏰','⠙'], 'an outdated check overrides the old ready marker');
  row.pr.status = 'ready-to-land';
  scan([first]);
  assert.equal(list.look(terminals[0]).label, '◆ ' + pane.title.slice(2));
  assert.equal(list.look(terminals[0]).wait, undefined);
  assert.deepEqual(marks(), ['◆','⠙']);
  assert.equal(list.idle(terminals[0]), true);
  row.pr.status = 'testing';
  fs.writeFileSync(env, 'CODEX_THREAD_ID=' + ids[1] + '\0');
  scan([first, wait([script, '1752'])]);
  assert.deepEqual(marks(), ['⏰','⏰'], 'both terminals can wait for the same PR');
  scan([wait([script, '1752'])]);
  assert.deepEqual(marks(), ['⠙','⏰']);
  rename(0, 'Assess PR-1752 deployment safety');
  scan([wait([script, '1752'])]);
  assert.deepEqual(marks(), ['⠙','⠙'], 'ambiguous shared name');
  scan([wait([script, '1752'])], false);
  assert.deepEqual(marks(), ['⠙','⏰'], 'a dedicated pane has a unique process');
  scan([]);
  assert.deepEqual(marks(), ['⠙','⠙'], 'work continues after landing');
  second.title = 'Assess PR-1752 deployment safety | kylie';
  scan([wait([script, '1752'])], false);
  assert.deepEqual(marks(), ['⠙','◆'], 'idle after cancellation even before the next process scan');
});

function waitFixture(t) {
  let now = Date.parse('2026-12-17T15:00:00Z');
  const f = fixture(t, class extends Date { static now() { return now; } });
  const {provider, panel, window, files, terminals, intervals} = f;
  const list = provider.terminalList;
  window.terminals = terminals;
  const pane = list.panes.get('-L minion-codex\n=new-0');
  pane.title = '⠙ pr-1778 goodsin (->pr-1752) [checks outdated]... | kylie';
  const target = '/home/azrael/kylie-worktrees/pr-1752';
  const row = {pr:{serial:1752, status:'checks-outdated'}};
  provider.data.set(target, row);
  const stats = {visible:true, webview:{postMessage(){}}};
  provider.view = stats;
  provider.watchTerminals(stats);
  const tick = () => [...intervals][0]();
  const mark = () => list.look(terminals[0]).label[0];
  const add = line => { fs.appendFileSync(files[0], line); tick(); return mark(); };
  return {...f, target, row, pane, stats, tick, mark, add, advance(ms) { now += ms; }};
}

test('the next visible tick shows a wait for the registered PR owner before any helper scan', t => {
  const {panel, files, home, add, tick, mark, row, target, intervals, advance, provider} = waitFixture(t);
  const titles = path.join(home, 'session-titles');
  fs.mkdirSync(titles);
  fs.writeFileSync(path.join(titles,ids[0]), 'pr-1778: piece code seasons');
  const name = 'pr-1778 goodsin (->pr-1752) [checks outdated] piece code seasons';
  fs.writeFileSync(path.join(home,'session_index.jsonl'),
    ids.map(id => JSON.stringify({id, thread_name:name})).join('\n'));
  const scan = waits => panel.loaded([{pid:7, server:true}], new Map(files.map(file => [file, 7])), waits, titles);
  scan([]);
  assert.equal(add(record({type:'task_started'})), '⠙');
  const prompt = user('$wait 1752', 'one', [{type:'skill', name:'wait'}]);
  assert.equal(add(prompt.slice(0,-3)), '⠙');
  assert.equal(add(prompt.slice(-3)), '⏰');
  assert.equal(provider.terminals()[0].wait, 'PR 1752');
  assert.equal(intervals.size, 1);
  advance(7000);
  scan([]);
  assert.equal(mark(), '⏰', 'a scan before the launch must not clear the clock');
  scan([[ids[0],target]]);
  advance(30000);
  assert.equal(add(user('new input','one')), '⏰', 'a live helper owns the clock');
  row.pr.status = 'ready-to-land';
  tick();
  assert.equal(mark(), '◆');
  scan([]);
  assert.equal(mark(), '⠙', 'resumes on helper exit');
  assert.equal(provider.terminals()[0].wait, undefined);
});

test('an early clock ends on failure, cancellation, rollback, a new prompt or timeout', t => {
  const {add, tick, mark, advance, row, panel, files, target} = waitFixture(t);
  const wait = user('$wait pr-1752', 'one');
  for (const stop of [record({type:'task_complete'}), record({type:'turn_aborted'}),
    record({type:'thread_rolled_back',num_turns:1}), record({type:'task_started'}),
    user('keep going','two'), record({type:'item_completed',item:{type:'CommandExecution',
      command:['python3','-I','/home/azrael/kylie/.agents/skills/wait/scripts/wait.py','1752'],status:'failed'}})]) {
    assert.equal(add(wait), '⏰');
    assert.equal(add(stop), '⠙');
  }
  assert.equal(add(record({type:'user_message',message:'/wait 1752'})), '⏰');
  row.pr.status = 'ready-to-land';
  tick();
  assert.equal(mark(), '◆');
  advance(30000);
  tick();
  assert.equal(mark(), '⠙');
  assert.equal(add(wait), '⠙', 'a stale prompt cannot restart the clock');
  panel.loaded([],new Map([[files[0],1]]),[[ids[0],target]]);
  assert.equal(mark(), '◆', 'a late helper still sets the confirmed mark');
});

test('only an exact human wait for a current PR starts a clock in a visible, busy pane', t => {
  const {add, tick, stats, pane, mark, panel, files, target, provider} = waitFixture(t);
  for (const text of ['!wait 1752', 'try $wait 1752', '$wait 1752?', '$wait 1752 2', '$wait 9999']) {
    assert.equal(add(user(text,'one')), '⠙');
  }
  assert.equal(add(user('$wait 1752','one',[{type:'image'}])), '⠙');
  assert.equal(add(record({type:'tool',output:user('$wait 1752','one')})), '⠙');
  const wait = user('$wait 1752','one');
  const title = pane.title;
  pane.title = title.slice(2);
  assert.equal(add(wait), '◆');
  stats.visible = false;
  pane.title = title;
  tick();
  assert.equal(mark(), '⠙');
  stats.visible = true;
  tick();
  assert.equal(mark(), '⏰');
  const scan = waits => panel.loaded([],new Map([[files[0],1]]),waits);
  scan([[ids[0],target]]);
  scan([]);
  assert.equal(mark(), '⠙', 'an unexpired prompt cannot revive an ended wait');
  assert.equal(add(wait), '⠙', 'a duplicate from before confirmation is ignored');
  provider.data.delete(target);
  tick();
  assert.equal(mark(), '⠙');
});
