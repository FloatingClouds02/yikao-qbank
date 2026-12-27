/* 执医刷题 · 云同步客户端
 * 存储：用户自己的 GitHub 私有（secret）Gist；端到端加密：AES-GCM 256（+ gzip 压缩）。
 * 远端只保存密文信封：
 * { app:"qbank-sync", v:1, alg:"AES-GCM", zip:"gzip"|"none", rev, updatedAt, deviceId, iv, ct }
 *
 * 同时支持浏览器（window.QBankSync）与 Node（module.exports，便于自动化测试）。
 */
(function (root, factory) {
  "use strict";
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.QBankSync = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  var API = "https://api.github.com";
  var FILE_NAME = "qbank-sync.json";
  var ENVELOPE_APP = "qbank-sync";
  var ENVELOPE_V = 1;
  var CODE_PREFIX = "QSYNC1";

  function syncError(code, message, extra) {
    var e = new Error(message || code);
    e.code = code;
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    return e;
  }

  function getCrypto() { return root && root.crypto ? root.crypto : null; }
  function hasWebCrypto() {
    var c = getCrypto();
    return !!(c && c.subtle && typeof c.subtle.importKey === "function");
  }
  function canCompress() {
    return typeof CompressionStream === "function" && typeof DecompressionStream === "function";
  }
  function randomBytes(n) {
    var c = getCrypto();
    if (!c || typeof c.getRandomValues !== "function") throw syncError("NO_CRYPTO", "当前浏览器不支持安全随机数");
    var b = new Uint8Array(n);
    c.getRandomValues(b);
    return b;
  }
  function b64urlEncode(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function b64urlDecode(str) {
    var s = String(str).replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function utf8Encode(s) { return new TextEncoder().encode(s); }
  function utf8Decode(b) { return new TextDecoder("utf-8").decode(b); }

  /* 与 sync-merge.js 的 canon 同算法：与键顺序无关的稳定序列化 */
  function canon(v) {
    if (v === null || typeof v !== "object") return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) {
      var out = [];
      for (var i = 0; i < v.length; i++) out.push(v[i] === undefined ? "null" : canon(v[i]));
      return "[" + out.join(",") + "]";
    }
    var keys = Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort();
    return "{" + keys.map(function (k) { return JSON.stringify(k) + ":" + canon(v[k]); }).join(",") + "}";
  }
  function same(a, b) { return canon(a) === canon(b); }

  /* ---------------- gzip（通过 CompressionStream，失败时回退不压缩） ---------------- */
  async function streamThrough(bytes, Ctor) {
    var stream = new Ctor("gzip");
    var writer = stream.writable.getWriter();
    var writeDone = writer.write(bytes).then(function () { return writer.close(); });
    var reader = stream.readable.getReader();
    var chunks = [];
    var total = 0;
    var reading = (async function () {
      for (;;) {
        var r = await reader.read();
        if (r.done) break;
        chunks.push(r.value);
        total += r.value.length;
      }
      await writeDone;
    })();
    await reading;
    var out = new Uint8Array(total);
    var off = 0;
    chunks.forEach(function (c) { out.set(c, off); off += c.length; });
    return out;
  }

  /* ---------------- 加解密 ---------------- */
  async function importAesKey(keyB64, usages) {
    if (!hasWebCrypto()) {
      throw syncError("NO_WEBCRYPTO", "当前环境不支持网页加密，请通过 HTTPS、localhost 或桌面版 Chrome/Edge 打开");
    }
    var raw;
    try { raw = b64urlDecode(keyB64); } catch (e) { throw syncError("BAD_KEY", "密钥格式不正确"); }
    if (raw.length !== 32) throw syncError("BAD_KEY", "密钥长度不正确");
    return getCrypto().subtle.importKey("raw", raw, { name: "AES-GCM" }, false, usages || ["encrypt", "decrypt"]);
  }

  async function encodePayload(keyB64, obj) {
    var bytes = utf8Encode(JSON.stringify(obj));
    var zip = "none";
    if (canCompress()) {
      try {
        var zipped = await streamThrough(bytes, CompressionStream);
        if (zipped.length < bytes.length) { bytes = zipped; zip = "gzip"; }
      } catch (e) { zip = "none"; bytes = utf8Encode(JSON.stringify(obj)); }
    }
    var key = await importAesKey(keyB64, ["encrypt"]);
    var iv = randomBytes(12);
    var ct = await getCrypto().subtle.encrypt({ name: "AES-GCM", iv: iv }, key, bytes);
    return { iv: b64urlEncode(iv), ct: b64urlEncode(new Uint8Array(ct)), zip: zip };
  }

  async function decodePayload(keyB64, env) {
    if (!env || !env.iv || !env.ct) throw syncError("BAD_REMOTE", "云端数据格式不正确");
    var zip = env.zip || "none";
    if (zip !== "none" && zip !== "gzip") throw syncError("BAD_REMOTE", "云端数据使用了不支持的格式");
    if (zip === "gzip" && typeof DecompressionStream !== "function") {
      throw syncError("NO_DECOMPRESS", "当前浏览器不支持解压同步数据，请更新浏览器后再试");
    }
    var iv, data;
    try { iv = b64urlDecode(env.iv); data = b64urlDecode(env.ct); } catch (e) { throw syncError("BAD_REMOTE", "云端数据已损坏"); }
    var key = await importAesKey(keyB64, ["decrypt"]);
    var pt;
    try {
      pt = await getCrypto().subtle.decrypt({ name: "AES-GCM", iv: iv }, key, data);
    } catch (e2) {
      throw syncError("BAD_KEY", "同步码与本机不匹配，或云端数据已损坏");
    }
    var bytes = new Uint8Array(pt);
    try {
      if (zip === "gzip") bytes = await streamThrough(bytes, DecompressionStream);
      return JSON.parse(utf8Decode(bytes));
    } catch (e3) {
      throw syncError("BAD_REMOTE", "云端同步数据无法解析");
    }
  }

  /* ---------------- 同步码 ---------------- */
  function randomKey() { return b64urlEncode(randomBytes(32)); }
  function encodeSyncCode(gistId, key) { return CODE_PREFIX + "." + gistId + "." + key; }
  function parseSyncCode(code) {
    var s = String(code || "").replace(/\s+/g, "");
    var m = /^QSYNC1\.([0-9a-fA-F]{16,64})\.([A-Za-z0-9_-]{40,64})$/.exec(s);
    if (!m) return null;
    return { gistId: m[1].toLowerCase(), key: m[2] };
  }

  /* ---------------- GitHub Gist ---------------- */
  function pickFetch(fetchImpl) {
    var f = fetchImpl || (root && root.fetch);
    if (typeof f !== "function") throw syncError("NO_FETCH", "当前环境不支持网络请求");
    return f;
  }

  function headerValue(res, name) {
    try {
      if (!res || !res.headers) return null;
      if (typeof res.headers.get === "function") return res.headers.get(name);
      var v = res.headers[name] !== undefined ? res.headers[name] : res.headers[name.toLowerCase()];
      return v == null ? null : v;
    } catch (e) { return null; }
  }

  /* 解析 GitHub 限流信号：Retry-After、X-RateLimit-Remaining/Reset 与次级限流(403/429) */
  function rateLimitInfo(res, data) {
    var nowMs = Date.now();
    var retryAfterMs = 0;
    var ra = headerValue(res, "retry-after");
    if (ra) {
      var secs = Number(ra);
      if (isFinite(secs) && secs >= 0) retryAfterMs = Math.max(retryAfterMs, Math.round(secs * 1000));
      else {
        var t = Date.parse(String(ra));
        if (!isNaN(t)) retryAfterMs = Math.max(retryAfterMs, t - nowMs);
      }
    }
    var remaining = headerValue(res, "x-ratelimit-remaining");
    var reset = headerValue(res, "x-ratelimit-reset");
    if (remaining !== null && Number(remaining) === 0 && reset) {
      var resetMs = Number(reset) * 1000;
      if (isFinite(resetMs)) retryAfterMs = Math.max(retryAfterMs, resetMs - nowMs);
    }
    var msg = data && data.message ? String(data.message) : "";
    var status = res && res.status;
    var rateLimited = status === 429 ||
      (status === 403 && (retryAfterMs > 0 || (remaining !== null && Number(remaining) === 0) ||
        /secondary rate|abuse detection|too many|rate limit/i.test(msg)));
    return { rateLimited: !!rateLimited, retryAfterMs: Math.max(0, retryAfterMs) };
  }

  function formatPause(ms) {
    ms = Math.max(0, Number(ms) || 0);
    if (ms >= 60000) return Math.ceil(ms / 60000) + " 分钟";
    return Math.max(1, Math.ceil(ms / 1000)) + " 秒";
  }

  async function ghRequest(token, method, urlOrPath, body, fetchImpl) {
    var f = pickFetch(fetchImpl);
    var url = /^https?:\/\//.test(urlOrPath) ? urlOrPath : API + urlOrPath;
    var headers = { "Accept": "application/vnd.github+json" };
    if (token) headers["Authorization"] = "Bearer " + token;
    var opts = { method: method, headers: headers, cache: "no-store" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    var res;
    try {
      res = await f.call(root, url, opts);
    } catch (e) {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        throw syncError("OFFLINE", "当前处于离线状态，联网后会自动同步");
      }
      throw syncError("NETWORK", "无法连接 GitHub，请检查网络后重试");
    }
    var text = await res.text();
    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!res.ok) {
      var rl = rateLimitInfo(res, data);
      if (res.status === 401) throw syncError("AUTH", "GitHub Token 无效或已过期", { status: 401 });
      if (rl.rateLimited) {
        throw syncError("RATE_LIMITED",
          "GitHub 限制请求频率，Token 可能被临时限流" + (rl.retryAfterMs > 0 ? "（约 " + formatPause(rl.retryAfterMs) + "后可重试）" : ""),
          { status: res.status, rateLimited: true, retryAfterMs: rl.retryAfterMs });
      }
      if (res.status === 403) throw syncError("FORBIDDEN", "Token 权限不足（需要 gist 权限）或请求过于频繁", { status: 403 });
      if (res.status === 404) throw syncError("NOT_FOUND", "找不到云端同步数据：同步码可能不正确，或 Gist 已被删除", { status: 404 });
      throw syncError("HTTP_" + res.status,
        "GitHub 返回错误（" + res.status + "）" + (data && data.message ? "：" + data.message : ""), { status: res.status });
    }
    return { data: data, headers: res.headers };
  }

  async function readGist(cfg, fetchImpl) {
    var r = await ghRequest(cfg.token, "GET", "/gists/" + encodeURIComponent(cfg.gistId), undefined, fetchImpl);
    var g = r.data || {};
    var file = g.files && g.files[FILE_NAME];
    if (!file) throw syncError("BAD_REMOTE", "云端 Gist 中找不到同步文件，请确认同步码来自本应用");
    var content = file.content;
    if (file.truncated) {
      var f = pickFetch(fetchImpl);
      var rr;
      try { rr = await f.call(root, file.raw_url, { cache: "no-store" }); }
      catch (e) { throw syncError("NETWORK", "无法读取云端同步文件，请检查网络"); }
      if (!rr.ok) throw syncError("BAD_REMOTE", "云端同步文件读取失败");
      content = await rr.text();
    }
    var version = (g.history && g.history[0] && g.history[0].version) || g.updated_at || "";
    return { content: content, version: String(version) };
  }

  /* 读取云端并解密；返回 { version, envelope, payload, state } */
  async function fetchRemote(cfg, fetchImpl) {
    var gist = await readGist(cfg, fetchImpl);
    var env;
    try { env = JSON.parse(gist.content); } catch (e) { throw syncError("BAD_REMOTE", "云端同步文件已损坏"); }
    if (!env || env.app !== ENVELOPE_APP) throw syncError("BAD_REMOTE", "云端同步文件格式不正确");
    if (env.v !== ENVELOPE_V) throw syncError("BAD_REMOTE", "云端同步文件版本不受支持，请更新页面后重试");
    var payload = await decodePayload(cfg.key, env);
    if (!payload || !payload.state || typeof payload.state !== "object") {
      throw syncError("BAD_REMOTE", "云端同步数据不完整");
    }
    return { version: gist.version, envelope: env, payload: payload, state: payload.state };
  }

  async function buildEnvelope(keyB64, state, rev, deviceId) {
    var nowIso = new Date().toISOString();
    var payload = { app: ENVELOPE_APP, schema: 1, rev: rev || 1, updatedAt: nowIso, deviceId: deviceId || "", state: state };
    var enc = await encodePayload(keyB64, payload);
    return {
      app: ENVELOPE_APP,
      v: ENVELOPE_V,
      alg: "AES-GCM",
      zip: enc.zip,
      rev: rev || 1,
      updatedAt: nowIso,
      deviceId: deviceId || "",
      iv: enc.iv,
      ct: enc.ct
    };
  }

  /* 创建新的 secret gist 并写入加密后的本机状态。opts: { token, key, state, deviceId, fetchImpl } */
  async function createRemote(opts) {
    if (!opts || !opts.token) throw syncError("AUTH", "缺少 GitHub Token");
    var env = await buildEnvelope(opts.key, opts.state, 1, opts.deviceId);
    var files = {};
    files[FILE_NAME] = { content: JSON.stringify(env) };
    var r = await ghRequest(opts.token, "POST", "/gists", {
      description: "执医刷题 · 加密同步数据（qbank-sync）",
      public: false,
      files: files
    }, opts.fetchImpl);
    if (!r.data || !r.data.id) throw syncError("BAD_RESPONSE", "GitHub 未返回 Gist 编号");
    return {
      gistId: String(r.data.id),
      version: String((r.data.history && r.data.history[0] && r.data.history[0].version) || r.data.updated_at || "")
    };
  }

  /* ---------------- 同步引擎 ----------------
   * opts:
   *   getConfig() -> { token, gistId, key } | null
   *   getBase() -> 上次同步时的共同状态（可空）
   *   getState() -> 当前本地同步切片
   *   merge(base, local, remote) -> merged
   *   applyState(merged)        把合并结果写回本地（只在本机与合并结果不同时调用）
   *   setBase(merged)           记录新的共同状态（供下一次三路合并）
   *   deviceId() -> string
   *   onStatus(status)          可选：{ state: "syncing"|"ok"|"error", at, pushed, pulled, code, message, retryAfterMs }
   *   fetch                     可选：自定义 fetch（测试用）
   *   minIntervalMs             可选：两次实际网络同步的最小间隔（0=不限制；网页端设为 60 秒）
   *   failureBackoffMs          可选：普通失败后的首次退避（指数增长，0=不退避）
   *   rateLimitCooldownMs       可选：GitHub 限流且无 Retry-After 时的首次暂停（默认 5 分钟）
   *   maxCooldownMs             可选：退避上限（默认 30 分钟）
   *   now                       可选：时钟函数（测试用）
   * syncNow(reason, { force })：force 绕过最小间隔与普通失败退避，但不绕过限流暂停。
   */
  function createEngine(opts) {
    opts = opts || {};
    var running = null;
    var pendingRun = false;
    var fetchImpl = opts.fetch;
    var minIntervalMs = Math.max(0, Number(opts.minIntervalMs) || 0);
    var failureBackoffMs = Math.max(0, Number(opts.failureBackoffMs) || 0);
    var rateLimitCooldownMs = Math.max(0, Number(opts.rateLimitCooldownMs) || 0) || 5 * 60 * 1000;
    var maxCooldownMs = Math.max(0, Number(opts.maxCooldownMs) || 0) || 30 * 60 * 1000;
    if (maxCooldownMs < rateLimitCooldownMs) maxCooldownMs = rateLimitCooldownMs;
    var nowFn = typeof opts.now === "function" ? opts.now : function () { return Date.now(); };
    var lastAttemptAt = 0;
    var rateLimitUntil = 0;
    var failureUntil = 0;
    var consecutiveRateLimit = 0;
    var consecutiveFailures = 0;
    var lastRateMessage = "";
    var lastFailureCode = "";
    var lastFailureMessage = "";

    function validCfg(c) { return !!(c && c.token && c.gistId && c.key); }

    function emit(state, extra) {
      var st = { state: state, at: Date.now() };
      if (extra) Object.keys(extra).forEach(function (k) { st[k] = extra[k]; });
      if (typeof opts.onStatus === "function") {
        try { opts.onStatus(st); } catch (e) { /* ignore */ }
      }
      return st;
    }

    async function doSync(reason) {
      var cfg = opts.getConfig();
      if (!validCfg(cfg)) return { ok: true, skipped: true };
      var remote = await fetchRemote(cfg, fetchImpl);
      for (var attempt = 0; attempt < 6; attempt++) {
        var local = opts.getState();
        var base = typeof opts.getBase === "function" ? opts.getBase() : null;
        var merged = opts.merge(base, local, remote.state);
        var localChanged = !same(local, merged);
        if (localChanged) opts.applyState(merged);
        if (same(remote.state, merged)) {
          if (typeof opts.setBase === "function") opts.setBase(merged);
          return { ok: true, pushed: false, pulled: localChanged, reason: reason || "manual" };
        }
        /* 写入前确认云端版本没变；若另一台设备刚推送过，则用新内容重新合并，避免覆盖 */
        var check = await fetchRemote(cfg, fetchImpl);
        if (check.version !== remote.version) {
          remote = check;
          continue;
        }
        var rev = (Number(remote.envelope && remote.envelope.rev) || 0) + 1;
        var env = await buildEnvelope(cfg.key, merged, rev, typeof opts.deviceId === "function" ? opts.deviceId() : "");
        var files = {};
        files[FILE_NAME] = { content: JSON.stringify(env) };
        await ghRequest(cfg.token, "PATCH", "/gists/" + encodeURIComponent(cfg.gistId), { files: files }, fetchImpl);
        if (typeof opts.setBase === "function") opts.setBase(merged);
        return { ok: true, pushed: true, pulled: localChanged, reason: reason || "manual" };
      }
      throw syncError("CONFLICT", "云端数据更新过于频繁，请稍后重试");
    }

    /* 永不 reject：返回 { ok:true, pushed, pulled } 或 { ok:false, error:{ code, message, retryAfterMs } }；
     * 限流/退避暂停期或最小间隔内直接返回 skipped，不再发出网络请求。 */
    function syncNow(reason, callOpts) {
      var force = !!(callOpts && callOpts.force);
      if (running) {
        pendingRun = true;
        return running;
      }
      var gateNow = nowFn();
      if (rateLimitUntil > gateNow) {
        var rlMs = rateLimitUntil - gateNow;
        return Promise.resolve({
          ok: false, skipped: true, cooldown: true, retryAfterMs: rlMs,
          error: {
            code: "RATE_LIMITED", rateLimited: true, retryAfterMs: rlMs,
            message: (lastRateMessage || "GitHub 限制请求频率，Token 可能被临时限流") + "（已暂停同步，约 " + formatPause(rlMs) + "后自动重试）"
          }
        });
      }
      if (failureUntil > gateNow && !force) {
        var fMs = failureUntil - gateNow;
        return Promise.resolve({
          ok: false, skipped: true, cooldown: true, retryAfterMs: fMs,
          error: {
            code: lastFailureCode || "UNKNOWN", retryAfterMs: fMs,
            message: (lastFailureMessage || "同步失败") + "（已暂停同步，约 " + formatPause(fMs) + "后自动重试）"
          }
        });
      }
      if (minIntervalMs > 0 && lastAttemptAt && gateNow - lastAttemptAt < minIntervalMs && !force) {
        return Promise.resolve({ ok: true, skipped: true, throttled: true, retryAfterMs: minIntervalMs - (gateNow - lastAttemptAt) });
      }
      if (force) failureUntil = 0;
      running = (async function () {
        var cfg = opts.getConfig();
        if (!validCfg(cfg)) return { ok: true, skipped: true };
        lastAttemptAt = nowFn();
        emit("syncing", { reason: reason || "manual" });
        try {
          var last;
          do {
            pendingRun = false;
            last = await doSync(reason);
          } while (pendingRun);
          consecutiveRateLimit = 0;
          consecutiveFailures = 0;
          rateLimitUntil = 0;
          failureUntil = 0;
          emit("ok", { pushed: !!last.pushed, pulled: !!last.pulled, reason: reason || "manual" });
          return last;
        } catch (err) {
          var code = (err && err.code) || "UNKNOWN";
          var message = (err && err.message) || "同步失败";
          var retryAfterMs = 0;
          if (err && err.rateLimited) {
            consecutiveRateLimit++;
            consecutiveFailures++;
            var hintMs = Math.max(0, Number(err.retryAfterMs) || 0);
            retryAfterMs = hintMs > 0
              ? Math.min(hintMs, maxCooldownMs)
              : Math.min(maxCooldownMs, rateLimitCooldownMs * Math.pow(2, consecutiveRateLimit - 1));
            rateLimitUntil = nowFn() + retryAfterMs;
            lastRateMessage = message;
          } else if (failureBackoffMs > 0) {
            consecutiveFailures++;
            retryAfterMs = Math.min(maxCooldownMs, failureBackoffMs * Math.pow(2, consecutiveFailures - 1));
            failureUntil = nowFn() + retryAfterMs;
            lastFailureCode = code;
            lastFailureMessage = message;
          }
          var shown = retryAfterMs > 0 ? message + "（已暂停同步，约 " + formatPause(retryAfterMs) + "后自动重试）" : message;
          var errExtra = { code: code, message: shown, reason: reason || "manual" };
          if (retryAfterMs > 0) errExtra.retryAfterMs = retryAfterMs;
          if (err && err.rateLimited) errExtra.rateLimited = true;
          emit("error", errExtra);
          return {
            ok: false,
            error: {
              code: code, message: shown, status: err && err.status,
              retryAfterMs: retryAfterMs, rateLimited: !!(err && err.rateLimited)
            }
          };
        } finally {
          running = null;
        }
      })();
      return running;
    }

    return { syncNow: syncNow };
  }

  return {
    API: API,
    FILE_NAME: FILE_NAME,
    hasWebCrypto: hasWebCrypto,
    canCompress: canCompress,
    canon: canon,
    randomKey: randomKey,
    encodeSyncCode: encodeSyncCode,
    parseSyncCode: parseSyncCode,
    encodePayload: encodePayload,
    decodePayload: decodePayload,
    fetchRemote: fetchRemote,
    createRemote: createRemote,
    createEngine: createEngine
  };
});
