const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText, filename);
let watcher;
const originalLoad = Module._load;
Module._load = function(name, ...args) {
  if (name === 'vscode') return {
    Uri: { joinPath: () => ({}) },
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    workspace: {
      createFileSystemWatcher: (pattern) => {
        watcher = { pattern, disposed: false, dispose() { this.disposed = true; } };
        for (const kind of ['Change', 'Create', 'Delete']) watcher['onDid' + kind] = cb => { watcher[kind] = cb; return { dispose() {} }; };
        return watcher;
      },
      onDidChangeConfiguration: () => ({ dispose() {} })
    }
  };
  if (name === './WebviewHtml') return { getWebviewHtml: () => '' };
  return originalLoad.call(this, name, ...args);
};
const { LogFishProvider } = require('../src/LogFishProvider.ts');
const { IndexedFileModel } = require('../src/IndexedFileModel.ts');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('external refresh clears cached lines while retaining scroll position', () => {
  const vm = require('node:vm');
  let receive;
  const context = vm.createContext({ window: { addEventListener: (_, cb) => { receive = cb; } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../media/eventHandlers.js'), 'utf8') + '\nthis.setup = setupMessageHandler;', context);
  const state = { version: 0 };
  let top = 1200, cleared = 0;
  context.setup(state, {}, { setVirtualScrollTop: value => { top = value; } },
    { bumpSerial() {}, scheduleRender() {} }, {}, { clearCache() { cleared++; } }, {}, { setStatus() {} });
  receive({ data: { type: 'reset', version: 1, preservePosition: true } });
  assert.equal(top, 1200);
  assert.equal(cleared, 1);
  receive({ data: { type: 'reset', version: 2 } });
  assert.equal(top, 0, 'ordinary filter changes still reset scroll');
});

test('external saves rebuild offsets, preserve filters, coalesce events and dispose', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logfish-'));
  const file = path.join(dir, 'example.log');
  let receive, dispose;
  const messages = [];
  const originalBuild = IndexedFileModel.prototype.buildFilteredModel;
  let releaseBuild;
  const provider = new LogFishProvider({ extensionUri: {}, subscriptions: [] });
  provider.getSettings = () => ({ highlightRules: [], maxCachedLines: 500, filterDelayMs: -1 });
  provider.filterPersistence = {
    readFilterState: () => 'keep', readExcludeFilterState: () => 'skip',
    readSavedFilters: () => [], readSavedExcludeFilters: () => [],
    persistFilterState() {}, persistExcludeFilterState() {}
  };
  provider.highlightRules = {
    loadRulesAndProfiles: async () => ({ profiles: [], autoSelectedName: null }),
    buildRuleStyles: () => ({ rules: [], cssText: '' })
  };
  provider.backendDetector = { getFilterBackend: async () => 'js' };
  const readyCount = () => messages.filter(m => m.type === 'modelReady').length;
  const waitReady = async count => {
    for (let i = 0; i < 100 && readyCount() < count; i++) await pause(20);
    assert.equal(readyCount(), count, JSON.stringify(messages));
  };
  try {
    fs.writeFileSync(file, 'keep original\r\n');
    await provider.resolveCustomEditor({ uri: { fsPath: file } }, {
      webview: { postMessage: m => messages.push(m), onDidReceiveMessage: cb => { receive = cb; return { dispose() {} }; } },
      onDidDispose: cb => { dispose = cb; }
    });
    await receive({ type: 'ready' });
    assert.ok(watcher, 'viewer must register a file watcher');
    assert.equal(watcher.pattern.base, dir);
    assert.equal(watcher.pattern.pattern, 'example.log');
    fs.writeFileSync(file, 'ignore\r\nkeep much longer changed line\r\nkeep skip\r\nkeep appended\r\n');
    watcher.Change(); watcher.Change(); watcher.Change();
    await waitReady(2);
    assert.equal(messages.at(-1).stats.totalLines, 4);
    assert.equal(messages.at(-1).stats.matchedLines, 2);
    const version = messages.at(-1).version;
    await receive({ type: 'requestRange', start: 0, count: 10, version, serial: 1 });
    assert.deepEqual(messages.at(-1).lines.map(l => l.t), ['keep much longer changed line', 'keep appended']);
    // Simulate an editor deleting and replacing the file with a shorter file.
    fs.unlinkSync(file); watcher.Delete();
    fs.writeFileSync(file, 'keep replacement\r\n'); watcher.Create();
    await waitReady(3);
    assert.equal(messages.at(-1).stats.totalLines, 1);

    // Hold an older load open while a second external edit finishes loading.
    let blocked = false;
    IndexedFileModel.prototype.buildFilteredModel = async function(...args) {
      if (!blocked) {
        blocked = true;
        await new Promise(resolve => { releaseBuild = resolve; });
      }
      return originalBuild.apply(this, args);
    };
    fs.writeFileSync(file, 'keep intermediate\r\n'); watcher.Change();
    for (let i = 0; i < 100 && !releaseBuild; i++) await pause(20);
    assert.ok(releaseBuild, 'first refresh should be in progress');
    await receive({ type: 'filterChanged', value: 'second', excludeValue: '' });
    await waitReady(4);
    assert.equal(messages.at(-1).stats.matchedLines, 0);
    fs.writeFileSync(file, 'keep latest\r\nkeep second\r\n'); watcher.Change();
    await waitReady(5);
    assert.equal(messages.at(-1).stats.totalLines, 2);
    assert.equal(messages.at(-1).stats.matchedLines, 1);
    releaseBuild();
    await pause(50);
    assert.equal(readyCount(), 5, 'superseded load must not publish stale results');
    watcher.Change(); dispose();
    await pause(400);
    assert.equal(readyCount(), 5);
    assert.equal(watcher.disposed, true);
  } finally {
    releaseBuild?.();
    IndexedFileModel.prototype.buildFilteredModel = originalBuild;
    dispose?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
