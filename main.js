'use strict';

// GitHub 仓库检索：可移植视图 + 命令。
// 网络请求统一走 flux.fetch；下载任务交给 flux.tasks.create（需要 tasks 权限）。
// 本插件不声明 resolver，避免与 GitHub 加速类插件的 URL 规则冲突。

var API_ROOT = 'https://api.github.com';
var USER_AGENT = 'fluxdown-git-download';
var PER_PAGE_MIN = 10;
var PER_PAGE_MAX = 50;
var DEFAULT_PER_PAGE = 20;

var h = flux.ui.h;
var liveContexts = [];

function errorText(err) {
  if (err === null || err === undefined) return '未知错误';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

function normalizePerPage(value) {
  var parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed)) return DEFAULT_PER_PAGE;
  if (parsed < PER_PAGE_MIN) return PER_PAGE_MIN;
  if (parsed > PER_PAGE_MAX) return PER_PAGE_MAX;
  return parsed;
}

// 每次请求前重新读取，flux.settings 在 main 里是活对象，不能在闭包里缓存。
function readSettings() {
  var settings = flux.settings || {};
  var sort = settings.sort;
  return {
    token: typeof settings.token === 'string' ? settings.token.trim() : '',
    sort: sort === 'stars' || sort === 'updated' ? sort : 'best',
    perPage: normalizePerPage(settings.perPage),
    verbose: settings.verbose === true,
  };
}

function apiHeaders(settings) {
  var headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': USER_AGENT,
  };
  // token 只进请求头，绝不写进日志或状态文案。
  if (settings.token) headers.authorization = 'Bearer ' + settings.token;
  return headers;
}

function logResponse(settings, label, res) {
  if (!settings.verbose) return;
  var remaining = res && res.headers ? res.headers['x-ratelimit-remaining'] : undefined;
  var suffix = typeof remaining === 'string' && remaining ? '，剩余配额 ' + remaining : '';
  flux.logger.info(label + ': HTTP ' + (res ? res.status : '?') + suffix);
}

function parseJson(text) {
  try {
    return { value: JSON.parse(text), failed: false };
  } catch (err) {
    return { value: null, failed: true };
  }
}

function messageFromBody(status, body) {
  var parsed = parseJson(body);
  if (!parsed.failed && parsed.value && typeof parsed.value.message === 'string' && parsed.value.message) {
    return parsed.value.message;
  }
  return 'GitHub API 返回 HTTP ' + status;
}

function pad2(value) {
  return value < 10 ? '0' + value : String(value);
}

// QuickJS 没有 Intl，手动按本地时区拼时间。
function formatLocalTime(unixSeconds) {
  var seconds = Number(unixSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  var when = new Date(seconds * 1000);
  return (
    when.getFullYear() +
    '-' +
    pad2(when.getMonth() + 1) +
    '-' +
    pad2(when.getDate()) +
    ' ' +
    pad2(when.getHours()) +
    ':' +
    pad2(when.getMinutes())
  );
}

function quotaMessage(headers) {
  var resetAt = headers ? headers['x-ratelimit-reset'] : '';
  var localTime = formatLocalTime(resetAt);
  var text = 'GitHub API 配额已耗尽（未登录搜索每分钟 10 次）';
  if (localTime) text += '，约 ' + localTime + ' 后恢复';
  return text + '；可在插件设置里填写只读 token 提高配额。';
}

function normalizeRepo(raw) {
  if (!raw || typeof raw.full_name !== 'string' || !raw.full_name) return null;
  var stars = Number(raw.stargazers_count);
  var language = typeof raw.language === 'string' && raw.language ? raw.language : '—';
  var updated = typeof raw.pushed_at === 'string' && raw.pushed_at ? raw.pushed_at.slice(0, 10) : '—';
  var branch = typeof raw.default_branch === 'string' && raw.default_branch ? raw.default_branch : 'main';
  return {
    fullName: raw.full_name,
    stars: Number.isFinite(stars) ? stars : 0,
    language: language,
    updated: updated,
    branch: branch,
  };
}

function normalizeAsset(raw) {
  if (!raw) return null;
  if (typeof raw.id !== 'string' && typeof raw.id !== 'number') return null;
  if (typeof raw.browser_download_url !== 'string' || !raw.browser_download_url) return null;
  var size = Number(raw.size);
  var downloads = Number(raw.download_count);
  return {
    key: String(raw.id),
    name: typeof raw.name === 'string' && raw.name ? raw.name : '未命名资产',
    size: Number.isFinite(size) ? size : 0,
    downloads: Number.isFinite(downloads) ? downloads : 0,
    url: raw.browser_download_url,
  };
}

function encodeRepoSegments(fullName) {
  return String(fullName)
    .split('/')
    .map(function (part) {
      return encodeURIComponent(part);
    })
    .join('/');
}

function findRepo(state, fullName) {
  for (var i = 0; i < state.repos.length; i += 1) {
    if (state.repos[i].fullName === fullName) return state.repos[i];
  }
  return null;
}

async function addDownload(url, label) {
  try {
    await flux.tasks.create({ request: { url: url } });
    flux.ui.toast('success', '已加入下载：' + label);
  } catch (err) {
    flux.ui.toast('error', '加入下载失败：' + errorText(err));
  }
}

async function runSearch(state, reset) {
  var keyword = String(state.q || '').trim();
  if (reset) {
    state.page = 1;
    state.repos = [];
    state.total = 0;
    state.hasNext = false;
    state.mode = 'list';
    state.detail = null;
  }
  if (!keyword) {
    state.loading = false;
    state.error = null;
    state.status = '先输入关键词，再点「搜索」。';
    return;
  }

  var settings = readSettings();
  var page = state.page;
  state.loading = true;
  state.error = null;
  state.status = '正在搜索「' + keyword + '」…';

  var query = ['q=' + encodeURIComponent(keyword)];
  if (settings.sort !== 'best') query.push('sort=' + settings.sort);
  query.push('order=desc', 'per_page=' + settings.perPage, 'page=' + page);
  var ok = false;
  var url = API_ROOT + '/search/repositories?' + query.join('&');

  try {
    var res = await flux.fetch({ url: url, headers: apiHeaders(settings) });
    logResponse(settings, '搜索第 ' + page + ' 页', res);

    if (res.status === 403 || res.status === 429) {
      state.error = quotaMessage(res.headers);
      state.status = state.error;
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      state.error = '搜索失败：' + messageFromBody(res.status, res.body);
      state.status = state.error;
      return;
    }

    var parsed = parseJson(res.body);
    if (parsed.failed) {
      state.error = 'GitHub 返回的数据无法解析，请稍后重试。';
      state.status = state.error;
      return;
    }
    var payload = parsed.value || {};
    if (!Array.isArray(payload.items)) {
      state.error = 'GitHub 返回的数据缺少仓库列表，请稍后重试。';
      state.status = state.error;
      return;
    }

    var fresh = [];
    for (var i = 0; i < payload.items.length; i += 1) {
      var repo = normalizeRepo(payload.items[i]);
      if (repo) fresh.push(repo);
    }
    state.repos = reset ? fresh : state.repos.concat(fresh);

    var total = Number(payload.total_count);
    state.total = Number.isFinite(total) ? total : state.repos.length;
    state.hasNext = state.page * settings.perPage < state.total;
    state.status =
      '共 ' + state.total + ' 个仓库，当前第 ' + state.page + ' 页' + (state.hasNext ? '' : '（已到末页）');
    ok = true;
  } catch (err) {
    state.error = '请求 GitHub 失败：' + errorText(err);
    state.status = state.error;
  } finally {
    state.loading = false;
    // 翻页失败时退回原页，避免「下一页」每点一次都跳页。
    if (!ok && !reset && state.page > 1) state.page -= 1;
  }
}

async function openReleases(state, repo) {
  state.mode = 'detail';
  state.error = null;
  state.detail = { repo: repo, tag: '', loading: true, error: null, note: '', assets: [] };

  var settings = readSettings();
  var url = API_ROOT + '/repos/' + encodeRepoSegments(repo.fullName) + '/releases/latest';
  try {
    var res = await flux.fetch({ url: url, headers: apiHeaders(settings) });
    logResponse(settings, '读取 ' + repo.fullName + ' 最新 Release', res);

    if (res.status === 404) {
      state.detail.note = '该仓库没有发布 Release（GitHub 返回 404）。';
      return;
    }
    if (res.status === 403 || res.status === 429) {
      state.detail.error = quotaMessage(res.headers);
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      state.detail.error = '读取 Release 失败：' + messageFromBody(res.status, res.body);
      return;
    }

    var parsed = parseJson(res.body);
    if (parsed.failed) {
      state.detail.error = 'GitHub 返回的 Release 数据无法解析，请稍后重试。';
      return;
    }
    var release = parsed.value || {};
    state.detail.tag = typeof release.tag_name === 'string' ? release.tag_name : '';
    var assets = [];
    var rawAssets = Array.isArray(release.assets) ? release.assets : [];
    for (var i = 0; i < rawAssets.length; i += 1) {
      var asset = normalizeAsset(rawAssets[i]);
      if (asset) assets.push(asset);
    }
    state.detail.assets = assets;
    if (!assets.length) state.detail.note = '这个 Release 没有可下载的资产。';
  } catch (err) {
    state.detail.error = '读取 Release 失败：' + errorText(err);
  } finally {
    state.detail.loading = false;
  }
}

function statusText(state) {
  if (state.loading) return '加载中…';
  if (state.error) return state.error;
  return state.status || '输入关键词后点「搜索」。';
}

function resultsTable(state) {
  var rows = state.repos.map(function (repo) {
    return {
      key: repo.fullName,
      repo: repo.fullName,
      stars: String(repo.stars),
      language: repo.language,
      updated: repo.updated,
    };
  });
  return h('table', {
    key: 'results',
    columns: [
      { key: 'repo', title: '仓库' },
      { key: 'stars', title: '★' },
      { key: 'language', title: '语言' },
      { key: 'updated', title: '更新' },
    ],
    rows: rows,
    rowActions: [
      { id: 'source', label: '下载源码 zip' },
      { id: 'releases', label: 'Release 资产' },
    ],
    emptyText: '先输入关键词搜索，结果会显示在这里。',
  });
}

function assetsTable(detail) {
  var rows = detail.assets.map(function (asset) {
    return {
      key: asset.key,
      name: asset.name,
      size: asset.size,
      downloads: String(asset.downloads),
    };
  });
  return h('table', {
    key: 'assets',
    columns: [
      { key: 'name', title: '文件名' },
      { key: 'size', title: '大小', kind: 'bytes' },
      { key: 'downloads', title: '下载数' },
    ],
    rows: rows,
    rowActions: [{ id: 'download', label: '下载' }],
    emptyText: '这个 Release 没有可下载的资产。',
  });
}

function detailNodes(state) {
  var detail = state.detail || { loading: false, assets: [], note: '', error: null, tag: '' };
  var nodes = [h('button', { key: 'back', text: '← 返回搜索结果', variant: 'ghost' })];
  if (detail.repo) nodes.push(h('heading', { text: detail.repo.fullName, level: 2 }));
  if (detail.loading) {
    nodes.push(h('text', { key: 'detailLoading', text: '正在读取最新 Release…', tone: 'muted' }));
  }
  if (detail.tag) nodes.push(h('text', { key: 'detailTag', text: '最新 Release：' + detail.tag }));
  if (detail.error) {
    nodes.push(h('callout', { key: 'detailError', text: detail.error, tone: 'danger', title: 'Release 读取失败' }));
  } else if (detail.note) {
    nodes.push(h('text', { key: 'detailNote', text: detail.note, tone: 'warning' }));
  }
  if (!detail.loading && !detail.error && !detail.note) nodes.push(assetsTable(detail));
  return nodes;
}

function buildTree(state) {
  var children = [
    h('heading', { text: 'GitHub 仓库检索', level: 1 }),
    h(
      'stack',
      { key: 'toolbar', direction: 'row', gap: 'sm', align: 'center' },
      h('input', {
        key: 'q',
        value: state.q,
        placeholder: '搜索 GitHub 仓库，例如 fluxdown',
      }),
      h('button', {
        key: 'go',
        text: state.loading ? '搜索中…' : '搜索',
        variant: 'primary',
        disabled: state.loading,
      }),
      state.hasNext ? h('button', { key: 'more', text: '下一页' }) : null,
    ),
    h('text', {
      key: 'status',
      text: statusText(state),
      tone: state.error ? 'danger' : 'muted',
    }),
  ];

  if (state.error) {
    children.push(h('callout', { key: 'error', text: state.error, tone: 'danger', title: '请求失败' }));
  }
  if (state.mode === 'detail') {
    children = children.concat(detailNodes(state));
  } else {
    children.push(resultsTable(state));
  }
  return h('stack', { gap: 'md', padding: 'md', grow: true }, children);
}

function fallbackTree(err) {
  return h(
    'stack',
    { gap: 'sm', padding: 'md' },
    h('heading', { text: 'GitHub 仓库检索' }),
    h('callout', { text: '界面渲染失败：' + errorText(err), tone: 'danger', title: '内部错误' }),
  );
}

async function handleEvent(state, ev) {
  try {
    if (!ev || typeof ev.node !== 'string') return;
    if (ev.node === 'root/toolbar/q' && ev.type === 'change') {
      state.q = typeof ev.value === 'string' ? ev.value : String(ev.value === null || ev.value === undefined ? '' : ev.value);
      return;
    }
    if (ev.node === 'root/toolbar/q' && ev.type === 'submit') {
      state.q = typeof ev.value === 'string' ? ev.value : state.q;
      await runSearch(state, true);
      return;
    }
    if (ev.node === 'root/toolbar/go' && ev.type === 'press') {
      await runSearch(state, true);
      return;
    }
    if (ev.node === 'root/toolbar/more' && ev.type === 'press') {
      if (!state.hasNext) return;
      state.page += 1;
      await runSearch(state, false);
      return;
    }
    if (ev.node === 'root/back' && ev.type === 'press') {
      state.mode = 'list';
      state.detail = null;
      return;
    }
    if (ev.node === 'root/results' && ev.type === 'rowAction') {
      var repo = findRepo(state, ev.key);
      if (!repo) return;
      if (ev.action === 'source') {
        var sourceUrl =
          'https://github.com/' + repo.fullName + '/archive/refs/heads/' + repo.branch + '.zip';
        await addDownload(sourceUrl, repo.fullName + ' 源码 zip');
        return;
      }
      if (ev.action === 'releases') {
        await openReleases(state, repo);
      }
      return;
    }
    if (ev.node === 'root/assets' && ev.type === 'rowAction' && ev.action === 'download') {
      var detail = state.detail;
      if (!detail) return;
      for (var i = 0; i < detail.assets.length; i += 1) {
        if (detail.assets[i].key === ev.key) {
          await addDownload(detail.assets[i].url, detail.assets[i].name);
          return;
        }
      }
    }
  } catch (err) {
    state.error = '操作失败：' + errorText(err);
    state.status = state.error;
  }
}

flux.ui.view('search', {
  init: function (ctx) {
    if (ctx) liveContexts.push(ctx);
    return {
      ctx: ctx || null,
      q: '',
      mode: 'list',
      page: 1,
      repos: [],
      total: 0,
      hasNext: false,
      status: '',
      error: null,
      loading: false,
      detail: null,
    };
  },

  render: function (state) {
    try {
      return buildTree(state || {});
    } catch (err) {
      flux.logger.error('视图渲染失败：' + errorText(err));
      return fallbackTree(err);
    }
  },

  event: function (state, ev) {
    return handleEvent(state, ev);
  },

  dispose: function (state) {
    var ctx = state ? state.ctx : null;
    var index = liveContexts.indexOf(ctx);
    if (index >= 0) liveContexts.splice(index, 1);
  },
});

flux.commands.register('search', async function () {
  var ctx = liveContexts.length ? liveContexts[liveContexts.length - 1] : null;
  if (ctx && typeof ctx.navigate === 'function') {
    try {
      await ctx.navigate({ view: 'search' });
      return;
    } catch (err) {
      flux.logger.warn('切换到搜索视图失败：' + errorText(err));
    }
  }
  flux.ui.toast('info', '打开左侧活动栏的「GitHub 仓库」页面即可搜索。');
});
