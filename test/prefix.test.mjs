import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { collectText, loadPlugin, makeCtx, validateTree, waitFor } from './helpers.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ok() {
  return { status: 200, headers: {}, body: '', truncated: false };
}

function signature(prefixes, settings = {}) {
  return [
    prefixes,
    settings.probeUrl || 'https://github.com/robots.txt',
    settings.probeEnabled === false ? '0' : '1',
  ].join('\n');
}

function cached(prefixes, settings = {}) {
  return JSON.stringify({
    best: 'https://p.example',
    order: ['https://p.example'],
    checkedAt: Date.now(),
    signature: signature(prefixes, settings),
  });
}

test('前缀解析：去重、去尾斜杠、忽略注释与非法行', async () => {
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
    probeUrl: 'https://github.com/robots.txt',
  });

  const view = plugin.view('prefix-status');
  const state2 = view.init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(
    () => plugin.writes.some((entry) => entry.key === 'prefixes:v1'),
    2000,
    '前缀探测写入',
  );
  const state = plugin.probeState();
  assert.deepEqual(state.order, ['https://p1.example', 'https://p2.example']);
  assert.equal(state.best, 'https://p1.example');
  assert.deepEqual(state.failed, []);
  assert.equal(state.invalid.length, 2);
  assert.ok(state.invalid.some((item) => item.reason.includes('http')));
  assert.ok(state.invalid.some((item) => item.reason.includes('512')));

  const urls = plugin.calls.map((call) => call.url);
  assert.deepEqual(urls.slice(0, 2), [
    'https://p1.example/https://github.com/robots.txt',
    'https://p2.example/https://github.com/robots.txt',
  ]);

  const tree = view.render(state2);
  validateTree(tree);
  const text = collectText(tree).join(' ');
  assert.match(text, /https:\/\/p1\.example/);
  assert.match(text, /下列行已被忽略/);
});

test('无效前缀只在设置页列出，activity 页不提示且 verbose 记录', async () => {
  const plugin = loadPlugin(ok, {
    prefixes: 'https://p.example\nftp://bad.example',
    probeEnabled: false,
    verbose: true,
  });

  const search = plugin.view('search');
  const searchTree = search.render(search.init(makeCtx()));
  validateTree(searchTree);
  const searchText = collectText(searchTree).join(' ');
  assert.doesNotMatch(searchText, /无效前缀/);
  assert.doesNotMatch(searchText, /行无效前缀已被忽略/);
  assert.doesNotMatch(searchText, /下载前缀：/);

  const status = plugin.view('prefix-status');
  const statusTree = status.render(status.init(makeCtx()));
  validateTree(statusTree);
  const statusText = collectText(statusTree).join(' ');
  assert.match(statusText, /下列行已被忽略：ftp:\/\/bad\.example — 不是 http\(s\) URL/);

  plugin.clock.advance(0);
  await waitFor(
    () => plugin.logs.some(([, message]) => String(message).includes('[prefix] ignored 1 line(s)')),
    2000,
    '无效前缀 verbose 日志',
  );
  assert.ok(plugin.logs.some(([, message]) => String(message).includes('ftp://bad.example')));
});

test('前缀探测：单个前缀 5 秒超时后换下一个', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.startsWith('https://slow.example/')) {
        return new Promise(() => {});
      }
      return ok();
    },
    { prefixes: 'https://slow.example\nhttps://fast.example', probeEnabled: true },
  );

  plugin.view('prefix-status').init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length === 2, 2000, '两个前缀开始探测');
  plugin.clock.advance(5000);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '探测结束写入');

  const state = plugin.probeState();
  assert.equal(state.best, 'https://fast.example');
  assert.deepEqual(state.order, ['https://fast.example']);
  assert.deepEqual(state.failed, ['https://slow.example']);
  assert.equal(state.reasons['https://slow.example'], '超时 5 秒');
});

test('前缀探测并发上限 3，全部失败时直连', async () => {
  const prefixes = Array.from({ length: 5 }, (_, index) => 'https://p' + index + '.example');
  const plugin = loadPlugin(async () => new Promise(() => {}), {
    prefixes: prefixes.join('\n'),
    probeEnabled: true,
  });

  plugin.view('prefix-status').init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length === 3, 2000, '首批 3 个并发探测');
  await delay(20);
  assert.equal(plugin.calls.length, 3, '不应超过 3 个并发');

  plugin.clock.advance(5000);
  await waitFor(() => plugin.calls.length === 5, 2000, '第二批探测');
  plugin.clock.advance(5000);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '全部超时写入');

  const state = plugin.probeState();
  assert.equal(state.best, null);
  assert.deepEqual(state.order, []);
  assert.equal(state.failed.length, 5);

  const view = plugin.view('prefix-status');
  const renderState = view.init(makeCtx());
  const tree = view.render(renderState);
  validateTree(tree);
  assert.match(collectText(tree).join(' '), /全部前缀不可用/);

  const search = plugin.view('search');
  const searchTree = search.render(search.init(makeCtx()));
  validateTree(searchTree);
  const searchText = collectText(searchTree).join(' ');
  assert.doesNotMatch(searchText, /下载前缀/);
  assert.doesNotMatch(searchText, /全部前缀不可用/);
});

test('关闭探测时按配置顺序直接用第一个，不发探测请求', async () => {
  const plugin = loadPlugin(ok, {
    prefixes: 'https://p1.example\nhttps://p2.example',
    probeEnabled: false,
  });
  plugin.view('prefix-status').init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '探测缓存写入');
  assert.equal(plugin.calls.length, 0);
  const state = plugin.probeState();
  assert.equal(state.best, 'https://p1.example');
  assert.deepEqual(state.order, ['https://p1.example', 'https://p2.example']);
  assert.equal(state.checkedAt > 0, true);
});

test('manifest 默认预置一个 IPv4 前缀，文案说明留空即直连', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const setting = manifest.settings.find((item) => item.key === 'prefixes');
  assert.ok(setting, 'settings 里有 prefixes');
  assert.equal(setting.default, 'https://v4.gh-proxy.org', '默认只预置一个 IPv4 前缀');
  assert.match(setting.description, /默认预置一个 IPv4 前缀 https:\/\/v4\.gh-proxy\.org/);
  assert.match(setting.description, /留空/);
  assert.match(setting.description, /直连/);
  assert.doesNotMatch(setting.description, /不内置任何镜像/);
  assert.match(setting.localizations.zh.description, /默认预置一个 IPv4 前缀/);
  assert.match(setting.localizations.zh.description, /留空（留空 = 直连 GitHub）/);
  assert.match(setting.localizations.en.description, /https:\/\/v4\.gh-proxy\.org/);
  assert.match(setting.localizations.en.description, /leave the field empty/i);
  assert.doesNotMatch(setting.localizations.en.description, /no mirror is built in/i);
});

test('只填一行前缀时解析出一条并直接使用', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://v4.gh-proxy.org', probeEnabled: false });
  const view = plugin.view('prefix-status');
  const state = view.init(makeCtx());
  view.render(state);
  plugin.clock.advance(0);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '单行前缀写入缓存');
  const cache = plugin.probeState();
  assert.deepEqual(cache.order, ['https://v4.gh-proxy.org']);
  assert.equal(cache.best, 'https://v4.gh-proxy.org');
  assert.equal(plugin.calls.length, 0, '探测关闭时不发请求');
  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /前缀列表：1 个/);
  assert.match(text, /https:\/\/v4\.gh-proxy\.org/);
});

test('前缀为空时直连，不探测', async () => {
  const plugin = loadPlugin(ok, { prefixes: '' });
  plugin.view('prefix-status').init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '空前缀写入');
  assert.equal(plugin.calls.length, 0);
  const state = plugin.probeState();
  assert.equal(state.best, null);
  assert.deepEqual(state.order, []);
  assert.ok(state.checkedAt > 0, '空前缀列表也必须写 checkedAt');
});

test('启动与搜索页 init 都不探测，也不设定时器', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://p.example' });
  const search = plugin.view('search');
  const state = search.init(makeCtx());
  validateTree(search.render(state));
  await delay(20);
  plugin.clock.advance(0);
  await delay(20);
  assert.equal(plugin.calls.length, 0, '搜索页不应发起探测');
  assert.equal(plugin.writes.length, 0, '搜索页不应写探测缓存');
  assert.equal(plugin.clock.timeoutCount(), 0, '启动不应留下探测定时器');
});

test('prefix-status 与 search 的 init 同步返回首帧，不等待探测', () => {
  const plugin = loadPlugin(async () => new Promise(() => {}), { prefixes: 'https://slow.example' });
  const view = plugin.view('prefix-status');
  const state = view.init(makeCtx());
  assert.equal(typeof state.then, 'undefined', 'init 不能返回 Promise');

  const tree = view.render(state);
  validateTree(tree);
  const text = collectText(tree).join(' ');
  assert.match(text, /正在探测|尚未探测/);
  assert.match(text, /立即探测|正在探测/);

  const search = plugin.view('search');
  const searchState = search.init(makeCtx());
  assert.equal(typeof searchState.then, 'undefined', 'search.init 不能返回 Promise');
  validateTree(search.render(searchState));
});

test('空前缀首帧显示未配置前缀与立即探测', () => {
  const plugin = loadPlugin(ok, { prefixes: '' });
  const view = plugin.view('prefix-status');
  const state = view.init(makeCtx());
  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /前缀列表已清空，当前直连 GitHub/);
  assert.match(text, /https:\/\/v4\.gh-proxy\.org/);
  assert.match(text, /立即探测/);
});

test('探测完成后首帧显示每个前缀耗时与上次探测时间', async () => {
  const plugin = loadPlugin(ok, { prefixes: 'https://p.example', probeEnabled: true });
  const view = plugin.view('prefix-status');
  let refreshes = 0;
  const state = view.init({
    ...makeCtx(),
    refresh() {
      refreshes += 1;
    },
  });
  plugin.clock.advance(0);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '探测完成写入');
  await waitFor(() => refreshes > 0, 2000, '探测完成后 refresh');

  const text = collectText(view.render(state)).join(' ');
  assert.match(text, /当前最佳：https:\/\/p\.example/);
  assert.match(text, /https:\/\/p\.example — ok（\d+ ms）/);
  assert.match(text, /最近探测：/);
});

test('读到未改变签名的缓存时，打开设置页不再探测', async () => {
  const prefixes = 'https://p.example';
  const plugin = loadPlugin(ok, { prefixes, probeEnabled: true }, { 'prefixes:v1': cached(prefixes) });
  const view = plugin.view('prefix-status');
  const state = view.init(makeCtx());
  await delay(20);
  plugin.clock.advance(0);
  await delay(20);
  assert.equal(plugin.calls.length, 0);
  assert.equal(plugin.clock.timeoutCount(), 0);
  assert.match(collectText(view.render(state)).join(' '), /当前最佳：https:\/\/p\.example/);
});

test('缓存签名与当前设置不一致时，打开设置页重新探测', async () => {
  const plugin = loadPlugin(
    ok,
    { prefixes: 'https://new.example', probeEnabled: true },
    { 'prefixes:v1': cached('https://old.example') },
  );
  plugin.view('prefix-status').init(makeCtx());
  await waitFor(() => plugin.clock.timeoutCount() > 0, 1000, '签名变化后安排探测');
  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length === 1, 1000, '签名变化后发起探测');
  assert.match(plugin.calls[0].url, /^https:\/\/new\.example\//);
  const write = plugin.probeState();
  assert.equal(write.signature, signature('https://new.example'));
});

test('「立即探测」触发同一套 probe 并渲染每个前缀的耗时', async () => {
  const prefixes = 'https://p.example';
  const plugin = loadPlugin(ok, { prefixes, probeEnabled: true }, { 'prefixes:v1': cached(prefixes) });
  const view = plugin.view('prefix-status');
  const state = view.init(makeCtx());
  await delay(20);
  plugin.clock.advance(0);
  await delay(20);
  assert.equal(plugin.calls.length, 0);

  const returned = view.event(state, { node: 'root/probeNow', type: 'press' });
  assert.equal(typeof returned?.then, 'undefined', 'event 不能返回 Promise');
  assert.equal(plugin.calls.length, 0, 'event 返回前不应发探测请求');
  assert.match(collectText(view.render(state)).join(' '), /正在探测/);

  plugin.clock.advance(0);
  await waitFor(() => plugin.calls.length === 1, 1000, '立即探测请求启动');
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '立即探测写入');

  const tree = view.render(state);
  validateTree(tree);
  const text = collectText(tree).join(' ');
  assert.match(text, /立即探测|正在探测/);
  assert.match(text, /https:\/\/p\.example — ok（\d+ ms）/);
});

test('前缀对探测路径返回 404 仍视为可达', async () => {
  const plugin = loadPlugin(
    async () => ({ status: 404, headers: {}, body: '', truncated: false }),
    { prefixes: 'https://proxy.example', probeEnabled: true },
  );
  plugin.view('prefix-status').init(makeCtx());
  plugin.clock.advance(0);
  await waitFor(() => plugin.writes.some((entry) => entry.key === 'prefixes:v1'), 2000, '404 前缀探测写入');
  const state = plugin.probeState();
  assert.equal(state.best, 'https://proxy.example');
  assert.deepEqual(state.order, ['https://proxy.example']);
  assert.deepEqual(state.failed, []);
});
