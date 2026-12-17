'use strict';

// GitHub 下载前缀改写（resolver）。
//
// main 已经把探测结果写进 flux.storage（best / order / checkedAt）。本脚本只读缓存：
//   - best 可用就用 best，否则用 order 第一个。
//   - 缓存为空或超过 2 个探测间隔时，按设置顺序最多试前 2 个前缀
//     （GET + Range: bytes=0-0，失败立刻换下一个），成功即改写并写回缓存；
//     都不行再直连。第二个探测只在第一次快速失败后启动，避免吃穿 12 秒预算。
//   - 只接管下载型路径；仓库主页、Issue、PR 等返回 null，交给 FluxDown 正常处理。

var STORE_KEY = 'prefixes:v1';
var DEFAULT_PROBE_URL = 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore';
var USER_AGENT = 'fluxdown-github-helper';

function log(text) {
  try {
    if (flux.settings && (flux.settings.verbose === true || flux.settings.verbose === 'true')) {
      flux.logger.info('[github-helper] ' + text);
    }
  } catch (err) {
    // 日志不可用不影响解析。
  }
}

function errorText(err) {
  if (err === null || err === undefined) return '未知错误';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

function isHttpPrefix(value) {
  return typeof value === 'string' && /^https?:\/\/[^\s\/?#]+/i.test(value) && !/\s/.test(value);
}

function parsePrefixList(raw) {
  var text = typeof raw === 'string' ? raw : raw === null || raw === undefined ? '' : String(raw);
  var lines = text.split(/\r?\n/);
  var prefixes = [];
  for (var i = 0; i < lines.length; i += 1) {
    var line = lines[i].trim();
    if (!line || line.charAt(0) === '#') continue;
    if (line.length > 512 || !isHttpPrefix(line)) continue;
    var normalized = line.replace(/\/+$/, '');
    if (prefixes.indexOf(normalized) === -1) prefixes.push(normalized);
  }
  return prefixes;
}

function joinPrefix(prefix, url) {
  return String(prefix).replace(/\/+$/, '') + '/' + String(url);
}

function clampInt(value, min, max, fallback) {
  var parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

function splitUrl(url) {
  var m = /^(https?):\/\/([^\/?#]+)([^?#]*)(\?[^#]*)?/i.exec(url);
  if (!m) return null;
  return {
    scheme: m[1],
    host: m[2],
    hostLower: m[2].toLowerCase(),
    path: m[3] || '',
    query: m[4] || '',
  };
}

// 返回改写目标 { url }，或 null（不是下载型路径）。blob 转 raw.githubusercontent。
function downloadTarget(url) {
  var parts = splitUrl(url);
  if (!parts) return null;
  var host = parts.hostLower;
  var full = parts.scheme + '://' + parts.host + parts.path + parts.query;

  if (
    host === 'codeload.github.com' ||
    host === 'raw.githubusercontent.com' ||
    host === 'objects.githubusercontent.com' ||
    host === 'gist.githubusercontent.com'
  ) {
    return { url: full };
  }
  if (host !== 'github.com' && host !== 'www.github.com') return null;

  var repoMatch = /^\/([^\/]+)\/([^\/]+)(\/.*)$/.exec(parts.path);
  if (!repoMatch) return null;
  var rest = repoMatch[3];

  if (
    /^\/archive(?:\/|$)/.test(rest) ||
    /^\/releases\/download\//.test(rest) ||
    /^\/releases\/latest\/download\//.test(rest) ||
    /^\/raw\//.test(rest)
  ) {
    return { url: full };
  }
  if (/^\/blob\//.test(rest)) {
    var blob = /^\/blob\/(.+)$/.exec(rest);
    if (!blob) return null;
    return {
      url: 'https://raw.githubusercontent.com/' + repoMatch[1] + '/' + repoMatch[2] + '/' + blob[1] + parts.query,
    };
  }
  return null;
}

function alreadyPrefixed(url, prefixes) {
  var lower = String(url).toLowerCase();
  for (var i = 0; i < prefixes.length; i += 1) {
    var prefix = String(prefixes[i]).toLowerCase();
    if (lower === prefix || lower.indexOf(prefix + '/') === 0) return true;
  }
  return false;
}

async function readCache() {
  try {
    if (!flux.storage || typeof flux.storage.get !== 'function') return null;
    var raw = await flux.storage.get(STORE_KEY);
    if (!raw) return null;
    var value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : null;
  } catch (err) {
    return null;
  }
}

async function writeCache(cache) {
  try {
    if (!flux.storage || typeof flux.storage.set !== 'function') return;
    await flux.storage.set(STORE_KEY, JSON.stringify(cache));
  } catch (err) {
    // 缓存写失败不影响本次改写。
  }
}

async function verifyPrefix(prefix, probeUrl) {
  var startedAt = Date.now();
  try {
    var res = await flux.fetch({
      url: joinPrefix(prefix, probeUrl),
      method: 'GET',
      headers: { 'user-agent': USER_AGENT, range: 'bytes=0-0' },
    });
    var status = res && typeof res.status === 'number' ? res.status : 0;
    // 与 main 的探测口径一致：4xx 视为可达，5xx 仍视为失败。
    var ok = status > 0 && status < 500;
    return {
      ok: ok,
      status: status,
      reason: ok ? '' : 'HTTP ' + (status || '?'),
      ms: Date.now() - startedAt,
    };
  } catch (err) {
    return { ok: false, status: 0, reason: errorText(err), ms: Date.now() - startedAt };
  }
}

globalThis.resolve = async function (ctx) {
  try {
    if (ctx && ctx.signal && ctx.signal.aborted) throw new Error('Task aborted');
    var original = String((ctx && ctx.url) || '').trim();
    if (!original) return null;

    var target = downloadTarget(original);
    if (!target) return null;

    var settings = flux.settings || {};
    var configured = parsePrefixList(settings.prefixes);
    var cache = await readCache();
    var order = cache && Array.isArray(cache.order) ? cache.order.filter(isHttpPrefix) : [];
    var best = cache && isHttpPrefix(cache.best) ? cache.best : '';
    var probeUrl = isHttpPrefix(String(settings.probeUrl || '').trim())
      ? String(settings.probeUrl).trim()
      : DEFAULT_PROBE_URL;
    var intervalMin = clampInt(settings.probeIntervalMin, 1, 60, 5);
    var probeSetting = settings.probeEnabled;
    var probeEnabled =
      probeSetting === undefined || probeSetting === null
        ? true
        : probeSetting === true || probeSetting === 'true' || probeSetting === 1 || probeSetting === '1';

    var chosen = best || order[0] || '';

    var known = order.slice();
    if (best && known.indexOf(best) === -1) known.unshift(best);
    for (var i = 0; i < configured.length; i += 1) {
      if (known.indexOf(configured[i]) === -1) known.push(configured[i]);
    }
    if (chosen && alreadyPrefixed(target.url, known)) return { url: target.url };

    var checkedAt = Number(cache && cache.checkedAt) || 0;
    var stale = !checkedAt || Date.now() - checkedAt > intervalMin * 2 * 60000;
    if (stale && probeEnabled) {
      var candidates = [];
      function addCandidate(value) {
        if (!isHttpPrefix(value) || candidates.indexOf(value) !== -1) return;
        candidates.push(value);
      }
      addCandidate(chosen);
      for (var o = 0; o < order.length; o += 1) addCandidate(order[o]);
      for (var c = 0; c < configured.length; c += 1) addCandidate(configured[c]);
      candidates = candidates.slice(0, 2);

      var attempts = [];
      var startedAt = Date.now();
      for (var k = 0; k < candidates.length; k += 1) {
        // 第一次若吃满 10 秒 host 超时，就不再启动第二次，保住 12 秒预算。
        if (k > 0 && Date.now() - startedAt > 6000) break;
        var candidate = candidates[k];
        if (alreadyPrefixed(target.url, [candidate])) {
          chosen = candidate;
          break;
        }
        var probe = await verifyPrefix(candidate, probeUrl);
        attempts.push({ prefix: candidate, ok: probe.ok, reason: probe.reason, ms: probe.ms });
        if (probe.ok) {
          chosen = candidate;
          break;
        }
        log('前缀 ' + candidate + ' 探测失败：' + (probe.reason || '不可用'));
      }

      if (attempts.length) {
        var nextCache = cache && typeof cache === 'object' ? cache : {};
        nextCache.checkedAt = Date.now();
        if (!Array.isArray(nextCache.failed)) nextCache.failed = [];
        if (!nextCache.reasons || typeof nextCache.reasons !== 'object') nextCache.reasons = {};
        for (var a = 0; a < attempts.length; a += 1) {
          if (attempts[a].ok) continue;
          if (nextCache.failed.indexOf(attempts[a].prefix) === -1) {
            nextCache.failed.push(attempts[a].prefix);
          }
          nextCache.reasons[attempts[a].prefix] = attempts[a].reason || '不可用';
        }
        var last = attempts[attempts.length - 1];
        if (last.ok) {
          nextCache.best = last.prefix;
          nextCache.order = [last.prefix].concat(
            order.filter(function (value) {
              return value !== last.prefix;
            }),
          );
          chosen = last.prefix;
        } else {
          nextCache.best = null;
          nextCache.order = [];
          chosen = '';
        }
        await writeCache(nextCache);
      }
    }

    if (!chosen) {
      log('没有可用前缀，直连');
      return { url: target.url };
    }

    return { url: joinPrefix(chosen, target.url) };
  } catch (err) {
    log('解析失败：' + errorText(err));
    return null;
  }
};
