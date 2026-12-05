'use strict';

const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { ProxyStore } = require('../../automation/proxy-store');
const { LocalService } = require('../../rebuild/local-service');

function checkComparatorReuse() {
  const store = new ProxyStore();
  store.data.items = [{ id: 'later', rank: 3 }, { id: 'first', rank: 1 }, { id: 'second', rank: 2 }];
  let comparisons = 0;
  const compare = (a, b) => { comparisons++; return a.rank - b.rank; };
  const page = options => store.page({}, { compare, cacheOrder: true, limit: 1, ...options }).rows[0]?.id;
  assert.strictEqual(page(), 'first');
  const initialComparisons = comparisons;
  assert.ok(initialComparisons > 0);
  assert.strictEqual(page({ offset: 1 }), 'second');
  assert.strictEqual(page({ matches: row => row.rank > 1 }), 'second');
  assert.strictEqual(comparisons, initialComparisons, 'warm pages share their ordered snapshot');

  store.data = { ...store.data, items: [{ id: 'new-first', rank: 0 }, ...store.data.items] };
  assert.strictEqual(page(), 'new-first');
  assert.ok(comparisons > initialComparisons, 'a replaced snapshot gets a fresh order');

  let direction = 1;
  const dynamicCompare = (a, b) => direction * (a.rank - b.rank);
  const dynamicPage = () => store.page({}, { compare: dynamicCompare, limit: 1 }).rows[0].id;
  assert.strictEqual(dynamicPage(), 'new-first');
  direction = -1;
  assert.strictEqual(dynamicPage(), 'later');
}

checkComparatorReuse();

async function checkPagedQueries(root) {
  const store = new ProxyStore(path.join(root, 'paged-proxies.json'));
  const service = new LocalService({ root, proxyStore: () => store,
    engine: { profiles: new Map(), status: () => [] } });
  const row = (id, protocol, date) => ({ id, raw: `${protocol}://${id}.test:8080`,
    update_time: `2026-01-${date}T00:00:00.000Z`, create_time: `2026-02-${date}T00:00:00.000Z` });
  await store.replaceAll([row('old', 'http', '01'), row('first', 'socks5', '03'), row('tie', 'http', '03')]);
  const query = (params = {}) => service.request('proxies:query', params);
  const first = await query({ page_size: 1 });
  assert.strictEqual(first.total, 3);
  assert.strictEqual(first.rows[0].id, 'first');
  assert.strictEqual(first.rows[0].raw, undefined);
  first.rows[0].name = 'returned copy';
  assert.notStrictEqual((await query({ page_size: 1 })).rows[0].name, first.rows[0].name);
  assert.strictEqual((await query({ page_size: 1, page_index: 2 })).rows[0].id, 'tie');
  assert.deepStrictEqual((await query({ proxyProtocol: 'http' })).rows.map(item => item.id), ['tie', 'old']);
  assert.deepStrictEqual((await query({ proxyProtocol: 'http', page_size: 1, page_index: 2 })).rows.map(item => item.id), ['old']);
  assert.deepStrictEqual(await query({ proxyProtocol: 'http', page_size: 1, page_index: 3 }), { rows: [], total: 2 });
  assert.deepStrictEqual((await query({ orderName: 'createTime' })).rows.map(item => item.id), ['old', 'first', 'tie']);
  assert.deepStrictEqual((await query({ orderName: 'createTime', orderType: 'desc', page_size: 2 })).rows.map(item => item.id), ['first', 'tie']);
  assert.deepStrictEqual((await query({ orderName: 'createTime', proxyProtocol: 'http' })).rows.map(item => item.id), ['old', 'tie']);
  const summaries = (params = {}) => service.request('proxies:summaries-page', params);
  const page = await summaries({ page: 2, size: 1 });
  assert.strictEqual(page.total, 3);
  assert.strictEqual(page.rows[0].id, 'tie');
  assert.deepStrictEqual(page.rows[0], (await service.request('proxies:summaries'))[1]);
  assert.strictEqual((await summaries({ query: 'TIE.TEST:8080', protocol: 'http' })).total, 1);
  assert.strictEqual((await summaries({ query: 'tie', protocol: 'socks5' })).total, 0);
  const previous = store.data.items.find(item => item.id === 'tie');
  const [firstCheck, secondCheck] = await Promise.all([
    store.markCheck('tie', { ip: '192.0.2.2', countryCode: 'US' }),
    store.markCheck('tie', { ip: '192.0.2.1', countryCode: 'US' }),
  ]);
  assert.strictEqual(previous.lastIp, '', 'a published record must not be mutated in place');
  assert.strictEqual(firstCheck.lastIp, '192.0.2.2');
  assert.strictEqual(secondCheck.lastIp, '192.0.2.1');
  secondCheck.lastIp = 'changed acknowledgement';
  assert.strictEqual(store.get('tie').lastIp, '192.0.2.1');
  assert.deepStrictEqual((await query({ proxyLastCountry: 'us', queryKey: 'proxyLastCountry', queryValue: 'US' })).rows.map(item => item.id), ['tie']);
  await store.remove('first');
  assert.strictEqual(store.get('first'), null);
  assert.strictEqual(store.get('tie').host, 'tie.test');
  assert.deepStrictEqual((await query()).rows.map(item => item.id), ['tie', 'old']);
  await store.replaceAll([row('replacement', 'http', '04')]);
  assert.deepStrictEqual((await query()).rows.map(item => item.id), ['replacement']);
  assert.deepStrictEqual((await query({ orderName: 'createTime' })).rows.map(item => item.id), ['replacement']);
  await store.create({ raw: 'http://user:password@[2001:db8::1]:8080', remark: 'IPv6 fixture' });
  const ipv6 = await summaries({ query: '[2001:DB8::1]:8080' });
  assert.strictEqual(ipv6.total, 1);
  assert.strictEqual(ipv6.rows[0].password, undefined);
  assert.notStrictEqual((await query()).rows[0].id, 'replacement');
  assert.strictEqual((await query({ orderName: 'createTime' })).rows[0].id, 'replacement');
  const replacement = store.data.items.find(item => item.id === 'replacement');
  replacement.update_time = '2099-01-01T00:00:00.000Z';
  replacement.create_time = replacement.update_time;
  await store.save();
  assert.strictEqual((await query()).rows[0].id, 'replacement');
  assert.notStrictEqual((await query({ orderName: 'createTime' })).rows[0].id, 'replacement');
}

async function checkLookupSnapshots(file) {
  await fs.writeFile(file, JSON.stringify({ version: 2, items: [
    { id: 'duplicate', raw: 'http://retained.test:8080' },
    { id: 'duplicate', raw: 'http://later.test:8080' },
    { id: 0, raw: 'broken record' },
  ] }));
  const store = new ProxyStore(file);
  await store.load();
  const copy = store.get('duplicate');
  assert.strictEqual(copy.host, 'retained.test', 'legacy duplicates resolve in file order');
  copy.name = 'only a returned copy';
  assert.notStrictEqual(store.get('duplicate').name, copy.name);
  await store.update('duplicate', { name: 'edited' });
  assert.strictEqual(store.get('duplicate').name, 'edited');
  assert.strictEqual(store.get(0).raw, 'broken record');
  const repaired = await store.update(0, { raw: 'http://repaired.test:8080' });
  assert.strictEqual(store.get(0), null, 'repairing a missing legacy ID invalidates the reused positions');
  assert.strictEqual(store.get(repaired.id).host, 'repaired.test');
  await store.remove('duplicate');
  assert.strictEqual(store.get('duplicate'), null);
  assert.strictEqual(store.get(repaired.id).host, 'repaired.test');
  await store.load();
  assert.strictEqual(store.get(repaired.id).host, 'repaired.test');
}

async function main() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'openbrowser-proxy-persistence-'));
  const filePath = path.join(directory, 'proxy-library.json');

  try {
    const pages = path.join(directory, 'pages');
    await fs.mkdir(pages);
    await checkPagedQueries(pages);
    await checkLookupSnapshots(path.join(directory, 'lookup-proxies.json'));
    await fs.writeFile(filePath, JSON.stringify({
      version: 1,
      items: [
        {
          id: 'encoded-auth',
          name: 'Encoded auth',
          raw: 'socks5://user%40mail:p%3Aa%2Fss%25@proxy.test:1080',
          username: '',
          password: '',
          create_time: '2026-01-01T00:00:00.000Z',
          update_time: '2026-01-02T00:00:00.000Z',
        },
        {
          id: 'legacy-fields',
          name: 'Legacy fields',
          proxy_type: 'http',
          proxy_host: 'legacy.test',
          proxy_port: '3128',
          proxy_user: 'legacy-user',
          proxy_password: 'legacy-pass',
        },
        {
          id: 'split-auth',
          name: 'Split auth',
          raw: 'socks5://split.test:1080',
          username: 'split-user',
          password: 'split-pass',
        },
        {
          id: 'escaped-vendor-format',
          raw: 'socks5://fa8a524c:2c1f8c80\\@192.168.1.22:31055#🇪🇸isp马德里-1',
        },
        {
          id: 'split-special-auth',
          raw: 'socks5://special.test:1080#旧备注',
          username: '用@户:名/%\\',
          password: '密@码:/100%\\尾',
          remark: '持久化备注',
        },
      ],
    }, null, 2));

    const store = new ProxyStore(filePath);
    await store.load();
    const encoded = store.get('encoded-auth');
    assert.strictEqual(encoded.username, 'user@mail');
    assert.strictEqual(encoded.password, 'p:a/ss%');
    assert.strictEqual(encoded.update_time, '2026-01-02T00:00:00.000Z');
    assert.strictEqual(store.get('legacy-fields').raw, 'http://legacy-user:legacy-pass@legacy.test:3128');
    assert.strictEqual(store.get('split-auth').username, 'split-user');
    assert.strictEqual(store.get('split-auth').password, 'split-pass');
    assert.strictEqual(store.get('split-auth').raw, 'socks5://split-user:split-pass@split.test:1080');
    assert.strictEqual(store.get('escaped-vendor-format').username, 'fa8a524c');
    assert.strictEqual(store.get('escaped-vendor-format').password, '2c1f8c80');
    assert.strictEqual(store.get('escaped-vendor-format').remark, '🇪🇸isp马德里-1');
    assert.strictEqual(store.get('split-special-auth').username, '用@户:名/%\\');
    assert.strictEqual(store.get('split-special-auth').password, '密@码:/100%\\尾');
    assert.strictEqual(store.get('split-special-auth').remark, '持久化备注');
    assert.ok(store.get('split-special-auth').raw.endsWith('#' + encodeURIComponent('持久化备注')));

    const migratedDisk = JSON.parse(await fs.readFile(filePath, 'utf8'));
    assert.strictEqual(migratedDisk.version, 2);
    assert.strictEqual(migratedDisk.items[0].username, 'user@mail');
    assert.strictEqual(migratedDisk.items[0].password, 'p:a/ss%');

    const migratedRestart = new ProxyStore(filePath);
    await migratedRestart.load();
    assert.strictEqual(migratedRestart.get('escaped-vendor-format').password, '2c1f8c80');
    assert.strictEqual(migratedRestart.get('split-special-auth').username, '用@户:名/%\\');
    assert.strictEqual(migratedRestart.get('split-special-auth').password, '密@码:/100%\\尾');
    assert.strictEqual(migratedRestart.get('split-special-auth').remark, '持久化备注');

    await store.update('encoded-auth', {
      name: 'Blank patch keeps auth',
      host: '',
      port: '',
      username: '',
      password: '',
      raw: '',
    });
    assert.strictEqual(store.get('encoded-auth').username, 'user@mail');
    assert.strictEqual(store.get('encoded-auth').password, 'p:a/ss%');

    await store.update('encoded-auth', {
      raw: 'socks5://proxy.test:1080',
      username: '',
      password: '',
    });
    assert.strictEqual(store.get('encoded-auth').username, 'user@mail');
    assert.strictEqual(store.get('encoded-auth').password, 'p:a/ss%');

    await store.update('encoded-auth', {
      raw: 'socks5://proxy.test:1080',
      username: '********',
      password: '••••••••',
    });
    assert.strictEqual(store.get('encoded-auth').username, 'user@mail');
    assert.strictEqual(store.get('encoded-auth').password, 'p:a/ss%');

    await assert.rejects(store.createMany([
      { id: 'duplicate-batch', raw: 'http://one.test:8080' },
      { id: 'duplicate-batch', raw: 'http://two.test:8081' },
    ]), /批量导入代理 ID 重复/);
    assert.strictEqual(store.get('duplicate-batch'), null);
    await assert.rejects(store.createMany([
      { id: 'encoded-auth', raw: 'http://existing-id.test:8082' },
    ]), /代理 ID 已存在/);

    await store.update('encoded-auth', {
      raw: 'socks5://proxy.test:1080',
      proxyAuthAction: 'clear',
    });
    assert.strictEqual(store.get('encoded-auth').username, '');
    assert.strictEqual(store.get('encoded-auth').password, '');
    assert.strictEqual(store.get('encoded-auth').authenticated, false);
    const clearRestart = new ProxyStore(filePath);
    await clearRestart.load();
    assert.strictEqual(clearRestart.get('encoded-auth').username, '');
    assert.strictEqual(clearRestart.get('encoded-auth').password, '');
    assert.strictEqual(clearRestart.get('encoded-auth').raw, 'socks5://proxy.test:1080');

    await store.update('encoded-auth', {
      raw: clearRestart.get('encoded-auth').raw,
      username: 'restart@user',
      password: 'restart:pass/100%',
    });

    const afterRestart = new ProxyStore(filePath);
    await afterRestart.load();
    const restarted = afterRestart.get('encoded-auth');
    assert.strictEqual(restarted.username, 'restart@user');
    assert.strictEqual(restarted.password, 'restart:pass/100%');
    assert.ok(restarted.raw.includes('restart%40user:restart%3Apass%2F100%25@'));

    const created = await Promise.all(Array.from({ length: 40 }, (_, index) => store.create({
      raw: `socks5://user-${index}:pass-${index}@proxy-${index}.test:${2000 + index}`,
      name: `Concurrent ${index}`,
    })));
    await Promise.all(Array.from({ length: 20 }, (_, index) => store.update(created[0].id, {
      username: 'race-user',
      password: `race-pass-${index}`,
    })));

    const concurrentRestart = new ProxyStore(filePath);
    await concurrentRestart.load();
    assert.strictEqual(concurrentRestart.list().length, 45);
    assert.strictEqual(concurrentRestart.get(created[0].id).password, 'race-pass-19');
    JSON.parse(await fs.readFile(filePath, 'utf8'));
    const leftovers = (await fs.readdir(directory)).filter((name) => name.includes('.tmp-'));
    assert.deepStrictEqual(leftovers, []);

    const recoveryPath = path.join(directory, 'recovery.json');
    await fs.writeFile(recoveryPath + '.tmp', JSON.stringify({
      version: 1,
      items: [{ id: 'recovered', raw: 'http://recover-user:recover-pass@recovery.test:8080' }],
    }));
    const recoveredStore = new ProxyStore(recoveryPath);
    await recoveredStore.load();
    assert.strictEqual(recoveredStore.get('recovered').password, 'recover-pass');
    await fs.access(recoveryPath);
    await assert.rejects(fs.access(recoveryPath + '.tmp'));

    const uniqueRecoveryPath = path.join(directory, 'unique-recovery.json');
    const validUniqueTemp = uniqueRecoveryPath + '.tmp-123-valid';
    const invalidUniqueTemp = uniqueRecoveryPath + '.tmp-124-invalid';
    await fs.writeFile(validUniqueTemp, JSON.stringify({
      version: 2,
      items: [{ id: 'unique-recovered', raw: 'http://unique-user:unique-pass@unique.test:8081' }],
    }));
    await fs.writeFile(invalidUniqueTemp, '{broken-json');
    const nowSeconds = Date.now() / 1000;
    await fs.utimes(validUniqueTemp, nowSeconds - 10, nowSeconds - 10);
    await fs.utimes(invalidUniqueTemp, nowSeconds, nowSeconds);
    const uniqueRecoveredStore = new ProxyStore(uniqueRecoveryPath);
    await uniqueRecoveredStore.load();
    assert.strictEqual(uniqueRecoveredStore.get('unique-recovered').password, 'unique-pass');
    await fs.access(uniqueRecoveryPath);
    await fs.access(uniqueRecoveryPath + '.bak');
    assert.deepStrictEqual(
      (await fs.readdir(directory)).filter((name) => name.startsWith('unique-recovery.json.tmp-')),
      [],
    );

    const backupPath = path.join(directory, 'backup-recovery.json');
    const backupStore = new ProxyStore(backupPath);
    await backupStore.load();
    const backupItem = await backupStore.create({
      id: 'backup-item',
      raw: 'http://backup-user:old-pass@backup.test:8082',
    });
    await backupStore.update(backupItem.id, { password: 'new-pass' });
    assert.strictEqual(backupStore.get(backupItem.id).password, 'new-pass');
    await fs.writeFile(backupPath, '{corrupt-main');
    const corruptMainBytes = await fs.readFile(backupPath, 'utf8');
    const restoredBackupStore = new ProxyStore(backupPath);
    await restoredBackupStore.load();
    assert.strictEqual(restoredBackupStore.get(backupItem.id).password, 'old-pass');
    JSON.parse(await fs.readFile(backupPath, 'utf8'));
    const corruptSnapshots = (await fs.readdir(directory))
      .filter((name) => name.startsWith('backup-recovery.json.corrupt-'));
    assert.strictEqual(corruptSnapshots.length, 1);
    assert.strictEqual(
      await fs.readFile(path.join(directory, corruptSnapshots[0]), 'utf8'),
      corruptMainBytes,
    );

    const unrecoverablePath = path.join(directory, 'unrecoverable.json');
    await fs.writeFile(unrecoverablePath, '{still-corrupt');
    const unrecoverableStore = new ProxyStore(unrecoverablePath);
    await assert.rejects(
      unrecoverableStore.load(),
      (error) => error.code === 'ERR_PROXY_STORE_CORRUPT' && /损坏且没有可用备份/.test(error.message),
    );
    assert.strictEqual(await fs.readFile(unrecoverablePath, 'utf8'), '{still-corrupt');
    await assert.rejects(unrecoverableStore.create({
      raw: 'http://should-not-overwrite:secret@unrecoverable.test:8080',
    }), (error) => error.code === 'ERR_PROXY_STORE_CORRUPT' && /损坏且没有可用备份/.test(error.message));
    assert.strictEqual(await fs.readFile(unrecoverablePath, 'utf8'), '{still-corrupt');

    const invalidShapePath = path.join(directory, 'invalid-shape.json');
    const invalidShapeBytes = '{"version":2,"items":{}}';
    await fs.writeFile(invalidShapePath, invalidShapeBytes);
    const invalidShapeStore = new ProxyStore(invalidShapePath);
    await assert.rejects(
      invalidShapeStore.load(),
      (error) => error.code === 'ERR_PROXY_STORE_CORRUPT' && /损坏且没有可用备份/.test(error.message),
    );
    assert.strictEqual(await fs.readFile(invalidShapePath, 'utf8'), invalidShapeBytes);

    const rollbackPath = path.join(directory, 'rollback.json');
    const rollbackStore = new ProxyStore(rollbackPath);
    await rollbackStore.load();
    const rollbackItem = await rollbackStore.create({
      id: 'rollback-item',
      raw: 'socks5://rollback-user:rollback-pass@rollback.test:1080',
    });

    const assertRollback = async (label, operation) => {
      const beforeMemory = JSON.stringify(rollbackStore.list());
      const beforeDisk = await fs.readFile(rollbackPath, 'utf8');
      const persist = rollbackStore._persistData;
      rollbackStore._persistData = async () => { throw new Error('forced-persist-failure-' + label); };
      try {
        await assert.rejects(operation(), new RegExp('forced-persist-failure-' + label));
      } finally {
        rollbackStore._persistData = persist;
      }
      assert.strictEqual(JSON.stringify(rollbackStore.list()), beforeMemory, label + ' must roll back memory');
      assert.strictEqual(await fs.readFile(rollbackPath, 'utf8'), beforeDisk, label + ' must not change disk');
    };

    await assertRollback('create', () => rollbackStore.create({ raw: 'http://new-user:new-pass@new.test:8080' }));
    await assertRollback('create-many', () => rollbackStore.createMany([{ raw: 'http://many-user:many-pass@many.test:8080' }]));
    await assertRollback('update', () => rollbackStore.update(rollbackItem.id, { password: 'changed-pass' }));
    await assertRollback('remove', () => rollbackStore.remove(rollbackItem.id));
    await assertRollback('mark-check', () => rollbackStore.markCheck(rollbackItem.id, { ip: '203.0.113.9' }));
    await assertRollback('mark-check-error', () => rollbackStore.markCheckError(rollbackItem.id, { errorClass: 'auth' }));
    await assertRollback('replace-all', () => rollbackStore.replaceAll([{ id: 'replacement-failed', raw: 'http://u:p@failed.test:8080' }]));

    await rollbackStore.update(rollbackItem.id, { password: 'queue-recovered' });
    assert.strictEqual(rollbackStore.get(rollbackItem.id).password, 'queue-recovered');

    const pendingCreates = Array.from({ length: 12 }, (_, index) => rollbackStore.create({
      id: 'flush-' + index,
      raw: `http://flush-user-${index}:flush-pass-${index}@flush-${index}.test:${3000 + index}`,
    }));
    await rollbackStore.flush();
    await Promise.all(pendingCreates);
    const flushedStore = new ProxyStore(rollbackPath);
    await flushedStore.load();
    assert.strictEqual(flushedStore.list().filter((item) => item.id.startsWith('flush-')).length, 12);

    const longPassword = 'long-secret-' + 'x'.repeat(2048);
    const replacement = await rollbackStore.replaceAll([{
      id: 'long-credential',
      name: 'Long credential',
      raw: `http://long-user:${longPassword}@long.test:8088`,
    }]);
    assert.strictEqual(replacement.length, 1);
    assert.strictEqual(rollbackStore.get('long-credential').password, longPassword);
    assert.ok(rollbackStore.get('long-credential').raw.length > 500);
    const replacedRestart = new ProxyStore(rollbackPath);
    await replacedRestart.load();
    assert.strictEqual(replacedRestart.list().length, 1);
    assert.strictEqual(replacedRestart.get('long-credential').password, longPassword);

    // Unchanged state must skip the rewrite even when encryption is on: the
    // ciphertext differs per call (random IV), so the skip decision has to be
    // made on the plaintext snapshot, not on the payload.
    {
      const skipPath = path.join(directory, 'skip-rewrite.json');
      const skipStore = new ProxyStore(skipPath, { encrypted: true });
      await skipStore.load();
      await skipStore.create({ id: 'skip-item', raw: 'socks5://skip-user:skip-pass@skip.test:1080' });
      const beforeStat = await fs.stat(skipPath);
      const beforeBytes = await fs.readFile(skipPath);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await skipStore.save(); // unchanged content, must not touch the file
      const afterStat = await fs.stat(skipPath);
      const afterBytes = await fs.readFile(skipPath);
      assert.strictEqual(afterStat.mtimeMs, beforeStat.mtimeMs, 'unchanged save() must skip the rewrite');
      assert.ok(afterBytes.equals(beforeBytes), 'unchanged save() must not alter file bytes');
      await skipStore.update('skip-item', { name: 'renamed' }); // changed content still persists
      const changedStat = await fs.stat(skipPath);
      assert.ok(changedStat.mtimeMs > beforeStat.mtimeMs, 'changed state must rewrite the file');
      const skipRestart = new ProxyStore(skipPath);
      await skipRestart.load();
      assert.strictEqual(skipRestart.get('skip-item').name, 'renamed');
      const backupFile = skipPath + '.bak';
      await fs.copyFile(skipPath, backupFile);
      await fs.unlink(skipPath);
      await skipRestart.load();
      assert.strictEqual(skipRestart.get('skip-item').name, 'renamed');
      const original = await fs.readFile(skipPath);
      const corrupt = Buffer.from(original);
      corrupt[corrupt.length - 1] ^= 1;
      await fs.writeFile(skipPath, corrupt);
      await assert.rejects(skipRestart.update('skip-item', { name: 'rejected' }), /代理库/);
      assert.deepStrictEqual(await fs.readFile(skipPath), corrupt);
      assert.strictEqual(skipRestart.get('skip-item').name, 'renamed');
    }

    console.log('PROXY_PERSISTENCE_SELFTEST_OK migration=1 restart=1 encoding=1 escaped_separator=1 special_credentials=1 remark=1 blank_patch=1 masked_patch=1 explicit_clear=1 clear_restart=1 duplicate_ids=1 mutation_queue=1 flush=1 tmp_scan=1 backup_recovery=1 corrupt_preserved=1 rollback=1 replace_all=1 long_credentials=1 skip_unchanged_rewrite=1');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
