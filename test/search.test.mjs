import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectText,
  find,
  flushTimers,
  jsonResponse,
  loadPlugin,
  makeCtx,
  validateTree,
  waitFor,
} from './helpers.mjs';

async function event(plugin, view, state, ev) {
  const result = view.event(state, ev);
  assert.equal(typeof result?.then, 'undefined', 'event 不能返回 Promise');
  await flushTimers(plugin);
  return result;
}

const SEARCH_PAYLOAD = {
  total_count: 2,
  items: [
    {
      full_name: 'zerx-lab/FluxDown',
      owner: { login: 'zerx-lab' },
      html_url: 'https://github.com/zerx-lab/FluxDown',
      default_branch: 'main',
      description: 'FluxDown',
      stargazers_count: 1234,
      watchers_count: 4321,
      forks_count: 250,
      language: 'Rust',
      updated_at: '2026-12-01T10:00:00Z',
    },
    {
      full_name: 'lonnnnnng/fluxdown',
      html_url: 'https://github.com/lonnnnnng/fluxdown',
      default_branch: 'master',
      description: '',
      stargazers_count: 7,
      watchers_count: 12,
      forks_count: 1,
      language: '',
      updated_at: '2026-11-01T10:00:00Z',
    },
  ],
};

function searchUrl(calls) {
  return calls.find((call) => call.url.includes('/search/repositories'));
}

function makeSearchPlugin(settings = {}) {
  return loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) return jsonResponse(200, SEARCH_PAYLOAD);
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '', ...settings },
  );
}

const RELEASE_ONE = {
  id: 101,
  tag_name: 'v1.2.0',
  name: '1.2.0',
  published_at: '2026-11-20T08:00:00Z',
  prerelease: false,
  assets: [
    {
      id: 9,
      name: 'app.zip',
      size: 12345,
      download_count: 7,
      browser_download_url: 'https://github.com/zerx-lab/FluxDown/releases/download/v1.2.0/app.zip',
    },
  ],
};

function makeRepoPlugin({
  releases = [RELEASE_ONE],
  defaultBranch = 'main',
  tags = [{ name: 'v1.2.0' }, { name: 'v9.9.9' }],
  tagReleases = {},
} = {}) {
  return loadPlugin(async (opts) => {
    if (opts.url.includes('/search/repositories')) {
      return jsonResponse(200, { total_count: 0, items: [] });
    }
    if (/\/repos\/[^/]+\/[^/?]+$/.test(opts.url)) {
      return jsonResponse(200, { full_name: 'zerx-lab/FluxDown', default_branch: defaultBranch });
    }
    if (opts.url.includes('/branches?')) {
      return jsonResponse(200, [{ name: defaultBranch }, { name: 'dev' }]);
    }
    if (opts.url.includes('/tags?')) {
      return jsonResponse(200, tags);
    }
    const tagMatch = /\/releases\/tags\/([^/?]+)/.exec(opts.url);
    if (tagMatch) {
      const tag = decodeURIComponent(tagMatch[1]);
      if (tagReleases[tag]) return jsonResponse(200, tagReleases[tag]);
      const hit = releases.find((release) => release.tag_name === tag);
      if (hit) return jsonResponse(200, hit);
      return jsonResponse(404, { message: 'Not Found' });
    }
    if (opts.url.includes('/releases?')) {
      const pageMatch = /[?&]page=(\d+)/.exec(opts.url);
      const page = pageMatch ? Number(pageMatch[1]) : 1;
      const size = Number(/[?&]per_page=(\d+)/.exec(opts.url)[1]);
      return jsonResponse(200, releases.slice((page - 1) * size, page * size));
    }
    return jsonResponse(404, { message: 'not found' });
  });
}

test('classifyInput 覆盖地址、git、ssh、owner/repo 与关键词', () => {
  const plugin = loadPlugin();
  const classify = plugin.classify;
  assert.equal(typeof classify, 'function');

  const cases = [
    ['https://github.com/zerx-lab/FluxDown', 'repo', 'zerx-lab/FluxDown'],
    ['git@github.com:zerx-lab/FluxDown.git', 'repo', 'zerx-lab/FluxDown'],
    ['ssh://github.com/zerx-lab/FluxDown', 'repo', 'zerx-lab/FluxDown'],
    ['ssh://git@github.com/zerx-lab/FluxDown.git', 'repo', 'zerx-lab/FluxDown'],
    ['zerx-lab/FluxDown', 'repo', 'zerx-lab/FluxDown'],
    ['zerx-lab/FluxDown.git', 'repo', 'zerx-lab/FluxDown'],
    ['https://github.com/o/r/tree/dev', 'repo', 'o/r'],
    ['https://github.com/o/r/releases/tag/v1', 'repo', 'o/r'],
    ['fluxdown', 'keyword', null],
    ['fluxdown release download', 'keyword', null],
    ['很 多 空 格', 'keyword', null],
  ];
  for (const [input, kind, fullName] of cases) {
    const parsed = classify(input);
    assert.equal(parsed.kind, kind, input);
    if (fullName) assert.equal(parsed.fullName, fullName, input);
  }

  assert.equal(classify('https://github.com/o/r/tree/dev').branch, 'dev');
  assert.equal(classify('https://github.com/zerx-lab/FluxDown').autoOpen, true);
  assert.equal(classify('zerx-lab/FluxDown').autoOpen, false);
  assert.equal(classify('https://example.com/not-github').kind, 'repo');
  assert.match(classify('https://example.com/not-github').error, /无法识别/);
});

test('关键词搜索：表格行、分页与 stars 排序参数', async () => {
  const plugin = makeSearchPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());

  let tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.k === 'tabs').p.value, 'search');

  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'change', value: 'fluxdown' });
  assert.equal(state.tab, 'search');
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  const first = searchUrl(plugin.calls);
  assert.ok(first.url.includes('q=fluxdown'));
  assert.ok(first.url.includes('per_page=20'));
  assert.ok(!first.url.includes('sort='), 'best 不传 sort 参数');
  assert.ok(first.url.includes('order=desc'));

  tree = view.render(state);
  validateTree(tree);
  const table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.equal(table.p.rows.length, 2);
  assert.deepEqual(Array.from(table.p.rows, (row) => row.key), ['zerx-lab/FluxDown', 'lonnnnnng/fluxdown']);
  assert.deepEqual(Array.from(table.p.columns, (column) => column.title), [
    '仓库',
    '作者',
    'Stars',
    'Watching',
    'Forks',
    '语言',
    '更新',
  ]);
  assert.equal(table.p.rows[0].owner, 'zerx-lab', '有 owner.login 时用 owner.login');
  assert.equal(table.p.rows[1].owner, 'lonnnnnng', '缺 owner 时取 full_name 第一段');
  assert.equal(table.p.rows[0].stars, '1.2k');
  assert.equal(table.p.rows[0].watching, '4.3k');
  assert.equal(table.p.rows[0].forks, '250');
  assert.equal(table.p.rows[1].stars, '7');
  assert.equal(table.p.rows[1].watching, '12');
  assert.equal(table.p.rows[1].forks, '1');
  assert.deepEqual(
    Array.from(table.p.rowActions, (action) => ({ id: action.id, label: action.label })),
    [{ id: 'view', label: '检索仓库' }],
  );
  assert.equal(find(tree, (n) => n.p.key === 'sortHint'), null);
  assert.equal(find(tree, (n) => n.p.key === 'status'), null);

  await event(plugin, view, state, { node: 'root/toolbar/sort', type: 'change', value: 'stars' });
  const stars = searchUrl(plugin.calls.slice(-1));
  assert.ok(stars.url.includes('sort=stars'));
  assert.ok(stars.url.includes('order=desc'));

  await event(plugin, view, state, { node: 'root/toolbar/sort', type: 'change', value: 'updated' });
  assert.ok(searchUrl(plugin.calls.slice(-1)).url.includes('sort=updated'));
  await event(plugin, view, state, { node: 'root/toolbar/sort', type: 'change', value: 'forks' });
  assert.ok(searchUrl(plugin.calls.slice(-1)).url.includes('sort=forks'));

  tree = view.render(state);
  validateTree(tree);
  const sortSelect = find(tree, (n) => n.p.key === 'sort');
  assert.equal(sortSelect.p.value, 'forks');
  assert.deepEqual(
    Array.from(sortSelect.p.options, (option) => option.label),
    ['最佳匹配', '星数', 'Fork 数', '最近更新'],
    '排序只剩四项',
  );
});

test('搜索结果行数据含 Stars/Watching/Forks 并按 k 缩写', async () => {
  const plugin = makeSearchPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  const tree = view.render(state);
  const table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.deepEqual(Array.from(table.p.columns, (column) => column.title), [
    '仓库',
    '作者',
    'Stars',
    'Watching',
    'Forks',
    '语言',
    '更新',
  ]);
  assert.deepEqual(
    Array.from(table.p.rows, (row) => [row.key, row.owner, row.stars, row.watching, row.forks, row.updated]),
    [
      ['zerx-lab/FluxDown', 'zerx-lab', '1.2k', '4.3k', '250', '2026-12-01'],
      ['lonnnnnng/fluxdown', 'lonnnnnng', '7', '12', '1', '2026-11-01'],
    ],
  );
});

test('搜索排序默认最佳匹配，不再读取旧 settings.sort', async () => {
  const plugin = makeSearchPlugin({ sort: 'stars' });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  assert.equal(state.sort, 'best');
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  assert.ok(!searchUrl(plugin.calls).url.includes('sort='), '最佳匹配不带 sort 参数');
});

test('搜索结果行只有一个「检索仓库」动作并直接进入详情', async () => {
  let repoInfoCalls = 0;
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) return jsonResponse(200, SEARCH_PAYLOAD);
      if (/\/repos\/[^/]+\/[^/?]+$/.test(opts.url)) {
        repoInfoCalls += 1;
        return jsonResponse(200, { full_name: 'zerx-lab/FluxDown', default_branch: 'main' });
      }
      if (opts.url.includes('/releases?')) return jsonResponse(200, []);
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  let tree = view.render(state);
  const table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.deepEqual(
    Array.from(table.p.rowActions, (action) => ({ id: action.id, label: action.label })),
    [{ id: 'view', label: '检索仓库' }],
  );
  const text = collectText(tree).join(' ');
  assert.doesNotMatch(text, /下载源码 zip/);
  assert.doesNotMatch(text, /Release 资产/);

  await event(plugin, view, state, {
    node: 'root/results',
    type: 'rowAction',
    key: 'zerx-lab/FluxDown',
    action: 'view',
  });
  assert.equal(state.tab, 'repo');
  assert.equal(state.repoInput, 'https://github.com/zerx-lab/FluxDown');
  assert.equal(state.mode, 'detail');
  assert.equal(state.detail.repo.fullName, 'zerx-lab/FluxDown');
  assert.equal(state.detail.repo.defaultBranch, 'main');
  assert.equal(repoInfoCalls, 0, '搜索结果已带仓库元数据，不应再请求 /repos');
  assert.equal(
    plugin.calls.filter((call) => call.url.includes('/releases?')).length,
    1,
    '只应请求 Releases',
  );
  tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.k === 'tabs').p.value, 'repo');
});

test('结果表格单击行（table select）直接进入仓库详情', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) return jsonResponse(200, SEARCH_PAYLOAD);
      if (opts.url.includes('/releases?')) return jsonResponse(200, []);
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  const returned = view.event(state, { node: 'root/results', type: 'select', key: 'lonnnnnng/fluxdown' });
  assert.equal(typeof returned?.then, 'undefined', 'event 不能返回 Promise');
  assert.equal(state.tab, 'repo', '切到仓库地址页');
  assert.equal(state.repoInput, 'https://github.com/lonnnnnng/fluxdown', '填入完整仓库地址');
  assert.equal(state.mode, 'detail');
  assert.equal(state.detail.repo.fullName, 'lonnnnnng/fluxdown');
  assert.equal(state.detail.repo.defaultBranch, 'master', '沿用该行的默认分支');
  assert.equal(plugin.calls.filter((call) => call.url.includes('/search/repositories')).length, 1, '不重复搜索');
  await flushTimers(plugin);
  await waitFor(() => state.detail.loading === false, 1000, 'Releases 加载完成');
  const tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.k === 'tabs').p.value, 'repo');
  assert.equal(find(tree, (n) => n.p.key === 'repoInput').p.value, 'https://github.com/lonnnnnng/fluxdown');

  await event(plugin, view, state, { node: 'root/tabs', type: 'change', value: 'search' });
  await event(plugin, view, state, { node: 'root/results', type: 'select', key: 'missing/repo' });
  assert.equal(state.tab, 'search', '未知行 key 不切页');
});

test('检索仓库首帧先渲染源码骨架与资产占位行', async () => {
  let resolveReleases;
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) return jsonResponse(200, SEARCH_PAYLOAD);
      if (opts.url.includes('/releases?')) {
        return new Promise((resolve) => {
          resolveReleases = resolve;
        });
      }
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  const returned = view.event(state, {
    node: 'root/results',
    type: 'rowAction',
    key: 'zerx-lab/FluxDown',
    action: 'view',
  });
  assert.equal(typeof returned?.then, 'undefined', 'event 不能返回 Promise');
  assert.equal(state.tab, 'repo');
  assert.equal(state.detail.loading, true);
  assert.match(state.status, /正在读取仓库 zerx-lab\/FluxDown 的 Releases/);
  assert.equal(plugin.calls.filter((call) => call.url.includes('/releases?')).length, 0, 'event 返回前不应发请求');
  let tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.p.key === 'back'), null, '详情不再有返回按钮');
  assert.equal(find(tree, (n) => n.p.key === 'source'), null, '源码不再是独立卡片');
  assert.equal(find(tree, (n) => n.k === 'heading' && n.p.text === 'zerx-lab/FluxDown'), null, '详情不再显示仓库标题');
  const detailCard = find(tree, (n) => n.p.key === 'detailCard');
  assert.ok(detailCard, '详情主体是一张卡');
  assert.equal(find(tree, (n) => n.k === 'link'), null, '详情卡不再有外链节点');
  assert.equal(find(tree, (n) => n.k === 'code'), null, '详情卡不再有代码块节点');
  assert.equal(detailCard.c[0].p.key, 'sourceRow', '源码行是详情卡第一行');
  assert.ok(find(detailCard, (n) => n.p.key === 'sourceRow'), '源码行在详情卡内');
  assert.equal(find(detailCard, (n) => n.p.key === 'sourceLabel'), null, '不再显示「源码」标签文字');
  assert.equal(find(detailCard, (n) => n.p.key === 'sourceZip'), null, '不再有独立的源码下载按钮');
  assert.equal(find(detailCard, (n) => n.p.key === 'refKind').p.value, 'heads');
  assert.equal(find(detailCard, (n) => n.p.key === 'refVersion').p.value, 'main', '版本下拉应默认选中默认分支');
  const placeholder = find(tree, (n) => n.k === 'table' && n.p.key === 'assetsLoading');
  assert.ok(placeholder, '资产表应显示占位行');
  assert.equal(placeholder.p.rows[0].name, '加载中…');
  assert.doesNotMatch(collectText(tree).join(' '), /下载源码 zip/);

  plugin.clock.advance(0);
  await waitFor(() => typeof resolveReleases === 'function', 1000, 'Releases 请求启动');
  resolveReleases(jsonResponse(200, []));
  await waitFor(() => state.detail.loading === false, 1000, 'Releases 加载完成');
  const done = view.render(state);
  assert.equal(find(done, (n) => n.p.key === 'assetsLoading'), null);
  const assets = find(done, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.ok(assets, '加载完成后始终有一张资产表');
  assert.equal(assets.p.rows.length, 1);
  assert.equal(assets.p.rows[0].key, 'source-zip');
});

test('检索仓库命中缓存时不再 fetch', async () => {
  let releaseCalls = 0;
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) return jsonResponse(200, SEARCH_PAYLOAD);
      if (opts.url.includes('/releases?')) {
        releaseCalls += 1;
        return jsonResponse(200, [RELEASE_ONE]);
      }
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  const action = {
    node: 'root/results',
    type: 'rowAction',
    key: 'zerx-lab/FluxDown',
    action: 'view',
  };
  await event(plugin, view, state, action);
  await waitFor(() => state.detail.loading === false, 1000, 'Releases 加载完成');
  assert.equal(releaseCalls, 1);
  assert.equal(state.detail.releases.length, 1);

  await event(plugin, view, state, { node: 'root/tabs', type: 'change', value: 'search' });
  await event(plugin, view, state, action);
  assert.equal(releaseCalls, 1, '第二次应命中缓存');
  assert.equal(state.detail.releases.length, 1);
});

test('搜索翻页命中缓存时立即替换且不再 fetch', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) {
        const page = Number(/[?&]page=(\d+)/.exec(opts.url)[1]);
        return jsonResponse(200, {
          total_count: 45,
          items: [
            {
              full_name: 'owner/repo-' + page,
              html_url: 'https://github.com/owner/repo-' + page,
              default_branch: 'main',
              description: '',
              stargazers_count: 1,
              watchers_count: 1,
              forks_count: 0,
              language: 'Rust',
              updated_at: '2026-01-01T00:00:00Z',
            },
          ],
        });
      }
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  await event(plugin, view, state, { node: 'root/searchPager/page-2', type: 'press' });
  await waitFor(() => !state.loading && state.page === 2, 1000, '第 2 页加载完成');
  const before = plugin.calls.length;
  await event(plugin, view, state, { node: 'root/searchPager/page-1', type: 'press' });
  assert.equal(plugin.calls.length, before, '命中缓存不应 fetch');
  assert.equal(state.page, 1);
  assert.equal(state.repos[0].fullName, 'owner/repo-1');
  assert.match(state.status, /当前第 1 页（缓存，耗时 \d+ ms）/);
});

test('搜索成功后后台预取下一页，翻页直接命中缓存', async () => {
  let page2Calls = 0;
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) {
        const page = Number(/[?&]page=(\d+)/.exec(opts.url)[1]);
        if (page === 2) page2Calls += 1;
        return jsonResponse(200, {
          total_count: 45,
          items: [
            {
              full_name: 'owner/repo-' + page,
              html_url: 'https://github.com/owner/repo-' + page,
              default_branch: 'main',
              description: '',
              stargazers_count: 1,
              watchers_count: 1,
              forks_count: 0,
              language: 'Rust',
              updated_at: '2026-01-01T00:00:00Z',
            },
          ],
        });
      }
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  await waitFor(() => page2Calls === 1, 1000, '预取第 2 页');
  assert.match(state.status, /当前第 1 页/);

  const before = plugin.calls.length;
  await event(plugin, view, state, { node: 'root/searchPager/page-2', type: 'press' });
  assert.equal(plugin.calls.length, before, '命中预取缓存不应再 fetch');
  assert.equal(state.page, 2);
  assert.match(state.status, /当前第 2 页（缓存，耗时 \d+ ms）/);
});

test('点页码同一帧进入加载态并禁用分页按钮', async () => {
  let resolvePage3;
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) {
        const page = Number(/[?&]page=(\d+)/.exec(opts.url)[1]);
        const body = {
          total_count: 45,
          items: [
            {
              full_name: 'owner/repo-' + page,
              html_url: 'https://github.com/owner/repo-' + page,
              default_branch: 'main',
              description: '',
              stargazers_count: 1,
              watchers_count: 1,
              forks_count: 0,
              language: 'Rust',
              updated_at: '2026-01-01T00:00:00Z',
            },
          ],
        };
        if (page === 3) {
          return new Promise((resolve) => {
            resolvePage3 = () => resolve(jsonResponse(200, body));
          });
        }
        return jsonResponse(200, body);
      }
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  const returned = view.event(state, { node: 'root/searchPager/page-3', type: 'press' });
  assert.equal(typeof returned?.then, 'undefined', 'event 不能返回 Promise');
  assert.equal(state.loading, true);
  assert.match(state.status, /正在加载第 3 页/);
  let tree = view.render(state);
  validateTree(tree);
  const loadingTable = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.equal(loadingTable.p.columns.length, 7);
  assert.equal(loadingTable.p.rows[0].repo, '正在加载第 3 页…');
  assert.equal(loadingTable.p.rows[0].owner, '—', '占位行也要补作者列单元格');
  assert.equal(find(tree, (n) => n.p.key === 'pageNext').p.disabled, true);
  assert.equal(
    plugin.calls.filter((call) => call.url.includes('/search/repositories') && /[?&]page=3(?:&|$)/.test(call.url)).length,
    0,
    'event 返回前不应发请求',
  );

  plugin.clock.advance(0);
  await waitFor(() => typeof resolvePage3 === 'function', 1000, '第 3 页请求启动');
  resolvePage3();
  await waitFor(() => !state.loading, 1000, '第 3 页加载完成');
  tree = view.render(state);
  assert.equal(find(tree, (n) => n.p.key === 'pagePrev').p.disabled, false);
  assert.equal(find(tree, (n) => n.p.key === 'pageNext').p.disabled, true);
});

test('搜索分页：页码按钮直接请求 page=N 并替换行', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) {
        const page = Number(/[?&]page=(\d+)/.exec(opts.url)[1]);
        return jsonResponse(200, {
          total_count: 45,
          items: [
            {
              full_name: 'owner/repo-' + page,
              html_url: 'https://github.com/owner/repo-' + page,
              default_branch: 'main',
              description: '',
              stargazers_count: 1,
              watchers_count: 1,
              forks_count: 0,
              language: 'Rust',
              updated_at: '2026-01-01T00:00:00Z',
            },
          ],
        });
      }
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  assert.equal(state.page, 1);
  assert.equal(state.hasNext, true);
  assert.equal(state.repos.length, 1);

  let tree = view.render(state);
  validateTree(tree);
  const pager = find(tree, (n) => n.p.key === 'searchPager');
  assert.ok(pager);
  assert.ok(find(tree, (n) => n.p.key === 'page-1' && n.p.variant === 'primary'));
  assert.ok(find(tree, (n) => n.p.key === 'page-2'));
  assert.ok(find(tree, (n) => n.p.key === 'page-3'));
  assert.match(collectText(tree).join(' '), /第 1 \/ 3 页/);
  assert.equal(find(tree, (n) => n.p.key === 'more'), null);

  await event(plugin, view, state, { node: 'root/searchPager/page-2', type: 'press' });
  await waitFor(() => !state.loading && state.page === 2, 1000, '第 2 页加载完成');
  const second = plugin.calls.filter((call) => call.url.includes('/search/repositories')).pop();
  assert.ok(second.url.includes('page=2'));
  assert.equal(state.page, 2);
  assert.equal(state.repos.length, 1, '页码跳转应替换而不是追加');
  assert.equal(state.repos[0].fullName, 'owner/repo-2');

  tree = view.render(state);
  assert.ok(find(tree, (n) => n.p.key === 'page-2' && n.p.variant === 'primary'));
  assert.match(collectText(tree).join(' '), /第 2 \/ 3 页/);

  await event(plugin, view, state, { node: 'root/searchPager/pageNext', type: 'press' });
  await waitFor(() => !state.loading && state.page === 3, 1000, '第 3 页加载完成');
  assert.equal(state.page, 3);
  assert.ok(
    plugin.calls.filter((call) => call.url.includes('/search/repositories')).pop().url.includes('page=3'),
  );
});

test('页码首尾三页加省略号，当前页在省略区始终可见', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) {
        return jsonResponse(200, {
          total_count: 100000,
          items: [
            {
              full_name: 'owner/repo-1',
              html_url: 'https://github.com/owner/repo-1',
              default_branch: 'main',
              description: '',
              stargazers_count: 1,
              watchers_count: 1,
              forks_count: 0,
              language: 'Rust',
              updated_at: '2026-01-01T00:00:00Z',
            },
          ],
        });
      }
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  assert.equal(state.page, 1);

  state.page = 25;
  let tree = view.render(state);
  validateTree(tree);
  let pager = find(tree, (n) => n.p.key === 'searchPager');
  let pageButtons = Array.from(pager.c, (node) => node.p.key).filter((key) => String(key).startsWith('page-'));
  assert.deepEqual(pageButtons, [
    'page-1',
    'page-2',
    'page-3',
    'page-25',
    'page-48',
    'page-49',
    'page-50',
  ]);
  assert.equal(pager.c.filter((node) => node.p.key && String(node.p.key).startsWith('pageGap-')).length, 2);
  assert.ok(find(tree, (n) => n.p.key === 'page-25' && n.p.variant === 'primary'));
  assert.match(collectText(tree).join(' '), /第 25 \/ 50 页/);

  await event(plugin, view, state, { node: 'root/searchPager/page-48', type: 'press' });
  await waitFor(() => !state.loading && state.page === 48, 1000, '第 48 页加载完成');
  assert.equal(state.page, 48);
  tree = view.render(state);
  pager = find(tree, (n) => n.p.key === 'searchPager');
  pageButtons = Array.from(pager.c, (node) => node.p.key).filter((key) => String(key).startsWith('page-'));
  assert.deepEqual(pageButtons, ['page-1', 'page-2', 'page-3', 'page-48', 'page-49', 'page-50']);
  assert.ok(find(tree, (n) => n.p.key === 'page-48' && n.p.variant === 'primary'));
  assert.match(collectText(tree).join(' '), /第 48 \/ 50 页/);
});

test('403 配额错误显示 callout 且树合法', async () => {
  const plugin = loadPlugin(
    async () => jsonResponse(403, { message: 'API rate limit exceeded' }),
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  const tree = view.render(state);
  validateTree(tree);
  assert.ok(find(tree, (n) => n.k === 'callout' && n.p.key === 'error'));
  assert.match(collectText(tree).join(' '), /配额|rate limit|403/i);
});

test('仓库详情默认选中第一个标签并显示该 Release 资产表', async () => {
  const plugin = makeRepoPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());

  await event(plugin, view, state, {
    node: 'root/toolbar/q',
    type: 'change',
    value: 'https://github.com/zerx-lab/FluxDown',
  });

  assert.equal(state.tab, 'repo');
  assert.equal(state.mode, 'detail');
  assert.equal(state.detail.repo.fullName, 'zerx-lab/FluxDown');
  assert.equal(state.detail.releases.length, 1);
  assert.equal(state.detail.refKind, 'tags');
  assert.equal(state.detail.refVersion, 'v1.2.0');
  assert.ok(!plugin.calls.some((call) => call.url.includes('/search/repositories')), '不应走关键词搜索');

  let tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.k === 'tabs').p.value, 'repo');
  assert.equal(find(tree, (n) => n.p.key === 'repoInput').p.value, 'https://github.com/zerx-lab/FluxDown');
  const text = collectText(tree).join(' ');
  assert.doesNotMatch(text, /tag：/);
  assert.doesNotMatch(text, /发布时间：/);
  assert.doesNotMatch(text, /下载源码 zip/);
  assert.equal(find(tree, (n) => n.p.key === 'releaseSummary'), null, '不渲染 Release 数量/页码文本');
  assert.equal(find(tree, (n) => n.p.key === 'sourceLabel'), null, '不显示「源码」标签文字');
  assert.equal(find(tree, (n) => n.p.key === 'sourceZip'), null, '没有独立下载按钮');
  assert.equal(find(tree, (n) => n.p.key === 'rel-101'), null, '不渲染多个 Release 卡片');
  assert.equal(find(tree, (n) => n.p.key === 'pager'), null, '没有分页');
  assert.equal(find(tree, (n) => n.p.key === 'more'), null, '没有加载更多');
  const detailCard = find(tree, (n) => n.p.key === 'detailCard');
  assert.equal(detailCard.c[0].p.key, 'sourceRow');
  assert.equal(find(detailCard, (n) => n.p.key === 'refKind').p.value, 'tags');
  assert.equal(find(detailCard, (n) => n.p.key === 'refVersion').p.value, 'v1.2.0');

  const assets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows.length, 2);
  assert.equal(assets.p.rows[0].key, '9');
  assert.equal(assets.p.rows[0].name, 'app.zip');
  assert.equal(assets.p.rows[0].size, 12345);
  assert.equal(assets.p.rows[0].downloads, '7');
  assert.equal(assets.p.rows[1].key, 'source-zip');
  assert.equal(assets.p.rows[1].name, '源码 (zip)');
  assert.equal(assets.p.rows[1].size, '—');
  assert.equal(assets.p.rows[1].downloads, '—');

  await event(plugin, view, state, {
    node: 'root/detail/detailCard/assets',
    type: 'rowAction',
    key: 'source-zip',
    action: 'download',
  });
  assert.equal(
    plugin.created[0].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/tags/v1.2.0.zip',
  );

  await event(plugin, view, state, {
    node: 'root/detail/detailCard/assets',
    type: 'rowAction',
    key: '9',
    action: 'download',
  });
  assert.equal(
    plugin.created[1].request.url,
    'https://github.com/zerx-lab/FluxDown/releases/download/v1.2.0/app.zip',
  );

  await event(plugin, view, state, {
    node: 'root/detail/detailCard/sourceRow/refKind',
    type: 'change',
    value: 'heads',
  });
  assert.equal(state.detail.refKind, 'heads');
  assert.equal(state.detail.refVersion, 'main');
  assert.equal(state.detail.selectedRelease, null);
  tree = view.render(state);
  validateTree(tree);
  const branchAssets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(branchAssets.p.rows.length, 1, '选分支时资产表只有源码行');
  assert.equal(branchAssets.p.rows[0].key, 'source-zip');
  await event(plugin, view, state, {
    node: 'root/detail/detailCard/assets',
    type: 'rowAction',
    key: 'source-zip',
    action: 'download',
  });
  assert.equal(
    plugin.created[2].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/heads/main.zip',
  );
});

test('仓库输入支持 git@、ssh、.git、/tree/ 与分支/标签切换', async () => {
  const plugin = makeRepoPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());

  await event(plugin, view, state, {
    node: 'root/toolbar/q',
    type: 'submit',
    value: 'git@github.com:zerx-lab/FluxDown.git',
  });
  assert.equal(state.detail.repo.fullName, 'zerx-lab/FluxDown');

  await event(plugin, view, state, {
    node: 'root/toolbar/q',
    type: 'submit',
    value: 'ssh://github.com/zerx-lab/FluxDown/tree/dev',
  });
  assert.equal(state.detail.repo.branchHint, 'dev');
  assert.equal(state.detail.refKind, 'tags', '有标签时默认选中最新标签');
  assert.equal(find(view.render(state), (n) => n.p.key === 'refVersion').p.value, 'v1.2.0');

  await event(plugin, view, state, { node: 'root/detail/detailCard/sourceRow/refKind', type: 'change', value: 'heads' });
  assert.equal(state.detail.refVersion, 'main', '切到分支默认选默认分支');
  await event(plugin, view, state, {
    node: 'root/detail/detailCard/assets',
    type: 'rowAction',
    key: 'source-zip',
    action: 'download',
  });
  assert.equal(
    plugin.created[0].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/heads/main.zip',
  );

  await event(plugin, view, state, { node: 'root/detail/detailCard/sourceRow/refKind', type: 'change', value: 'tags' });
  assert.equal(state.detail.refVersion, 'v1.2.0', '切到标签后自动选中第一个标签');
  await event(plugin, view, state, { node: 'root/detail/detailCard/sourceRow/refVersion', type: 'change', value: 'v9.9.9' });
  assert.equal(state.detail.releaseLoading, false);
  assert.equal(state.detail.selectedRelease, null);
  assert.equal(state.detail.releaseNote, '');
  assert.equal(
    plugin.calls.filter((call) => call.url.includes('/releases/tags/v9.9.9')).length,
    1,
  );
  await event(plugin, view, state, {
    node: 'root/detail/detailCard/assets',
    type: 'rowAction',
    key: 'source-zip',
    action: 'download',
  });
  assert.equal(
    plugin.created[plugin.created.length - 1].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/tags/v9.9.9.zip',
  );
});

test('没有标签时切到标签显示提示并禁用源码下载', async () => {
  const plugin = makeRepoPlugin({ tags: [] });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/toolbar/q',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });

  await event(plugin, view, state, { node: 'root/detail/detailCard/sourceRow/refKind', type: 'change', value: 'tags' });
  const tree = view.render(state);
  validateTree(tree);
  const version = find(tree, (n) => n.p.key === 'refVersion');
  assert.equal(version.p.value, '');
  assert.equal(version.p.disabled, true);
  assert.equal(JSON.stringify(version.p.options), JSON.stringify([{ value: '', label: '没有标签' }]));
  assert.equal(find(tree, (n) => n.p.key === 'sourceZip'), null);
  const assets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows.length, 1);
  assert.equal(assets.p.rows[0].key, 'source-zip');
  const before = plugin.created.length;
  await event(plugin, view, state, {
    node: 'root/detail/detailCard/assets',
    type: 'rowAction',
    key: 'source-zip',
    action: 'download',
  });
  assert.equal(plugin.created.length, before, '没有标签时源码下载不提交任务');
});

test('手动切换两个 tab，关键词输入切回搜索 tab', async () => {
  const plugin = makeSearchPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());

  await event(plugin, view, state, { node: 'root/tabs', type: 'change', value: 'repo' });
  assert.equal(state.tab, 'repo');
  let tree = view.render(state);
  validateTree(tree);
  assert.ok(find(tree, (n) => n.p.key === 'repoBar'));
  assert.equal(find(tree, (n) => n.k === 'tabs').p.value, 'repo');

  await event(plugin, view, state, { node: 'root/repoBar/repoInput', type: 'change', value: 'fluxdown rust' });
  assert.equal(state.tab, 'search');
  assert.equal(state.q, 'fluxdown rust');
  tree = view.render(state);
  validateTree(tree);
  assert.ok(find(tree, (n) => n.p.key === 'toolbar'));
  assert.equal(find(tree, (n) => n.k === 'tabs').p.value, 'search');

  await event(plugin, view, state, { node: 'root/tabs', type: 'change', value: 'repo' });
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });
  assert.equal(state.tab, 'repo');
  assert.equal(state.detail.repo.fullName, 'zerx-lab/FluxDown');
});

test('没有标签和 Release 时回退默认分支源码 zip', async () => {
  const plugin = makeRepoPlugin({ releases: [], defaultBranch: 'trunk', tags: [] });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });
  const tree = view.render(state);
  validateTree(tree);
  assert.doesNotMatch(collectText(tree).join(' '), /没有发布 Release/);
  assert.equal(state.detail.refKind, 'heads');
  assert.equal(find(tree, (n) => n.p.key === 'refVersion').p.value, 'trunk');
  const assets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows.length, 1);
  assert.equal(assets.p.rows[0].key, 'source-zip');

  await event(plugin, view, state, {
    node: 'root/detail/detailCard/assets',
    type: 'rowAction',
    key: 'source-zip',
    action: 'download',
  });
  assert.equal(
    plugin.created[0].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/heads/trunk.zip',
  );
});

test('切换标签：列表找不到时按标签请求 Release，占位后显示资产并缓存', async () => {
  const release999 = {
    id: 202,
    tag_name: 'v9.9.9',
    name: '9.9.9',
    published_at: '2026-12-01T08:00:00Z',
    prerelease: false,
    assets: [
      {
        id: 10,
        name: 'extra.zip',
        size: 999,
        download_count: 3,
        browser_download_url: 'https://github.com/zerx-lab/FluxDown/releases/download/v9.9.9/extra.zip',
      },
    ],
  };
  const plugin = makeRepoPlugin({ tagReleases: { 'v9.9.9': release999 } });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });
  assert.equal(state.detail.refVersion, 'v1.2.0');
  assert.equal(
    plugin.calls.filter((call) => call.url.includes('/releases/tags/')).length,
    0,
    '首屏 releases 已包含默认标签时不额外请求',
  );

  const returned = view.event(state, {
    node: 'root/detail/detailCard/sourceRow/refVersion',
    type: 'change',
    value: 'v9.9.9',
  });
  assert.equal(typeof returned?.then, 'undefined', '事件非阻塞');
  assert.equal(state.detail.refVersion, 'v9.9.9');
  assert.equal(state.detail.releaseLoading, true);
  assert.equal(state.detail.selectedRelease, null);
  let tree = view.render(state);
  validateTree(tree);
  assert.ok(find(tree, (n) => n.k === 'table' && n.p.key === 'assetsLoading'), '先显示加载占位');
  assert.equal(find(tree, (n) => n.k === 'table' && n.p.key === 'assets'), null);

  await flushTimers(plugin);
  assert.equal(state.detail.releaseLoading, false);
  assert.equal(state.detail.selectedRelease.tag, 'v9.9.9');
  tree = view.render(state);
  validateTree(tree);
  let assets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows.length, 2);
  assert.equal(assets.p.rows[0].key, '10');
  assert.equal(assets.p.rows[0].name, 'extra.zip');
  assert.equal(assets.p.rows[1].key, 'source-zip');
  assert.equal(
    plugin.calls.filter((call) => call.url.includes('/releases/tags/v9.9.9')).length,
    1,
  );

  await event(plugin, view, state, {
    node: 'root/detail/detailCard/sourceRow/refVersion',
    type: 'change',
    value: 'v1.2.0',
  });
  await event(plugin, view, state, {
    node: 'root/detail/detailCard/sourceRow/refVersion',
    type: 'change',
    value: 'v9.9.9',
  });
  assert.equal(
    plugin.calls.filter((call) => call.url.includes('/releases/tags/v9.9.9')).length,
    1,
    '再次切回命中 5 分钟标签缓存',
  );
  assets = find(view.render(state), (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows[0].key, '10');

  await event(plugin, view, state, {
    node: 'root/detail/detailCard/assets',
    type: 'rowAction',
    key: '10',
    action: 'download',
  });
  assert.equal(
    plugin.created[plugin.created.length - 1].request.url,
    'https://github.com/zerx-lab/FluxDown/releases/download/v9.9.9/extra.zip',
  );
});

test('标签没有对应 Release 时不报错且只显示源码行', async () => {
  const plugin = makeRepoPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });
  await event(plugin, view, state, {
    node: 'root/detail/detailCard/sourceRow/refVersion',
    type: 'change',
    value: 'v9.9.9',
  });
  assert.equal(state.detail.releaseLoading, false);
  assert.equal(state.detail.selectedRelease, null);
  assert.equal(state.detail.releaseNote, '');
  const tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.p.key === 'releaseNote'), null);
  assert.equal(find(tree, (n) => n.p.key === 'detailError'), null);
  const assets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows.length, 1);
  assert.equal(assets.p.rows[0].key, 'source-zip');
});

test('标签 Release 没有资产时资产表只有源码行', async () => {
  const release999 = {
    id: 202,
    tag_name: 'v9.9.9',
    name: '9.9.9',
    published_at: '2026-12-01T08:00:00Z',
    prerelease: false,
    assets: [],
  };
  const plugin = makeRepoPlugin({ tagReleases: { 'v9.9.9': release999 } });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });
  await event(plugin, view, state, {
    node: 'root/detail/detailCard/sourceRow/refVersion',
    type: 'change',
    value: 'v9.9.9',
  });
  const tree = view.render(state);
  validateTree(tree);
  assert.ok(state.detail.selectedRelease);
  const assets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows.length, 1);
  assert.equal(assets.p.rows[0].key, 'source-zip');
  assert.equal(find(tree, (n) => n.p.key === 'detailError'), null);
});

test('多个 Release 不渲染分页/加载更多，只显示选中标签资产', async () => {
  const releases = Array.from({ length: 55 }, (_, index) => ({
    id: 500 + index,
    tag_name: 'v' + index,
    name: 'release ' + index,
    published_at: '2026-01-01T00:00:00Z',
    prerelease: false,
    assets: [],
  }));
  const plugin = makeRepoPlugin({ releases, tags: [{ name: 'v0' }] });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'https://github.com/zerx-lab/FluxDown',
  });
  assert.equal(state.detail.releases.length, 10);
  assert.equal(plugin.calls.filter((call) => call.url.includes('/releases?')).length, 1);

  const tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.p.key === 'more'), null);
  assert.equal(find(tree, (n) => n.p.key === 'pager'), null);
  assert.equal(find(tree, (n) => n.p.key === 'releaseSummary'), null);
  assert.equal(find(tree, (n) => n.p.key === 'rel-500'), null);
  const assets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows.length, 1);
  assert.equal(assets.p.rows[0].key, 'source-zip');
});

test('status 0 自动重试一次，成功后显示真实耗时', async () => {
  let releaseAttempts = 0;
  const plugin = loadPlugin(async (opts) => {
    if (/\/repos\/[^/]+\/[^/?]+$/.test(opts.url)) {
      return jsonResponse(200, { full_name: 'zerx-lab/FluxDown', default_branch: 'main' });
    }
    if (opts.url.includes('/releases?')) {
      releaseAttempts += 1;
      if (releaseAttempts === 1) throw new Error('net:timeout');
      return jsonResponse(200, [RELEASE_ONE]);
    }
    return jsonResponse(404, { message: 'not found' });
  }, { prefixes: '' });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });

  assert.equal(releaseAttempts, 2, 'status 0 只重试一次');
  assert.equal(state.detail.releases.length, 1);
  assert.match(state.status, /耗时 \d+\.\d s/);
  const releaseCalls = plugin.calls.filter((call) => call.url.includes('/releases?'));
  assert.equal(releaseCalls.length, 2);
  assert.match(releaseCalls[1].url, /per_page=10/);
});

test('status 0 重试仍失败时报告超时且不再降级请求', async () => {
  let releaseAttempts = 0;
  const plugin = loadPlugin(async (opts) => {
    if (/\/repos\/[^/]+\/[^/?]+$/.test(opts.url)) {
      return jsonResponse(200, { full_name: 'zerx-lab/FluxDown', default_branch: 'main' });
    }
    if (opts.url.includes('/releases?')) {
      releaseAttempts += 1;
      throw new Error('net:timeout');
    }
    return jsonResponse(404, { message: 'not found' });
  }, { prefixes: '' });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });

  assert.equal(releaseAttempts, 2, '只重试一次');
  assert.equal(state.detail.loading, false);
  assert.match(state.status, /读取 Releases 失败：net:timeout（超时 \d+\.\d s）/);
  assert.match(state.detail.note, /读取 Releases 失败：net:timeout（超时 \d+\.\d s）/);
  assert.ok(!plugin.calls.some((call) => /per_page=1(?:&|$)/.test(call.url)), '不再发 1 条降级请求');

  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });
  assert.equal(releaseAttempts, 4, '失败的 Release 结果不写缓存，重新打开会再请求');
});

const WATCHER_PAYLOAD = {
  total_count: 2,
  items: [
    {
      full_name: 'lonnnnnng/fluxdown',
      owner: { login: 'lonnnnnng' },
      stargazers_count: 3,
      watchers_count: 12,
      forks_count: 1,
      language: 'Rust',
      updated_at: '2026-11-01T10:00:00Z',
    },
    {
      full_name: 'zerx-lab/FluxDown',
      owner: { login: 'zerx-lab' },
      stargazers_count: 1234,
      watchers_count: 4321,
      forks_count: 250,
      language: 'Rust',
      updated_at: '2026-12-01T10:00:00Z',
    },
  ],
};

test('结果卡控制条：作者/语言下拉取当前页去重值，选择只筛表格不发请求', async () => {
  const plugin = makeSearchPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  let tree = view.render(state);
  const toolbarKeys = Array.from(find(tree, (n) => n.p.key === 'toolbar').c, (child) => child.p.key);
  assert.deepEqual(toolbarKeys, ['q', 'go'], '顶部工具栏只剩关键词 + 搜索');
  const card = find(tree, (n) => n.p.key === 'resultsCard');
  assert.deepEqual(
    Array.from(card.c, (child) => child.p.key),
    ['resultControls', 'results', 'searchPager'],
    '控制条在结果卡内、表格上方，分页行始终显示',
  );

  const author = find(tree, (n) => n.p.key === 'authorFilter');
  assert.equal(author.p.value, 'all', '空值时显示「全部作者」哨兵');
  assert.deepEqual(
    Array.from(author.p.options, (option) => [option.value, option.label]),
    [
      ['all', '全部作者'],
      ['lonnnnnng', 'lonnnnnng'],
      ['zerx-lab', 'zerx-lab'],
    ],
  );
  const language = find(tree, (n) => n.p.key === 'languageFilter');
  assert.deepEqual(
    Array.from(language.p.options, (option) => [option.value, option.label]),
    [
      ['all', '全部语言'],
      ['Rust', 'Rust'],
    ],
  );

  const callsBefore = plugin.calls.length;
  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/authorFilter', type: 'change', value: 'zerx-lab' });
  assert.equal(plugin.calls.length, callsBefore, '筛选本页不发请求');
  tree = view.render(state);
  let table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.deepEqual(Array.from(table.p.rows, (row) => row.key), ['zerx-lab/FluxDown']);

  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/languageFilter', type: 'change', value: 'Rust' });
  tree = view.render(state);
  table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.deepEqual(Array.from(table.p.rows, (row) => row.key), ['zerx-lab/FluxDown']);

  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/authorFilter', type: 'change', value: 'all' });
  tree = view.render(state);
  table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.deepEqual(Array.from(table.p.rows, (row) => row.key), ['zerx-lab/FluxDown'], '语言 Rust 仍生效');

  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/languageFilter', type: 'change', value: 'all' });
  tree = view.render(state);
  table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.deepEqual(Array.from(table.p.rows, (row) => row.key), ['zerx-lab/FluxDown', 'lonnnnnng/fluxdown']);
  assert.equal(table.p.emptyText, '先输入关键词或仓库地址，结果会显示在这里。');
});

test('排序箭头：带 order 重搜回到第 1 页，Watching/最佳匹配只本地重排', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) {
        return jsonResponse(200, { total_count: 45, items: WATCHER_PAYLOAD.items });
      }
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
  );
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  const first = searchUrl(plugin.calls);
  assert.ok(first.url.includes('order=desc'), '默认降序');
  assert.equal(state.page, 1);

  await event(plugin, view, state, { node: 'root/page-2', type: 'press' });
  assert.equal(state.page, 2);
  const page2 = plugin.calls.filter((call) => call.url.includes('page=2'));
  assert.ok(page2.length > 0 && page2[page2.length - 1].url.includes('order=desc'));

  let tree = view.render(state);
  assert.equal(find(tree, (n) => n.p.key === 'orderToggle').p.text, '↓');

  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/sort', type: 'change', value: 'stars' });
  const starsPage1 = plugin.calls.filter(
    (call) => call.url.includes('search/repositories') && call.url.includes('sort=stars') && call.url.includes('page=1'),
  );
  assert.equal(starsPage1.length, 1, '换排序回到第 1 页');
  assert.ok(starsPage1[0].url.includes('order=desc'));

  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/orderToggle', type: 'press' });
  const starsAsc = plugin.calls.filter(
    (call) =>
      call.url.includes('search/repositories') &&
      call.url.includes('sort=stars') &&
      call.url.includes('order=asc') &&
      call.url.includes('page=1'),
  )[0];
  assert.ok(starsAsc, '箭头切换发出 order=asc');
  assert.equal(state.order, 'asc');
  assert.equal(state.page, 1);
  tree = view.render(state);
  assert.equal(find(tree, (n) => n.p.key === 'orderToggle').p.text, '↑');

  const descPage1Count = () =>
    plugin.calls.filter(
      (call) => call.url.includes('sort=stars') && call.url.includes('order=desc') && call.url.includes('page=1'),
    ).length;
  const descBefore = descPage1Count();
  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/orderToggle', type: 'press' });
  assert.equal(state.order, 'desc');
  assert.equal(descPage1Count(), descBefore, '切回降序命中缓存，不重复请求');
  tree = view.render(state);
  assert.equal(find(tree, (n) => n.p.key === 'orderToggle').p.text, '↓');

  const callsBefore = plugin.calls.length;
  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/sort', type: 'change', value: 'best' });
  assert.equal(plugin.calls.length, callsBefore, '最佳匹配不发请求');
  tree = view.render(state);
  let table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.deepEqual(
    Array.from(table.p.rows, (row) => row.key),
    ['lonnnnnng/fluxdown', 'zerx-lab/FluxDown'],
    '最佳匹配取服务端顺序',
  );

  await event(plugin, view, state, { node: 'root/resultsCard/resultControls/orderToggle', type: 'press' });
  assert.equal(plugin.calls.length, callsBefore, '最佳匹配下切箭头不发请求');
  assert.equal(state.order, 'asc');
  tree = view.render(state);
  table = find(tree, (n) => n.k === 'table' && n.p.key === 'results');
  assert.deepEqual(
    Array.from(table.p.rows, (row) => row.key),
    ['zerx-lab/FluxDown', 'lonnnnnng/fluxdown'],
    '最佳匹配升序时本地反向当前页',
  );
  assert.equal(state.repos[0].fullName, 'lonnnnnng/fluxdown', '不改动 state.repos 原始顺序');
});

test('分页行始终显示每页下拉，默认 20 条，单页时显示共 N 个仓库', async () => {
  const plugin = makeSearchPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });

  const tree = view.render(state);
  const select = find(tree, (n) => n.k === 'select' && n.p.key === 'perPage');
  assert.ok(select, '只有一页也显示每页下拉');
  assert.equal(select.p.value, '20');
  assert.deepEqual(
    Array.from(select.p.options, (option) => [option.value, option.label]),
    [
      ['10', '每页 10 条'],
      ['20', '每页 20 条'],
      ['30', '每页 30 条'],
      ['50', '每页 50 条'],
    ],
  );
  const text = collectText(tree).join(' ');
  assert.match(text, /共 2 个仓库/);
  assert.equal(find(tree, (n) => n.p.key === 'pageLabel'), null, '单页不显示页码');
});

test('切换每页条数保存到 cfg:v1 并回到第 1 页重新搜索', async () => {
  const plugin = makeSearchPlugin();
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  state.page = 2;
  const before = plugin.calls.length;

  await event(plugin, view, state, { node: 'root/searchPager/perPage', type: 'change', value: '10' });
  assert.equal(state.page, 1);
  assert.equal(state.perPage, 10);
  await waitFor(() => plugin.configState() && plugin.configState().perPage === 10, 1000, 'perPage 写入配置');
  const last = plugin.calls.filter((call) => call.url.includes('/search/repositories')).pop();
  assert.ok(plugin.calls.length > before);
  assert.ok(last.url.includes('per_page=10'));
  assert.ok(last.url.includes('page=1'));
  assert.equal(find(view.render(state), (n) => n.p.key === 'perPage').p.value, '10');
});

test('启动时读取 cfg:v1 的 perPage', async () => {
  const plugin = loadPlugin(
    async (opts) => {
      if (opts.url.includes('/search/repositories')) return jsonResponse(200, SEARCH_PAYLOAD);
      return jsonResponse(404, { message: 'not found' });
    },
    { prefixes: '' },
    {
      'cfg:v1': JSON.stringify({
        prefixes: [],
        probeUrl: 'https://github.com/robots.txt',
        perPage: 30,
        sort: 'best',
      }),
    },
  );
  await waitFor(() => plugin.configState() && plugin.configState().perPage === 30, 1000, '读取持久化配置');
  // 让 bootstrap 的 loadConfig() Promise 链完成，搜索页 init 才能读到 cfg:v1。
  await new Promise((resolve) => setTimeout(resolve, 10));
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  assert.equal(state.perPage, 30);
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  assert.ok(searchUrl(plugin.calls).url.includes('per_page=30'));
});
