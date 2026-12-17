import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'main.js'), 'utf8');

function flatten(items) {
  const out = [];
  for (const item of items) {
    if (Array.isArray(item)) out.push(...flatten(item));
    else if (item === null || item === undefined || item === true || item === false) continue;
    else out.push(item);
  }
  return out;
}

function h(kind, props, ...children) {
  if (typeof kind === 'function') return kind({ ...props, children: flatten(children) });
  return { k: kind, p: props ? { ...props } : {}, c: flatten(children) };
}

function find(node, predicate) {
  if (!node) return null;
  if (predicate(node)) return node;
  for (const child of node.c || []) {
    const hit = find(child, predicate);
    if (hit) return hit;
  }
  return null;
}

function collectText(node, out = []) {
  if (!node) return out;
  if (typeof node.p?.text === 'string') out.push(node.p.text);
  for (const child of node.c || []) collectText(child, out);
  return out;
}

function makeCtx() {
  return {
    session: 'session-1',
    props: {},
    taskId: null,
    locale: 'zh-CN',
    refresh() {},
    close() {},
    async navigate() {},
    images: { async load() { return ''; }, async release() {} },
  };
}

function loadPlugin(fetchImpl, settings = {}) {
  const views = new Map();
  const commands = new Map();
  const toasts = [];
  const created = [];
  const flux = {
    ui: {
      h,
      view(id, def) {
        views.set(id, def);
      },
      toast(level, text) {
        toasts.push({ level, text });
      },
    },
    fetch: (...args) => fetchImpl(...args),
    tasks: {
      async create(params) {
        created.push(params);
        return { taskId: 'task-1' };
      },
    },
    commands: {
      register(id, handler) {
        commands.set(id, handler);
      },
    },
    settings: { token: '', sort: 'best', perPage: 20, verbose: false, ...settings },
    logger: { info() {}, warn() {}, error() {} },
    timers: { setTimeout: () => 0, setInterval: () => 0, clear() {} },
  };
  const sandbox = { flux, console: { log() {}, info() {}, warn() {}, error() {}, debug() {} } };
  vm.runInNewContext(source, sandbox, { filename: 'main.js' });
  return { views, commands, toasts, created, flux };
}

const SEARCH_FIXTURE = {
  total_count: 2,
  items: [
    {
      full_name: 'zerx-lab/FluxDown',
      stargazers_count: 1234,
      language: 'Rust',
      pushed_at: '2026-01-02T03:04:05Z',
      default_branch: 'main',
    },
    {
      full_name: 'example/tiny',
      stargazers_count: 7,
      language: null,
      pushed_at: '2025-12-31T10:00:00Z',
      default_branch: 'dev',
    },
  ],
};

function jsonResponse(status, body, headers = {}) {
  return { status, headers, body: JSON.stringify(body), truncated: false };
}

test('注册 search 视图与 search 命令', () => {
  const plugin = loadPlugin(async () => {
    throw new Error('不应发起请求');
  });
  assert.ok(plugin.views.has('search'));
  assert.ok(plugin.commands.has('search'));
});

test('init + render 返回合法节点树', () => {
  const plugin = loadPlugin(async () => {
    throw new Error('不应发起请求');
  });
  const view = plugin.views.get('search');
  const state = view.init(makeCtx());
  const tree = view.render(state);
  assert.equal(typeof tree, 'object');
  assert.equal(typeof tree.k, 'string');
  const walk = (node) => {
    assert.equal(typeof node.k, 'string');
    for (const child of node.c || []) walk(child);
  };
  walk(tree);
});

test('搜索事件把结果映射为表格行', async () => {
  const plugin = loadPlugin(async () => jsonResponse(200, SEARCH_FIXTURE, { 'x-ratelimit-remaining': '9' }));
  const view = plugin.views.get('search');
  const state = view.init(makeCtx());

  await view.event(state, { node: 'root/toolbar/q', type: 'change', value: 'fluxdown' });
  await view.event(state, { node: 'root/toolbar/go', type: 'press' });

  const tree = view.render(state);
  const table = find(tree, (node) => node.k === 'table' && node.p.key === 'results');
  assert.ok(table);
  assert.equal(table.p.rows.length, 2);
  assert.equal(table.p.rows[0].key, 'zerx-lab/FluxDown');
  assert.equal(table.p.rows[0].stars, '1234');
  assert.equal(table.p.rows[0].language, 'Rust');
  assert.equal(table.p.rows[1].key, 'example/tiny');
  assert.equal(table.p.rows[1].language, '—');
});

test('行操作 source 用 github.com archive 链接创建下载', async () => {
  const plugin = loadPlugin(async () => jsonResponse(200, SEARCH_FIXTURE));
  const view = plugin.views.get('search');
  const state = view.init(makeCtx());

  await view.event(state, { node: 'root/toolbar/q', type: 'change', value: 'fluxdown' });
  await view.event(state, { node: 'root/toolbar/go', type: 'press' });
  await view.event(state, {
    node: 'root/results',
    type: 'rowAction',
    key: 'zerx-lab/FluxDown',
    action: 'source',
  });

  assert.equal(plugin.created.length, 1);
  assert.equal(
    plugin.created[0].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/heads/main.zip',
  );
  assert.ok(plugin.toasts.some((toast) => toast.level === 'success'));
});

test('403 配额耗尽显示 token 提示且 render 不抛', async () => {
  const plugin = loadPlugin(async () =>
    jsonResponse(
      403,
      { message: 'API rate limit exceeded' },
      { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' },
    ),
  );
  const view = plugin.views.get('search');
  const state = view.init(makeCtx());

  await view.event(state, { node: 'root/toolbar/q', type: 'change', value: 'fluxdown' });
  await view.event(state, { node: 'root/toolbar/go', type: 'press' });

  const tree = view.render(state);
  const status = find(tree, (node) => node.k === 'text' && node.p.key === 'status');
  assert.ok(status);
  assert.match(status.p.text, /配额/);
  assert.match(status.p.text, /token/);
  assert.match(status.p.text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  const joined = collectText(tree).join('\n');
  assert.match(joined, /提高配额/);
});

test('最新 Release 返回 404 时给出普通提示而非异常', async () => {
  const plugin = loadPlugin(async ({ url }) => {
    if (url.includes('/releases/latest')) return jsonResponse(404, { message: 'Not Found' });
    return jsonResponse(200, SEARCH_FIXTURE);
  });
  const view = plugin.views.get('search');
  const state = view.init(makeCtx());

  await view.event(state, { node: 'root/toolbar/q', type: 'change', value: 'fluxdown' });
  await view.event(state, { node: 'root/toolbar/go', type: 'press' });
  await view.event(state, {
    node: 'root/results',
    type: 'rowAction',
    key: 'example/tiny',
    action: 'releases',
  });

  const tree = view.render(state);
  assert.equal(state.detail.error, null);
  assert.match(state.detail.note, /没有发布 Release/);
  assert.equal(find(tree, (node) => node.k === 'callout' && node.p.key === 'detailError'), null);
});
