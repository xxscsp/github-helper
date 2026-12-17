'use strict';

// GitHub 仓库检索 + 下载前缀探测。
//
// - main 负责探测前缀（单个 3 秒超时、并发上限 3），把选优结果写进 flux.storage；
// - resolve.js 只读缓存改写下载 URL，探测不在 resolver 里做（那里没有 timers）；
// - 视图里的下载动作一律传原始 GitHub URL，由 resolver 统一拼前缀，避免双重前缀。

var API_ROOT = 'https://api.github.com';
var USER_AGENT = 'fluxdown-git-download';
var PER_PAGE_MIN = 10;
var PER_PAGE_MAX = 50;
var DEFAULT_PER_PAGE = 20;
var DEFAULT_PROBE_URL = 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore';
var PROBE_TIMEOUT_MS = 3000;
var PROBE_CONCURRENCY = 3;
var RELEASE_PAGE_SIZE = 10;
// Releases 响应包含全部资产元数据，单页 50 条在慢网络下会超过 flux.fetch 的 10 秒上限。
var RELEASES_API_PER_PAGE = 10;
var RELEASES_API_MAX_PAGES = 100;
var PREFIX_STORE_KEY = 'prefixes:v1';
var RELEASE_CACHE_MS = 5 * 60 * 1000;
var RELEASE_CACHE_MAX = 5;
var RELEASE_PAGE_CACHE_MAX = 20;
var SEARCH_CACHE_MS = 2 * 60 * 1000;

var h = flux.ui.h;
var searchContexts = [];
var statusContexts = [];

var prefixState = {
  best: null,
  order: [],
  checkedAt: 0,
  failed: [],
  reasons: {},
  details: {},
  invalid: [],
  prefixes: [],
  probing: false,
  error: null,
};

var prefixSignature = '';
var probePromise = null;
var prefixLoaded = false;
var prefixLoadPromise = null;
var releaseCache = [];
var releasePageCache = [];
var releasePrefetching = {};
var searchCache = {};
var searchPrefetching = {};

function errorText(err) {
  if (err === null || err === undefined) return '未知错误';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

function toBool(value, fallback) {
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  return fallback;
}

function clampInt(value, min, max, fallback) {
  var parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

function normalizePerPage(value) {
  return clampInt(value, PER_PAGE_MIN, PER_PAGE_MAX, DEFAULT_PER_PAGE);
}

function isHttpPrefix(value) {
  return typeof value === 'string' && /^https?:\/\/[^\s\/?#]+/i.test(value) && !/\s/.test(value);
}

// 每次请求前重新读取，flux.settings 在 main 里是活对象，不能在闭包里缓存。
function normalizeSort(value) {
  return value === 'stars' || value === 'updated' || value === 'forks' || value === 'help-wanted' ? value : 'best';
}

function readSettings() {
  var settings = flux.settings || {};
  return {
    token: typeof settings.token === 'string' ? settings.token.trim() : '',
    sort: normalizeSort(settings.sort),
    perPage: normalizePerPage(settings.perPage),
    prefixesRaw: typeof settings.prefixes === 'string' ? settings.prefixes : '',
    probeEnabled: toBool(settings.probeEnabled, true),
    probeUrl: isHttpPrefix(String(settings.probeUrl || '').trim())
      ? String(settings.probeUrl).trim()
      : DEFAULT_PROBE_URL,
    verbose: toBool(settings.verbose, false),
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

function logDebug(settings, text) {
  if (!settings.verbose) return;
  try {
    flux.logger.info(text);
  } catch (err) {
    // 日志不可用不影响主流程。
  }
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

function formatIsoTime(value) {
  var text = typeof value === 'string' ? value : '';
  if (!text) return '';
  var ms = Date.parse(text);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return formatLocalTime(ms / 1000);
}

function quotaMessage(headers) {
  var resetAt = headers ? headers['x-ratelimit-reset'] : '';
  var localTime = formatLocalTime(resetAt);
  var text = 'GitHub API 配额已耗尽（未登录搜索每分钟 10 次）';
  if (localTime) text += '，约 ' + localTime + ' 后恢复';
  return text + '；可在插件设置里填写只读 token 提高配额。';
}

// 前缀解析：空行 / # 注释忽略；非 http(s)、带空白或超过 512 字符的行计入 invalid。
function parsePrefixes(raw) {
  var text = typeof raw === 'string' ? raw : raw === null || raw === undefined ? '' : String(raw);
  var lines = text.split(/\r?\n/);
  var prefixes = [];
  var invalid = [];
  for (var i = 0; i < lines.length; i += 1) {
    var line = lines[i].trim();
    if (!line || line.charAt(0) === '#') continue;
    var reason = '';
    if (line.length > 512) reason = '超过 512 字符';
    else if (!/^https?:\/\/[^\s\/?#]+/i.test(line) || /\s/.test(line)) reason = '不是 http(s) URL';
    if (reason) {
      invalid.push({ line: line.length > 120 ? line.slice(0, 120) + '…' : line, reason: reason });
      continue;
    }
    var normalized = line.replace(/\/+$/, '');
    if (prefixes.indexOf(normalized) === -1) prefixes.push(normalized);
  }
  return { prefixes: prefixes, invalid: invalid };
}

// 拼接：前缀去掉尾部 /，再拼原始完整 URL（不做 URL-encode）。
function joinPrefix(prefix, url) {
  return String(prefix).replace(/\/+$/, '') + '/' + String(url);
}

function signatureOf(settings) {
  return [settings.prefixesRaw, settings.probeUrl, settings.probeEnabled ? '1' : '0'].join('\n');
}

function probeOne(prefix, probeUrl) {
  return new Promise(function (resolve) {
    var startedAt = Date.now();
    var settled = false;
    var timer = flux.timers.setTimeout(function () {
      if (settled) return;
      settled = true;
      resolve({ ok: false, reason: '超时 3 秒', ms: PROBE_TIMEOUT_MS });
    }, PROBE_TIMEOUT_MS);

    function finish(result) {
      if (settled) return;
      settled = true;
      try {
        flux.timers.clear(timer);
      } catch (err) {
        // 定时器可能已触发。
      }
      resolve(result);
    }

    try {
      Promise.resolve(
        flux.fetch({
          url: joinPrefix(prefix, probeUrl),
          method: 'GET',
          headers: { 'user-agent': USER_AGENT, range: 'bytes=0-0' },
        }),
      ).then(
        function (res) {
          var status = res && typeof res.status === 'number' ? res.status : 0;
          // 下载代理常对非下载路径（如 robots.txt）返回 404；4xx 说明边沿可达，
          // 5xx/超时/网络错误才算不可用。
          if (status > 0 && status < 500) finish({ ok: true, status: status, ms: Date.now() - startedAt });
          else finish({ ok: false, status: status, reason: 'HTTP ' + (status || '?'), ms: Date.now() - startedAt });
        },
        function (err) {
          finish({ ok: false, reason: errorText(err), ms: Date.now() - startedAt });
        },
      );
    } catch (err) {
      finish({ ok: false, reason: errorText(err), ms: Date.now() - startedAt });
    }
  });
}

// 并发上限 3，结果按配置顺序归类：best = 顺序上第一个可用项。
async function probePrefixes(prefixes, probeUrl) {
  var results = [];
  var cursor = 0;

  async function worker() {
    while (cursor < prefixes.length) {
      var index = cursor;
      cursor += 1;
      results[index] = await probeOne(prefixes[index], probeUrl);
    }
  }

  var workers = [];
  var limit = Math.min(PROBE_CONCURRENCY, prefixes.length);
  for (var i = 0; i < limit; i += 1) workers.push(worker());
  await Promise.all(workers);

  var order = [];
  var failed = [];
  var reasons = {};
  var details = {};
  for (var j = 0; j < prefixes.length; j += 1) {
    var result = results[j] || { ok: false, reason: '未探测', ms: 0 };
    details[prefixes[j]] = {
      ok: !!result.ok,
      reason: result.ok ? '' : result.reason || '不可用',
      ms: Number(result.ms) || 0,
    };
    logDebug(
      readSettings(),
      '[probe] ' + prefixes[j] + ' ' + details[prefixes[j]].ms + 'ms ' + (result.ok ? 'ok' : 'fail'),
    );
    if (result.ok) order.push(prefixes[j]);
    else {
      failed.push(prefixes[j]);
      reasons[prefixes[j]] = result.reason || '不可用';
    }
  }
  return {
    best: order.length ? order[0] : null,
    order: order,
    failed: failed,
    reasons: reasons,
    details: details,
  };
}

function refreshViewContext(ctx) {
  if (ctx && typeof ctx.refresh === 'function') {
    try {
      ctx.refresh();
    } catch (err) {
      // 会话可能已关闭。
    }
  }
}

function refreshContexts(contexts) {
  for (var i = 0; i < contexts.length; i += 1) {
    if (contexts[i] && typeof contexts[i].refresh === 'function') {
      try {
        contexts[i].refresh();
      } catch (err) {
        // 会话可能已关闭。
      }
    }
  }
}

function refreshSearchViews() {
  refreshContexts(searchContexts);
}

function notifyViews() {
  refreshContexts(statusContexts);
}

// 事件只同步改 state 并 return；网络请求放到 0ms 定时器，避免宿主等待事件 Promise。
function deferWork(work, after) {
  var finish = function () {
    if (after) after();
  };
  var run = function () {
    return Promise.resolve()
      .then(work)
      .then(
        function () {
          finish();
        },
        function (err) {
          try {
            flux.logger.warn('后台请求失败：' + errorText(err));
          } catch (ignored) {
            // 日志不可用。
          }
          finish();
        },
      );
  };
  if (typeof flux.timers.setTimeout === 'function') {
    flux.timers.setTimeout(run, 0);
    return;
  }
  run();
}

function formatSeconds(ms) {
  var seconds = Math.max(0, Number(ms) || 0) / 1000;
  return seconds.toFixed(1) + ' s';
}

function elapsedSuffix(ms, kind) {
  if (kind === 'timeout') return '（超时 ' + formatSeconds(ms) + '）';
  if (kind === 'error') return '（失败 ' + formatSeconds(ms) + '）';
  return '（耗时 ' + formatSeconds(ms) + '）';
}

async function savePrefixState() {
  if (!flux.storage || typeof flux.storage.set !== 'function') return;
  var payload = {
    best: prefixState.best,
    order: prefixState.order,
    checkedAt: prefixState.checkedAt,
    failed: prefixState.failed,
    reasons: prefixState.reasons,
    details: prefixState.details,
    invalid: prefixState.invalid,
    signature: prefixSignature,
  };
  await flux.storage.set(PREFIX_STORE_KEY, JSON.stringify(payload));
}

async function loadPrefixState() {
  try {
    if (!flux.storage || typeof flux.storage.get !== 'function') return;
    var raw = await flux.storage.get(PREFIX_STORE_KEY);
    if (!raw) return;
    var parsed = parseJson(raw);
    var value = parsed.failed ? null : parsed.value;
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.order)) prefixState.order = value.order.filter(isHttpPrefix);
    prefixState.best = isHttpPrefix(value.best) ? value.best : null;
    prefixState.failed = Array.isArray(value.failed) ? value.failed.filter(isHttpPrefix) : [];
    prefixState.reasons = value.reasons && typeof value.reasons === 'object' ? value.reasons : {};
    prefixState.details = value.details && typeof value.details === 'object' ? value.details : {};
    prefixState.invalid = Array.isArray(value.invalid) ? value.invalid : [];
    prefixState.checkedAt = Number(value.checkedAt) || 0;
    prefixSignature = typeof value.signature === 'string' ? value.signature : '';
  } finally {
    prefixLoaded = true;
  }
}

function loadPrefixStateOnce() {
  if (!prefixLoadPromise) {
    prefixLoadPromise = loadPrefixState().then(
      function () {},
      function () {
        prefixLoaded = true;
      },
    );
  }
  return prefixLoadPromise;
}

async function runProbe() {
  if (probePromise) {
    logDebug(readSettings(), '[probe] in-flight, user request queued');
    return probePromise;
  }

  var startedAt = Date.now();
  var settings = readSettings();
  var parsed = parsePrefixes(settings.prefixesRaw);
  logDebug(settings, '[probe] start prefixes=' + parsed.prefixes.length);
  prefixSignature = signatureOf(settings);
  prefixState.prefixes = parsed.prefixes;
  prefixState.invalid = parsed.invalid;
  prefixState.details = {};
  prefixState.probing = true;
  prefixState.error = null;

  probePromise = (async function () {
    try {
      if (!settings.probeEnabled) {
        prefixState.order = parsed.prefixes.slice();
        prefixState.best = parsed.prefixes.length ? parsed.prefixes[0] : null;
        prefixState.failed = [];
        prefixState.reasons = {};
        prefixState.details = {};
        prefixState.checkedAt = Date.now();
      } else if (!parsed.prefixes.length) {
        prefixState.order = [];
        prefixState.best = null;
        prefixState.failed = [];
        prefixState.reasons = {};
        prefixState.details = {};
        prefixState.checkedAt = Date.now();
      } else {
        var result = await probePrefixes(parsed.prefixes, settings.probeUrl);
        prefixState.order = result.order;
        prefixState.best = result.best;
        prefixState.failed = result.failed;
        prefixState.reasons = result.reasons;
        prefixState.details = result.details;
        prefixState.checkedAt = Date.now();
        if (settings.verbose) {
          var lines = [];
          for (var i = 0; i < result.order.length; i += 1) lines.push('可用 ' + result.order[i]);
          for (var j = 0; j < result.failed.length; j += 1) {
            lines.push('不可用 ' + result.failed[j] + '（' + (result.reasons[result.failed[j]] || '不可用') + '）');
          }
          flux.logger.info('前缀探测完成：best=' + (result.best || '直连') + '；' + lines.join('；'));
        }
      }
      await savePrefixState();
    } catch (err) {
      prefixState.error = '前缀探测失败：' + errorText(err);
      if (settings.verbose) flux.logger.warn(prefixState.error);
    } finally {
      logDebug(settings, '[probe] total ' + (Date.now() - startedAt) + 'ms prefixes=' + parsed.prefixes.length);
      prefixState.probing = false;
      probePromise = null;
      notifyViews();
    }
  })();

  return probePromise;
}

// 设置页是唯一会自动探测的入口：缓存为空，或保存后的签名与缓存不一致。
function probeSettingsIfNeeded(ctx) {
  var run = function () {
    loadPrefixStateOnce()
      .then(function () {
        var settings = readSettings();
        var changed = signatureOf(settings) !== prefixSignature;
        var empty = !prefixState.checkedAt;
        logDebug(
          settings,
          '[probe] settings-open changed=' + (changed ? '1' : '0') + ' empty=' + (empty ? '1' : '0'),
        );
        if (changed || empty) return runProbe();
        return null;
      })
      .then(
        function () {
          refreshViewContext(ctx);
        },
        function (err) {
          try {
            flux.logger.warn('前缀设置页探测失败：' + errorText(err));
          } catch (ignored) {
            // 日志不可用。
          }
          refreshViewContext(ctx);
        },
      );
  };
  if (typeof flux.timers.setTimeout !== 'function') {
    run();
    return;
  }
  flux.timers.setTimeout(run, 0);
}

function bootstrap() {
  // 启动只加载缓存；探测只由设置页、立即探测按钮或设置签名变化触发。
  loadPrefixStateOnce();
}

// —— 仓库输入解析：URL / owner/repo / .git / tree / releases 链接 ——

function isRepoName(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 100 &&
    /^[A-Za-z0-9_.-]+$/.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (err) {
    return value;
  }
}

// 返回 { fullName, branch } 或 null。branch 只从 /tree/<branch> 里提取，供详情页预填。
function parseRepoInput(text) {
  var raw = String(text === null || text === undefined ? '' : text).trim();
  if (!raw || /\s/.test(raw)) return null;

  var owner = '';
  var repo = '';
  var branch = '';
  var rest = '';
  var gitMatch = /^git@github\.com:([^\/\s]+)\/([^\/\s]+)/i.exec(raw);
  var urlMatch = /^([a-z][a-z0-9+.-]*):\/\/(?:git@)?(?:www\.)?github\.com\/([^\/?#\s]+)\/([^\/?#\s]+)([^?#]*)/i.exec(raw);
  var bareMatch = /^(?:www\.)?github\.com\/([^\/?#\s]+)\/([^\/?#\s]+)([^?#]*)/i.exec(raw);

  if (gitMatch) {
    owner = gitMatch[1];
    repo = gitMatch[2];
  } else if (urlMatch) {
    owner = urlMatch[2];
    repo = urlMatch[3];
    rest = urlMatch[4] || '';
  } else if (bareMatch) {
    owner = bareMatch[1];
    repo = bareMatch[2];
    rest = bareMatch[3] || '';
  } else {
    var plain = raw.replace(/\/+$/, '');
    var parts = plain.split('/');
    if (parts.length !== 2) return null;
    owner = parts[0];
    repo = parts[1];
  }

  if (repo.slice(-4).toLowerCase() === '.git') repo = repo.slice(0, -4);
  if (owner.slice(-4).toLowerCase() === '.git') owner = owner.slice(0, -4);
  var treeMatch = /^\/tree\/(.+)$/.exec(rest);
  if (treeMatch) branch = safeDecode(treeMatch[1].replace(/\/+$/, ''));
  if (!isRepoName(owner) || !isRepoName(repo)) return null;
  return { fullName: owner + '/' + repo, branch: branch };
}

function isNetworkAddress(text) {
  return /^(?:https?|ssh|git):\/\//i.test(text) || /^git@/i.test(text);
}

// 输入分类：仓库地址 → 仓库详情；其余 → 关键词搜索。测试可直接调用（挂到 globalThis）。
function classifyInput(text) {
  var raw = String(text === null || text === undefined ? '' : text).trim();
  if (!raw) return { kind: 'keyword', text: raw, autoOpen: false };
  if (isNetworkAddress(raw)) {
    var parsed = parseRepoInput(raw);
    if (parsed) return { kind: 'repo', fullName: parsed.fullName, branch: parsed.branch, autoOpen: true, text: raw };
    return {
      kind: 'repo',
      fullName: '',
      branch: '',
      autoOpen: false,
      error: '无法识别为 GitHub 仓库地址：' + raw,
      text: raw,
    };
  }
  var plain = parseRepoInput(raw);
  if (plain) {
    return {
      kind: 'repo',
      fullName: plain.fullName,
      branch: plain.branch,
      autoOpen: /github\.com\//i.test(raw) || /\.git$/i.test(raw) || /\/tree\//i.test(raw) || /\/releases\//i.test(raw),
      text: raw,
    };
  }
  return { kind: 'keyword', text: raw, autoOpen: false };
}

try {
  globalThis.classifyGitHubInput = classifyInput;
} catch (err) {
  // 沙箱不支持 globalThis 时忽略；视图内部仍使用同一函数。
}

function encodeRepoSegments(fullName) {
  return String(fullName)
    .split('/')
    .map(function (part) {
      return encodeURIComponent(part);
    })
    .join('/');
}

function encodeRefPath(ref) {
  return String(ref)
    .split('/')
    .map(function (part) {
      return encodeURIComponent(part);
    })
    .join('/');
}

function sourceZipUrl(fullName, kind, ref) {
  return (
    'https://github.com/' +
    encodeRepoSegments(fullName) +
    '/archive/refs/' +
    (kind === 'tags' ? 'tags' : 'heads') +
    '/' +
    encodeRefPath(ref) +
    '.zip'
  );
}

function normalizeRepo(raw) {
  if (!raw || typeof raw.full_name !== 'string' || !raw.full_name) return null;
  var stars = Number(raw.stargazers_count);
  var watchers = Number(raw.watchers_count);
  var forks = Number(raw.forks_count);
  var language = typeof raw.language === 'string' && raw.language ? raw.language : '—';
  var pushed = typeof raw.pushed_at === 'string' && raw.pushed_at ? raw.pushed_at : raw.updated_at;
  var updated = typeof pushed === 'string' && pushed ? pushed.slice(0, 10) : '—';
  var branch = typeof raw.default_branch === 'string' && raw.default_branch ? raw.default_branch : 'main';
  return {
    fullName: raw.full_name,
    stars: Number.isFinite(stars) ? stars : 0,
    watchers: Number.isFinite(watchers) ? watchers : 0,
    forks: Number.isFinite(forks) ? forks : 0,
    language: language,
    updated: updated,
    branch: branch,
  };
}

function formatCount(value) {
  var count = Number(value);
  if (!Number.isFinite(count) || count < 0) count = 0;
  if (count >= 1000) return (count / 1000).toFixed(1) + 'k';
  return String(count);
}

function searchCacheKey(keyword, sort, page, perPage) {
  return [keyword, sort, String(page), String(perPage)].join('\n');
}

function searchCacheGet(key) {
  var entry = searchCache[key];
  if (!entry) return null;
  if (Date.now() - entry.at >= SEARCH_CACHE_MS) {
    delete searchCache[key];
    return null;
  }
  return entry;
}

function searchCacheSet(key, repos, total) {
  var now = Date.now();
  var keys = Object.keys(searchCache);
  for (var i = 0; i < keys.length; i += 1) {
    if (now - searchCache[keys[i]].at >= SEARCH_CACHE_MS) delete searchCache[keys[i]];
  }
  searchCache[key] = { at: now, repos: repos, total: total };
}

function releasePageCacheKey(fullName, page, perPage) {
  return [fullName, String(page), String(perPage)].join('\n');
}

function releasePageCacheGet(fullName, page, perPage) {
  var key = releasePageCacheKey(fullName, page, perPage);
  for (var i = 0; i < releasePageCache.length; i += 1) {
    var entry = releasePageCache[i];
    if (entry.key !== key) continue;
    if (Date.now() - entry.at >= RELEASE_CACHE_MS) {
      releasePageCache.splice(i, 1);
      return null;
    }
    if (i > 0) {
      releasePageCache.splice(i, 1);
      releasePageCache.unshift(entry);
    }
    return entry;
  }
  return null;
}

function releasePageCacheSet(fullName, page, perPage, releases, count) {
  var key = releasePageCacheKey(fullName, page, perPage);
  for (var i = releasePageCache.length - 1; i >= 0; i -= 1) {
    if (releasePageCache[i].key === key) releasePageCache.splice(i, 1);
  }
  releasePageCache.unshift({
    key: key,
    fullName: fullName,
    page: page,
    perPage: perPage,
    at: Date.now(),
    releases: releases.slice(),
    count: count,
  });
  if (releasePageCache.length > RELEASE_PAGE_CACHE_MAX) releasePageCache.length = RELEASE_PAGE_CACHE_MAX;
}

function releaseCacheGet(fullName) {
  for (var i = 0; i < releaseCache.length; i += 1) {
    var entry = releaseCache[i];
    if (entry.fullName !== fullName) continue;
    if (Date.now() - entry.at >= RELEASE_CACHE_MS) {
      releaseCache.splice(i, 1);
      return null;
    }
    if (i > 0) {
      releaseCache.splice(i, 1);
      releaseCache.unshift(entry);
    }
    return entry;
  }
  return null;
}

function releaseCacheSet(fullName, releases, perPage, apiPage, hasMore, defaultBranch, refs) {
  var prior = null;
  for (var i = releaseCache.length - 1; i >= 0; i -= 1) {
    if (releaseCache[i].fullName === fullName) {
      prior = releaseCache[i];
      releaseCache.splice(i, 1);
    }
  }
  var entry = {
    fullName: fullName,
    at: Date.now(),
    releases: releases.slice(),
    perPage: perPage,
    apiPage: apiPage,
    hasMore: !!hasMore,
    defaultBranch: defaultBranch || '',
    branches: refs && Array.isArray(refs.branches) ? refs.branches.slice() : prior ? prior.branches || [] : [],
    tags: refs && Array.isArray(refs.tags) ? refs.tags.slice() : prior ? prior.tags || [] : [],
  };
  releaseCache.unshift(entry);
  if (releaseCache.length > RELEASE_CACHE_MAX) releaseCache.length = RELEASE_CACHE_MAX;
  return entry;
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

function normalizeRelease(raw, fullName) {
  if (!raw || typeof raw !== 'object') return null;
  var tag = typeof raw.tag_name === 'string' ? raw.tag_name : '';
  var title = typeof raw.name === 'string' && raw.name ? raw.name : tag;
  var key = raw.id !== undefined && raw.id !== null ? String(raw.id) : tag;
  key = String(key).replace(/\//g, '-');
  if (!key) return null;
  var assets = [];
  var rawAssets = Array.isArray(raw.assets) ? raw.assets : [];
  for (var i = 0; i < rawAssets.length; i += 1) {
    var asset = normalizeAsset(rawAssets[i]);
    if (asset) assets.push(asset);
  }
  var ref = tag || title;
  return {
    key: key,
    tag: tag || title || key,
    title: title || tag || key,
    publishedAt: formatIsoTime(raw.published_at),
    prerelease: raw.prerelease === true,
    assets: assets,
    sourceUrl: ref ? sourceZipUrl(fullName, 'tags', ref) : '',
  };
}

function findRepo(state, fullName) {
  for (var i = 0; i < state.repos.length; i += 1) {
    if (state.repos[i].fullName === fullName) return state.repos[i];
  }
  return null;
}

async function apiFetchOnce(settings, url, label) {
  // t0 在构造请求参数前；fetch 返回后才记 t1，JSON.parse 完成后记 t2。
  var t0 = Date.now();
  var res;
  try {
    res = await flux.fetch({ url: url, headers: apiHeaders(settings) });
  } catch (err) {
    var failedAt = Date.now();
    logDebug(
      settings,
      '[api] ' + url + ' fetch=' + (failedAt - t0) + 'ms parse=0ms status=0 bytes=0',
    );
    logDebug(settings, '[api] GET ' + url + ' ' + (failedAt - t0) + 'ms HTTP 0');
    return { ok: false, status: 0, message: errorText(err) };
  }
  var t1 = Date.now();
  var body = res && typeof res.body === 'string' ? res.body : '';
  var parsed = parseJson(body);
  var t2 = Date.now();
  var status = res ? res.status : 0;
  logDebug(
    settings,
    '[api] ' +
      url +
      ' fetch=' +
      (t1 - t0) +
      'ms parse=' +
      (t2 - t1) +
      'ms status=' +
      status +
      ' bytes=' +
      body.length,
  );
  logDebug(settings, '[api] GET ' + url + ' ' + (t2 - t0) + 'ms HTTP ' + (res ? res.status : '?'));
  logResponse(settings, label, res);
  if (status === 403 || status === 429) {
    return { ok: false, status: status, message: quotaMessage(res.headers) };
  }
  if (status < 200 || status >= 300) {
    return { ok: false, status: status, message: messageFromBody(status, body) };
  }
  if (parsed.failed) {
    return { ok: false, status: status, message: 'GitHub 返回的数据无法解析，请稍后重试。' };
  }
  return { ok: true, data: parsed.value };
}

async function apiGet(settings, url, label) {
  var first = await apiFetchOnce(settings, url, label);
  if (first.status !== 0) return first;
  logDebug(settings, '[api] retry ' + url);
  return apiFetchOnce(settings, url, label);
}

async function fetchReleaseListPage(settings, base, fullName, page, perPage) {
  var size = perPage || RELEASES_API_PER_PAGE;
  var url = base + '/releases?per_page=' + size + '&page=' + page;
  var listed = await apiGet(settings, url, '读取 ' + fullName + ' Releases 第 ' + page + ' 页');
  if (!listed.ok) {
    return {
      ok: false,
      status: listed.status,
      message: listed.message,
    };
  }
  var data = Array.isArray(listed.data) ? listed.data : [];
  var releases = [];
  for (var i = 0; i < data.length; i += 1) {
    var release = normalizeRelease(data[i], fullName);
    if (release) releases.push(release);
  }
  return { ok: true, perPage: size, count: data.length, releases: releases };
}

async function addDownload(url, label) {
  try {
    // 传原始 GitHub URL；前缀由 resolve.js 统一拼接。
    await flux.tasks.create({ request: { url: url } });
    flux.ui.toast('success', '已加入下载：' + label);
  } catch (err) {
    flux.ui.toast('error', '加入下载失败：' + errorText(err));
  }
}

function searchApiUrl(keyword, sort, page, perPage) {
  var query = ['q=' + encodeURIComponent(keyword)];
  if (sort !== 'best') query.push('sort=' + (sort === 'help-wanted' ? 'help-wanted-issues' : sort));
  query.push('order=desc', 'per_page=' + perPage, 'page=' + page);
  return API_ROOT + '/search/repositories?' + query.join('&');
}

function normalizeSearchPayload(payload) {
  if (!payload || !Array.isArray(payload.items)) return { ok: false };
  var fresh = [];
  var seen = {};
  for (var i = 0; i < payload.items.length; i += 1) {
    var repo = normalizeRepo(payload.items[i]);
    if (repo && !seen[repo.fullName]) {
      seen[repo.fullName] = true;
      fresh.push(repo);
    }
  }
  var total = Number(payload.total_count);
  return { ok: true, repos: fresh, total: Number.isFinite(total) ? total : fresh.length };
}

async function fetchSearchPage(settings, keyword, sort, page, perPage, label) {
  var result = await apiGet(settings, searchApiUrl(keyword, sort, page, perPage), label);
  if (!result.ok) return result;
  var parsed = normalizeSearchPayload(result.data || {});
  if (!parsed.ok) {
    return { ok: false, status: result.status, message: 'GitHub 返回的数据缺少仓库列表，请稍后重试。' };
  }
  return { ok: true, repos: parsed.repos, total: parsed.total };
}

function prefetchSearchPage(settings, keyword, sort, page, perPage, fallbackTotal) {
  var key = searchCacheKey(keyword, sort, page, perPage);
  if (searchCacheGet(key)) return Promise.resolve();
  if (searchPrefetching[key]) return searchPrefetching[key];
  var promise = fetchSearchPage(settings, keyword, sort, page, perPage, '预取搜索第 ' + page + ' 页')
    .then(
      function (result) {
        if (result.ok) {
          var total = Number.isFinite(Number(result.total)) ? Number(result.total) : fallbackTotal;
          searchCacheSet(key, result.repos, total);
          logDebug(settings, '[cache] search prefetch q=' + keyword + ' page=' + page + ' rows=' + result.repos.length);
        } else {
          logDebug(settings, '[cache] search prefetch failed q=' + keyword + ' page=' + page + ' status=' + result.status);
        }
      },
      function (err) {
        logDebug(settings, '[cache] search prefetch failed q=' + keyword + ' page=' + page + ' error=' + errorText(err));
      },
    )
    .then(function () {
      delete searchPrefetching[key];
    });
  searchPrefetching[key] = promise;
  return promise;
}

function prefetchSearchNeighbors(state, settings, keyword, sort, page) {
  var totalPages = searchPageCount(state);
  var jobs = [];
  if (page > 1) jobs.push(prefetchSearchPage(settings, keyword, sort, page - 1, settings.perPage, state.total));
  if (totalPages > page) jobs.push(prefetchSearchPage(settings, keyword, sort, page + 1, settings.perPage, state.total));
  return jobs.length ? Promise.all(jobs) : Promise.resolve();
}

function runSearch(state, reset, targetPage) {
  var startedAt = Date.now();
  var keyword = String(reset ? state.q || '' : state.keyword || state.q || '').trim();
  var jump = !reset && Number.isFinite(Number(targetPage)) && Number(targetPage) > 0;
  var priorPage = state.page;
  if (reset) state.keyword = keyword;
  if (reset) {
    state.page = 1;
    state.repos = [];
    state.total = 0;
    state.hasNext = false;
    state.mode = 'list';
    state.detail = null;
  } else if (jump) {
    state.page = Math.floor(Number(targetPage));
    state.mode = 'list';
    state.detail = null;
  }
  if (!keyword) {
    state.loading = false;
    state.error = null;
    state.status = '先输入关键词或仓库地址，再点「搜索」。';
    refreshSearchViews();
    return;
  }

  var settings = readSettings();
  var sort = normalizeSort(state.sort || settings.sort);
  state.sort = sort;
  var page = state.page;
  var cacheKey = searchCacheKey(keyword, sort, page, settings.perPage);
  var cached = searchCacheGet(cacheKey);
  if (cached) {
    var hitMs = Math.max(0, Date.now() - startedAt);
    state.repos = cached.repos;
    state.total = cached.total;
    state.perPage = settings.perPage;
    state.hasNext = state.page * settings.perPage < state.total;
    state.loading = false;
    state.error = null;
    state.status =
      '共 ' + state.total + ' 个仓库（排序：' + sortLabel(sort) + '），当前第 ' + state.page + ' 页（缓存，耗时 ' + hitMs + ' ms）';
    logDebug(settings, '[cache] search hit q=' + keyword + ' page=' + page + ' sort=' + sort + ' ' + hitMs + 'ms');
    logDebug(
      settings,
      '[search] total ' + (Date.now() - startedAt) + 'ms q=' + keyword + ' page=' + state.page + ' sort=' + sort + ' cache=hit',
    );
    refreshSearchViews();
    return;
  }

  state.loading = true;
  state.error = null;
  state.status = jump ? '正在加载第 ' + page + ' 页…' : '正在搜索「' + keyword + '」…';
  refreshSearchViews();
  logDebug(settings, '[search] 触发 q=' + keyword + ' page=' + page + ' perPage=' + settings.perPage + ' sort=' + sort);

  var url = searchApiUrl(keyword, sort, page, settings.perPage);
  var request = {
    url: url,
    keyword: keyword,
    sort: sort,
    page: page,
    perPage: settings.perPage,
    reset: reset,
    jump: jump,
    priorPage: priorPage,
    cacheKey: cacheKey,
    startedAt: startedAt,
    settings: settings,
  };
  deferWork(function () {
    return performSearch(state, request);
  }, refreshSearchViews);
}

async function performSearch(state, request) {
  var keyword = request.keyword;
  var page = request.page;
  var sort = request.sort;
  var settings = request.settings;
  var ok = false;
  var prefetch = null;
  try {
    var result = await fetchSearchPage(
      settings,
      keyword,
      sort,
      page,
      request.perPage,
      '搜索第 ' + page + ' 页',
    );
    if (!result.ok) {
      var failedText = result.message + elapsedSuffix(Date.now() - request.startedAt, result.status === 0 ? 'timeout' : 'error');
      state.error = failedText;
      state.status = failedText;
      return;
    }
    var fresh = result.repos;
    state.repos = request.reset || request.jump ? fresh : state.repos.concat(fresh);

    state.total = result.total;
    state.perPage = request.perPage;
    state.hasNext = state.page * request.perPage < state.total;
    searchCacheSet(request.cacheKey, fresh, state.total);
    logDebug(settings, '[cache] search store q=' + keyword + ' page=' + page + ' sort=' + sort);
    var elapsed = elapsedSuffix(Date.now() - request.startedAt, 'ok');
    if (!state.repos.length) {
      state.status = '没有找到匹配的仓库，换个关键词试试。' + elapsed;
    } else {
      state.status =
        '共 ' + state.total + ' 个仓库（排序：' + sortLabel(sort) + '），当前第 ' + state.page + ' 页' + (state.hasNext ? '' : '（已到末页）') + elapsed;
    }
    logDebug(settings, '[search] 返回新增 ' + fresh.length + ' 行，state.repos=' + state.repos.length + '，total=' + state.total);
    prefetch = prefetchSearchNeighbors(state, settings, keyword, sort, page);
    ok = true;
  } catch (err) {
    var catchText = '请求 GitHub 失败：' + errorText(err) + elapsedSuffix(Date.now() - request.startedAt, 'error');
    state.error = catchText;
    state.status = catchText;
  } finally {
    state.loading = false;
    // 页码跳转失败时退回原页，避免视图停在不存在的页。
    if (!ok && request.jump) state.page = request.priorPage;
    else if (!ok && !request.reset && state.page > 1) state.page -= 1;
    logDebug(
      settings,
      '[search] total ' + (Date.now() - request.startedAt) + 'ms q=' + keyword + ' page=' + state.page + ' sort=' + sort + ' cache=miss',
    );
    refreshSearchViews();
  }
  return prefetch;
}

async function fetchRepoRefs(settings, base, fullName) {
  var results = await Promise.all([
    apiGet(settings, base + '/branches?per_page=100', '读取 ' + fullName + ' 分支'),
    apiGet(settings, base + '/tags?per_page=100', '读取 ' + fullName + ' 标签'),
  ]);
  var branchResult = results[0];
  var tagResult = results[1];
  var branches = [];
  var tags = [];
  if (branchResult.ok && Array.isArray(branchResult.data)) {
    for (var i = 0; i < branchResult.data.length; i += 1) {
      var branchName = branchResult.data[i] && branchResult.data[i].name;
      if (typeof branchName === 'string' && branchName && branches.indexOf(branchName) === -1) branches.push(branchName);
    }
  } else if (!branchResult.ok) {
    logDebug(settings, '[cache] refs branches failed ' + fullName + ' status=' + branchResult.status);
  }
  if (tagResult.ok && Array.isArray(tagResult.data)) {
    for (var j = 0; j < tagResult.data.length; j += 1) {
      var tagName = tagResult.data[j] && tagResult.data[j].name;
      if (typeof tagName === 'string' && tagName && tags.indexOf(tagName) === -1) tags.push(tagName);
    }
  } else if (!tagResult.ok) {
    logDebug(settings, '[cache] refs tags failed ' + fullName + ' status=' + tagResult.status);
  }
  return { branches: branches, tags: tags };
}

function prefetchReleasePage(settings, base, fullName, page, perPage) {
  var key = releasePageCacheKey(fullName, page, perPage);
  if (releasePageCacheGet(fullName, page, perPage)) return Promise.resolve();
  if (releasePrefetching[key]) return releasePrefetching[key];
  var promise = fetchReleaseListPage(settings, base, fullName, page, perPage)
    .then(
      function (listed) {
        if (listed.ok) {
          releasePageCacheSet(fullName, page, perPage, listed.releases, listed.count);
          logDebug(settings, '[cache] release prefetch ' + fullName + ' page=' + page + ' rows=' + listed.releases.length);
        } else {
          logDebug(settings, '[cache] release prefetch failed ' + fullName + ' page=' + page + ' status=' + listed.status);
        }
      },
      function (err) {
        logDebug(settings, '[cache] release prefetch failed ' + fullName + ' page=' + page + ' error=' + errorText(err));
      },
    )
    .then(function () {
      delete releasePrefetching[key];
    });
  releasePrefetching[key] = promise;
  return promise;
}

function mergeReleasePage(detail, page, releases, count, perPage) {
  var known = {};
  for (var i = 0; i < detail.releases.length; i += 1) known[detail.releases[i].key] = true;
  for (var j = 0; j < releases.length; j += 1) {
    if (!known[releases[j].key]) {
      known[releases[j].key] = true;
      detail.releases.push(releases[j]);
    }
  }
  detail.apiPage = page;
  detail.hasMore = count >= perPage;
}

function openRepo(state, fullName, branchHint, repoInfo) {
  var startedAt = Date.now();
  var settings = readSettings();
  var base = API_ROOT + '/repos/' + encodeRepoSegments(fullName);
  var supplied = repoInfo && repoInfo.fullName === fullName ? repoInfo : null;
  var defaultBranch = supplied && supplied.branch ? supplied.branch : branchHint || '';
  var cached = releaseCacheGet(fullName);
  if (cached && !defaultBranch && cached.defaultBranch) defaultBranch = cached.defaultBranch;

  state.loading = false;
  state.error = null;
  state.tab = 'repo';
  state.repoError = null;
  state.mode = 'detail';
  var detail = {
    repo: {
      fullName: fullName,
      defaultBranch: defaultBranch || 'main',
      branchHint: branchHint || '',
      stars: supplied ? supplied.stars : 0,
      language: supplied ? supplied.language : '',
      description: supplied ? supplied.description : '',
    },
    loading: true,
    error: null,
    note: '',
    releases: [],
    releasePage: 0,
    apiPage: 0,
    perPage: RELEASES_API_PER_PAGE,
    hasMore: false,
    loadingMore: false,
    branches: [],
    tags: [],
    refKind: 'heads',
    refVersion: branchHint || defaultBranch || 'main',
  };
  state.detail = detail;

  if (cached && (supplied || cached.defaultBranch)) {
    detail.releases = cached.releases.slice();
    detail.apiPage = cached.apiPage;
    detail.perPage = cached.perPage;
    detail.hasMore = cached.hasMore;
    detail.branches = Array.isArray(cached.branches) ? cached.branches.slice() : [];
    detail.tags = Array.isArray(cached.tags) ? cached.tags.slice() : [];
    detail.refKind = 'heads';
    detail.refVersion = detail.repo.defaultBranch;
    detail.loading = false;
    detail.releasePage = 0;
    if (detail.releases.length) {
      state.status = '仓库 ' + fullName + '：' + detail.releases.length + ' 个 Release';
    } else {
      detail.note = '该仓库没有发布 Release。可用下方默认分支 ' + detail.repo.defaultBranch + ' 下载源码 zip。';
      state.status = '仓库 ' + fullName + '：没有 Release';
    }
    refreshViewContext(state.ctx);
    logDebug(settings, '[cache] releases hit ' + fullName + ' count=' + detail.releases.length);
    logDebug(settings, '[repo] total ' + (Date.now() - startedAt) + 'ms ' + fullName + ' cache=hit');
    return;
  }

  state.status = '正在读取仓库 ' + fullName + ' 的 Releases…';
  logDebug(settings, '[repo] 打开仓库 ' + fullName + ' cache=miss info=' + (supplied ? 'search' : 'fetch'));
  refreshSearchViews();

  deferWork(function () {
    return performOpenRepo(state, detail, {
      fullName: fullName,
      base: base,
      supplied: supplied,
      branchHint: branchHint,
      startedAt: startedAt,
      settings: settings,
    });
  }, refreshSearchViews);
}

async function performOpenRepo(state, detail, request) {
  var fullName = request.fullName;
  var settings = request.settings;
  var branchHint = request.branchHint;
  var defaultBranch = detail.repo.defaultBranch;
  var failureStatus = '';
  var refsPromise = null;
  var prefetch = null;
  try {
    // 搜索结果已经带仓库元数据时只请求 Releases；手输地址才补一次仓库信息。
    var infoRequest = request.supplied ? null : apiGet(settings, request.base, '读取仓库 ' + fullName);
    var releaseRequest = fetchReleaseListPage(settings, request.base, fullName, 1, RELEASES_API_PER_PAGE);
    if (infoRequest) {
      var info = await infoRequest;
      if (!info.ok) {
        detail.error =
          (info.status === 404
            ? '仓库不存在或无法访问（GitHub 返回 404）。'
            : info.status === 403 || info.status === 429
              ? info.message
              : '读取仓库失败：' + info.message) + elapsedSuffix(Date.now() - request.startedAt, info.status === 0 ? 'timeout' : 'error');
        state.status = detail.error;
        return;
      }
      var repoData = info.data || {};
      defaultBranch =
        typeof repoData.default_branch === 'string' && repoData.default_branch ? repoData.default_branch : 'main';
      detail.repo.defaultBranch = defaultBranch;
      detail.repo.stars = Number(repoData.stargazers_count) || 0;
      detail.repo.language = typeof repoData.language === 'string' ? repoData.language : '';
      detail.repo.description = typeof repoData.description === 'string' ? repoData.description : '';
      detail.refKind = 'heads';
      detail.refVersion = defaultBranch;
    }

    refsPromise = fetchRepoRefs(settings, request.base, fullName);
    var listed = await releaseRequest;
    if (!listed.ok) {
      if (listed.status === 404) {
        detail.releases = [];
        detail.hasMore = false;
        releaseCacheSet(fullName, [], RELEASES_API_PER_PAGE, 1, false, detail.repo.defaultBranch);
      } else {
        // Releases 失败不遮住仓库详情：保留重试入口。
        var failedText =
          '读取 Releases 失败：' + listed.message + elapsedSuffix(
            Date.now() - request.startedAt,
            listed.status === 0 ? 'timeout' : 'error',
          );
        detail.note = failedText + '，可点下方按钮重试。';
        detail.apiPage = 0;
        detail.hasMore = true;
        failureStatus = '仓库 ' + fullName + '：' + failedText;
        state.status = failureStatus;
      }
    } else {
      detail.releases = listed.releases;
      detail.apiPage = 1;
      detail.perPage = listed.perPage;
      detail.hasMore = listed.count >= listed.perPage;
      releaseCacheSet(fullName, listed.releases, listed.perPage, 1, detail.hasMore, detail.repo.defaultBranch);
      releasePageCacheSet(fullName, 1, listed.perPage, listed.releases, listed.count);
      logDebug(settings, '[cache] releases store ' + fullName + ' count=' + listed.releases.length);
    }
    detail.releasePage = 0;
    detail.loading = false;
    var releases = detail.releases;
    var elapsed = elapsedSuffix(Date.now() - request.startedAt, 'ok');
    if (releases.length) {
      state.status = '仓库 ' + fullName + '：' + releases.length + ' 个 Release' + elapsed;
    } else if (!detail.note) {
      detail.note = '该仓库没有发布 Release，可用上方源码 zip 下载默认分支。';
      state.status = '仓库 ' + fullName + '：没有 Release' + elapsed;
    } else {
      state.status = failureStatus || '仓库 ' + fullName + '：Releases 读取失败';
    }
    logDebug(settings, '[repo] ' + fullName + ' 读取 ' + releases.length + ' 个 Release，默认分支 ' + detail.repo.defaultBranch);
    // 先显示 Releases；分支/标签失败只保留默认分支，不阻塞主内容。
    refreshSearchViews();
    if (detail.hasMore && detail.apiPage === 1) {
      prefetch = prefetchReleasePage(settings, request.base, fullName, 2, detail.perPage);
    }

    var refs = await refsPromise;
    if (state.detail === detail) {
      detail.branches = refs.branches;
      detail.tags = refs.tags;
      var refVersions = detail.refKind === 'tags' ? detail.tags : detail.branches;
      if (!detail.refVersion || refVersions.indexOf(detail.refVersion) === -1) {
        detail.refVersion = refVersions.length ? refVersions[0] : '';
      }
      if (!failureStatus) {
        releaseCacheSet(
          fullName,
          detail.releases,
          detail.perPage,
          detail.apiPage,
          detail.hasMore,
          detail.repo.defaultBranch,
          refs,
        );
      }
      logDebug(
        settings,
        '[cache] refs store ' + fullName + ' branches=' + refs.branches.length + ' tags=' + refs.tags.length,
      );
      refreshSearchViews();
    }
  } catch (err) {
    detail.error = '读取仓库失败：' + errorText(err) + elapsedSuffix(Date.now() - request.startedAt, 'error');
    state.status = detail.error;
  } finally {
    detail.loading = false;
    logDebug(settings, '[repo] total ' + (Date.now() - request.startedAt) + 'ms ' + fullName + ' cache=miss');
    refreshSearchViews();
  }
  return prefetch;
}

function loadMoreReleases(state) {
  var detail = state.detail;
  if (!detail || detail.loadingMore || !detail.hasMore) return;
  var startedAt = Date.now();
  var settings = readSettings();
  var fullName = detail.repo.fullName;
  var base = API_ROOT + '/repos/' + encodeRepoSegments(fullName);
  var nextPage = (Number(detail.apiPage) || 1) + 1;
  if (nextPage > RELEASES_API_MAX_PAGES) {
    detail.hasMore = false;
    return;
  }
  var perPage = Number(detail.perPage) || RELEASES_API_PER_PAGE;
  var cached = releasePageCacheGet(fullName, nextPage, perPage);
  if (cached) {
    mergeReleasePage(detail, nextPage, cached.releases, cached.count, perPage);
    state.status =
      '仓库 ' + fullName + '：' + detail.releases.length + ' 个 Release（缓存，耗时 ' + (Date.now() - startedAt) + ' ms）';
    releaseCacheSet(fullName, detail.releases, detail.perPage, detail.apiPage, detail.hasMore, detail.repo.defaultBranch);
    logDebug(settings, '[cache] release page hit ' + fullName + ' page=' + nextPage);
    refreshSearchViews();
    return;
  }
  detail.loadingMore = true;
  state.status = '正在加载更多 Releases…';
  refreshSearchViews();
  deferWork(function () {
    return performLoadMoreReleases(state, detail, {
      settings: settings,
      fullName: fullName,
      base: base,
      nextPage: nextPage,
      startedAt: startedAt,
    });
  }, refreshSearchViews);
}

async function performLoadMoreReleases(state, detail, request) {
  var fullName = request.fullName;
  var settings = request.settings;
  try {
    var listed = await fetchReleaseListPage(
      settings,
      request.base,
      fullName,
      request.nextPage,
      Number(detail.perPage) || RELEASES_API_PER_PAGE,
    );
    if (!listed.ok) {
      var failedText =
        '加载更多 Release 失败：' + listed.message + elapsedSuffix(
          Date.now() - request.startedAt,
          listed.status === 0 ? 'timeout' : 'error',
        );
      detail.note = failedText;
      state.status = failedText;
      return;
    }
    mergeReleasePage(detail, request.nextPage, listed.releases, listed.count, listed.perPage);
    releasePageCacheSet(fullName, request.nextPage, listed.perPage, listed.releases, listed.count);
    state.status =
      '仓库 ' + fullName + '：' + detail.releases.length + ' 个 Release' + elapsedSuffix(
        Date.now() - request.startedAt,
        'ok',
      );
    releaseCacheSet(fullName, detail.releases, detail.perPage, detail.apiPage, detail.hasMore, detail.repo.defaultBranch);
  } catch (err) {
    var catchText = '加载更多 Release 失败：' + errorText(err) + elapsedSuffix(Date.now() - request.startedAt, 'error');
    detail.note = catchText;
    state.status = catchText;
  } finally {
    detail.loadingMore = false;
    refreshSearchViews();
  }
}

function sortLabel(value) {
  if (value === 'stars') return '星数';
  if (value === 'updated') return '最近更新';
  if (value === 'forks') return 'Fork 数';
  if (value === 'help-wanted') return '待帮助 issue 数';
  return '最佳匹配';
}

function resultsTable(state) {
  var loading = !!state.loading;
  var page = Math.max(1, Number(state.page) || 1);
  var rows = loading
    ? [
        {
          key: 'loading',
          repo: '正在加载第 ' + page + ' 页…',
          stars: '—',
          watching: '—',
          forks: '—',
          language: '—',
          updated: '—',
        },
      ]
    : state.repos.map(function (repo) {
        return {
          key: repo.fullName,
          repo: repo.fullName,
          stars: formatCount(repo.stars),
          watching: formatCount(repo.watchers),
          forks: formatCount(repo.forks),
          language: repo.language,
          updated: repo.updated,
        };
      });
  return h('table', {
    key: 'results',
    columns: [
      { key: 'repo', title: '仓库' },
      { key: 'stars', title: 'Stars' },
      { key: 'watching', title: 'Watching' },
      { key: 'forks', title: 'Forks' },
      { key: 'language', title: '语言' },
      { key: 'updated', title: '更新' },
    ],
    rows: rows,
    rowActions: loading ? [] : [{ id: 'view', label: '查看仓库' }],
    emptyText: '先输入关键词或仓库地址，结果会显示在这里。',
  });
}

function searchPageCount(state) {
  var perPage = Number(state.perPage);
  if (!Number.isFinite(perPage) || perPage < 1) perPage = DEFAULT_PER_PAGE;
  var total = Number(state.total);
  if (!Number.isFinite(total) || total < 1) return 0;
  return Math.max(1, Math.min(Math.ceil(total / perPage), Math.ceil(1000 / perPage)));
}

function searchPageSequence(current, totalPages) {
  if (totalPages < 1) return [];
  if (totalPages <= 7) {
    var all = [];
    for (var i = 1; i <= totalPages; i += 1) all.push(i);
    return all;
  }
  var picked = {};
  picked[1] = true;
  picked[2] = true;
  picked[3] = true;
  picked[totalPages] = true;
  picked[totalPages - 1] = true;
  picked[totalPages - 2] = true;
  picked[Math.min(Math.max(Number(current) || 1, 1), totalPages)] = true;
  var pages = Object.keys(picked)
    .map(Number)
    .sort(function (a, b) {
      return a - b;
    });
  var out = [];
  for (var p = 0; p < pages.length; p += 1) {
    if (p > 0 && pages[p] - pages[p - 1] > 1) out.push('…');
    out.push(pages[p]);
  }
  return out;
}

function searchPager(state) {
  var totalPages = searchPageCount(state);
  if (totalPages < 2) return null;
  var current = Math.min(Math.max(Number(state.page) || 1, 1), totalPages);
  var sequence = searchPageSequence(current, totalPages);
  var nodes = [
    h('button', {
      key: 'pagePrev',
      text: '‹',
      variant: 'ghost',
      disabled: state.loading || current <= 1,
    }),
  ];
  for (var i = 0; i < sequence.length; i += 1) {
    var item = sequence[i];
    if (item === '…') {
      nodes.push(h('text', { key: 'pageGap-' + i, text: '…', tone: 'muted' }));
      continue;
    }
    nodes.push(
      h('button', {
        key: 'page-' + item,
        text: String(item),
        variant: item === current ? 'primary' : 'ghost',
        disabled: state.loading,
      }),
    );
  }
  nodes.push(
    h('button', {
      key: 'pageNext',
      text: '›',
      variant: 'ghost',
      disabled: state.loading || current >= totalPages,
    }),
    h('text', { key: 'pageLabel', text: '第 ' + current + ' / ' + totalPages + ' 页', tone: 'muted' }),
  );
  return h('stack', { key: 'searchPager', direction: 'row', gap: 'sm', align: 'center' }, nodes);
}

function goToSearchPage(state, page) {
  var totalPages = searchPageCount(state);
  if (!totalPages || state.loading) return;
  var target = Math.min(Math.max(Number(page) || 1, 1), totalPages);
  if (target === state.page) return;
  if (prefixState.probing) logDebug(readSettings(), '[probe] in-flight, user request queued');
  return runSearch(state, false, target);
}

function assetsTable(assets, sourceUrl) {
  var rows = assets.map(function (asset) {
    return {
      key: asset.key,
      name: asset.name,
      size: asset.size,
      downloads: String(asset.downloads),
    };
  });
  if (sourceUrl) {
    rows.push({
      key: 'source-zip',
      name: '源码 (zip)',
      size: '—',
      downloads: '—',
    });
  }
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

function prefixSummaryText() {
  var settings = readSettings();
  var parsed = parsePrefixes(settings.prefixesRaw);
  if (!parsed.prefixes.length) return '';
  if (!settings.probeEnabled) {
    return '下载前缀：未探测，按顺序使用 ' + parsed.prefixes[0] + '（共 ' + parsed.prefixes.length + ' 个）';
  }
  if (prefixState.probing) return '下载前缀：正在探测 ' + parsed.prefixes.length + ' 个前缀…';
  if (prefixState.best) {
    return '下载前缀：' + prefixState.best + '（可用 ' + prefixState.order.length + '/' + parsed.prefixes.length + '）';
  }
  if (prefixState.checkedAt) return '全部前缀不可用，已直连。';
  return '下载前缀：尚未探测';
}

function prefixStatusNodes() {
  var settings = readSettings();
  var parsed = parsePrefixes(settings.prefixesRaw);
  var nodes = [];
  if (!parsed.prefixes.length) return nodes;

  var summary = prefixSummaryText();
  if (summary) {
    nodes.push(
      h('text', {
        key: 'prefix',
        text: summary,
        tone: !settings.probeEnabled || prefixState.best || prefixState.probing ? 'muted' : 'warning',
      }),
    );
  }
  if (settings.probeEnabled && !prefixState.probing && prefixState.checkedAt && !prefixState.best) {
    nodes.push(
      h('callout', { key: 'prefixWarning', text: '全部前缀不可用，已直连 GitHub。', tone: 'warning', title: '下载前缀' }),
    );
  }
  if (parsed.invalid.length) {
    nodes.push(
      h('callout', {
        key: 'prefixInvalid',
        text: '设置里有 ' + parsed.invalid.length + ' 行无效前缀已被忽略（非 http(s) 或超过 512 字符），详情见「下载前缀状态」。',
        tone: 'warning',
        title: '下载前缀',
      }),
    );
  }
  return nodes;
}

function releaseCard(release) {
  var children = [
    h('text', {
      key: 'meta',
      text: 'tag：' + release.tag + (release.title && release.title !== release.tag ? ' · ' + release.title : '') + (release.prerelease ? ' · 预发布' : ''),
    }),
    h('text', { key: 'time', text: release.publishedAt ? '发布时间：' + release.publishedAt : '发布时间：—', tone: 'muted' }),
    assetsTable(release.assets, release.sourceUrl),
  ];
  return h('card', { key: 'rel-' + release.key, title: release.title || release.tag }, children);
}

function detailRefFields(detail) {
  var defaultBranch = detail.repo.defaultBranch || 'main';
  var branches = Array.isArray(detail.branches) ? detail.branches.slice() : [];
  var tags = Array.isArray(detail.tags) ? detail.tags.slice() : [];
  if (branches.indexOf(defaultBranch) === -1) branches.unshift(defaultBranch);
  var kind = detail.refKind === 'tags' ? 'tags' : 'heads';
  var versions = kind === 'tags' ? tags : branches;
  var value = String(detail.refVersion || '');
  if (versions.indexOf(value) === -1) value = versions.length ? versions[0] : '';
  var options = [];
  for (var i = 0; i < versions.length; i += 1) {
    options.push({ value: versions[i], label: versions[i] });
  }
  if (!options.length) options.push({ value: '', label: kind === 'tags' ? '没有标签' : defaultBranch });
  return { kind: kind, value: value, options: options, empty: !versions.length };
}

function detailShell(children) {
  return h('stack', { key: 'detail', gap: 'md' }, [h('card', { key: 'detailCard' }, children)]);
}

function detailNodes(state) {
  var detail = state.detail || {};
  var children = [];
  var refFields = detailRefFields(detail);
  children.push(
    h(
      'stack',
      { key: 'sourceRow', direction: 'row', gap: 'sm', align: 'center' },
      h('text', { key: 'sourceLabel', text: '源码', tone: 'muted' }),
      h('select', {
        key: 'refKind',
        value: refFields.kind,
        options: [
          { value: 'heads', label: '分支' },
          { value: 'tags', label: '标签' },
        ],
      }),
      h('select', {
        key: 'refVersion',
        value: refFields.value,
        options: refFields.options,
        disabled: !!refFields.empty,
      }),
      h('button', {
        key: 'sourceZip',
        text: '下载源码 zip',
        variant: 'primary',
        disabled: !refFields.value,
      }),
    ),
  );

  if (detail.loading) {
    children.push(
      h('text', { key: 'detailLoading', text: '正在读取仓库 Releases…', tone: 'muted' }),
      h('table', {
        key: 'assetsLoading',
        columns: [
          { key: 'name', title: '文件名' },
          { key: 'size', title: '大小' },
          { key: 'downloads', title: '下载数' },
        ],
        rows: [{ key: 'loading', name: '加载中…', size: '—', downloads: '—' }],
        emptyText: '',
      }),
    );
    return detailShell(children);
  }
  if (detail.error) {
    children.push(h('callout', { key: 'detailError', text: detail.error, tone: 'danger', title: '读取失败' }));
    return detailShell(children);
  }

  if (detail.note) children.push(h('text', { key: 'detailNote', text: detail.note, tone: 'warning' }));

  var releases = detail.releases || [];
  if (releases.length) {
    var pages = Math.max(1, Math.ceil(releases.length / RELEASE_PAGE_SIZE));
    var page = Math.min(Math.max(Number(detail.releasePage) || 0, 0), pages - 1);
    var start = page * RELEASE_PAGE_SIZE;
    var slice = releases.slice(start, start + RELEASE_PAGE_SIZE);
    children.push(
      h('text', { key: 'releaseSummary', text: '共 ' + releases.length + ' 个 Release，第 ' + (page + 1) + '/' + pages + ' 页' }),
    );
    var cards = [];
    for (var i = 0; i < slice.length; i += 1) cards.push(releaseCard(slice[i]));
    children.push(h('stack', { key: 'releases', gap: 'md' }, cards));
    if (pages > 1) {
      children.push(
        h(
          'stack',
          { key: 'pager', direction: 'row', gap: 'sm', align: 'center' },
          page > 0 ? h('button', { key: 'prev', text: '上一页' }) : null,
          page + 1 < pages ? h('button', { key: 'next', text: '下一页' }) : null,
        ),
      );
    }
  }
  if (detail.hasMore || detail.loadingMore) {
    children.push(
      h('button', {
        key: 'more',
        text: detail.loadingMore ? '正在加载更多…' : '加载更多 Releases',
        variant: 'ghost',
        disabled: !!detail.loadingMore,
      }),
    );
  }
  return detailShell(children);
}

function buildTree(state) {
  var tab = state.tab === 'repo' ? 'repo' : 'search';
  var children = [
    h('heading', { text: 'GitHub 仓库检索', level: 1 }),
    h('tabs', {
      key: 'tabs',
      value: tab,
      items: [
        { value: 'search', label: '搜索' },
        { value: 'repo', label: '仓库地址' },
      ],
    }),
  ];

  if (tab === 'search') {
    children.push(
      h(
        'stack',
        { key: 'toolbar', direction: 'row', gap: 'sm', align: 'center' },
        h('input', {
          key: 'q',
          value: state.q,
          placeholder: '输入关键词，例如 fluxdown',
        }),
        h('select', {
          key: 'sort',
          value: normalizeSort(state.sort),
          options: [
            { value: 'best', label: '最佳匹配' },
            { value: 'stars', label: '星数' },
            { value: 'updated', label: '最近更新' },
            { value: 'forks', label: 'Fork 数' },
            { value: 'help-wanted', label: '待帮助 issue 数' },
          ],
        }),
        h('button', {
          key: 'go',
          text: state.loading ? '搜索中…' : '搜索',
          variant: 'primary',
          disabled: state.loading,
        }),
      ),
    );
  } else {
    children.push(
      h(
        'stack',
        { key: 'repoBar', direction: 'row', gap: 'sm', align: 'center' },
        h('input', {
          key: 'repoInput',
          value: state.repoInput || '',
          placeholder: 'https://github.com/owner/repo 或 owner/repo',
        }),
        h('button', { key: 'openRepo', text: '读取仓库', variant: 'primary' }),
      ),
    );
  }

  var prefixNodes = prefixStatusNodes();
  for (var p = 0; p < prefixNodes.length; p += 1) children.push(prefixNodes[p]);

  if (state.error) {
    children.push(h('callout', { key: 'error', text: state.error, tone: 'danger', title: '请求失败' }));
  }
  if (tab === 'repo' && state.repoError) {
    children.push(
      h('callout', { key: 'repoError', text: state.repoError, tone: 'danger', title: '无法识别仓库地址' }),
    );
  }

  if (tab === 'repo') {
    if (state.mode === 'detail') {
      children.push(detailNodes(state));
    } else {
      children.push(
        h('empty', {
          key: 'repoEmpty',
          title: '输入仓库地址',
          description: '读取后会列出全部 Releases、资产和源码 zip。',
        }),
      );
    }
  } else {
    children.push(resultsTable(state));
    var pager = searchPager(state);
    if (pager) children.push(pager);
  }
  return h('stack', { gap: 'md', padding: 'md', grow: true }, children);
}

function buildPrefixStatusTree() {
  var settings = readSettings();
  var parsed = parsePrefixes(settings.prefixesRaw);
  var children = [
    h('heading', { text: '下载前缀状态', level: 1 }),
    h('text', {
      key: 'config',
      text:
        (settings.probeEnabled ? '探测：打开本页或点「立即探测」时执行' : '探测：关闭') +
        '；探测地址：' +
        settings.probeUrl +
        '；前缀列表：' +
        parsed.prefixes.length +
        ' 个',
      tone: 'muted',
    }),
    h('button', {
      key: 'probeNow',
      text: '立即探测',
      variant: 'ghost',
      disabled: prefixState.probing,
    }),
  ];

  if (!parsed.prefixes.length) {
    children.push(
      h('text', { key: 'empty', text: '未配置前缀，当前直连。留空 = 直连，不内置任何镜像。', tone: 'muted' }),
    );
  } else if (!settings.probeEnabled) {
    children.push(
      h('text', { key: 'disabled', text: '前缀探测已关闭，按列表顺序直接使用。', tone: 'muted' }),
    );
  } else if (prefixState.probing) {
    children.push(h('text', { key: 'probing', text: '正在探测 ' + parsed.prefixes.length + ' 个前缀…', tone: 'muted' }));
  } else if (!prefixState.checkedAt) {
    children.push(h('text', { key: 'pending', text: '尚未探测，正在准备…', tone: 'muted' }));
  }

  if (prefixState.best) {
    children.push(h('text', { key: 'best', text: '当前最佳：' + prefixState.best }));
    children.push(h('text', { key: 'order', text: '可用顺序：' + prefixState.order.join('  →  ') }));
  } else if (prefixState.checkedAt && parsed.prefixes.length && settings.probeEnabled) {
    children.push(
      h('callout', { key: 'allFailed', text: '全部前缀不可用，已直连 GitHub。', tone: 'warning', title: '探测结果' }),
    );
  }
  if (prefixState.failed.length) {
    var failed = [];
    for (var i = 0; i < prefixState.failed.length; i += 1) {
      var prefix = prefixState.failed[i];
      failed.push(prefix + '（' + (prefixState.reasons[prefix] || '不可用') + '）');
    }
    children.push(h('text', { key: 'failed', text: '不可用：' + failed.join('；'), tone: 'warning' }));
  }
  if (prefixState.checkedAt && parsed.prefixes.length && prefixState.details) {
    var detailLines = [];
    for (var d = 0; d < parsed.prefixes.length; d += 1) {
      var item = prefixState.details[parsed.prefixes[d]];
      if (!item) continue;
      detailLines.push(
        parsed.prefixes[d] +
          ' — ' +
          (item.ok ? 'ok' : '失败：' + (item.reason || '不可用')) +
          '（' +
          (Number(item.ms) || 0) +
          ' ms）',
      );
    }
    if (detailLines.length) {
      children.push(h('text', { key: 'probeDetails', text: '探测明细：' + detailLines.join('；'), tone: 'muted' }));
    }
  }
  if (prefixState.checkedAt) {
    children.push(
      h('text', { key: 'checkedAt', text: '最近探测：' + formatLocalTime(prefixState.checkedAt / 1000), tone: 'muted' }),
    );
  }
  if (prefixState.error) {
    children.push(h('callout', { key: 'probeError', text: prefixState.error, tone: 'danger', title: '探测失败' }));
  }
  if (parsed.invalid.length) {
    var lines = [];
    for (var j = 0; j < parsed.invalid.length; j += 1) {
      lines.push(parsed.invalid[j].line + ' — ' + parsed.invalid[j].reason);
    }
    children.push(
      h('callout', {
        key: 'invalid',
        text: '下列行已被忽略：' + lines.join('；'),
        tone: 'warning',
        title: '无效前缀',
      }),
    );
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

function detailFindRelease(detail, key) {
  if (!detail) return null;
  for (var i = 0; i < detail.releases.length; i += 1) {
    if (detail.releases[i].key === key) return detail.releases[i];
  }
  return null;
}

function detailFindAsset(detail, assetKey) {
  if (!detail) return null;
  for (var i = 0; i < detail.releases.length; i += 1) {
    var release = detail.releases[i];
    for (var j = 0; j < release.assets.length; j += 1) {
      if (release.assets[j].key === assetKey) return { release: release, asset: release.assets[j] };
    }
  }
  return null;
}

function applyInputChange(state, text) {
  var parsed = classifyInput(text);
  if (parsed.kind === 'repo') {
    state.tab = 'repo';
    state.repoInput = text;
    state.repoError = parsed.error || null;
    if (!parsed.fullName) {
      state.mode = 'list';
      state.detail = null;
      return;
    }
    if (parsed.autoOpen && state.autoOpened !== text) {
      state.autoOpened = text;
      openRepo(state, parsed.fullName, parsed.branch);
    }
    return;
  }
  state.tab = 'search';
  state.q = text;
  state.repoError = null;
  state.autoOpened = '';
}

function submitQuery(state, text) {
  var raw = String(text === undefined ? (state.tab === 'repo' ? state.repoInput : state.q) : text || '').trim();
  var parsed = classifyInput(raw);
  if (parsed.kind === 'repo') {
    state.tab = 'repo';
    state.repoInput = raw;
    state.repoError = parsed.error || null;
    state.autoOpened = raw;
    if (!parsed.fullName) {
      state.loading = false;
      state.mode = 'list';
      state.detail = null;
      return;
    }
    openRepo(state, parsed.fullName, parsed.branch);
    return;
  }
  state.tab = 'search';
  state.q = raw;
  state.repoError = null;
  state.autoOpened = '';
  return runSearch(state, true);
}

function handleEvent(state, ev) {
  try {
    if (!ev || typeof ev.node !== 'string') return;

    if (ev.node === 'root/tabs' && ev.type === 'change') {
      state.tab = ev.value === 'repo' ? 'repo' : 'search';
      state.error = null;
      return;
    }
    if (ev.node === 'root/toolbar/sort' && ev.type === 'change') {
      state.sort = normalizeSort(ev.value);
      if (state.keyword) runSearch(state, true);
      return;
    }
    if (ev.node === 'root/toolbar/q' && ev.type === 'change') {
      state.q =
        typeof ev.value === 'string' ? ev.value : String(ev.value === null || ev.value === undefined ? '' : ev.value);
      applyInputChange(state, state.q);
      return;
    }
    if (ev.node === 'root/toolbar/q' && ev.type === 'submit') {
      state.q = typeof ev.value === 'string' ? ev.value : state.q;
      return submitQuery(state, state.q);
    }
    if (ev.node === 'root/toolbar/go' && ev.type === 'press') {
      return submitQuery(state, state.q);
    }
    if (ev.node === 'root/searchPager/pagePrev' && ev.type === 'press') {
      goToSearchPage(state, state.page - 1);
      return;
    }
    if (ev.node === 'root/searchPager/pageNext' && ev.type === 'press') {
      return goToSearchPage(state, state.page + 1);
    }
    if (ev.node.indexOf('root/searchPager/page-') === 0 && ev.type === 'press') {
      goToSearchPage(state, Number(ev.node.slice('root/searchPager/page-'.length)));
      return;
    }
    if (ev.node === 'root/repoBar/repoInput' && ev.type === 'change') {
      state.repoInput =
        typeof ev.value === 'string' ? ev.value : String(ev.value === null || ev.value === undefined ? '' : ev.value);
      applyInputChange(state, state.repoInput);
      return;
    }
    if (ev.node === 'root/repoBar/repoInput' && ev.type === 'submit') {
      state.repoInput = typeof ev.value === 'string' ? ev.value : state.repoInput;
      submitQuery(state, state.repoInput);
      return;
    }
    if (ev.node === 'root/repoBar/openRepo' && ev.type === 'press') {
      submitQuery(state, state.repoInput);
      return;
    }

    if (ev.node === 'root/results' && ev.type === 'rowAction') {
      var repo = findRepo(state, ev.key);
      if (!repo || ev.action !== 'view') return;
      state.repoInput = 'https://github.com/' + repo.fullName;
      if (prefixState.probing) logDebug(readSettings(), '[probe] in-flight, user request queued');
      openRepo(state, repo.fullName, repo.branch, repo);
      return;
    }

    if (state.mode !== 'detail' || !state.detail) return;
    var detail = state.detail;

    if (ev.node === 'root/detail/sourceRow/refKind' && ev.type === 'change') {
      detail.refKind = ev.value === 'tags' ? 'tags' : 'heads';
      var versions = detail.refKind === 'tags' ? detail.tags : detail.branches;
      detail.refVersion = versions && versions.length ? versions[0] : detail.refKind === 'heads' ? detail.repo.defaultBranch : '';
      return;
    }
    if (ev.node === 'root/detail/sourceRow/refVersion' && ev.type === 'change') {
      detail.refVersion = typeof ev.value === 'string' ? ev.value : '';
      return;
    }
    if (ev.node === 'root/detail/sourceRow/sourceZip' && ev.type === 'press') {
      var kind = detail.refKind === 'tags' ? 'tags' : 'heads';
      var ref = String(detail.refVersion || '') || (kind === 'heads' ? detail.repo.defaultBranch || 'main' : '');
      if (!ref) return;
      addDownload(
        sourceZipUrl(detail.repo.fullName, kind, ref),
        detail.repo.fullName + ' ' + (kind === 'tags' ? '标签 ' : '分支 ') + ref + ' 源码 zip',
      );
      return;
    }
    if (ev.node === 'root/detail/more' && ev.type === 'press') {
      loadMoreReleases(state);
      return;
    }
    if (ev.node === 'root/detail/pager/prev' && ev.type === 'press') {
      detail.releasePage = Math.max(0, (Number(detail.releasePage) || 0) - 1);
      return;
    }
    if (ev.node === 'root/detail/pager/next' && ev.type === 'press') {
      detail.releasePage = (Number(detail.releasePage) || 0) + 1;
      return;
    }

    var relPrefix = 'root/detail/releases/rel-';
    if (ev.node.indexOf(relPrefix) === 0 && ev.type === 'rowAction' && ev.node.slice(-7) === '/assets') {
      if (ev.action !== 'download') return;
      if (ev.key === 'source-zip') {
        var sourceKey = ev.node.slice(relPrefix.length, ev.node.length - 7);
        var sourceRelease = detailFindRelease(detail, sourceKey);
        if (sourceRelease && sourceRelease.sourceUrl) {
          addDownload(sourceRelease.sourceUrl, detail.repo.fullName + ' ' + sourceRelease.tag + ' 源码 zip');
        }
        return;
      }
      var hit = detailFindAsset(detail, ev.key);
      if (hit) addDownload(hit.asset.url, hit.asset.name);
    }
  } catch (err) {
    state.error = '操作失败：' + errorText(err);
    state.status = state.error;
  }
}

flux.ui.view('search', {
  init: function (ctx) {
    if (ctx) searchContexts.push(ctx);
    return {
      ctx: ctx || null,
      q: '',
      keyword: '',
      tab: 'search',
      sort: readSettings().sort,
      repoInput: '',
      repoError: null,
      autoOpened: '',
      mode: 'list',
      page: 1,
      perPage: readSettings().perPage,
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
    var index = searchContexts.indexOf(ctx);
    if (index >= 0) searchContexts.splice(index, 1);
  },
});

flux.ui.view('prefix-status', {
  init: function (ctx) {
    if (ctx) statusContexts.push(ctx);
    probeSettingsIfNeeded(ctx);
    return { ctx: ctx || null };
  },

  render: function () {
    try {
      return buildPrefixStatusTree();
    } catch (err) {
      flux.logger.error('前缀状态视图渲染失败：' + errorText(err));
      return fallbackTree(err);
    }
  },

  event: function (state, ev) {
    if (ev && ev.node === 'root/probeNow' && ev.type === 'press' && !prefixState.probing) {
      prefixState.probing = true;
      prefixState.error = null;
      notifyViews();
      deferWork(function () {
        return runProbe();
      }, notifyViews);
    }
    return state;
  },

  dispose: function (state) {
    var ctx = state ? state.ctx : null;
    var index = statusContexts.indexOf(ctx);
    if (index >= 0) statusContexts.splice(index, 1);
  },
});

flux.commands.register('search', async function () {
  var ctx = searchContexts.length ? searchContexts[searchContexts.length - 1] : null;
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

try {
  bootstrap();
} catch (err) {
  try {
    flux.logger.warn('前缀探测启动失败：' + errorText(err));
  } catch (ignored) {
    // 日志不可用。
  }
}
