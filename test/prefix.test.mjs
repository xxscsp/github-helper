import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { collectText, findAll, loadPlugin, makeCtx, validateTree, waitFor } from './helpers.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ok() {
  return { status: 200, headers: {}, body: '', truncated: false };
}

function fullTimeout() {
  return new Promise(() => {});
}

async function openSettings(plugin) {
  const view = plugin.view('settings');
  const state = view.init(makeCtx());
  assert.equal(typeof state.then, 'undefined', 'settings.init 不能返回 Promise');
  validateTree(view.render(state));
  plugin.clock.advance(0);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '设置页测速写入缓存');
  return { view, state };
}

test('旧 settings 迁移到 cfg:v1：去重、去尾斜杠、保留非法行展示', async () => {
  const longLine = 'https://' + 'a'.repeat(520);
  const plugin = loadPlugin(ok, {
    prefixes: [
      '  https://p1.example/  ',
      '',
      '# 注释',
      'ftp://bad.example',
      'https://p2.example',
      'https://p1.example',
      longLine,
    ].join('\n'),
    probeUrl: 'https://probe.example/item',
    perPage: 50,
    sort: 'updated',
  });

  const { view, state } = await openSettings(plugin);
  const config = plugin.configState();
  assert.deepEqual(config.prefixes.slice().sort(), ['https://p1.example', 'https://p2.example']);
  assert.equal(config.probeUrl, 'https://probe.example/item');
  assert.equal(config.perPage, 50);
  assert.equal(config.sort, 'updated');

  const urls = plugin.calls.map((call) => call.url).sort();
  assert.deepEqual(urls.slice(0, 2), [
    'https://p1.example/https://probe.example/item',
    'https://p2.example/https://probe.example/item',
  ]);

  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /下列行已被忽略/);
  assert.match(text, /ftp:\/\/bad\.example — 不是 http\(s\) URL/);
  assert.match(text, /超过 512 字符/);
});

test('无效前缀只在设置页列出，activity 页不提示，verbose 日志已移除', async () => {
  const plugin = loadPlugin(ok, {
    prefixes: 'https://p.example\nftp://bad.example',
    verbose: true,
  });

  const search = plugin.view('search');
  const searchTree = search.render(search.init(makeCtx()));
  validateTree(searchTree);
  const searchText = collectText(searchTree).join(' ');
  assert.doesNotMatch(searchText, /无效前缀/);
  assert.doesNotMatch(searchText, /下列行已被忽略/);

  const { view, state } = await openSettings(plugin);
  const statusText = collectText(view.render(state)).join(' ');
  assert.match(statusText, /下列行已被忽略：ftp:\/\/bad\.example — 不是 http\(s\) URL/);
  assert.equal(plugin.logs.length, 0, '旧 verbose=true 不再产生调试日志');
});

test('测速后按耗时升序重排，失败项排最后并写回配置与缓存', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.startsWith('https://slow.example/')) {
        await delay(40);
        throw new Error('down');
      }
      if (opts.url.startsWith('https://medium.example/')) {
        await delay(25);
        return ok();
      }
      return ok();
    },
    { prefixes: 'https://slow.example\nhttps://medium.example\nhttps://fast.example' },
  );

  const view = plugin.view('settings');
  const state = view.init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length === 3, 2000, '三个前缀并发测速');
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '测速结束写入');

  const config = plugin.configState();
  assert.deepEqual(config.prefixes, [
    'https://fast.example',
    'https://medium.example',
    'https://slow.example',
  ]);
  const cache = plugin.probeState();
  assert.deepEqual(cache.order, ['https://fast.example', 'https://medium.example']);
  assert.equal(cache.best, 'https://fast.example');
  assert.deepEqual(cache.failed, ['https://slow.example']);
  assert.match(cache.reasons['https://slow.example'], /down/);

  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /down/);
  assert.match(text, /[0-9]+ ms/);
  assert.match(text, /最近测速：.+/);
});

test('测速并发上限 3，全部失败时前缀顺序不变并直连', async () => {
  const prefixes = Array.from({ length: 5 }, (_, index) => 'https://p' + index + '.example');
  const plugin = loadPlugin(async () => fullTimeout(), { prefixes: prefixes.join('\n') });

  const view = plugin.view('settings');
  const state = view.init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length === 3, 2000, '首批 3 个并发测速');
  await delay(20);
  assert.equal(plugin.calls.length, 3, '不应超过 3 个并发');

  plugin.clock.advance(5000);
  await waitFor(() => plugin.calls.length === 5, 2000, '第二批测速');
  plugin.clock.advance(5000);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '全部超时写入');

  const config = plugin.configState();
  assert.deepEqual(config.prefixes, prefixes, '失败项保持原相对顺序');
  const cache = plugin.probeState();
  assert.equal(cache.best, null);
  assert.deepEqual(cache.order, []);
  assert.equal(cache.failed.length, 5);

  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /全部前缀不可用，已直连 GitHub/);
  assert.match(text, /超时 5 秒/);

  const search = plugin.view('search');
  const searchText = collectText(search.render(search.init(makeCtx()))).join(' ');
  assert.doesNotMatch(searchText, /全部前缀不可用/);
});

test('旧 probeEnabled=false 被忽略：打开设置页仍然测速', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://p1.example\nhttps://p2.example', probeEnabled: false });
  await openSettings(plugin);
  assert.equal(plugin.calls.length, 2, '两个前缀都会测速');
  const cache = plugin.probeState();
  assert.ok(cache.order.indexOf(cache.best) === 0, 'best 是测速顺序里的第一个');
  assert.deepEqual(cache.order.slice().sort(), ['https://p1.example', 'https://p2.example']);
  const config = plugin.configState();
  assert.equal(Object.prototype.hasOwnProperty.call(config, 'probeEnabled'), false);
});

test('manifest 只剩一个设置视图，没有 settings 表单与已删字段', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '0.2.3');
  assert.equal(manifest.settings, undefined, '宿主设置表单已移除');
  const settingsViews = manifest.contributes.views.filter((view) => view.location === 'settings');
  assert.equal(settingsViews.length, 1);
  assert.equal(settingsViews[0].id, 'settings');
  assert.equal(settingsViews[0].title, '设置');
  assert.doesNotMatch(manifest.description, /token/i);
  assert.doesNotMatch(manifest.description, /设置页开关/);
});

test('默认配置预置一个 IPv4 前缀，留空即直连', async () => {
  const fresh = loadPlugin(ok, { probeUrl: '' });
  await waitFor(() => fresh.configState() !== null, 1000, '启动时迁移默认配置');
  assert.deepEqual(fresh.configState().prefixes, ['https://v4.gh-proxy.org']);
  assert.match(fresh.configState().probeUrl, /^https:\/\/raw\.githubusercontent\.com\//);

  const empty = loadPlugin(ok, { prefixes: '' });
  const view = empty.view('settings');
  const state = view.init(makeCtx());
  empty.clock.advance(0);
  await waitFor(() => empty.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '空前缀写入缓存');
  assert.equal(empty.calls.length, 0, '空前缀不探测');
  assert.deepEqual(empty.configState().prefixes, []);
  assert.match(collectText(view.render(state)).join(' '), /未配置前缀，当前直连 GitHub/);
});

test('启动与搜索页 init 都不测速，只迁移配置', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://p.example' });
  await waitFor(() => plugin.configState() !== null, 1000, '配置迁移');
  const search = plugin.view('search');
  const state = search.init(makeCtx());
  validateTree(search.render(state));
  await delay(20);
  plugin.clock.advance(0);
  await delay(20);
  assert.equal(plugin.calls.length, 0, '搜索页不应发起测速');
  assert.equal(plugin.probeState(), null, '搜索页不应写探测缓存');
  assert.equal(plugin.clock.timeoutCount(), 0, '启动不应留下探测定时器');
});

test('settings 与 search 的 init 同步返回首帧', () => {
  const plugin = loadPlugin(async () => fullTimeout(), { prefixes: 'https://slow.example' });
  const view = plugin.view('settings');
  const state = view.init(makeCtx());
  validateTree(view.render(state));
  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /1 个前缀 · 超时 5 秒/);
  assert.match(text, /测速/);

  const search = plugin.view('search');
  const searchState = search.init(makeCtx());
  assert.equal(typeof searchState.then, 'undefined', 'search.init 不能返回 Promise');
  validateTree(search.render(searchState));
});

test('添加前缀：去尾斜杠、拒绝非法与大小写重复', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://a.example' });
  const { view, state } = await openSettings(plugin);

  view.event(state, { node: 'root/addRow/prefixInput', type: 'change', value: 'https://b.example/' });
  view.event(state, { node: 'root/addRow/addPrefix', type: 'press' });
  await waitFor(() => plugin.configState().prefixes.length === 2, 1000, '添加后写配置');
  assert.deepEqual(plugin.configState().prefixes, ['https://a.example', 'https://b.example']);
  assert.equal(state.prefixInput, '');
  const callsAfterAdd = plugin.calls.length;
  await delay(30);
  plugin.clock.advance(0);
  await delay(30);
  assert.equal(plugin.calls.length, callsAfterAdd, '添加后不应自动测速');
  assert.match(collectText(view.render(state)).join(' '), /未测速/);

  view.event(state, { node: 'root/addRow/prefixInput', type: 'change', value: 'https://A.EXAMPLE' });
  view.event(state, { node: 'root/addRow/prefixInput', type: 'submit', value: 'https://A.EXAMPLE' });
  assert.match(state.prefixError, /已经在列表里/);
  assert.equal(plugin.configState().prefixes.length, 2);

  view.event(state, { node: 'root/addRow/prefixInput', type: 'change', value: 'ftp://bad.example' });
  view.event(state, { node: 'root/addRow/addPrefix', type: 'press' });
  assert.match(state.prefixError, /不是 http\(s\) 地址/);
  assert.equal(plugin.configState().prefixes.length, 2);
  assert.match(collectText(view.render(state)).join(' '), /不是 http\(s\) 地址/);
});

test('删除前缀持久化并重测速，回车也能提交添加', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://a.example\nhttps://b.example' });
  const { view, state } = await openSettings(plugin);
  view.event(state, { node: 'root/prefixList/prefixRow-0/rm:0', type: 'press' });
  await waitFor(() => plugin.configState().prefixes.length === 1, 1000, '删除后写配置');
  assert.deepEqual(plugin.configState().prefixes, ['https://b.example']);
  plugin.clock.advance(0);
  await waitFor(
    () => plugin.calls.filter((call) => call.url.startsWith('https://b.example/')).length >= 2,
    1000,
    '删除后重测速',
  );

  view.event(state, { node: 'root/addRow/prefixInput', type: 'change', value: 'https://c.example' });
  view.event(state, { node: 'root/addRow/prefixInput', type: 'submit', value: 'https://c.example' });
  await waitFor(
    () => plugin.configState().prefixes.indexOf('https://c.example') !== -1,
    1000,
    '回车提交添加',
  );
});

test('测速中删除前缀：旧结果不会把已删前缀写回配置', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.startsWith('https://a.example/')) return fullTimeout();
      return ok();
    },
    { prefixes: 'https://a.example\nhttps://b.example' },
  );
  const view = plugin.view('settings');
  const state = view.init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length === 2, 2000, '两个前缀开始测速');

  view.event(state, { node: 'root/prefixList/prefixRow-0/rm:0', type: 'press' });
  await waitFor(() => plugin.configState().prefixes.indexOf('https://a.example') === -1, 1000, '删除写配置');

  plugin.clock.advance(5000);
  await delay(20);
  plugin.clock.advance(0);
  await waitFor(() => plugin.probeState() !== null, 2000, '排队的重测写入缓存');
  assert.deepEqual(plugin.configState().prefixes, ['https://b.example']);
  const cache = plugin.probeState();
  assert.deepEqual(cache.order, ['https://b.example']);
  assert.equal(cache.best, 'https://b.example');
  assert.deepEqual(cache.failed, []);
});

test('探测地址非法时不保存，合法时保存并重测速', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://a.example' });
  const { view, state } = await openSettings(plugin);

  view.event(state, { node: 'root/probeUrlRow/probeUrl', type: 'change', value: 'notaurl' });
  assert.match(state.probeUrlError, /http\(s\)/);
  assert.equal(plugin.configState().probeUrl, 'https://github.com/robots.txt');

  const before = plugin.calls.length;
  view.event(state, { node: 'root/probeUrlRow/probeUrl', type: 'change', value: 'https://probe2.example/x' });
  assert.equal(state.probeUrlError, '');
  assert.equal(plugin.configState().probeUrl, 'https://probe2.example/x');
  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length > before, 1000, '改探测地址后重测速');
  assert.ok(plugin.calls[plugin.calls.length - 1].url.startsWith('https://a.example/https://probe2.example/x'));
});

test('测速按钮触发同一套探测，测速中按钮禁用并显示省略号', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://p.example' });
  const { view, state } = await openSettings(plugin);
  const before = plugin.calls.length;

  view.event(state, { node: 'root/speedRow/speedTest', type: 'press' });
  const probingTree = view.render(state);
  validateTree(probingTree);
  const button = probingTree.c.find((node) => node.p.key === 'speedRow').c[0];
  assert.equal(button.p.disabled, true);
  assert.match(collectText(probingTree).join(' '), /测速中…/);

  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length > before, 1000, '测速按钮发起探测');
  await waitFor(() => plugin.writes.filter((entry) => entry.key === 'prefixes:v1').length >= 2, 2000, '再次写入缓存');
  assert.match(collectText(view.render(state)).join(' '), /最近测速：/);
});

test('删除键是纯数字索引：宿主还原路径也不影响删除顺序', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://a.example\nhttps://b.example\nhttps://c.example' });
  const { view, state } = await openSettings(plugin);

  const buttons = findAll(view.render(state), (node) => node.k === 'button' && /^rm:/.test(String(node.p.key)));
  assert.deepEqual(
    buttons.map((node) => node.p.key),
    ['rm:0', 'rm:1', 'rm:2'],
    '删除键只含数字，不含 URL 派生字符',
  );

  view.event(state, { node: 'root/body/prefixList/prefixRow-1/rm:1', type: 'press' });
  await waitFor(() => plugin.configState().prefixes.length === 2, 1000, '按索引删除后写配置');
  assert.deepEqual(plugin.configState().prefixes, ['https://a.example', 'https://c.example']);
  const rows = findAll(view.render(state), (node) => node.k === 'stack' && /^prefixRow-/.test(String(node.p.key)));
  assert.equal(rows.length, 2, '列表只剩两行');
});

test('删除越界索引：配置不变且不抛异常', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://a.example\nhttps://b.example' });
  const { view, state } = await openSettings(plugin);
  const before = plugin.configState().prefixes.slice();

  assert.doesNotThrow(() => {
    view.event(state, { node: 'root/body/prefixList/prefixRow-9/rm:9', type: 'press' });
  });
  await delay(30);
  assert.deepEqual(plugin.configState().prefixes, before);
  assert.equal(state.prefixError, '');
});

test('添加前缀不自动测速：保持 https scheme 且不发起 fetch', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://a.example' });
  const { view, state } = await openSettings(plugin);
  const before = plugin.calls.length;

  view.event(state, { node: 'root/body/addRow/prefixInput', type: 'change', value: 'https://v6.gh-proxy.org' });
  view.event(state, { node: 'root/body/addRow/addPrefix', type: 'press' });
  await waitFor(
    () => plugin.configState().prefixes.indexOf('https://v6.gh-proxy.org') !== -1,
    1000,
    '添加后只写配置',
  );
  assert.deepEqual(plugin.configState().prefixes, ['https://a.example', 'https://v6.gh-proxy.org']);
  assert.equal(state.prefixInput, '', '添加后清空输入');
  assert.equal(state.prefixError, '', '添加后清掉旧错误');

  await delay(30);
  plugin.clock.advance(0);
  await delay(30);
  assert.equal(plugin.calls.length, before, '添加后不应发起探测');
  assert.equal(plugin.clock.timeoutCount(), 0, '添加后不应排队探测');
  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /未测速/);
});

test('探测失败只显示短语，页面不出现引擎原文与 URL', async () => {
  const plugin = loadPlugin(
    async () => {
      throw new Error('插件运行时错误: fetch 失败: error sending request for url (http://x/)');
    },
    { prefixes: 'https://p.example' },
  );
  const { view, state } = await openSettings(plugin);

  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /连接失败/);
  assert.doesNotMatch(text, /插件运行时错误/);
  assert.doesNotMatch(text, /for url/);
  assert.doesNotMatch(text, /http:\/\/x\//);
  assert.equal(plugin.probeState().reasons['https://p.example'], '连接失败');

  const fiveHundred = loadPlugin(
    async () => ({ status: 502, headers: {}, body: '', truncated: false }),
    { prefixes: 'https://q.example' },
  );
  const bad = await openSettings(fiveHundred);
  assert.match(collectText(bad.view.render(bad.state)).join(' '), /HTTP 502/);
});

test('前缀探测 404 仍视为可达', async () => {
  const plugin = loadPlugin(
    async () => ({ status: 404, headers: {}, body: '', truncated: false }),
    { prefixes: 'https://proxy.example' },
  );
  await openSettings(plugin);
  const state = plugin.probeState();
  assert.equal(state.best, 'https://proxy.example');
  assert.deepEqual(state.order, ['https://proxy.example']);
  assert.deepEqual(state.failed, []);
});
