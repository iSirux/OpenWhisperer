// Run: node --experimental-vm-modules --test tests/cli-reopen.test.mjs
// Drives `ow reopen` through the real CLI inbox, archive store, recently-closed stack
// and reopen helpers. Tauri (with an in-memory archive) and unrelated stores are inert.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import * as stores from 'svelte/store';

const REAL = {
  cliInbox: 'src/lib/stores/cliInbox.ts',
  archive: 'src/lib/stores/archive.ts',
  recentlyClosed: 'src/lib/stores/recentlyClosed.ts',
  reopenSession: 'src/lib/utils/reopenSession.ts',
};

/** Objects made inside the vm context have other prototypes; compare them as plain data. */
const plain = value => JSON.parse(JSON.stringify(value));

async function harness({ live = [], archived = [], maxSessions = 50, closed = [] } = {}) {
  const calls = [];
  const acks = [];
  let requests = [];
  const files = new Map(archived.map(s => [s.id, s]));
  const sdkSessions = stores.writable(live);
  const activeSdkSessionId = stores.writable('looking-at-this');
  const activations = [];
  activeSdkSessionId.subscribe(id => activations.push(id));

  const invoke = async (command, args) => {
    calls.push(command);
    if (command === 'take_cli_requests') return requests.splice(0);
    if (command === 'write_cli_ack') return void acks.push(plain(args.ack));
    if (command === 'get_archive_entries') {
      assert.equal(args.sessionType, 'sdk');
      const entries = [...files.values()].map(s => ({ id: s.id, sessionType: 'sdk', name: s.aiMetadata?.name }));
      return { entries, totalCount: entries.length };
    }
    if (command === 'unarchive_entry') {
      const sessionData = files.get(args.id);
      if (sessionData.corrupt) throw `Failed to parse session data`;
      files.delete(args.id);
      return { sessionData, sessionType: 'sdk' };
    }
    throw new Error(`unexpected command ${command}`);
  };
  const values = {
    invoke,
    dev: false,
    sdkSessions,
    activeSdkSessionId,
    settings: stores.writable({ session_persistence: { enabled: true, max_sessions: maxSessions } }),
    repos: stores.writable({ list: [] }),
    cliSessionStatus: s => ({ id: s.id, state: s.status }),
    flushCliStatus: async () => {},
    startCliStatus: () => () => {},
    persistedToSdkSession: s => ({ ...s }),
    saveSessionsToDisk: async () => { calls.push('save'); },
  };

  const context = vm.createContext({ console: { ...console, info() {}, error() {} }, Date, Set, Map });
  const cache = new Map();
  async function load(specifier) {
    const name = specifier.split('/').pop();
    if (cache.has(name)) return cache.get(name);
    let module;
    if (specifier === 'svelte/store') {
      module = new vm.SyntheticModule(Object.keys(stores), function () {
        for (const [key, value] of Object.entries(stores)) this.setExport(key, value);
      }, { context });
    } else if (REAL[name]) {
      const source = await readFile(new URL(`../${REAL[name]}`, import.meta.url), 'utf8');
      const code = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
      for (const [, names] of code.matchAll(/import\s*\{([^}]*)\}\s*from/g)) {
        for (const n of names.split(',')) stubNames.add(n.trim().split(' as ')[0]);
      }
      module = new vm.SourceTextModule(code, {
        context,
        importModuleDynamically: async s => {
          const m = await load(s);
          if (m.status === 'unlinked') await m.link(load);
          if (m.status === 'linked') await m.evaluate();
          return m;
        },
      });
    } else {
      const names = new Set([...stubNames, ...Object.keys(values)]);
      names.delete('');
      module = new vm.SyntheticModule([...names], function () {
        for (const n of names) this.setExport(n, values[n] ?? (() => {}));
      }, { context });
    }
    cache.set(name, module);
    return module;
  }
  const stubNames = new Set();

  const inbox = await load('./cliInbox');
  await inbox.link(load);
  await inbox.evaluate();
  const recentlyClosed = cache.get('recentlyClosed').namespace;
  for (const id of closed) recentlyClosed.pushRecentlyClosed(id, 'sdk');

  return {
    calls,
    files,
    activations,
    sessions: () => plain(stores.get(sdkSessions)),
    recentlyClosed: () => plain(stores.get(recentlyClosed.recentlyClosedSessions)).map(e => e.id),
    async reopen(...ids) {
      requests = [{ version: 1, id: 'req', createdAt: Date.now(), kind: 'reopen', cwd: '/', sessionId: 'agent', targetSessionIds: ids }];
      const stop = inbox.namespace.startCliInbox();
      const count = acks.length;
      while (acks.length === count) await new Promise(r => setImmediate(r));
      stop();
      return acks.at(-1);
    },
  };
}

const session = (id, name, over = {}) => ({
  id,
  aiMetadata: { name },
  status: 'idle',
  cwd: 'F:/Repos/Demo-worktrees/x',
  model: 'claude-opus-5-6',
  accountId: 'acct-1',
  messages: [{ type: 'user', content: 'Do it', timestamp: 1 }],
  ...over,
});

test('reopens by prefix as it was, without changing what the user looks at', async () => {
  const kept = session('live-1', 'Live one');
  const old = session('aaaa1111', 'Old one');
  const h = await harness({ live: [kept], archived: [old], closed: ['aaaa1111', 'other'] });
  const ack = await h.reopen('aaaa');

  assert.equal(ack.ok, true);
  assert.match(ack.message, /Reopened session "Old one" \(aaaa1111\)/);
  assert.deepEqual(h.sessions().map(s => s.id).sort(), ['aaaa1111', 'live-1']);
  assert.deepEqual(h.sessions().find(s => s.id === 'aaaa1111'), old);
  assert.deepEqual(h.activations, ['looking-at-this']);
  assert.deepEqual(h.recentlyClosed(), ['other']);
  assert.equal(h.files.size, 0);
  assert.ok(h.calls.includes('save'));
});

test('turns still queued at archive time are dropped and named, never sent', async () => {
  const h = await harness({
    archived: [
      session('aaaa1111', 'Old one', {
        messages: [{ type: 'user', content: 'Later', queued: 'session_idle', queuedTurnId: 't', timestamp: 2 }],
        parkedTurns: [{ id: 't', reason: 'after_sessions', prompt: 'Later', queuedAt: 2 }],
      }),
    ],
  });
  const ack = await h.reopen('aaaa1111');
  assert.match(ack.message, /1 turn still queued when it was archived was dropped, not sent: "Later"/);
  assert.equal(h.sessions()[0].parkedTurns, undefined);
  assert.equal(h.sessions()[0].messages.length, 0);
});

test('one bad id does not stop the others', async () => {
  const h = await harness({
    live: [session('live-1', 'Live one')],
    archived: [
      session('aaaa1111', 'A'),
      session('bbbb1111', 'B1'),
      session('bbbb2222', 'B2'),
      session('cccc1111', 'Broken', { corrupt: true }),
    ],
  });
  const ack = await h.reopen('ffff', 'bbbb', 'cccc', 'live', 'aaaa');
  assert.equal(ack.ok, false);
  assert.deepEqual(ack.results.map(r => r.outcome), ['not_found', 'ambiguous', 'failed', 'already_live', 'reopened']);
  assert.match(ack.results[1].message, /bbbb1111 "B1", bbbb2222 "B2"/);
  assert.match(ack.results[2].message, /Failed to parse session data/);
  assert.deepEqual(h.sessions().map(s => s.id).sort(), ['aaaa1111', 'live-1']);
  assert.ok(h.files.has('cccc1111'), 'a session that failed stays in the archive');
});

test('refuses at the session limit instead of pushing another session out', async () => {
  const h = await harness({ live: [session('live-1', 'Live')], archived: [session('aaaa1111', 'A')], maxSessions: 1 });
  const ack = await h.reopen('aaaa');
  assert.equal(ack.ok, false);
  assert.match(ack.error, /keeps at most 1/);
  assert.ok(h.files.has('aaaa1111'));
  assert.ok(!h.calls.includes('unarchive_entry'));
});
