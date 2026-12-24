import assert from 'node:assert/strict';
import test from 'node:test';
import { loadResolver } from './helpers.mjs';

function freshCache(best, order) {
  return JSON.stringify({ best, order, checkedAt: Date.now(), failed: [], reasons: {} });
}

function withCache(best, order) {
  return { 'prefixes:v1': freshCache(best, order) };
}

test('resolver 只改写下载型 GitHub URL，blob 转 raw', async () => {
  const { resolve, calls } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: withCache('https://p.example', ['https://p.example']),
  });

  const cases = [
    [
      'https://github.com/zerx-lab/FluxDown/archive/refs/heads/main.zip',
      'https://p.example/https://github.com/zerx-lab/FluxDown/archive/refs/heads/main.zip',
    ],
    [
      'https://github.com/zerx-lab/FluxDown/archive/refs/tags/v1.0.0.zip?x=1',
      'https://p.example/https://github.com/zerx-lab/FluxDown/archive/refs/tags/v1.0.0.zip?x=1',
    ],
    [
      'https://github.com/zerx-lab/FluxDown/releases/download/v1.0.0/app.zip',
      'https://p.example/https://github.com/zerx-lab/FluxDown/releases/download/v1.0.0/app.zip',
    ],
    [
      'https://github.com/zerx-lab/FluxDown/releases/latest/download/app.zip',
      'https://p.example/https://github.com/zerx-lab/FluxDown/releases/latest/download/app.zip',
    ],
    [
      'https://github.com/zerx-lab/FluxDown/raw/main/README.md',
      'https://p.example/https://github.com/zerx-lab/FluxDown/raw/main/README.md',
    ],
    [
      'https://github.com/zerx-lab/FluxDown/blob/main/docs/a.txt',
      'https://p.example/https://raw.githubusercontent.com/zerx-lab/FluxDown/main/docs/a.txt',
    ],
    [
      'https://codeload.github.com/zerx-lab/FluxDown/zip/refs/heads/main?x=1',
      'https://p.example/https://codeload.github.com/zerx-lab/FluxDown/zip/refs/heads/main?x=1',
    ],
    [
      'https://raw.githubusercontent.com/zerx-lab/FluxDown/main/a.txt',
      'https://p.example/https://raw.githubusercontent.com/zerx-lab/FluxDown/main/a.txt',
    ],
    [
      'https://objects.githubusercontent.com/x?a=1',
      'https://p.example/https://objects.githubusercontent.com/x?a=1',
    ],
    [
      'https://gist.githubusercontent.com/u/id/raw/a.txt',
      'https://p.example/https://gist.githubusercontent.com/u/id/raw/a.txt',
    ],
  ];

  for (const [input, expected] of cases) {
    const result = await resolve({ url: input });
    assert.equal(result.url, expected, input);
  }
  assert.equal(calls.length, 0, '新鲜缓存不应复核');
});

test('resolver 对非下载路径返回 null', async () => {
  const { resolve, calls } = loadResolver({ storage: withCache('https://p.example', ['https://p.example']) });
  for (const url of [
    'https://github.com/zerx-lab/FluxDown',
    'https://github.com/zerx-lab/FluxDown/issues/1',
    'https://github.com/zerx-lab/FluxDown/pull/2',
    'https://github.com/zerx-lab/FluxDown/tree/main',
    'https://github.com/zerx-lab/FluxDown/releases/tag/v1.0.0',
    'https://github.com/zerx-lab/FluxDown/commit/abc',
    'https://example.com/file.zip',
  ]) {
    assert.equal(await resolve({ url }), null, url);
  }
  assert.equal(calls.length, 0);
});

test('无缓存且未配置前缀时直连，不探测', async () => {
  const { resolve, calls } = loadResolver({ config: { prefixes: [] }, storage: {} });
  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://github.com/o/r/archive/refs/heads/main.zip',
  );
  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/blob/main/a.txt' })).url,
    'https://raw.githubusercontent.com/o/r/main/a.txt',
  );
  assert.equal(calls.length, 0);
});

test('无缓存时按设置顺序试前两个前缀，第二个可用就用它并写缓存', async () => {
  const { resolve, calls, store } = loadResolver({
    config: { prefixes: ['https://p1.example', 'https://p2.example', 'https://p3.example'] },
    storage: {},
    fetchImpl: async (opts) =>
      opts.url.startsWith('https://p2.example/')
        ? { status: 200, headers: {}, body: '', truncated: false }
        : { status: 502, headers: {}, body: '', truncated: false },
  });

  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://p2.example/https://github.com/o/r/archive/refs/heads/main.zip',
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://p1.example/https://github.com/robots.txt');
  assert.equal(calls[1].url, 'https://p2.example/https://github.com/robots.txt');
  assert.equal(calls[0].headers.range, 'bytes=0-0');
  const cache = JSON.parse(store.get('prefixes:v1'));
  assert.equal(cache.best, 'https://p2.example');
  assert.deepEqual(cache.order, ['https://p2.example']);
  assert.ok(cache.checkedAt > 0);
  assert.deepEqual(cache.failed, ['https://p1.example']);
});

test('无缓存时最多试两个前缀，都失败则直连并写负缓存', async () => {
  const { resolve, calls, store } = loadResolver({
    config: { prefixes: ['https://p1.example', 'https://p2.example', 'https://p3.example'] },
    storage: {},
    fetchImpl: async () => ({ status: 503, headers: {}, body: '', truncated: false }),
  });

  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://github.com/o/r/archive/refs/heads/main.zip',
  );
  assert.equal(calls.length, 2, '只应尝试前两个前缀');
  const cache = JSON.parse(store.get('prefixes:v1'));
  assert.equal(cache.best, null);
  assert.deepEqual(cache.order, []);
  assert.ok(cache.checkedAt > 0);
  assert.deepEqual(cache.failed, ['https://p1.example', 'https://p2.example']);
});

test('缓存过期时复核失败，验证并换 order 下一个', async () => {
  const stale = JSON.stringify({
    best: 'https://p1.example',
    order: ['https://p1.example', 'https://p2.example'],
    checkedAt: 1,
    failed: [],
    reasons: {},
  });
  const { resolve, calls } = loadResolver({
    config: { prefixes: ['https://p1.example', 'https://p2.example'] },
    storage: { 'prefixes:v1': stale },
    fetchImpl: async (opts) =>
      opts.url.startsWith('https://p2.example/')
        ? { status: 200, headers: {}, body: '', truncated: false }
        : { status: 500, headers: {}, body: '', truncated: false },
  });

  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://p2.example/https://github.com/o/r/archive/refs/heads/main.zip',
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://p1.example/https://github.com/robots.txt');
  assert.equal(calls[1].url, 'https://p2.example/https://github.com/robots.txt');
  assert.equal(calls[0].headers.range, 'bytes=0-0');
});

test('缓存过期、复核失败且没有后备时直连', async () => {
  const stale = JSON.stringify({
    best: 'https://p1.example',
    order: ['https://p1.example'],
    checkedAt: 1,
    failed: [],
    reasons: {},
  });
  const { resolve } = loadResolver({
    config: { prefixes: ['https://p1.example'] },
    storage: { 'prefixes:v1': stale },
    fetchImpl: async () => ({ status: 503, headers: {}, body: '', truncated: false }),
  });
  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://github.com/o/r/archive/refs/heads/main.zip',
  );
});

test('缓存过期且 cfg 没有前缀时直连，不探测', async () => {
  const stale = JSON.stringify({
    best: 'https://p1.example',
    order: ['https://p1.example'],
    checkedAt: 1,
    failed: [],
    reasons: {},
  });
  const { resolve, calls } = loadResolver({
    config: { prefixes: [] },
    storage: { 'prefixes:v1': stale },
  });
  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://github.com/o/r/archive/refs/heads/main.zip',
  );
  assert.equal(calls.length, 0);
});

test('前缀末尾斜杠不会产生双斜杠', async () => {
  const { resolve } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: {
      'prefixes:v1': JSON.stringify({ best: 'https://p.example/', order: ['https://p.example/'], checkedAt: Date.now() }),
    },
  });
  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://p.example/https://github.com/o/r/archive/refs/heads/main.zip',
  );
});

test('resolve 在取消信号下返回 null', async () => {
  const { resolve } = loadResolver({ storage: withCache('https://p.example', ['https://p.example']) });
  const controller = new AbortController();
  controller.abort();
  assert.equal(
    await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip', signal: controller.signal }),
    null,
  );
});

const SIGNED_ASSET =
  'https://release-assets.githubusercontent.com/github-production-release-asset/123456/9f8e7d?sp=r&sv=2024-11-04&sr=b&se=2026-12-31T00%3A00%3A00Z&sig=q%2FAb%3D&jwt=eyJhbGciOiJIUzI1NiJ9';

test('签名资产 URL 前缀返回 206 时改写并原样保留 query', async () => {
  const { resolve, calls } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: withCache('https://p.example', ['https://p.example']),
    fetchImpl: async () => ({ status: 206, headers: {}, body: '', truncated: false }),
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, 'https://p.example/' + SIGNED_ASSET);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://p.example/' + SIGNED_ASSET);
  assert.ok(calls[0].url.includes('sig=q%2FAb%3D'), 'query 里的签名必须保留');
  assert.ok(calls[0].url.includes('se=2026-12-31T00%3A00%3A00Z'));
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers.range, 'bytes=0-0');
});

test('签名资产 URL 前缀返回 403 时直连，best/order/failed 不变，第二次不再试', async () => {
  const { resolve, calls, store } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: withCache('https://p.example', ['https://p.example']),
    fetchImpl: async () => ({ status: 403, headers: {}, body: '', truncated: false }),
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, SIGNED_ASSET);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://p.example/' + SIGNED_ASSET);

  const cache = JSON.parse(store.get('prefixes:v1'));
  assert.equal(cache.best, 'https://p.example');
  assert.deepEqual(cache.order, ['https://p.example']);
  assert.deepEqual(cache.failed, []);
  const blockedAt = cache.assetBlocked['https://p.example'];
  assert.equal(typeof blockedAt, 'number', 'assetBlocked 记的是写入时间戳');
  assert.ok(blockedAt > Date.now() - 60000);

  // assetBlocked 新鲜：同样的签名 URL 不再多打请求。
  assert.equal((await resolve({ url: SIGNED_ASSET })).url, SIGNED_ASSET);
  assert.equal(calls.length, 1);
});

test('签名资产 URL 前缀返回 500 时直连，不写 assetBlocked', async () => {
  const { resolve, calls, store } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: withCache('https://p.example', ['https://p.example']),
    fetchImpl: async () => ({ status: 500, headers: {}, body: '', truncated: false }),
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, SIGNED_ASSET);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://p.example/' + SIGNED_ASSET);

  const cache = JSON.parse(store.get('prefixes:v1'));
  assert.equal(cache.assetBlocked, undefined, '5xx 不是拒绝，不能拉黑前缀');
  assert.equal(cache.best, 'https://p.example');
  assert.deepEqual(cache.order, ['https://p.example']);
  assert.deepEqual(cache.failed, []);

  // 下一次仍会尝试前缀：上游 500 是临时的。
  assert.equal((await resolve({ url: SIGNED_ASSET })).url, SIGNED_ASSET);
  assert.equal(calls.length, 2);
});

test('assetBlocked 超过 10 分钟后过期，重新尝试前缀', async () => {
  const staleAt = Date.now() - 11 * 60000;
  const { resolve, calls, store } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: {
      'prefixes:v1': JSON.stringify({
        best: 'https://p.example',
        order: ['https://p.example'],
        checkedAt: Date.now(),
        failed: [],
        reasons: {},
        assetBlocked: { 'https://p.example': staleAt },
      }),
    },
    fetchImpl: async () => ({ status: 206, headers: {}, body: '', truncated: false }),
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, 'https://p.example/' + SIGNED_ASSET);
  assert.equal(calls.length, 1, '过期后必须重新探测前缀');
  assert.equal(calls[0].url, 'https://p.example/' + SIGNED_ASSET);
  // 探测成功后不再改写 assetBlocked，过期条目原样留着。
  assert.deepEqual(JSON.parse(store.get('prefixes:v1')).assetBlocked, { 'https://p.example': staleAt });
});

test('旧版的布尔 assetBlocked 没有时间戳，按过期处理（不再永久拉黑）', async () => {
  const { resolve, calls } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: {
      'prefixes:v1': JSON.stringify({
        best: 'https://p.example',
        order: ['https://p.example'],
        checkedAt: Date.now(),
        failed: [],
        reasons: {},
        assetBlocked: { 'https://p.example': true },
      }),
    },
    fetchImpl: async () => ({ status: 206, headers: {}, body: '', truncated: false }),
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, 'https://p.example/' + SIGNED_ASSET);
  assert.equal(calls.length, 1);
});

test('签名资产 URL 即使缓存过期也只试 chosen 一个前缀', async () => {
  const stale = JSON.stringify({
    best: 'https://p1.example',
    order: ['https://p1.example', 'https://p2.example'],
    checkedAt: 1,
    failed: [],
    reasons: {},
  });
  const { resolve, calls } = loadResolver({
    config: { prefixes: ['https://p1.example', 'https://p2.example'] },
    storage: { 'prefixes:v1': stale },
    fetchImpl: async () => ({ status: 403, headers: {}, body: '', truncated: false }),
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, SIGNED_ASSET);
  assert.equal(calls.length, 1, '不能退回普通探测流程');
  assert.equal(calls[0].url, 'https://p1.example/' + SIGNED_ASSET);
});

test('签名资产 URL 的 assetBlocked 是脏数据时按缺失处理', async () => {
  const { resolve, calls, store } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: {
      'prefixes:v1': JSON.stringify({
        best: 'https://p.example',
        order: ['https://p.example'],
        checkedAt: Date.now(),
        failed: [],
        reasons: {},
        assetBlocked: ['https://p.example'],
      }),
    },
    fetchImpl: async () => ({ status: 206, headers: {}, body: '', truncated: false }),
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, 'https://p.example/' + SIGNED_ASSET);
  assert.equal(calls.length, 1);
  // 成功路径不写缓存：脏值既不被信任、也不会被当成阻塞。
  assert.deepEqual(JSON.parse(store.get('prefixes:v1')).assetBlocked, ['https://p.example']);
});

test('非签名下载 URL 与 media 直链不额外请求', async () => {
  const { resolve, calls } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: withCache('https://p.example', ['https://p.example']),
    fetchImpl: async () => ({ status: 206, headers: {}, body: '', truncated: false }),
  });

  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/releases/download/v1/x.zip' })).url,
    'https://p.example/https://github.com/o/r/releases/download/v1/x.zip',
  );
  assert.equal(
    (await resolve({ url: 'https://media.githubusercontent.com/media/o/r/main/a.bin?raw=1' })).url,
    'https://p.example/https://media.githubusercontent.com/media/o/r/main/a.bin?raw=1',
  );
  // 没有 sig/se 的 release-assets 地址按普通直通处理，同样不探测。
  assert.equal(
    (await resolve({ url: 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?x=1' })).url,
    'https://p.example/https://release-assets.githubusercontent.com/github-production-release-asset/1/2?x=1',
  );
  assert.equal(calls.length, 0);
});

test('签名资产 URL 无缓存时只试配置里的第一个前缀', async () => {
  const { resolve, calls } = loadResolver({
    config: { prefixes: ['https://p1.example', 'https://p2.example'] },
    storage: {},
    fetchImpl: async () => ({ status: 206, headers: {}, body: '', truncated: false }),
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, 'https://p1.example/' + SIGNED_ASSET);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://p1.example/' + SIGNED_ASSET);
});

test('签名资产 URL 探测网络错误时直连但不记 assetBlocked', async () => {
  const { resolve, calls, store } = loadResolver({
    config: { prefixes: ['https://p.example'] },
    storage: withCache('https://p.example', ['https://p.example']),
    fetchImpl: async () => {
      throw new Error('fetch failed');
    },
  });

  assert.equal((await resolve({ url: SIGNED_ASSET })).url, SIGNED_ASSET);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(store.get('prefixes:v1')).assetBlocked, undefined);
});
