const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');

function fixture(t, folder = '/home/azrael/kylie') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const opened = [];
  const vscode = {
    window: { terminals: [], createOutputChannel: () => ({ appendLine() {} }) },
    workspace: { workspaceFolders: [{ uri: { fsPath: folder } }], getConfiguration: () => ({ get: () => '' }) },
  };
  const api = vm.runInNewContext(source + '\n({ StatsViewProvider, takeSwitchRequests });', {
    module: { exports: {} }, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, process,
    require: (name) => name === 'vscode' ? vscode : require(name),
  });
  new api.StatsViewProvider(); // opens the output channel
  return {
    root, opened,
    write: (name, value) => fs.writeFileSync(path.join(root, name), typeof value === 'string' ? value : JSON.stringify(value)),
    take: (now = Date.now()) => api.takeSwitchRequests((...args) => opened.push(args), root, now, null),
  };
}

test('a switch request opens the session of the named agent once', (t) => {
  const f = fixture(t);
  f.write('1.json', { agent: 'codex', pr: 1869 });
  f.write('2.json', { agent: 'claude', pr: 1870 });
  f.take();
  f.take();
  assert.deepEqual(f.opened, [['codex', 1869], ['claude', 1870]]);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('an invalid or old switch request is deleted and opens nothing', (t) => {
  const f = fixture(t);
  f.write('1.json', { agent: 'land', pr: 1869 });
  f.write('2.json', { agent: 'codex', pr: '1869; ls' });
  f.write('3.json', 'no JSON');
  f.take();
  f.write('4.json', { agent: 'codex', pr: 1869 });
  f.take(Date.now() + 61000);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('a window without the Kylie folder leaves the switch request', (t) => {
  const f = fixture(t, '/home/azrael/other');
  f.write('1.json', { agent: 'codex', pr: 1869 });
  f.take();
  assert.deepEqual(f.opened, []);
  assert.deepEqual(fs.readdirSync(f.root), ['1.json']);
});
