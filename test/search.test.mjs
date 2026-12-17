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

function makeRepoPlugin({ releases = [RELEASE_ONE], defaultBranch = 'main', tags = [{ name: 'v1.2.0' }, { name: 'v9.9.9' }] } = {}) {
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

test('关键词搜索：表格行、分页与 stars/help-wanted 排序参数', async () => {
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
    'Stars',
    'Watching',
    'Forks',
    '语言',
    '更新',
  ]);
  assert.equal(table.p.rows[0].stars, '1.2k');
  assert.equal(table.p.rows[0].watching, '4.3k');
  assert.equal(table.p.rows[0].forks, '250');
  assert.equal(table.p.rows[1].stars, '7');
  assert.equal(table.p.rows[1].watching, '12');
  assert.equal(table.p.rows[1].forks, '1');
  assert.deepEqual(
    Array.from(table.p.rowActions, (action) => ({ id: action.id, label: action.label })),
    [{ id: 'view', label: '查看仓库' }],
  );
  assert.equal(find(tree, (n) => n.p.key === 'sortHint'), null);
  assert.equal(find(tree, (n) => n.p.key === 'status'), null);

  await event(plugin, view, state, { node: 'root/toolbar/sort', type: 'change', value: 'stars' });
  const stars = searchUrl(plugin.calls.slice(-1));
  assert.ok(stars.url.includes('sort=stars'));
  assert.ok(stars.url.includes('order=desc'));

  await event(plugin, view, state, { node: 'root/toolbar/sort', type: 'change', value: 'help-wanted' });
  const helpWanted = searchUrl(plugin.calls.slice(-1));
  assert.ok(helpWanted.url.includes('sort=help-wanted-issues'));
  assert.ok(helpWanted.url.includes('order=desc'));

  await event(plugin, view, state, { node: 'root/toolbar/sort', type: 'change', value: 'updated' });
  assert.ok(searchUrl(plugin.calls.slice(-1)).url.includes('sort=updated'));
  await event(plugin, view, state, { node: 'root/toolbar/sort', type: 'change', value: 'forks' });
  assert.ok(searchUrl(plugin.calls.slice(-1)).url.includes('sort=forks'));

  tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.p.key === 'sort').p.value, 'forks');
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
    'Stars',
    'Watching',
    'Forks',
    '语言',
    '更新',
  ]);
  assert.deepEqual(
    Array.from(table.p.rows, (row) => [row.key, row.stars, row.watching, row.forks, row.updated]),
    [
      ['zerx-lab/FluxDown', '1.2k', '4.3k', '250', '2026-12-01'],
      ['lonnnnnng/fluxdown', '7', '12', '1', '2026-11-01'],
    ],
  );
});

test('设置里的默认排序生效', async () => {
  const plugin = makeSearchPlugin({ sort: 'stars' });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  assert.equal(state.sort, 'stars');
  await event(plugin, view, state, { node: 'root/toolbar/q', type: 'submit', value: 'fluxdown' });
  assert.ok(searchUrl(plugin.calls).url.includes('sort=stars'));
});

test('搜索结果行只有一个「查看仓库」动作并直接进入详情', async () => {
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
    [{ id: 'view', label: '查看仓库' }],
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

test('查看仓库首帧先渲染源码骨架与资产占位行', async () => {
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
  assert.ok(find(detailCard, (n) => n.p.key === 'sourceRow'), '源码行在详情卡内');
  assert.equal(find(detailCard, (n) => n.p.key === 'refKind').p.value, 'heads');
  assert.equal(find(detailCard, (n) => n.p.key === 'refVersion').p.value, 'main', '版本下拉应默认选中默认分支');
  const placeholder = find(tree, (n) => n.k === 'table' && n.p.key === 'assetsLoading');
  assert.ok(placeholder, '资产表应显示占位行');
  assert.equal(placeholder.p.rows[0].name, '加载中…');
  assert.match(collectText(tree).join(' '), /下载源码 zip/);

  plugin.clock.advance(0);
  await waitFor(() => typeof resolveReleases === 'function', 1000, 'Releases 请求启动');
  resolveReleases(jsonResponse(200, []));
  await waitFor(() => state.detail.loading === false, 1000, 'Releases 加载完成');
  assert.equal(find(view.render(state), (n) => n.p.key === 'assetsLoading'), null);
});

test('查看仓库命中缓存时不再 fetch', async () => {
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
    { prefixes: '', verbose: true },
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
  assert.ok(plugin.logs.some((entry) => String(entry[1]).includes('[cache] releases hit')));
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
    { prefixes: '', verbose: true },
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
  assert.ok(plugin.logs.some((entry) => String(entry[1]).includes('[cache] search hit')));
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
    { prefixes: '', verbose: true },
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
  assert.ok(plugin.logs.some((entry) => String(entry[1]).includes('[cache] search prefetch')));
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

test('仓库地址自动切换 tab 并进入详情，源码 zip 与资产都提交原始 URL', async () => {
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
  assert.ok(!plugin.calls.some((call) => call.url.includes('/search/repositories')), '不应走关键词搜索');

  let tree = view.render(state);
  validateTree(tree);
  assert.equal(find(tree, (n) => n.k === 'tabs').p.value, 'repo');
  assert.equal(find(tree, (n) => n.p.key === 'repoInput').p.value, 'https://github.com/zerx-lab/FluxDown');
  assert.match(collectText(tree).join(' '), /v1\.2\.0/);

  const assets = find(tree, (n) => n.k === 'table' && n.p.key === 'assets');
  assert.equal(assets.p.rows.length, 2);
  assert.equal(assets.p.rows[0].key, '9');
  assert.equal(assets.p.rows[0].name, 'app.zip');
  assert.equal(assets.p.rows[0].size, 12345);
  assert.equal(assets.p.rows[0].downloads, '7');
  assert.equal(assets.p.rows[1].key, 'source-zip');
  assert.equal(assets.p.rows[1].name, '源码 (zip)');

  await event(plugin, view, state, {
    node: 'root/detail/sourceRow/sourceZip',
    type: 'press',
  });
  assert.equal(
    plugin.created[0].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/heads/main.zip',
  );

  await event(plugin, view, state, {
    node: 'root/detail/releases/rel-101/assets',
    type: 'rowAction',
    key: 'source-zip',
    action: 'download',
  });
  assert.equal(
    plugin.created[1].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/tags/v1.2.0.zip',
  );

  await event(plugin, view, state, {
    node: 'root/detail/releases/rel-101/assets',
    type: 'rowAction',
    key: '9',
    action: 'download',
  });
  assert.equal(
    plugin.created[2].request.url,
    'https://github.com/zerx-lab/FluxDown/releases/download/v1.2.0/app.zip',
  );
});

test('仓库输入支持 git@、ssh、.git、/tree/ branch 预填与自定义 tags', async () => {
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
  assert.equal(find(view.render(state), (n) => n.p.key === 'refVersion').p.value, 'dev');

  await event(plugin, view, state, { node: 'root/detail/sourceRow/refKind', type: 'change', value: 'tags' });
  assert.equal(state.detail.refVersion, 'v1.2.0', '切到标签后自动选中第一个标签');
  await event(plugin, view, state, { node: 'root/detail/sourceRow/refVersion', type: 'change', value: 'v9.9.9' });
  await event(plugin, view, state, { node: 'root/detail/sourceRow/sourceZip', type: 'press' });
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

  await event(plugin, view, state, { node: 'root/detail/sourceRow/refKind', type: 'change', value: 'tags' });
  const tree = view.render(state);
  validateTree(tree);
  const version = find(tree, (n) => n.p.key === 'refVersion');
  assert.equal(version.p.value, '');
  assert.equal(version.p.disabled, true);
  assert.equal(JSON.stringify(version.p.options), JSON.stringify([{ value: '', label: '没有标签' }]));
  assert.equal(find(tree, (n) => n.p.key === 'sourceZip').p.disabled, true);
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

test('没有 Release 时回退默认分支源码 zip', async () => {
  const plugin = makeRepoPlugin({ releases: [], defaultBranch: 'trunk' });
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });
  const tree = view.render(state);
  validateTree(tree);
  assert.match(collectText(tree).join(' '), /没有发布 Release/);
  assert.equal(find(tree, (n) => n.p.key === 'refVersion').p.value, 'trunk');

  await event(plugin, view, state, { node: 'root/detail/sourceRow/sourceZip', type: 'press' });
  assert.equal(
    plugin.created[0].request.url,
    'https://github.com/zerx-lab/FluxDown/archive/refs/heads/trunk.zip',
  );
});

test('Release 超过一页时详情分页', async () => {
  const releases = Array.from({ length: 55 }, (_, index) => ({
    id: 500 + index,
    tag_name: 'v' + index,
    name: 'release ' + index,
    published_at: '2026-01-01T00:00:00Z',
    prerelease: false,
    assets: [],
  }));
  const plugin = makeRepoPlugin({ releases });
  plugin.settings.verbose = true;
  const view = plugin.view('search');
  const state = await view.init(makeCtx());
  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'https://github.com/zerx-lab/FluxDown',
  });
  assert.equal(state.detail.releases.length, 10);
  assert.equal(state.detail.hasMore, true);
  await waitFor(
    () => plugin.logs.some((entry) => String(entry[1]).includes('[cache] release prefetch')),
    1000,
    '预取第 2 页',
  );
  assert.ok(find(view.render(state), (n) => n.p.key === 'more'));

  // 首屏只拉一页；55 条 = 首屏 10 条 + 4 次满页 + 1 次不满页。
  await event(plugin, view, state, { node: 'root/detail/more', type: 'press' });
  assert.match(state.status, /缓存，耗时 \d+ ms/);
  assert.ok(plugin.logs.some((entry) => String(entry[1]).includes('[cache] release page hit')));
  for (let i = 1; i < 5; i += 1) {
    await event(plugin, view, state, { node: 'root/detail/more', type: 'press' });
  }
  assert.equal(state.detail.releases.length, 55);
  assert.equal(state.detail.hasMore, false);
  assert.equal(
    plugin.calls.filter((call) => call.url.includes('/releases?')).length,
    6,
  );

  let tree = view.render(state);
  validateTree(tree);
  const detailCard = find(tree, (n) => n.p.key === 'detailCard');
  assert.ok(find(detailCard, (n) => n.p.key === 'sourceRow'), '源码行与 Releases 同卡');
  assert.ok(find(detailCard, (n) => n.p.key === 'rel-509'), 'Release 卡片在详情卡内');
  assert.equal(find(tree, (n) => n.p.key === 'rel-510'), null);
  assert.ok(find(detailCard, (n) => n.p.key === 'next'));

  await event(plugin, view, state, { node: 'root/detail/pager/next', type: 'press' });
  tree = view.render(state);
  validateTree(tree);
  assert.ok(find(tree, (n) => n.p.key === 'rel-510'));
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
  }, { prefixes: '', verbose: true });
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
  assert.ok(plugin.logs.some((entry) => String(entry[1]).includes('[api] retry')));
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
  assert.match(state.detail.note, /读取 Releases 失败：net:timeout（超时 \d+\.\d s），可点下方按钮重试。/);
  assert.ok(!plugin.calls.some((call) => /per_page=1(?:&|$)/.test(call.url)), '不再发 1 条降级请求');

  await event(plugin, view, state, {
    node: 'root/repoBar/repoInput',
    type: 'submit',
    value: 'zerx-lab/FluxDown',
  });
  assert.equal(releaseAttempts, 4, '失败的 Release 结果不写缓存，重新打开会再请求');
});
