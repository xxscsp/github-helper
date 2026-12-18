import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const mainSource = readFileSync(path.join(root, 'main.js'), 'utf8');
export const resolverSource = readFileSync(path.join(root, 'resolve.js'), 'utf8');

export function flatten(items) {
  const out = [];
  for (const item of items) {
    if (Array.isArray(item)) out.push(...flatten(item));
    else if (item === null || item === undefined || item === true || item === false) continue;
    else out.push(item);
  }
  return out;
}

export function h(kind, props, ...children) {
  if (typeof kind === 'function') return kind({ ...props, children: flatten(children) });
  return { k: kind, p: props ? { ...props } : {}, c: flatten(children) };
}

export function find(node, predicate) {
  if (!node) return null;
  if (predicate(node)) return node;
  for (const child of node.c || []) {
    const hit = find(child, predicate);
    if (hit) return hit;
  }
  return null;
}

export function findAll(node, predicate, out = []) {
  if (!node) return out;
  if (predicate(node)) out.push(node);
  for (const child of node.c || []) findAll(child, predicate, out);
  return out;
}

export function collectText(node, out = []) {
  if (!node) return out;
  if (typeof node.p?.text === 'string') out.push(node.p.text);
  for (const child of node.c || []) collectText(child, out);
  return out;
}

const CONTAINERS = new Set(['stack', 'scroll', 'card', 'section']);

// 按 views 文档的硬规则校验：节点形状、容器、子节点 key 唯一、表格行 key 为非空字符串。
export function validateTree(rootNode) {
  assert.equal(typeof rootNode, 'object');
  assert.equal(typeof rootNode.k, 'string');

  function walk(node, where) {
    assert.equal(typeof node.k, 'string', `${where}: kind`);
    assert.ok(node.p && typeof node.p === 'object', `${where}: props`);
    assert.ok(Array.isArray(node.c), `${where}: children array`);
    if (node.c.length > 0) assert.ok(CONTAINERS.has(node.k), `${where}: <${node.k}> 不接受子节点`);

    const seenKeys = new Set();
    for (let i = 0; i < node.c.length; i += 1) {
      const child = node.c[i];
      assert.equal(typeof child, 'object', `${where}[${i}]: child`);
      const key = child.p.key;
      if (key !== undefined) {
        assert.ok(typeof key === 'string' || Number.isInteger(key), `${where}[${i}]: key 类型`);
        if (typeof key === 'string') assert.ok(key.length > 0 && !key.includes('/'), `${where}[${i}]: key 非空且不含 /`);
        assert.ok(!seenKeys.has(key), `${where}[${i}]: 兄弟 key 重复 ${String(key)}`);
        seenKeys.add(key);
      }
      walk(child, `${where}/${String(key ?? i)}`);
    }

    if (node.k === 'table') {
      assert.ok(Array.isArray(node.p.columns), `${where}: columns`);
      for (const column of node.p.columns) {
        assert.equal(typeof column.key, 'string');
        assert.equal(typeof column.title, 'string');
      }
      const rowKeys = new Set();
      for (const row of node.p.rows || []) {
        assert.ok(row && typeof row === 'object', `${where}: row`);
        assert.equal(typeof row.key, 'string', `${where}: row.key 必须是字符串`);
        assert.ok(row.key.length > 0, `${where}: row.key 非空`);
        assert.ok(!rowKeys.has(row.key), `${where}: row.key 重复 ${row.key}`);
        rowKeys.add(row.key);
      }
    }
    if (node.k === 'list') {
      const itemKeys = new Set();
      for (const item of node.p.items || []) {
        assert.equal(typeof item.key, 'string');
        assert.ok(item.key.length > 0 && !itemKeys.has(item.key));
        itemKeys.add(item.key);
      }
    }
    if (['text', 'heading', 'callout', 'code', 'markdown'].includes(node.k)) {
      assert.equal(typeof node.p.text, 'string', `${where}: ${node.k}.text 必须是字符串`);
    }
  }

  walk(rootNode, 'root');
}

export function makeCtx() {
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

export function makeClock() {
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      timeouts.set(id, { fn, ms });
      return id;
    },
    setInterval(fn, ms) {
      const id = nextId;
      nextId += 1;
      intervals.set(id, { fn, ms });
      return id;
    },
    clear(id) {
      timeouts.delete(id);
      intervals.delete(id);
    },
    advance(ms) {
      const due = [];
      for (const [id, timer] of timeouts) {
        if (timer.ms <= ms) due.push([id, timer]);
      }
      for (const [id, timer] of due) {
        timeouts.delete(id);
        timer.fn();
      }
    },
    intervalCount() {
      return intervals.size;
    },
    timeoutCount() {
      return timeouts.size;
    },
  };
}

export function jsonResponse(status, body, headers = {}) {
  return {
    status,
    headers,
    body: JSON.stringify(body),
    truncated: false,
  };
}

export function loadPlugin(fetchImpl = async () => jsonResponse(200, {}), settings = {}, initialStorage = {}, options = {}) {
  const views = new Map();
  const commands = new Map();
  const toasts = [];
  const created = [];
  const calls = [];
  const logs = [];
  const store = new Map(Object.entries(initialStorage));
  const writes = [];
  const clock = makeClock();
  // 模拟升级前的 flux.settings：旧字段仍在时 main.js 会迁移到 cfg:v1。
  const mergedSettings = {
    sort: 'best',
    perPage: 20,
    probeUrl: 'https://github.com/robots.txt',
    ...settings,
  };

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
    fetch: async (opts) => {
      calls.push(opts);
      return fetchImpl(opts);
    },
    tasks: {
      async create(params) {
        created.push(params);
        return { taskId: 'task-' + created.length };
      },
    },
    commands: {
      register(id, handler) {
        commands.set(id, handler);
      },
    },
    settings: mergedSettings,
    logger: {
      info(...args) {
        logs.push(['info', ...args]);
      },
      warn(...args) {
        logs.push(['warn', ...args]);
      },
      error(...args) {
        logs.push(['error', ...args]);
      },
    },
    timers: clock,
    storage: {
      async get(key) {
        if (options.storageGet) return options.storageGet(key);
        return store.has(key) ? store.get(key) : null;
      },
      async set(key, value) {
        store.set(key, value);
        writes.push({ key, value });
      },
    },
  };

  const sandbox = {
    flux,
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
  };
  vm.runInNewContext(mainSource, sandbox, { filename: 'main.js' });

  return {
    views,
    commands,
    toasts,
    created,
    calls,
    logs,
    store,
    writes,
    clock,
    settings: mergedSettings,
    view(id) {
      const def = views.get(id);
      assert.ok(def, `view ${id} 未注册`);
      return def;
    },
    probeState() {
      const raw = store.get('prefixes:v1');
      return raw ? JSON.parse(raw) : null;
    },
    configState() {
      const raw = store.get('cfg:v1');
      return raw ? JSON.parse(raw) : null;
    },
    classify: sandbox.classifyGitHubInput,
  };
}

export function loadResolver({ config = {}, storage = {}, fetchImpl } = {}) {
  const calls = [];
  const mergedConfig = {
    prefixes: [],
    probeUrl: 'https://github.com/robots.txt',
    perPage: 20,
    sort: 'best',
    ...config,
  };
  const store = new Map(Object.entries({ 'cfg:v1': JSON.stringify(mergedConfig), ...storage }));
  const flux = {
    settings: {},
    storage: {
      async get(key) {
        return store.has(key) ? store.get(key) : null;
      },
      async set(key, value) {
        store.set(key, value);
      },
    },
    logger: { info() {}, warn() {}, error() {} },
    fetch: async (opts) => {
      calls.push(opts);
      if (fetchImpl) return fetchImpl(opts);
      return { status: 200, headers: {}, body: '', truncated: false };
    },
  };
  const sandbox = { flux, console: { log() {}, info() {}, warn() {}, error() {} } };
  vm.runInNewContext(resolverSource, sandbox, { filename: 'resolve.js' });
  assert.equal(typeof sandbox.resolve, 'function', 'resolve.js 必须挂载 globalThis.resolve');
  return { resolve: sandbox.resolve, calls, store, config: mergedConfig };
}

// 执行 flux.timers 里排队的 0ms 网络任务，并让 Promise 链完成。
export async function flushTimers(plugin, steps = 50) {
  for (let i = 0; i < steps; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (plugin.clock.timeoutCount() === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (plugin.clock.timeoutCount() === 0) return;
    }
    plugin.clock.advance(10000);
  }
  throw new Error('flushTimers 未能清空定时器');
}

export async function waitFor(predicate, timeoutMs = 2000, label = '条件') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`waitFor 超时：${label}`);
}
