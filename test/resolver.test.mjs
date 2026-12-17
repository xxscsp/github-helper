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
    settings: { prefixes: '' },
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
  const { resolve, calls } = loadResolver({ settings: { prefixes: '' }, storage: {} });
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
    settings: { prefixes: 'https://p1.example\nhttps://p2.example\nhttps://p3.example' },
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
    settings: { prefixes: 'https://p1.example\nhttps://p2.example\nhttps://p3.example' },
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
    storage: { 'prefixes:v1': stale },
    fetchImpl: async () => ({ status: 503, headers: {}, body: '', truncated: false }),
  });
  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://github.com/o/r/archive/refs/heads/main.zip',
  );
});

test('关闭探测时缓存过期也不复核', async () => {
  const stale = JSON.stringify({
    best: 'https://p1.example',
    order: ['https://p1.example'],
    checkedAt: 1,
    failed: [],
    reasons: {},
  });
  const { resolve, calls } = loadResolver({
    settings: { probeEnabled: false },
    storage: { 'prefixes:v1': stale },
  });
  assert.equal(
    (await resolve({ url: 'https://github.com/o/r/archive/refs/heads/main.zip' })).url,
    'https://p1.example/https://github.com/o/r/archive/refs/heads/main.zip',
  );
  assert.equal(calls.length, 0);
});

test('前缀末尾斜杠不会产生双斜杠', async () => {
  const { resolve } = loadResolver({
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
