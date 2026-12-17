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

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-prompts-'));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const files = ids.map(id => path.join(home, 'rollout-2026-12-17-' + id + '.jsonl'));
  const commands = [], posted = [], intervals = new Set();
  const vscode = {
    window: { terminals: [], createOutputChannel() {} },
    commands: { async executeCommand(...args) { commands.push(plain(args)); } },
  };
  const context = {
    module: {exports:{}}, Buffer, process:{env:{CODEX_HOME:home}},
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
  return {...api, commands, home, files, view, panel, posted, terminals, provider, intervals};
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
  fs.writeFileSync(path.join(titles, ids[1]), 'pr-1778: second owner');
  scan([first]);
  assert.deepEqual(marks(), ['⠙','⠙'], 'two registered owners are ambiguous');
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
