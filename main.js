'use strict';

// GitHub 仓库检索 + 下载前缀探测。
//
// - main 负责探测前缀（单个 5 秒超时、并发上限 3），把选优结果写进 flux.storage；
// - resolve.js 只读缓存改写下载 URL，探测不在 resolver 里做（那里没有 timers）；
// - 视图里的下载动作一律传原始 GitHub URL，由 resolver 统一拼前缀，避免双重前缀。

var API_ROOT = 'https://api.github.com';
var USER_AGENT = 'fluxdown-github-helper';
var PER_PAGE_MIN = 10;
var PER_PAGE_MAX = 50;
var DEFAULT_PER_PAGE = 20;
var DEFAULT_PROBE_URL = 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore';
var PROBE_TIMEOUT_MS = 5000;
var PROBE_CONCURRENCY = 3;
// Releases 响应包含全部资产元数据，单页 50 条在慢网络下会超过 flux.fetch 的 10 秒上限。
var RELEASES_API_PER_PAGE = 10;
var PREFIX_STORE_KEY = 'prefixes:v1';
var CONFIG_STORE_KEY = 'cfg:v1';
var DEFAULT_PREFIX = 'https://v4.gh-proxy.org';
var RELEASE_CACHE_MS = 5 * 60 * 1000;
var RELEASE_CACHE_MAX = 5;
var TAG_RELEASE_CACHE_MAX = 50;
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

var configState = null;
var configPromise = null;
var probePromise = null;
var probeQueued = false;
var prefixLoaded = false;
var prefixLoadPromise = null;
var releaseCache = [];
var tagReleaseCache = [];
var searchCache = {};
var searchPrefetching = {};

function errorText(err) {
  if (err === null || err === undefined) return '未知错误';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

var PROBE_ERROR_PREFIX = /^\s*(?:插件运行时错误|fetch 失败|plugin runtime error)\s*[:：]\s*/i;
var PROBE_ERROR_URL = /\s*(?:for url\s*\([^)]*\)|https?:\/\/\S+)/gi;

// 引擎原文带前缀和 URL，设置页只放短语；完整原文仍进日志。
function probeFailureText(err) {
  var text = errorText(err);
  while (PROBE_ERROR_PREFIX.test(text)) text = text.replace(PROBE_ERROR_PREFIX, '');
  text = text.replace(PROBE_ERROR_URL, '').trim();
  var http = text.match(/^HTTP\s+(\d{3})$/i);
  if (http) return 'HTTP ' + http[1];
  if (/超时|timeout|timed out/i.test(text)) return '超时 5 秒';
  if (/error sending request|fetch failed|failed to fetch|network|connect|ECONN|ENOTFOUND|DNS|socket|TLS/i.test(text)) {
    return '连接失败';
  }
  if (!text) return '连接失败';
  return text.length > 60 ? text.slice(0, 59) + '…' : text;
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

function normalizeSort(value) {
  return value === 'stars' || value === 'updated' || value === 'forks' ? value : 'best';
}

function normalizeFilter(value) {
  return String(value === null || value === undefined ? '' : value).trim();
}

function normalizeOrder(value) {
  return value === 'asc' ? 'asc' : 'desc';
}

// 配置只存在 flux.storage 的 cfg:v1；旧安装的设置项只用于迁移。
function normalizeProbeUrl(value) {
  var text = String(value === null || value === undefined ? '' : value).trim();
  return isHttpPrefix(text) && text.length <= 512 ? text : '';
}

function defaultConfig() {
  return {
    prefixes: [DEFAULT_PREFIX],
    probeUrl: DEFAULT_PROBE_URL,
    perPage: DEFAULT_PER_PAGE,
    sort: 'best',
  };
}

function normalizeConfig(value) {
  var config = defaultConfig();
  if (!value || typeof value !== 'object') return config;
  if (Array.isArray(value.prefixes)) {
    var seen = {};
    var prefixes = [];
    for (var i = 0; i < value.prefixes.length; i += 1) {
      var raw = String(value.prefixes[i] === null || value.prefixes[i] === undefined ? '' : value.prefixes[i]).trim();
      var candidate = raw.replace(/\/+$/, '');
      if (!candidate || candidate.length > 512 || !isHttpPrefix(candidate)) continue;
      var lower = candidate.toLowerCase();
      if (seen[lower]) continue;
      seen[lower] = true;
      prefixes.push(candidate);
    }
    config.prefixes = prefixes;
  }
  var probeUrl = normalizeProbeUrl(value.probeUrl);
  if (probeUrl) config.probeUrl = probeUrl;
  config.perPage = normalizePerPage(value.perPage);
  config.sort = normalizeSort(value.sort);
  return config;
}

// 升级迁移：flux.settings 里旧的 prefixes/probeUrl/perPage/sort 优先于默认值。
function legacyConfig() {
  var settings = flux.settings || {};
  var config = defaultConfig();
  if (Object.prototype.hasOwnProperty.call(settings, 'prefixes')) {
    var parsed = parsePrefixes(settings.prefixes);
    config.prefixes = parsed.prefixes;
    if (parsed.invalid.length) prefixState.invalid = parsed.invalid;
  }
  var probeUrl = normalizeProbeUrl(settings.probeUrl);
  if (probeUrl) config.probeUrl = probeUrl;
  config.perPage = normalizePerPage(settings.perPage);
  config.sort = normalizeSort(settings.sort);
  return config;
}

function readSettings() {
  if (!configState) configState = legacyConfig();
  return {
    prefixes: configState.prefixes.slice(),
    sort: configState.sort,
    perPage: configState.perPage,
    probeUrl: configState.probeUrl,
  };
}

function loadConfig() {
  if (configPromise) return configPromise;
  configPromise = (async function () {
    var stored = null;
    try {
      if (flux.storage && typeof flux.storage.get === 'function') {
        var raw = await flux.storage.get(CONFIG_STORE_KEY);
        if (typeof raw === 'string' && raw) {
          var parsed = parseJson(raw);
          if (!parsed.failed && parsed.value && typeof parsed.value === 'object') stored = parsed.value;
        } else if (raw && typeof raw === 'object') {
          stored = raw;
        }
      }
    } catch (err) {
      stored = null;
    }
    if (stored) {
      configState = normalizeConfig(stored);
      return configState;
    }
    configState = legacyConfig();
    try {
      if (flux.storage && typeof flux.storage.set === 'function') {
        await flux.storage.set(CONFIG_STORE_KEY, JSON.stringify(configState));
      }
    } catch (err) {
      // 写回失败不影响本次会话使用迁移结果。
    }
    return configState;
  })();
  return configPromise;
}

// 所有配置写入都走这里；reprobe 为 true 时保存后重新测速。
function saveConfig(patch, reprobe) {
  var next = {};
  var key;
  for (key in configState) {
    if (Object.prototype.hasOwnProperty.call(configState, key)) next[key] = configState[key];
  }
  for (key in patch) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = patch[key];
  }
  configState = normalizeConfig(next);
  prefixState.prefixes = configState.prefixes.slice();
  var writing = Promise.resolve();
  try {
    if (flux.storage && typeof flux.storage.set === 'function') {
      writing = Promise.resolve(flux.storage.set(CONFIG_STORE_KEY, JSON.stringify(configState)));
    }
  } catch (err) {
    logConfigFailure(err);
  }
  notifyViews();
  if (reprobe) requestProbe();
  return writing.then(
    function () {},
    function (err) {
      logConfigFailure(err);
    },
  );
}

function logConfigFailure(err) {
  try {
    flux.logger.warn('保存设置失败：' + errorText(err));
  } catch (ignored) {
    // 日志不可用。
  }
}

function apiHeaders() {
  return {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': USER_AGENT,
  };
}

// verbose 设置已移除，调试日志固定关闭。
function logDebug(settings, text) {}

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
  return text + '。';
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

function probeOne(prefix, probeUrl) {
  return new Promise(function (resolve) {
    var startedAt = Date.now();
    var settled = false;
    var timer = flux.timers.setTimeout(function () {
      if (settled) return;
      settled = true;
      resolve({ ok: false, reason: '超时 5 秒', ms: PROBE_TIMEOUT_MS });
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
          finish({ ok: false, reason: probeFailureText(err), ms: Date.now() - startedAt });
        },
      );
    } catch (err) {
      finish({ ok: false, reason: probeFailureText(err), ms: Date.now() - startedAt });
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

// 可用项按耗时升序，失败项排最后且保持原相对顺序。
function sortPrefixesBySpeed(prefixes, details) {
  var entries = [];
  for (var i = 0; i < prefixes.length; i += 1) {
    entries.push({ prefix: prefixes[i], index: i, detail: details[prefixes[i]] || null });
  }
  entries.sort(function (a, b) {
    var left = a.detail || {};
    var right = b.detail || {};
    var leftOk = !!left.ok;
    var rightOk = !!right.ok;
    if (leftOk !== rightOk) return leftOk ? -1 : 1;
    if (leftOk) {
      var diff = (Number(left.ms) || 0) - (Number(right.ms) || 0);
      if (diff) return diff;
    }
    return a.index - b.index;
  });
  var out = [];
  for (var j = 0; j < entries.length; j += 1) out.push(entries[j].prefix);
  return out;
}

function probeSignature(settings) {
  return settings.prefixes.join('\n') + '\n' + settings.probeUrl;
}

async function runProbe() {
  if (probePromise) return probePromise;

  var settings = readSettings();
  var prefixes = settings.prefixes.slice();
  var probedSignature = probeSignature(settings);
  prefixState.prefixes = prefixes;
  prefixState.details = {};
  prefixState.probing = true;
  prefixState.error = null;

  probePromise = (async function () {
    try {
      if (!prefixes.length) {
        prefixState.order = [];
        prefixState.best = null;
        prefixState.failed = [];
        prefixState.reasons = {};
        prefixState.details = {};
        prefixState.checkedAt = Date.now();
      } else {
        var result = await probePrefixes(prefixes, settings.probeUrl);
        // 测速期间配置被改过（加删前缀/改探测地址）：丢弃这次结果，交给排队的重测。
        if (probeSignature(readSettings()) !== probedSignature) return;
        var sorted = sortPrefixesBySpeed(prefixes, result.details);
        prefixState.details = result.details;
        // 下载按前缀顺序套用；测速后把新顺序同时写回配置与 prefixes:v1 缓存。
        await saveConfig({ prefixes: sorted });
        prefixState.prefixes = sorted;
        var order = [];
        var failed = [];
        for (var i = 0; i < sorted.length; i += 1) {
          var detail = result.details[sorted[i]];
          if (detail && detail.ok) order.push(sorted[i]);
          else failed.push(sorted[i]);
        }
        prefixState.order = order;
        prefixState.best = order.length ? order[0] : null;
        prefixState.failed = failed;
        prefixState.reasons = result.reasons;
        prefixState.checkedAt = Date.now();
      }
      await savePrefixState();
    } catch (err) {
      prefixState.error = '前缀探测失败：' + errorText(err);
      try {
        flux.logger.warn(prefixState.error);
      } catch (ignored) {
        // 日志不可用。
      }
    } finally {
      prefixState.probing = false;
      probePromise = null;
      notifyViews();
      if (probeQueued) {
        probeQueued = false;
        requestProbe();
      }
    }
  })();

  return probePromise;
}

function requestProbe() {
  if (prefixState.probing) {
    probeQueued = true;
    return;
  }
  prefixState.probing = true;
  prefixState.error = null;
  notifyViews();
  deferWork(function () {
    return runProbe();
  }, notifyViews);
}

// 打开设置页总是测速：先读取配置与上次缓存，再按当前配置探测。
function startSettingsSession(ctx) {
  var run = function () {
    return loadConfig()
      .then(loadPrefixStateOnce)
      .then(function () {
        return runProbe();
      })
      .then(
        function () {
          refreshViewContext(ctx);
        },
        function (err) {
          try {
            flux.logger.warn('前缀测速失败：' + errorText(err));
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
  // 启动只加载配置与缓存，不探测；测速只由设置页或「测速」按钮触发。
  loadConfig();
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
  var owner = raw.owner && typeof raw.owner.login === 'string' ? raw.owner.login : '';
  return {
    fullName: raw.full_name,
    owner: owner,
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

function searchCacheKey(keyword, sort, order, page, perPage) {
  return [keyword, sort, normalizeOrder(order), String(page), String(perPage)].join('\n');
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

function tagReleaseCacheKey(fullName, tag) {
  return fullName + '\n' + tag;
}

function tagReleaseCacheLookup(fullName, tag) {
  var key = tagReleaseCacheKey(fullName, tag);
  for (var i = 0; i < tagReleaseCache.length; i += 1) {
    var entry = tagReleaseCache[i];
    if (entry.key !== key) continue;
    if (Date.now() - entry.at >= RELEASE_CACHE_MS) {
      tagReleaseCache.splice(i, 1);
      return null;
    }
    if (i > 0) {
      tagReleaseCache.splice(i, 1);
      tagReleaseCache.unshift(entry);
    }
    return entry;
  }
  return null;
}

function tagReleaseCacheSet(fullName, tag, release) {
  var key = tagReleaseCacheKey(fullName, tag);
  for (var i = tagReleaseCache.length - 1; i >= 0; i -= 1) {
    if (tagReleaseCache[i].key === key) tagReleaseCache.splice(i, 1);
  }
  tagReleaseCache.unshift({
    key: key,
    fullName: fullName,
    tag: tag,
    at: Date.now(),
    found: !!release,
    release: release || null,
  });
  if (tagReleaseCache.length > TAG_RELEASE_CACHE_MAX) tagReleaseCache.length = TAG_RELEASE_CACHE_MAX;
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

function releaseCacheSet(fullName, releases, defaultBranch, refs) {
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
    res = await flux.fetch({ url: url, headers: apiHeaders() });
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

async function fetchReleaseByTag(settings, base, fullName, tag) {
  var url = base + '/releases/tags/' + encodeURIComponent(tag);
  var result = await apiGet(settings, url, '读取 ' + fullName + ' 标签 ' + tag + ' 的 Release');
  if (result.status === 404) {
    tagReleaseCacheSet(fullName, tag, null);
    return { ok: true, release: null };
  }
  if (!result.ok) return { ok: false, status: result.status, message: result.message };
  var release = normalizeRelease(result.data, fullName);
  tagReleaseCacheSet(fullName, tag, release);
  return { ok: true, release: release };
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

function searchApiUrl(keyword, sort, order, page, perPage) {
  var query = ['q=' + encodeURIComponent(normalizeFilter(keyword))];
  if (sort !== 'best') query.push('sort=' + sort);
  query.push('order=' + normalizeOrder(order), 'per_page=' + perPage, 'page=' + page);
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

async function fetchSearchPage(settings, keyword, sort, order, page, perPage, label) {
  var result = await apiGet(settings, searchApiUrl(keyword, sort, order, page, perPage), label);
  if (!result.ok) return result;
  var parsed = normalizeSearchPayload(result.data || {});
  if (!parsed.ok) {
    return { ok: false, status: result.status, message: 'GitHub 返回的数据缺少仓库列表，请稍后重试。' };
  }
  return { ok: true, repos: parsed.repos, total: parsed.total };
}

function prefetchSearchPage(settings, keyword, sort, order, page, perPage, fallbackTotal) {
  var key = searchCacheKey(keyword, sort, order, page, perPage);
  if (searchCacheGet(key)) return Promise.resolve();
  if (searchPrefetching[key]) return searchPrefetching[key];
  var promise = fetchSearchPage(settings, keyword, sort, order, page, perPage, '预取搜索第 ' + page + ' 页')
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

function prefetchSearchNeighbors(state, settings, keyword, sort, order, page) {
  var totalPages = searchPageCount(state);
  var jobs = [];
  if (page > 1) {
    jobs.push(prefetchSearchPage(settings, keyword, sort, order, page - 1, settings.perPage, state.total));
  }
  if (totalPages > page) {
    jobs.push(prefetchSearchPage(settings, keyword, sort, order, page + 1, settings.perPage, state.total));
  }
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
  var sort = normalizeSort(state.sort);
  state.sort = sort;
  var apiSort = sort;
  var order = normalizeOrder(state.order);
  state.order = order;
  var page = state.page;
  var cacheKey = searchCacheKey(keyword, apiSort, order, page, settings.perPage);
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
      '共 ' + state.total + ' 个仓库（排序：' + sortLabel(state.sort) + '），当前第 ' + state.page + ' 页（缓存，耗时 ' + hitMs + ' ms）';
    logDebug(
      settings,
      '[cache] search hit q=' + keyword + ' page=' + page + ' sort=' + apiSort + ' order=' + order + ' ' + hitMs + 'ms',
    );
    logDebug(
      settings,
      '[search] total ' + (Date.now() - startedAt) + 'ms q=' + keyword + ' page=' + state.page + ' sort=' + apiSort + ' order=' + order + ' cache=hit',
    );
    refreshSearchViews();
    return;
  }

  state.loading = true;
  state.error = null;
  state.status = jump ? '正在加载第 ' + page + ' 页…' : '正在搜索「' + keyword + '」…';
  refreshSearchViews();
  logDebug(
    settings,
    '[search] 触发 q=' + keyword + ' page=' + page + ' perPage=' + settings.perPage + ' sort=' + apiSort + ' order=' + order,
  );

  var url = searchApiUrl(keyword, apiSort, order, page, settings.perPage);
  var request = {
    url: url,
    keyword: keyword,
    sort: apiSort,
    order: order,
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
    var result = await fetchSearchPage(settings, keyword, sort, request.order, page, request.perPage, '搜索第 ' + page + ' 页');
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
        '共 ' + state.total + ' 个仓库（排序：' + sortLabel(state.sort) + '），当前第 ' + state.page + ' 页' + (state.hasNext ? '' : '（已到末页）') + elapsed;
    }
    logDebug(settings, '[search] 返回新增 ' + fresh.length + ' 行，state.repos=' + state.repos.length + '，total=' + state.total);
    prefetch = prefetchSearchNeighbors(state, settings, keyword, sort, request.order, page);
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
      '[search] total ' + (Date.now() - request.startedAt) + 'ms q=' + keyword + ' page=' + state.page + ' sort=' + sort + ' order=' + request.order + ' cache=miss',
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

function selectDefaultRef(detail) {
  if (detail.tags && detail.tags.length) {
    detail.refKind = 'tags';
    detail.refVersion = detail.tags[0];
  } else {
    detail.refKind = 'heads';
    detail.refVersion = detail.repo.defaultBranch || 'main';
  }
}

function releaseListFindByTag(detail, tag) {
  var releases = detail.releases || [];
  for (var i = 0; i < releases.length; i += 1) {
    if (releases[i].tag === tag) return releases[i];
  }
  return null;
}

// 同步解析当前选中项；返回需要请求 /releases/tags/{tag} 的 tag，或 null。
function resolveSelectedRelease(detail) {
  detail.releaseNote = '';
  if (detail.refKind !== 'tags' || !detail.refVersion) {
    detail.selectedRelease = null;
    detail.releaseLoading = false;
    return null;
  }
  var tag = detail.refVersion;
  var found = releaseListFindByTag(detail, tag);
  if (found) {
    tagReleaseCacheSet(detail.repo.fullName, tag, found);
    detail.selectedRelease = found;
    detail.releaseLoading = false;
    return null;
  }
  var cached = tagReleaseCacheLookup(detail.repo.fullName, tag);
  if (cached) {
    detail.selectedRelease = cached.release;
    detail.releaseLoading = false;
    return null;
  }
  detail.selectedRelease = null;
  detail.releaseLoading = true;
  return tag;
}

async function performTagRelease(state, detail, request) {
  var result;
  try {
    result = await fetchReleaseByTag(request.settings, request.base, request.fullName, request.tag);
  } catch (err) {
    result = { ok: false, status: 0, message: errorText(err) };
  }
  if (state.detail !== detail) return;
  if (detail.refKind !== 'tags' || detail.refVersion !== request.tag) return;
  detail.releaseLoading = false;
  if (result.ok) {
    detail.selectedRelease = result.release;
    detail.releaseNote = '';
    logDebug(
      request.settings,
      '[repo] tag release ' + request.fullName + ' tag=' + request.tag + ' ' +
        (result.release ? 'assets=' + result.release.assets.length : 'none'),
    );
  } else {
    detail.selectedRelease = null;
    detail.releaseNote =
      '读取标签 ' + request.tag + ' 的 Release 失败：' +
      result.message +
      elapsedSuffix(Date.now() - request.startedAt, result.status === 0 ? 'timeout' : 'error');
  }
  refreshSearchViews();
}

function scheduleTagReleaseFetch(state, detail, tag, settings, base, startedAt) {
  deferWork(function () {
    return performTagRelease(state, detail, {
      fullName: detail.repo.fullName,
      base: base,
      tag: tag,
      settings: settings,
      startedAt: startedAt,
    });
  }, refreshSearchViews);
}

function startTagReleaseFetch(state, detail, tag, settings, base, startedAt) {
  detail.releaseLoading = true;
  detail.selectedRelease = null;
  detail.releaseNote = '';
  refreshSearchViews();
  scheduleTagReleaseFetch(state, detail, tag, settings, base, startedAt);
}

function openRepo(state, fullName, branchHint, repoInfo) {
  var startedAt = Date.now();
  var settings = readSettings();
  var base = API_ROOT + '/repos/' + encodeRepoSegments(fullName);
  var supplied = repoInfo && repoInfo.fullName === fullName ? repoInfo : null;
  var defaultBranch = supplied && supplied.branch ? supplied.branch : '';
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
    releaseNote: '',
    releases: [],
    selectedRelease: null,
    releaseLoading: false,
    branches: [],
    tags: [],
    refKind: 'heads',
    refVersion: defaultBranch || 'main',
  };
  state.detail = detail;

  if (cached && (supplied || cached.defaultBranch)) {
    detail.releases = cached.releases.slice();
    detail.branches = Array.isArray(cached.branches) ? cached.branches.slice() : [];
    detail.tags = Array.isArray(cached.tags) ? cached.tags.slice() : [];
    detail.loading = false;
    selectDefaultRef(detail);
    var pendingTag = resolveSelectedRelease(detail);
    if (detail.releases.length) {
      state.status = '仓库 ' + fullName + '：' + detail.releases.length + ' 个 Release';
    } else {
      state.status = '仓库 ' + fullName + '：没有 Release';
    }
    refreshViewContext(state.ctx);
    logDebug(settings, '[cache] releases hit ' + fullName + ' count=' + detail.releases.length);
    logDebug(settings, '[repo] total ' + (Date.now() - startedAt) + 'ms ' + fullName + ' cache=hit');
    if (pendingTag) startTagReleaseFetch(state, detail, pendingTag, settings, base, startedAt);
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
  var defaultBranch = detail.repo.defaultBranch;
  var failureStatus = '';
  var refsPromise = null;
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
    }

    refsPromise = fetchRepoRefs(settings, request.base, fullName);
    var listed = await releaseRequest;
    if (!listed.ok) {
      if (listed.status === 404) {
        detail.releases = [];
      } else {
        // Releases 列表失败不遮住源码行；选中标签仍可单独尝试 /releases/tags/{tag}。
        var failedText =
          '读取 Releases 失败：' + listed.message + elapsedSuffix(
            Date.now() - request.startedAt,
            listed.status === 0 ? 'timeout' : 'error',
          );
        detail.note = failedText;
        failureStatus = '仓库 ' + fullName + '：' + failedText;
        state.status = failureStatus;
      }
    } else {
      detail.releases = listed.releases;
      logDebug(settings, '[cache] releases store ' + fullName + ' count=' + listed.releases.length);
    }
    var refs = await refsPromise;
    if (state.detail !== detail) return;
    detail.branches = refs.branches;
    detail.tags = refs.tags;
    detail.loading = false;
    selectDefaultRef(detail);
    var pendingTag = resolveSelectedRelease(detail);
    var releases = detail.releases;
    var elapsed = elapsedSuffix(Date.now() - request.startedAt, 'ok');
    if (releases.length) {
      state.status = '仓库 ' + fullName + '：' + releases.length + ' 个 Release' + elapsed;
    } else if (!detail.note) {
      state.status = '仓库 ' + fullName + '：没有 Release' + elapsed;
    } else {
      state.status = failureStatus || '仓库 ' + fullName + '：Releases 读取失败';
    }
    logDebug(settings, '[repo] ' + fullName + ' 读取 ' + releases.length + ' 个 Release，默认分支 ' + detail.repo.defaultBranch);
    if (!failureStatus) {
      releaseCacheSet(fullName, detail.releases, detail.repo.defaultBranch, refs);
    }
    logDebug(
      settings,
      '[cache] refs store ' + fullName + ' branches=' + refs.branches.length + ' tags=' + refs.tags.length,
    );
    refreshSearchViews();
    if (pendingTag) {
      await performTagRelease(state, detail, {
        fullName: fullName,
        base: request.base,
        tag: pendingTag,
        settings: settings,
        startedAt: request.startedAt,
      });
    }
  } catch (err) {
    detail.error = '读取仓库失败：' + errorText(err) + elapsedSuffix(Date.now() - request.startedAt, 'error');
    state.status = detail.error;
  } finally {
    detail.loading = false;
    logDebug(settings, '[repo] total ' + (Date.now() - request.startedAt) + 'ms ' + fullName + ' cache=miss');
    refreshSearchViews();
  }
}


function sortLabel(value) {
  if (value === 'stars') return '星数';
  if (value === 'updated') return '最近更新';
  if (value === 'forks') return 'Fork 数';
  return '最佳匹配';
}

function repoOwner(repo) {
  return repo.owner || String(repo.fullName).split('/')[0];
}

function repoLanguage(repo) {
  return repo.language === null || repo.language === undefined ? '' : String(repo.language);
}

function distinctRepoValues(repos, getter) {
  var seen = {};
  var out = [];
  for (var i = 0; i < repos.length; i += 1) {
    var value = getter(repos[i]);
    // 「—」是缺省占位，不作为可选项。
    if (!value || value === '—' || seen[value]) continue;
    seen[value] = true;
    out.push(value);
  }
  return out.sort();
}

// 本页筛选与本地重排：作者/语言下拉只作用于当前这批行，不改请求。
function searchVisibleRepos(state) {
  var owner = normalizeFilter(state.owner);
  var language = normalizeFilter(state.language);
  var repos = state.repos;
  if (owner) {
    repos = repos.filter(function (repo) {
      return repoOwner(repo) === owner;
    });
  }
  if (language) {
    repos = repos.filter(function (repo) {
      return repoLanguage(repo) === language;
    });
  }
  var sort = normalizeSort(state.sort);
  var order = normalizeOrder(state.order);
  if (sort === 'best' && order === 'asc') {
    // 最佳匹配的本地顺序就是服务端顺序，升序时反向。
    repos = repos.slice().reverse();
  }
  return repos;
}

// 宿主 select 遇到空 value 会显示「请选择」，用 'all' 作为「全部」哨兵值。
var FILTER_ALL = 'all';

function filterSelectValue(current) {
  var text = normalizeFilter(current);
  return text || FILTER_ALL;
}

function filterStateValue(value) {
  var text = normalizeFilter(value);
  return text === FILTER_ALL ? '' : text;
}

function resultFilterOptions(state) {
  var owners = distinctRepoValues(state.repos, repoOwner);
  var languages = distinctRepoValues(state.repos, repoLanguage);
  var ownerOptions = [{ value: FILTER_ALL, label: '全部作者' }];
  var languageOptions = [{ value: FILTER_ALL, label: '全部语言' }];
  var currentOwner = normalizeFilter(state.owner);
  var currentLanguage = normalizeFilter(state.language);
  if (currentOwner && owners.indexOf(currentOwner) === -1) owners.unshift(currentOwner);
  if (currentLanguage && languages.indexOf(currentLanguage) === -1) languages.unshift(currentLanguage);
  for (var i = 0; i < owners.length; i += 1) ownerOptions.push({ value: owners[i], label: owners[i] });
  for (var j = 0; j < languages.length; j += 1) languageOptions.push({ value: languages[j], label: languages[j] });
  return { owners: ownerOptions, languages: languageOptions };
}

function resultsTable(state) {
  var loading = !!state.loading;
  var page = Math.max(1, Number(state.page) || 1);
  var repos = loading ? state.repos : searchVisibleRepos(state);
  var rows = loading
    ? [
        {
          key: 'loading',
          repo: '正在加载第 ' + page + ' 页…',
          owner: '—',
          stars: '—',
          watching: '—',
          forks: '—',
          language: '—',
          updated: '—',
        },
      ]
    : repos.map(function (repo) {
        return {
          key: repo.fullName,
          repo: repo.fullName,
          owner: repo.owner || String(repo.fullName).split('/')[0],
          stars: formatCount(repo.stars),
          watching: formatCount(repo.watchers),
          forks: formatCount(repo.forks),
          language: repo.language,
          updated: repo.updated,
        };
      });
  var filtered = !loading && (normalizeFilter(state.owner) || normalizeFilter(state.language));
  return h('table', {
    key: 'results',
    columns: [
      { key: 'repo', title: '仓库' },
      { key: 'owner', title: '作者' },
      { key: 'stars', title: 'Stars' },
      { key: 'watching', title: 'Watching' },
      { key: 'forks', title: 'Forks' },
      { key: 'language', title: '语言' },
      { key: 'updated', title: '更新' },
    ],
    rows: rows,
    rowActions: loading ? [] : [{ id: 'view', label: '检索仓库' }],
    emptyText: filtered ? '当前页没有匹配的仓库，换一个作者/语言或翻页。' : '先输入关键词或仓库地址，结果会显示在这里。',
  });
}

// 结果卡内、表格上方的一行：作者 / 语言 / 排序 / 升降序。
function resultControls(state) {
  var options = resultFilterOptions(state);
  var order = normalizeOrder(state.order);
  return h(
    'stack',
    { key: 'resultControls', direction: 'row', gap: 'sm', align: 'center' },
    h('select', {
      key: 'authorFilter',
      value: filterSelectValue(state.owner),
      options: options.owners,
    }),
    h('select', {
      key: 'languageFilter',
      value: filterSelectValue(state.language),
      options: options.languages,
    }),
    h('select', {
      key: 'sort',
      value: normalizeSort(state.sort),
      options: [
        { value: 'best', label: '最佳匹配' },
        { value: 'stars', label: '星数' },
        { value: 'forks', label: 'Fork 数' },
        { value: 'updated', label: '最近更新' },
      ],
    }),
    h('button', {
      key: 'orderToggle',
      text: order === 'asc' ? '↑' : '↓',
      variant: 'outline',
    }),
  );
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

function perPageOptions(state) {
  var values = [10, 20, 30, 50];
  var current = normalizePerPage(state.perPage);
  if (values.indexOf(current) === -1) values.push(current);
  values.sort(function (a, b) {
    return a - b;
  });
  var options = [];
  for (var i = 0; i < values.length; i += 1) {
    options.push({ value: String(values[i]), label: '每页 ' + values[i] + ' 条' });
  }
  return options;
}

function searchPager(state) {
  var totalPages = searchPageCount(state);
  var current = Math.min(Math.max(Number(state.page) || 1, 1), Math.max(totalPages, 1));
  var nodes = [];
  if (totalPages < 2) {
    nodes.push(
      h('text', {
        key: 'pageTotal',
        text: '共 ' + (Number(state.total) || 0) + ' 个仓库',
        tone: 'muted',
        size: 'xs',
      }),
    );
  } else {
    var sequence = searchPageSequence(current, totalPages);
    nodes.push(
      h('button', {
        key: 'pagePrev',
        text: '‹',
        variant: 'ghost',
        disabled: state.loading || current <= 1,
      }),
    );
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
          disabled: state.loading || item === current,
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
      h('text', { key: 'pageLabel', text: '第 ' + current + ' / ' + totalPages + ' 页', tone: 'muted', size: 'xs' }),
    );
  }
  nodes.push(
    h('select', {
      key: 'perPage',
      value: String(normalizePerPage(state.perPage)),
      options: perPageOptions(state),
    }),
  );
  return h(
    'stack',
    { key: 'searchPager', direction: 'row', gap: 'sm', align: 'center', justify: 'center', wrap: true },
    nodes,
  );
}

function goToSearchPage(state, page) {
  var totalPages = searchPageCount(state);
  if (!totalPages || state.loading) return;
  var target = Math.min(Math.max(Number(page) || 1, 1), totalPages);
  if (target === state.page) return;
  if (prefixState.probing) logDebug(readSettings(), '[probe] in-flight, user request queued');
  return runSearch(state, false, target);
}

function assetsTable(assets) {
  var rows = assets.map(function (asset) {
    return {
      key: asset.key,
      name: asset.name,
      size: asset.size,
      downloads: String(asset.downloads),
    };
  });
  rows.push({
    key: 'source-zip',
    name: '源码 (zip)',
    size: '—',
    downloads: '—',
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

function assetsLoadingTable() {
  return h('table', {
    key: 'assetsLoading',
    columns: [
      { key: 'name', title: '文件名' },
      { key: 'size', title: '大小' },
      { key: 'downloads', title: '下载数' },
    ],
    rows: [{ key: 'loading', name: '加载中…', size: '—', downloads: '—' }],
    emptyText: '',
  });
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
  return h('card', { key: 'detailCard', padding: 'md' }, children);
}

function detailNodes(state) {
  var detail = state.detail || {};
  var children = [];
  var refFields = detailRefFields(detail);
  children.push(
    h(
      'stack',
      { key: 'sourceRow', direction: 'row', gap: 'sm', align: 'center' },
      h(
        'stack',
        { key: 'sourceControls', direction: 'row', gap: 'sm', align: 'center' },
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
      ),
    ),
  );

  if (detail.loading) {
    children.push(
      h('text', { key: 'detailLoading', text: '正在读取仓库 Releases…', tone: 'muted', size: 'xs' }),
      assetsLoadingTable(),
    );
    return detailShell(children);
  }
  if (detail.error) {
    children.push(h('callout', { key: 'detailError', text: detail.error, tone: 'danger', title: '读取失败' }));
    return detailShell(children);
  }

  if (detail.note) children.push(h('text', { key: 'detailNote', text: detail.note, tone: 'warning' }));
  if (detail.releaseNote) {
    children.push(h('text', { key: 'releaseNote', text: detail.releaseNote, tone: 'warning' }));
  }
  if (detail.releaseLoading) {
    children.push(
      h('text', { key: 'tagReleaseLoading', text: '正在读取 Release 资产…', tone: 'muted', size: 'xs' }),
      assetsLoadingTable(),
    );
  } else {
    var selectedAssets =
      detail.refKind === 'tags' && detail.refVersion && detail.selectedRelease
        ? detail.selectedRelease.assets || []
        : [];
    children.push(assetsTable(selectedAssets));
  }
  return detailShell(children);
}

function buildTree(state) {
  var tab = state.tab === 'repo' ? 'repo' : 'search';
  var body = [];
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
    body.push(
      h(
        'card',
        { key: 'toolbarCard', padding: 'md' },
        h(
          'stack',
          { key: 'toolbar', direction: 'row', gap: 'sm', align: 'center' },
          h('input', {
            key: 'q',
            value: state.q,
            placeholder: '输入关键词，例如 fluxdown',
          }),
          h('button', {
            key: 'go',
            text: state.loading ? '搜索中…' : '搜索',
            variant: 'primary',
            disabled: state.loading,
          }),
        ),
      ),
    );
  } else {
    body.push(
      h(
        'card',
        { key: 'repoCard', padding: 'md' },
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
      ),
    );
  }

  if (state.error) {
    body.push(h('callout', { key: 'error', text: state.error, tone: 'danger', title: '请求失败' }));
  }
  if (tab === 'repo' && state.repoError) {
    body.push(
      h('callout', { key: 'repoError', text: state.repoError, tone: 'danger', title: '无法识别仓库地址' }),
    );
  }

  if (tab === 'repo') {
    if (state.mode === 'detail') {
      body.push(detailNodes(state));
    } else {
      body.push(
        h('empty', {
          key: 'repoEmpty',
          title: '输入仓库地址',
          description: '读取后会列出全部 Releases、资产和源码 zip。',
        }),
      );
    }
  } else {
    body.push(
      h('card', { key: 'resultsCard', padding: 'md' }, resultControls(state), resultsTable(state), searchPager(state)),
    );
  }

  children.push(h('stack', { key: 'body', gap: 'md' }, body));
  return h('stack', { gap: 'lg', padding: 'md', grow: true }, children);
}

function allPrefixesProbed(prefixes) {
  for (var i = 0; i < prefixes.length; i += 1) {
    if (!prefixState.details || !prefixState.details[prefixes[i]]) return false;
  }
  return true;
}

function settingsSpeedText(prefix) {
  if (prefixState.probing) return '…';
  var item = prefixState.details ? prefixState.details[prefix] : null;
  if (!item) return '未测速';
  if (item.ok) return (Number(item.ms) || 0) + ' ms';
  return item.reason || '不可用';
}

function settingsSpeedTone(prefix) {
  if (prefixState.probing) return 'muted';
  var item = prefixState.details ? prefixState.details[prefix] : null;
  if (!item) return 'muted';
  return item.ok ? 'muted' : 'warning';
}

function buildSettingsTree(state) {
  var viewState = state || {};
  var settings = readSettings();
  var prefixes = settings.prefixes;
  var children = [h('heading', { text: '设置', level: 1 })];

  children.push(
    h(
      'stack',
      { key: 'probeUrlRow', direction: 'row', gap: 'sm', align: 'center' },
      h('text', { key: 'probeUrlLabel', text: '探测地址', tone: 'muted', size: 'xs' }),
      h('input', {
        key: 'probeUrl',
        value: settings.probeUrl,
        placeholder: DEFAULT_PROBE_URL,
      }),
    ),
  );
  if (viewState.probeUrlError) {
    children.push(h('text', { key: 'probeUrlError', text: viewState.probeUrlError, tone: 'danger', size: 'xs' }));
  }

  children.push(
    h(
      'stack',
      { key: 'speedRow', direction: 'row', gap: 'sm', align: 'center' },
      h('button', {
        key: 'speedTest',
        text: '测速',
        variant: 'outline',
        disabled: prefixState.probing,
      }),
      h('text', {
        key: 'speedHint',
        text: prefixes.length + ' 个前缀 · 超时 5 秒' + (prefixState.probing ? ' · 测速中…' : ''),
        tone: 'muted',
        size: 'xs',
      }),
    ),
  );

  if (!prefixes.length) {
    children.push(
      h('text', {
        key: 'empty',
        text: '未配置前缀，当前直连 GitHub。',
        tone: 'muted',
        size: 'xs',
      }),
    );
  } else {
    var rows = [];
    for (var i = 0; i < prefixes.length; i += 1) {
      var prefix = prefixes[i];
      rows.push(
        h(
          'stack',
          { key: 'prefixRow-' + i, direction: 'row', gap: 'sm', align: 'center' },
          h('text', { key: 'prefixIndex-' + i, text: String(i + 1), tone: 'muted', size: 'xs' }),
          h('text', { key: 'prefixUrl-' + i, text: prefix }),
          h('text', {
            key: 'prefixSpeed-' + i,
            text: settingsSpeedText(prefix),
            tone: settingsSpeedTone(prefix),
            size: 'xs',
          }),
          h('button', {
            key: 'rm:' + i,
            text: '✕',
            variant: 'ghost',
          }),
        ),
      );
    }
    children.push(h('stack', { key: 'prefixList', gap: 'xs' }, rows));
  }

  children.push(
    h(
      'stack',
      { key: 'addRow', direction: 'row', gap: 'sm', align: 'center' },
      h('input', {
        key: 'prefixInput',
        value: viewState.prefixInput || '',
        placeholder: 'https://gh-proxy.org',
      }),
      h('button', { key: 'addPrefix', text: '添加', variant: 'primary' }),
    ),
  );
  if (viewState.prefixError) {
    children.push(h('text', { key: 'prefixError', text: viewState.prefixError, tone: 'danger', size: 'xs' }));
  }

  if (prefixes.length && prefixState.checkedAt && !prefixState.probing && !prefixState.best && allPrefixesProbed(prefixes)) {
    children.push(
      h('callout', {
        key: 'allFailed',
        text: '全部前缀不可用，已直连 GitHub。',
        tone: 'warning',
        title: '测速结果',
      }),
    );
  }
  // 页面不铺引擎原文：整轮探测异常只留一句行内提示，详情进日志。
  if (prefixState.error) {
    children.push(h('text', { key: 'probeError', text: '测速未完成，请重试。', tone: 'warning', size: 'xs' }));
  }
  if (prefixState.invalid.length) {
    var lines = [];
    for (var j = 0; j < prefixState.invalid.length; j += 1) {
      lines.push(prefixState.invalid[j].line + ' — ' + prefixState.invalid[j].reason);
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
  if (prefixState.checkedAt) {
    children.push(
      h('text', {
        key: 'checkedAt',
        text: '最近测速：' + formatLocalTime(prefixState.checkedAt / 1000) + '（最快的排在最上面）',
        tone: 'muted',
        size: 'xs',
      }),
    );
  }
  return h('stack', { gap: 'lg', padding: 'md', grow: true }, children);
}

function fallbackTree(err) {
  return h(
    'stack',
    { gap: 'lg', padding: 'md' },
    h('heading', { text: 'GitHub 仓库检索', level: 1 }),
    h('callout', { text: '界面渲染失败：' + errorText(err), tone: 'danger', title: '内部错误' }),
  );
}

function detailFindAsset(detail, assetKey) {
  if (!detail) return null;
  var candidates = [];
  if (detail.selectedRelease) candidates.push(detail.selectedRelease);
  for (var i = 0; i < detail.releases.length; i += 1) {
    if (detail.releases[i] !== detail.selectedRelease) candidates.push(detail.releases[i]);
  }
  for (var k = 0; k < candidates.length; k += 1) {
    var release = candidates[k];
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

function eventKey(ev) {
  var node = ev && typeof ev.node === 'string' ? ev.node : '';
  return node.slice(node.lastIndexOf('/') + 1);
}

function eventInputValue(ev) {
  if (!ev) return '';
  if (typeof ev.value === 'string') return ev.value;
  return String(ev.value === null || ev.value === undefined ? '' : ev.value);
}

function normalizePrefixEntry(raw) {
  var text = String(raw === null || raw === undefined ? '' : raw).trim();
  var value = text.replace(/\/+$/, '');
  if (!value) return { error: '请输入前缀地址。' };
  if (value.length > 512) return { error: '前缀不能超过 512 字符。' };
  if (!isHttpPrefix(value)) return { error: '不是 http(s) 地址。' };
  return { value: value };
}

function addPrefixFromSettings(state) {
  var parsed = normalizePrefixEntry(state.prefixInput);
  if (parsed.error) {
    state.prefixError = parsed.error;
    notifyViews();
    return;
  }
  var prefixes = readSettings().prefixes;
  var lower = parsed.value.toLowerCase();
  for (var i = 0; i < prefixes.length; i += 1) {
    if (prefixes[i].toLowerCase() === lower) {
      state.prefixError = '这个前缀已经在列表里。';
      notifyViews();
      return;
    }
  }
  state.prefixInput = '';
  state.prefixError = '';
  // 添加只落盘：新行显示「未测速」，由用户点「测速」触发探测。
  saveConfig({ prefixes: prefixes.concat(parsed.value) });
}

function removePrefixFromSettings(state, index) {
  var prefixes = readSettings().prefixes;
  if (!(index >= 0) || index >= prefixes.length) return;
  var next = prefixes.slice();
  next.splice(index, 1);
  state.prefixError = '';
  saveConfig({ prefixes: next }, true);
}

function handleSettingsEvent(state, ev) {
  try {
    if (!ev || typeof ev.node !== 'string') return state;
    var key = eventKey(ev);

    if (key === 'speedTest' && ev.type === 'press') {
      requestProbe();
      return state;
    }
    if (key === 'probeUrl' && ev.type === 'change') {
      var probeUrl = normalizeProbeUrl(eventInputValue(ev));
      if (!probeUrl) {
        state.probeUrlError = '探测地址必须是 http(s) 链接。';
        notifyViews();
        return state;
      }
      state.probeUrlError = '';
      saveConfig({ probeUrl: probeUrl }, true);
      return state;
    }
    if (key === 'prefixInput' && ev.type === 'change') {
      state.prefixInput = eventInputValue(ev);
      return state;
    }
    if (key === 'prefixInput' && ev.type === 'submit') {
      state.prefixInput = eventInputValue(ev);
      addPrefixFromSettings(state);
      return state;
    }
    if (key === 'addPrefix' && ev.type === 'press') {
      addPrefixFromSettings(state);
      return state;
    }
    if (ev.type === 'press' && /^rm:\d+$/.test(key)) {
      removePrefixFromSettings(state, Number(key.slice('rm:'.length)));
      return state;
    }
  } catch (err) {
    state.prefixError = '操作失败：' + errorText(err);
    try {
      notifyViews();
    } catch (ignored) {
      // 视图可能已关闭。
    }
  }
  return state;
}

// 表格行单击与「检索仓库」按钮共用：切到仓库地址页并读取该仓库。
function openResultRepo(state, repo) {
  state.repoInput = 'https://github.com/' + repo.fullName;
  if (prefixState.probing) logDebug(readSettings(), '[probe] in-flight, user request queued');
  openRepo(state, repo.fullName, repo.branch, repo);
}

function handleEvent(state, ev) {
  try {
    if (!ev || typeof ev.node !== 'string') return;
    // 匹配节点 id 的最后一段：节点 id 含祖先路径（root/body/toolbarCard/toolbar/q），
    // 布局加了容器后不该影响事件分发。
    var key = eventKey(ev);

    if (key === 'tabs' && ev.type === 'change') {
      state.tab = ev.value === 'repo' ? 'repo' : 'search';
      state.error = null;
      return;
    }
    if (key === 'sort' && ev.type === 'change') {
      state.sort = normalizeSort(ev.value);
      if (!state.keyword) return;
      // 最佳匹配只有本页数据，改动只重排本地；其余带 order 重搜。
      if (state.sort === 'best') {
        refreshSearchViews();
        return;
      }
      runSearch(state, true);
      return;
    }
    if (key === 'orderToggle' && ev.type === 'press') {
      state.order = normalizeOrder(state.order) === 'asc' ? 'desc' : 'asc';
      if (!state.keyword) return;
      if (state.sort === 'best') {
        refreshSearchViews();
        return;
      }
      runSearch(state, true);
      return;
    }
    if ((key === 'authorFilter' || key === 'languageFilter') && ev.type === 'change') {
      var filterValue =
        typeof ev.value === 'string' ? ev.value : String(ev.value === null || ev.value === undefined ? '' : ev.value);
      if (key === 'authorFilter') state.owner = filterStateValue(filterValue);
      else state.language = filterStateValue(filterValue);
      // 只是本页视图筛选，不发请求。
      refreshSearchViews();
      return;
    }
    if (key === 'q' && ev.type === 'change') {
      state.q =
        typeof ev.value === 'string' ? ev.value : String(ev.value === null || ev.value === undefined ? '' : ev.value);
      applyInputChange(state, state.q);
      return;
    }
    if (key === 'q' && ev.type === 'submit') {
      state.q = typeof ev.value === 'string' ? ev.value : state.q;
      return submitQuery(state, state.q);
    }
    if (key === 'go' && ev.type === 'press') {
      return submitQuery(state, state.q);
    }
    if (key === 'pagePrev' && ev.type === 'press') {
      goToSearchPage(state, state.page - 1);
      return;
    }
    if (key === 'pageNext' && ev.type === 'press') {
      return goToSearchPage(state, state.page + 1);
    }
    if (key === 'perPage' && ev.type === 'change') {
      state.perPage = normalizePerPage(eventInputValue(ev));
      saveConfig({ perPage: state.perPage });
      state.page = 1;
      if (state.keyword) {
        runSearch(state, true);
      } else {
        refreshSearchViews();
      }
      return;
    }
    if (key.indexOf('page-') === 0 && ev.type === 'press') {
      goToSearchPage(state, Number(key.slice('page-'.length)));
      return;
    }
    if (key === 'repoInput' && ev.type === 'change') {
      state.repoInput =
        typeof ev.value === 'string' ? ev.value : String(ev.value === null || ev.value === undefined ? '' : ev.value);
      applyInputChange(state, state.repoInput);
      return;
    }
    if (key === 'repoInput' && ev.type === 'submit') {
      state.repoInput = typeof ev.value === 'string' ? ev.value : state.repoInput;
      submitQuery(state, state.repoInput);
      return;
    }
    if (key === 'openRepo' && ev.type === 'press') {
      submitQuery(state, state.repoInput);
      return;
    }

    if (key === 'results' && ev.type === 'rowAction') {
      var repo = findRepo(state, ev.key);
      if (!repo || ev.action !== 'view') return;
      openResultRepo(state, repo);
      return;
    }
    // 表格单击行（宿主 select 事件，ev.key 即行 key / full_name）等同点「检索仓库」。
    if (key === 'results' && ev.type === 'select') {
      var selected = findRepo(state, ev.key);
      if (!selected || state.loading) return;
      openResultRepo(state, selected);
      return;
    }

    if (state.mode !== 'detail' || !state.detail) return;
    var detail = state.detail;

    if (key === 'refKind' && ev.type === 'change') {
      detail.refKind = ev.value === 'tags' ? 'tags' : 'heads';
      if (detail.refKind === 'tags') {
        detail.refVersion = detail.tags && detail.tags.length ? detail.tags[0] : '';
      } else {
        var branchList = detail.branches || [];
        detail.refVersion =
          branchList.indexOf(detail.repo.defaultBranch) >= 0
            ? detail.repo.defaultBranch
            : branchList.length
              ? branchList[0]
              : detail.repo.defaultBranch || 'main';
      }
      var tag = resolveSelectedRelease(detail);
      refreshSearchViews();
      if (tag) {
        scheduleTagReleaseFetch(
          state,
          detail,
          tag,
          readSettings(),
          API_ROOT + '/repos/' + encodeRepoSegments(detail.repo.fullName),
          Date.now(),
        );
      }
      return;
    }
    if (key === 'refVersion' && ev.type === 'change') {
      detail.refVersion = typeof ev.value === 'string' ? ev.value : '';
      var tag = resolveSelectedRelease(detail);
      refreshSearchViews();
      if (tag) {
        scheduleTagReleaseFetch(
          state,
          detail,
          tag,
          readSettings(),
          API_ROOT + '/repos/' + encodeRepoSegments(detail.repo.fullName),
          Date.now(),
        );
      }
      return;
    }
    if (key === 'assets' && ev.type === 'rowAction') {
      if (ev.action !== 'download') return;
      if (ev.key === 'source-zip') {
        var kind = detail.refKind === 'tags' ? 'tags' : 'heads';
        var ref = String(detail.refVersion || '') || (kind === 'heads' ? detail.repo.defaultBranch || 'main' : '');
        if (!ref) return;
        addDownload(
          sourceZipUrl(detail.repo.fullName, kind, ref),
          detail.repo.fullName + ' ' + (kind === 'tags' ? '标签 ' : '分支 ') + ref + ' 源码 zip',
        );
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
      sort: 'best',
      order: 'desc',
      owner: '',
      language: '',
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

flux.ui.view('settings', {
  init: function (ctx) {
    if (ctx) statusContexts.push(ctx);
    startSettingsSession(ctx);
    return { ctx: ctx || null, prefixInput: '', prefixError: '', probeUrlError: '' };
  },

  render: function (state) {
    try {
      return buildSettingsTree(state);
    } catch (err) {
      flux.logger.error('设置视图渲染失败：' + errorText(err));
      return fallbackTree(err);
    }
  },

  event: function (state, ev) {
    return handleSettingsEvent(state, ev);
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
