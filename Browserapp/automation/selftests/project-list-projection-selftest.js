'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { TrackedProfileMap } = require('../../engine/profile-revisions');
const routes = require('../../rebuild/routes/collections');

const [, groupsList] = routes.find(([name]) => name === 'groups:list');
const [, groupsQuery] = routes.find(([name]) => name === 'groups:query');

function fixture(pinAt, defaultProjectPin = 0, size = 1000) {
  const work = { indexCalls: 0, countLookups: [], clones: [] };
  const data = {
    groups: Array.from({ length: size }, (_, i) => {
      const id = 'group-' + i;
      const metadata = { description: id };
      return {
        id,
        projectName: 'Project ' + i,
        pinStatus: pinAt.get(i) ?? 0,
        get metadata() {
          work.clones.push(id);
          return metadata;
        },
      };
    }),
    settings: { defaultProjectPin },
  };
  const activeByProject = new Map([['', Array(7)], ['group-50', Array(4)]]);
  return {
    data,
    work,
    profileIndex() {
      work.indexCalls++;
      return {
        activeByProject: {
          get(id) {
            work.countLookups.push(id);
            return activeByProject.get(id);
          },
        },
      };
    },
  };
}

test('pinned sidebar projects only returned rows, keeping list order and default count', async () => {
  const service = fixture(new Map([[50, 1], [200, '1'], [900, 1]]), 1);
  const rows = await groupsList(service, { default: 2, pinnedOnly: true });
  assert.deepEqual(rows.map((row) => row.id), ['local-default', 'group-50', 'group-900']);
  assert.deepEqual(rows.map((row) => row.windowCount), [7, 4, 0]);
  assert.deepEqual(rows.map((row) => row.projectId), rows.map((row) => row.id));
  assert.deepEqual(rows.map((row) => row.project_id), rows.map((row) => row.id));
  assert.equal(rows[0].projectDefault, 1);
  assert.deepEqual(rows[0].user_info, [{ userId: 'local', userName: 'OpenBrowser', pinStatus: 1 }]);
  assert.deepEqual(service.work, {
    indexCalls: 1,
    countLookups: ['group-50', 'group-900', ''],
    clones: ['group-50', 'group-900'],
  });
  rows[1].metadata.description = 'changed by caller';
  assert.equal(service.data.groups[50].metadata.description, 'group-50');
});

test('an empty response does not access the profile index', async () => {
  const unpinned = fixture(new Map([[50, '1']]), '1');
  const empty = fixture(new Map(), 0, 0);
  assert.deepEqual(await groupsList(unpinned, { default: 2, pinnedOnly: true }), []);
  assert.deepEqual(await groupsList(empty, {}), []);
  assert.deepEqual(unpinned.work, { indexCalls: 0, countLookups: [], clones: [] });
  assert.deepEqual(empty.work, { indexCalls: 0, countLookups: [], clones: [] });
});

test('unfiltered lists keep every real project and include default only for numeric mode 2', async () => {
  const service = fixture(new Map([[1, 1]]), 0, 3);
  const rows = await groupsList(service, { default: 2 });
  assert.deepEqual(rows.map((row) => row.id), ['local-default', 'group-0', 'group-1', 'group-2']);
  assert.equal(rows[0].pinStatus, 0);
  assert.deepEqual((await groupsList(service, { default: '2' })).map((row) => row.id), ['group-0', 'group-1', 'group-2']);
  assert.deepEqual((await groupsList(service, { pinnedOnly: true })).map((row) => row.id), ['group-1']);
  const defaultOnly = await groupsList(fixture(new Map(), 1, 0), { default: 2, pinnedOnly: true });
  assert.deepEqual(defaultOnly.map((row) => [row.id, row.windowCount]), [['local-default', 7]]);
});

test('management pages return the global total but project and count only their own rows', async () => {
  const service = fixture(new Map());
  const page = page_index => groupsQuery(service, { default: 2, page_size: 3, page_index });
  assert.deepEqual((await page(18)).rows.map(row => row.id), ['group-50', 'group-51', 'group-52']);
  assert.deepEqual(service.work, {
    indexCalls: 1, countLookups: ['group-50', 'group-51', 'group-52'], clones: ['group-50', 'group-51', 'group-52'],
  });
  assert.deepEqual(await page(400), { total: 1001, rows: [] });
  assert.equal(service.work.indexCalls, 1, 'out-of-range pages do not access the profile index or prepare other rows');
});

test('saved profile counts serve cold project pages and reflect moves and trash', () => {
  const service = fixture(new Map(), 0, 2);
  const profiles = new TrackedProfileMap([
    ['a', { id: 'a', groupId: 'group-0' }],
    ['b', { id: 'b', trashed: true }],
    ['c', { id: 'c' }],
  ]);
  service.engine = { profiles, publicProfileView: assert.fail };
  const counts = () => groupsQuery(service, { default: 2 }).rows.map(row => [row.id, row.windowCount]);
  assert.deepEqual(counts(), [['local-default', 1], ['group-0', 1], ['group-1', 0]]);
  profiles.set('a', { ...profiles.get('a'), groupId: 'group-1' });
  profiles.set('c', { ...profiles.get('c'), trashed: true });
  assert.deepEqual(counts(), [['local-default', 0], ['group-0', 0], ['group-1', 1]]);
  assert.equal(service.work.indexCalls, 0);
});
