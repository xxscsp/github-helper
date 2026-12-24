'use strict';

// GitHub 下载前缀改写（resolver）。
//
// main 已经把探测结果写进 flux.storage（best / order / checkedAt）。本脚本只读配置与缓存：
//   - best 可用就用 best，否则用 order 第一个。
//   - 缓存为空或超过 2 个探测间隔时，按 cfg:v1 里的前缀顺序最多试前 2 个前缀
//     （GET + Range: bytes=0-0，失败立刻换下一个），成功即改写并写回缓存；
//     都不行再直连。第二个探测只在第一次快速失败后启动，避免吃穿 12 秒预算。
//   - 只接管下载型路径；仓库主页、Issue、PR 等返回 null，交给 FluxDown 正常处理。

var STORE_KEY = 'prefixes:v1';
var CONFIG_KEY = 'cfg:v1';
var DEFAULT_PROBE_URL = 'https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore';
var PROBE_INTERVAL_MIN = 5;
var USER_AGENT = 'fluxdown-github-helper';

function errorText(err) {
  if (err === null || err === undefined) return '未知错误';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

function isHttpPrefix(value) {
  return typeof value === 'string' && /^https?:\/\/[^\s\/?#]+/i.test(value) && !/\s/.test(value);
}

async function readConfig() {
  try {
    if (!flux.storage || typeof flux.storage.get !== 'function') return null;
    var raw = await flux.storage.get(CONFIG_KEY);
    if (!raw) return null;
    var value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return value && typeof value === 'object' ? value : null;
  } catch (err) {
    return null;
  }
}

function normalizePrefixKey(value) {
  return String(value === null || value === undefined ? '' : value)
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase();
}

function configPrefixes(config) {
  if (!config || !Array.isArray(config.prefixes)) return [];
  var prefixes = [];
  for (var i = 0; i < config.prefixes.length; i += 1) {
    var value = String(config.prefixes[i] === null || config.prefixes[i] === undefined ? '' : config.prefixes[i])
      .trim()
      .replace(/\/+$/, '');
    if (!isHttpPrefix(value) || prefixes.indexOf(value) !== -1) continue;
    prefixes.push(value);
  }
  return prefixes;
}

function configProbeUrl(config) {
  var value = config && typeof config.probeUrl === 'string' ? config.probeUrl.trim() : '';
  return isHttpPrefix(value) ? value : DEFAULT_PROBE_URL;
}

function joinPrefix(prefix, url) {
  return String(prefix).replace(/\/+$/, '') + '/' + String(url);
}

// 签名资产判据：release-assets 的 Azure 直链把签名放在 query 里，出现 sig= 或 se= 即视为签名 URL。
function hasAssetSignature(query) {
  return /(?:^|[?&])(?:sig|se)=/i.test(query);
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
    host === 'gist.githubusercontent.com' ||
    host === 'media.githubusercontent.com'
  ) {
    return { url: full, signedAsset: false };
  }
  // release-assets 的 query 里带 sig/se/jwt，改写时必须原样保留。
  if (host === 'release-assets.githubusercontent.com') {
    return { url: full, signedAsset: hasAssetSignature(parts.query) };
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
    return { url: full, signedAsset: false };
  }
  if (/^\/blob\//.test(rest)) {
    var blob = /^\/blob\/(.+)$/.exec(rest);
    if (!blob) return null;
    return {
      url: 'https://raw.githubusercontent.com/' + repoMatch[1] + '/' + repoMatch[2] + '/' + blob[1] + parts.query,
      signedAsset: false,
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

// 时间戳过期判据只此一处：探测缓存和 assetBlocked 共用同一个阈值（2 个探测间隔）。
function isStale(checkedAt, intervalMin) {
  var at = Number(checkedAt) || 0;
  return !at || Date.now() - at > intervalMin * 2 * 60000;
}

// 签名资产被某前缀拒绝后记在 assetBlocked 里（值为写入时间戳），避免每个任务都多打一次请求；
// 脏数据按缺失处理。旧版布尔值没有时间戳，按已过期处理，不让它永久拉黑前缀。
function assetBlockMap(cache) {
  var value = cache && typeof cache === 'object' ? cache.assetBlocked : null;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// 签名资产只试当前前缀一次：0 < status < 400（200/206/416 都算通过）才改写。
// rejected 只表示前缀明确拒绝（4xx）；5xx 是代理上游临时失败/网络问题，与网络错误一样只算本次失败，
// 不写进 assetBlocked，否则一次 500 会让所有 release-assets 资产长期不再走前缀。
async function probeAsset(prefix, url) {
  try {
    var res = await flux.fetch({
      url: joinPrefix(prefix, url),
      method: 'GET',
      headers: { 'user-agent': USER_AGENT, range: 'bytes=0-0' },
    });
    var status = res && typeof res.status === 'number' ? res.status : 0;
    return {
      ok: status > 0 && status < 400,
      rejected: status >= 400 && status < 500,
      status: status,
    };
  } catch (err) {
    return { ok: false, rejected: false, status: 0, reason: errorText(err) };
  }
}

globalThis.resolve = async function (ctx) {
  try {
    if (ctx && ctx.signal && ctx.signal.aborted) throw new Error('Task aborted');
    var original = String((ctx && ctx.url) || '').trim();
    if (!original) return null;

    var target = downloadTarget(original);
    if (!target) return null;

    var config = await readConfig();
    var configured = configPrefixes(config);
    var cache = await readCache();
    var order = cache && Array.isArray(cache.order) ? cache.order.filter(isHttpPrefix) : [];
    var best = cache && isHttpPrefix(cache.best) ? cache.best : '';
    // 配置是前缀集合的唯一来源：缓存里已被删除的前缀（或已清空的列表）不再使用。
    if (config && Array.isArray(config.prefixes)) {
      var allowed = {};
      for (var ci = 0; ci < configured.length; ci += 1) allowed[normalizePrefixKey(configured[ci])] = true;
      order = order.filter(function (value) {
        return allowed[normalizePrefixKey(value)] === true;
      });
      if (best && allowed[normalizePrefixKey(best)] !== true) best = '';
    }
    var probeUrl = configProbeUrl(config);
    var intervalMin = PROBE_INTERVAL_MIN;

    var chosen = best || order[0] || '';

    var known = order.slice();
    if (best && known.indexOf(best) === -1) known.unshift(best);
    for (var i = 0; i < configured.length; i += 1) {
      if (known.indexOf(configured[i]) === -1) known.push(configured[i]);
    }
    if (chosen && alreadyPrefixed(target.url, known)) return { url: target.url };

    // 签名资产 URL：只对 chosen 试一次。失败不记 failed、不动 best/order、也不刷新 checkedAt——
    // 前缀对普通探测仍是好的，只是这类签名 URL 它不代理。
    if (target.signedAsset) {
      // 缓存为空时用配置里的第一个前缀，仍然只试这一个，不回落到普通多前缀探测。
      var assetPrefix = chosen || configured[0] || '';
      if (!assetPrefix || alreadyPrefixed(target.url, [assetPrefix])) return { url: target.url };
      var blocked = assetBlockMap(cache);
      // 阻塞也按同一阈值过期：过期后再试一次，避免一次偶然的 403 永久拉黑前缀。
      if (!isStale(blocked && blocked[normalizePrefixKey(assetPrefix)], intervalMin)) {
        return { url: target.url };
      }
      var assetProbe = await probeAsset(assetPrefix, target.url);
      if (assetProbe.ok) return { url: joinPrefix(assetPrefix, target.url) };
      if (assetProbe.rejected) {
        var blockedCache = cache && typeof cache === 'object' ? cache : {};
        if (!assetBlockMap(blockedCache)) blockedCache.assetBlocked = {};
        blockedCache.assetBlocked[normalizePrefixKey(assetPrefix)] = Date.now();
        await writeCache(blockedCache);
      }
      return { url: target.url };
    }

    var checkedAt = Number(cache && cache.checkedAt) || 0;
    var stale = isStale(checkedAt, intervalMin);
    if (stale) {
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
      return { url: target.url };
    }

    return { url: joinPrefix(chosen, target.url) };
  } catch (err) {
    return null;
  }
};
