// Run: npx tsx --test src/lib/utils/repoFolders.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RepoConfig, RepoFolder } from '../stores/repos';
import {
  applyRailDrop,
  buildRail,
  railOrder,
  removeFromFolder,
  ungroup,
  type RailDrag,
  type RailDrop,
  type RailState,
} from './repoFolders';

// "a b:F c:F d!" = a loose, b and c in folder F, d inactive.
function state(spec: string): RailState {
  const repos = spec.split(' ').map((token): RepoConfig => {
    const [id, folder_id] = token.replace('!', '').split(':');
    return { id, path: id, name: id, tags: [], active: !token.endsWith('!'), folder_id };
  });
  const ids = [...new Set(repos.flatMap((r) => r.folder_id ?? []))];
  return { repos, folders: ids.map((id): RepoFolder => ({ id, name: id, collapsed: false })) };
}
const show = (s: RailState) =>
  s.repos
    .map((r) => r.id + (r.folder_id ? `:${r.folder_id}` : '') + (r.active === false ? '!' : ''))
    .join(' ');
const repo = (key: string): RailDrag => ({ kind: 'repo', key });
const folder = (id: string): RailDrag => ({ kind: 'folder', id });
const drop = (spec: string, drag: RailDrag, to: RailDrop) =>
  show(applyRailDrop(state(spec), drag, to, () => ({ id: 'N', name: 'New', collapsed: false })));

test('dropping a repo on another makes a folder at the target', () => {
  assert.equal(drop('a b c d', repo('a'), { kind: 'group', key: 'c' }), 'b c:N a:N d');
});

test('plain reordering both ways', () => {
  assert.equal(drop('a b c', repo('a'), { kind: 'beside', anchor: repo('c'), side: 'after' }), 'b c a');
  assert.equal(drop('a b c', repo('c'), { kind: 'beside', anchor: repo('a'), side: 'before' }), 'c a b');
});

test('joining and reordering inside a folder', () => {
  assert.equal(drop('a b:F c:F d', repo('d'), { kind: 'join', folderId: 'F', at: 'start' }), 'a d:F b:F c:F');
  assert.equal(drop('a b:F c:F d', repo('a'), { kind: 'join', folderId: 'F', at: 'end' }), 'b:F c:F a:F d');
  assert.equal(
    drop('a b:F c:F', repo('b'), { kind: 'member', folderId: 'F', key: 'c', side: 'after' }),
    'a c:F b:F'
  );
});

test('dragging out leaves the folder, which dissolves at one repo', () => {
  assert.equal(
    drop('a b:F c:F d:F', repo('d'), { kind: 'beside', anchor: folder('F'), side: 'before' }),
    'a d b:F c:F'
  );
  const s = applyRailDrop(
    state('a b:F c:F'),
    repo('c'),
    { kind: 'beside', anchor: repo('a'), side: 'before' },
    () => assert.fail()
  );
  assert.equal(show(s), 'c a b');
  assert.deepEqual(s.folders, []);
});

test('a folder moves as a block and never nests', () => {
  assert.equal(
    drop('a:F b:F c d:G e:G', folder('F'), { kind: 'beside', anchor: folder('G'), side: 'after' }),
    'c d:G e:G a:F b:F'
  );
  assert.equal(drop('a:F b:F c', folder('F'), { kind: 'group', key: 'c' }), 'a:F b:F c');
});

test('a hidden first member does not pull the folder above a repo dropped before it', () => {
  assert.equal(
    drop('h:F! a:F b:F x', repo('x'), { kind: 'beside', anchor: folder('F'), side: 'before' }),
    'x h:F! a:F b:F'
  );
});

test('the rail hides inactive repos, and numbering skips them', () => {
  const s = state('a h! b:F i:F! c');
  const { items, hidden } = buildRail(s.repos, s.folders);
  assert.deepEqual(items.map((i) => i.kind), ['repo', 'folder', 'repo']);
  assert.deepEqual(hidden.map((r) => r.id), ['h', 'i']);
  assert.deepEqual(railOrder(s.repos, s.folders).map((r) => r.id), ['a', 'b', 'c']);
});

test('removeFromFolder and ungroup', () => {
  assert.equal(show(removeFromFolder(state('a:F b:F c:F d'), 'a')), 'b:F c:F a d');
  assert.equal(show(ungroup(state('a:F b:F c'), 'F')), 'a b c');
});
