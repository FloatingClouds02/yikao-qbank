/* 执医刷题 · 云同步三路合并（纯函数，无 DOM 依赖）
 * 浏览器挂到 window.QBankSyncMerge；Node 可通过 module.exports 引入做单元测试。
 *
 * 同步切片（store 的子集，不含 settings / searchHistory / 导入备份）：
 *   history / firstTry / dayFirst / wrong / fav / days / last / lastExam / examHistory / activeExam / redo / redos / redoTrash / mastered / doubts
 *
 * 合并方式：基于「共同祖先 base」的三路合并
 *   - 只有一边相对 base 改动 → 采用改动的一边（删除、重置也能正确传播）
 *   - 两边都改动：计数类相加；记录类取较新；并列时用稳定序列化做确定性决胜（两端结果一致）
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.QBankSyncMerge = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var SYNC_FIELDS = ["history", "firstTry", "dayFirst", "wrong", "fav", "days", "last", "lastExam", "examHistory", "activeExam", "redo", "redos", "redoTrash", "mastered", "doubts"];
  var EXAM_LIMIT = 100;
  var TRASH_LIMIT = 30;

  function isObj(x) { return !!x && typeof x === "object" && !Array.isArray(x); }
  function has(o, k) { return Object.prototype.hasOwnProperty.call(o || {}, k); }
  function num(x, d) { var n = Number(x); return isFinite(n) ? n : (d || 0); }
  function nonNeg(x) { var n = num(x, 0); return n < 0 ? 0 : n; }
  function str(x) { return x == null ? "" : String(x); }
  function clone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }

  /* 与键顺序无关的稳定序列化：用于判等与并列决胜 */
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
  function unionKeys() {
    var set = {};
    for (var i = 0; i < arguments.length; i++) {
      var m = arguments[i];
      if (isObj(m)) Object.keys(m).forEach(function (k) { set[k] = 1; });
    }
    return Object.keys(set);
  }

  function emptySlice() {
    return {
      history: {},
      firstTry: {},
      dayFirst: {},
      wrong: {},
      fav: {},
      days: {},
      last: null,
      lastExam: null,
      examHistory: [],
      activeExam: null,
      redo: null,
      redos: {},
      redoTrash: [],
      mastered: {},
      doubts: {}
    };
  }

  /* ---------------- 归一化 ---------------- */

  function slotKeyOf(r) {
    if (r.key) return String(r.key);
    var f = r.filter || {};
    return str(r.kind) + "|" + str(f.year || "") + "|" + str(f.paper || "") + "|" + str(f.subject || "") + (f.due ? "|due" : "");
  }

  function normalizeRedoRec(rec, fallbackKey) {
    if (!isObj(rec)) return null;
    var o = clone(rec);
    o.key = str(o.key || fallbackKey || "");
    o.kind = str(o.kind || "wrong");
    o.ids = Array.isArray(o.ids) ? o.ids.map(String) : [];
    o.idx = nonNeg(o.idx);
    o.answers = isObj(o.answers) ? o.answers : {};
    o.flags = isObj(o.flags) ? o.flags : {};
    o.revealed = isObj(o.revealed) ? o.revealed : {};
    o.startedAt = num(o.startedAt, 0);
    o.filter = isObj(o.filter) ? o.filter : {};
    if (!o.key) o.key = slotKeyOf(o);
    if (!o.key) return null;
    return o;
  }

  function normalizeRedos(raw) {
    var out = {};
    if (!isObj(raw)) return out;
    Object.keys(raw).forEach(function (k) {
      var rec = normalizeRedoRec(raw[k], k);
      if (!rec) return;
      rec.key = k;
      out[k] = rec;
    });
    return out;
  }

  function deriveRedo(redos) {
    var list = Object.keys(redos || {})
      .map(function (k) { return redos[k]; })
      .filter(function (r) { return r && Array.isArray(r.ids) && r.ids.length; });
    if (!list.length) return null;
    list.sort(function (a, b) {
      var d = num(b.startedAt) - num(a.startedAt);
      if (d !== 0) return d;
      var ka = str(a.key), kb = str(b.key);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    return clone(list[0]);
  }

  function normalizeRedoTrash(list) {
    if (!Array.isArray(list)) return [];
    var map = {};
    list.forEach(function (rec) {
      var r = normalizeRedoRec(rec);
      if (!r) return;
      r.deletedAt = nonNeg(r.deletedAt);
      var prev = map[r.key];
      if (!prev) { map[r.key] = r; return; }
      if (r.deletedAt > prev.deletedAt || (r.deletedAt === prev.deletedAt && canon(r) > canon(prev))) map[r.key] = r;
    });
    var arr = Object.keys(map).map(function (k) { return map[k]; });
    arr.sort(function (a, b) {
      var d = num(b.deletedAt) - num(a.deletedAt);
      if (d !== 0) return d;
      var sa = canon(a), sb = canon(b);
      return sa === sb ? 0 : (sa > sb ? -1 : 1);
    });
    return arr.slice(0, TRASH_LIMIT);
  }

  function normalizeExamHistory(list) {
    if (!Array.isArray(list)) return [];
    var map = {};
    list.forEach(function (e, i) {
      if (!isObj(e)) return;
      var o = clone(e);
      if (!o.id) o.id = "legacy-" + str(o.paperId) + "-" + num(o.submittedAt, num(o.startedAt, i));
      o.id = String(o.id);
      var prev = map[o.id];
      if (!prev) { map[o.id] = o; return; }
      var tn = num(o.submittedAt), tp = num(prev.submittedAt);
      if (tn > tp || (tn === tp && canon(o) > canon(prev))) map[o.id] = o;
    });
    var arr = Object.keys(map).map(function (k) { return map[k]; });
    arr.sort(function (a, b) {
      var d = num(b.submittedAt) - num(a.submittedAt);
      if (d !== 0) return d;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return arr.slice(0, EXAM_LIMIT);
  }

  function normalizeSlice(raw) {
    var s = isObj(raw) ? raw : {};
    var out = emptySlice();

    if (isObj(s.history)) {
      Object.keys(s.history).forEach(function (qid) {
        var h = s.history[qid];
        if (!isObj(h)) return;
        var n = nonNeg(h.n);
        var ok = Math.min(n, nonNeg(h.ok));
        var last = null;
        if (typeof h.last === "number" && isFinite(h.last)) last = h.last;
        else if (typeof h.last === "string") last = h.last;
        var rec = { n: n, ok: ok, last: last, lastOk: !!h.lastOk, ts: nonNeg(h.ts) };
        if (nonNeg(h.ms) > 0) rec.ms = nonNeg(h.ms);
        if (nonNeg(h.msN) > 0) rec.msN = Math.min(n, nonNeg(h.msN));
        if (nonNeg(h.lastMs) > 0) rec.lastMs = nonNeg(h.lastMs);
        out.history[qid] = rec;
      });
    }

    if (isObj(s.firstTry)) {
      Object.keys(s.firstTry).forEach(function (qid) {
        if (typeof s.firstTry[qid] === "boolean") out.firstTry[qid] = s.firstTry[qid];
      });
    }

    if (isObj(s.dayFirst)) {
      Object.keys(s.dayFirst).forEach(function (k) {
        var d = s.dayFirst[k];
        if (!isObj(d)) return;
        var n = nonNeg(d.n);
        out.dayFirst[k] = { n: n, ok: Math.min(n, nonNeg(d.ok)) };
      });
    }

    if (isObj(s.wrong)) {
      Object.keys(s.wrong).forEach(function (qid) {
        var w = s.wrong[qid];
        if (!isObj(w)) return;
        var rec = {
          streak: nonNeg(w.streak),
          last: nonNeg(w.last),
          lastWrong: str(w.lastWrong),
          wrongCount: Math.max(1, nonNeg(w.wrongCount) || 1)
        };
        var cause = str(w.cause).trim();
        if (cause) rec.cause = cause;
        out.wrong[qid] = rec;
      });
    }

    if (isObj(s.mastered)) {
      Object.keys(s.mastered).forEach(function (qid) {
        var m = s.mastered[qid];
        if (!isObj(m)) return;
        var rec = { at: nonNeg(m.at), wrongCount: Math.max(1, nonNeg(m.wrongCount) || 1), lastWrong: str(m.lastWrong) };
        var cause = str(m.cause).trim();
        if (cause) rec.cause = cause;
        out.mastered[qid] = rec;
      });
    }

    if (isObj(s.doubts)) {
      Object.keys(s.doubts).forEach(function (qid) {
        var d = s.doubts[qid];
        if (!isObj(d)) return;
        out.doubts[qid] = { at: nonNeg(d.at) };
      });
    }

    if (isObj(s.fav)) {
      Object.keys(s.fav).forEach(function (qid) { if (s.fav[qid]) out.fav[qid] = true; });
    }

    if (isObj(s.days)) {
      Object.keys(s.days).forEach(function (k) {
        var d = s.days[k];
        if (!isObj(d)) return;
        var n = nonNeg(d.n);
        var rec = { n: n, ok: Math.min(n, nonNeg(d.ok)) };
        if (nonNeg(d.review) > 0) rec.review = nonNeg(d.review);
        if (nonNeg(d.fresh) > 0) rec.fresh = Math.min(n, nonNeg(d.fresh));
        out.days[k] = rec;
      });
    }

    if (isObj(s.last)) {
      var lastRec = {
        paperId: str(s.last.paperId),
        idx: nonNeg(s.last.idx),
        mode: str(s.last.mode || "seq"),
        ts: nonNeg(s.last.ts),
        qid: s.last.qid == null ? null : String(s.last.qid)
      };
      if (s.last.inline) {
        lastRec.inline = true;
        lastRec.slot = str(s.last.slot);
      }
      out.last = lastRec;
    }

    out.lastExam = isObj(s.lastExam) ? clone(s.lastExam) : null;
    out.activeExam = isObj(s.activeExam) ? clone(s.activeExam) : null;
    out.examHistory = normalizeExamHistory(s.examHistory);
    out.redos = normalizeRedos(s.redos);
    out.redoTrash = normalizeRedoTrash(s.redoTrash);
    out.redo = deriveRedo(out.redos);
    return out;
  }

  function sliceFromStore(storeObj) {
    var raw = {};
    if (isObj(storeObj)) SYNC_FIELDS.forEach(function (k) { if (k in storeObj) raw[k] = storeObj[k]; });
    return normalizeSlice(raw);
  }

  /* ---------------- 各字段合并 ---------------- */

  function histTime(h) { return h.ts || (typeof h.last === "number" ? h.last : 0); }

  function deltaNum(cur, base) {
    if (cur == null) return 0;
    var c = nonNeg(cur);
    if (base == null) return c;
    return c - nonNeg(base);
  }

  function combineHistory(base, l, r) {
    var b = base || { n: 0, ok: 0, last: null, lastOk: false, ts: 0 };
    var n = Math.max(0, b.n + (l.n - b.n) + (r.n - b.n));
    var ok = Math.max(0, Math.min(n, b.ok + (l.ok - b.ok) + (r.ok - b.ok)));
    var tl = histTime(l), tr = histTime(r);
    var newer = tl === tr ? (canon(l) >= canon(r) ? l : r) : (tl > tr ? l : r);
    var out = { n: n, ok: ok, last: newer.last, lastOk: !!newer.lastOk, ts: Math.max(b.ts, l.ts, r.ts) };
    if (num(b.ms, 0) || num(l.ms, 0) || num(r.ms, 0)) {
      out.ms = Math.max(0, nonNeg(b.ms) + deltaNum(l.ms, b.ms) + deltaNum(r.ms, b.ms));
    }
    if (num(b.msN, 0) || num(l.msN, 0) || num(r.msN, 0)) {
      out.msN = Math.min(n, Math.max(0, nonNeg(b.msN) + deltaNum(l.msN, b.msN) + deltaNum(r.msN, b.msN)));
    }
    if (num(newer.lastMs, 0) > 0) out.lastMs = nonNeg(newer.lastMs);
    return out;
  }

  function mergeDayFirstMap(bm, lm, rm, outDays) {
    var out = {};
    var zero = { n: 0, ok: 0 };
    unionKeys(bm, lm, rm).forEach(function (k) {
      if (!outDays || !has(outDays, k)) return;
      var b = has(bm, k) ? bm[k] : zero;
      // 旧版本客户端上传的切片没有 dayFirst：该天仍有记录时按“未改动”处理，避免被误删
      var l = has(lm, k) ? lm[k] : (has(bm, k) ? bm[k] : zero);
      var r = has(rm, k) ? rm[k] : (has(bm, k) ? bm[k] : zero);
      var n = Math.max(0, b.n + (l.n - b.n) + (r.n - b.n));
      var ok = Math.max(0, Math.min(n, b.ok + (l.ok - b.ok) + (r.ok - b.ok)));
      out[k] = { n: n, ok: ok };
    });
    return out;
  }

  // 首次作答对错只会从“没有”变为 true/false（或回退时改变）；
  // 两边都有时优先取相对 base 改动的一边，否则取 base，再否则用稳定序列化决胜。
  function mergeFirstTry(bm, lm, rm) {
    var out = {};
    unionKeys(bm, lm, rm).forEach(function (k) {
      var hasB = has(bm, k), hasL = has(lm, k), hasR = has(rm, k);
      var val;
      if (hasL && hasR) {
        if (lm[k] === rm[k]) val = lm[k];
        else {
          var cl = hasB && lm[k] !== bm[k];
          var cr = hasB && rm[k] !== bm[k];
          if (cl && !cr) val = lm[k];
          else if (!cl && cr) val = rm[k];
          else if (hasB && !cl && !cr) val = bm[k];
          else val = canon(lm[k]) >= canon(rm[k]) ? lm[k] : rm[k];
        }
      } else if (hasL || hasR) {
        val = hasL ? lm[k] : rm[k];
      }
      if (val !== undefined) out[k] = val;
    });
    return out;
  }

  function combineDays(base, l, r) {
    var b = base || { n: 0, ok: 0 };
    var n = Math.max(0, b.n + (l.n - b.n) + (r.n - b.n));
    var ok = Math.max(0, Math.min(n, b.ok + (l.ok - b.ok) + (r.ok - b.ok)));
    var out = { n: n, ok: ok };
    if (num(b.review, 0) || num(l.review, 0) || num(r.review, 0)) {
      out.review = Math.max(0, nonNeg(b.review) + deltaNum(l.review, b.review) + deltaNum(r.review, b.review));
    }
    if (num(b.fresh, 0) || num(l.fresh, 0) || num(r.fresh, 0)) {
      out.fresh = Math.min(n, Math.max(0, nonNeg(b.fresh) + deltaNum(l.fresh, b.fresh) + deltaNum(r.fresh, b.fresh)));
    }
    return out;
  }

  function mergeCounterMap(bm, lm, rm, combine) {
    var out = {};
    unionKeys(bm, lm, rm).forEach(function (k) {
      var hasB = has(bm, k), hasL = has(lm, k), hasR = has(rm, k);
      var b = bm[k], l = lm[k], r = rm[k], res;
      if (hasL && hasR) {
        if (!hasB) {
          // 首次同步没有共同祖先：完全相同的记录只算一次，否则两边新增量相加
          res = same(l, r) ? l : combine(null, l, r);
        } else {
          var cl = !same(l, b), cr = !same(r, b);
          if (!cl && !cr) res = b;
          else if (cl && !cr) res = l;
          else if (!cl && cr) res = r;
          // 两边相对 base 都有改动：即使两边改成了相同的值，各自的新增量也要相加
          else res = combine(b, l, r);
        }
      } else if (hasL || hasR) {
        var x = hasL ? l : r;
        if (!hasB) res = x;
        else if (!same(x, b)) res = x; // 改过的记录优先于删除
      }
      if (res !== undefined && res !== null) out[k] = res;
    });
    return out;
  }

  function mergeFav(bm, lm, rm) {
    var out = {};
    unionKeys(bm, lm, rm).forEach(function (k) {
      var hasB = has(bm, k), hasL = has(lm, k), hasR = has(rm, k);
      var keep = false;
      if (hasL && hasR) keep = true;
      else if (hasL || hasR) keep = !hasB; // base 里本来有、一边删了 → 删除生效
      if (keep) out[k] = true;
    });
    return out;
  }

  function newerWrong(a, b) {
    if (a.last !== b.last) return a.last > b.last ? a : b;
    return canon(a) >= canon(b) ? a : b;
  }

  function combineWrong(base, l, r) {
    var b = base || { streak: 0, last: 0, lastWrong: "", wrongCount: 0 };
    var wc = b.wrongCount + (l.wrongCount - b.wrongCount) + (r.wrongCount - b.wrongCount);
    if (!(wc >= 1)) wc = 1;
    var newer = newerWrong(l, r);
    var out = { streak: newer.streak, last: Math.max(l.last, r.last), lastWrong: newer.lastWrong, wrongCount: wc };
    var cause = str(newer.cause || l.cause || r.cause || b.cause).trim();
    if (cause) out.cause = cause;
    return out;
  }

  function mergeTimedMap(bm, lm, rm) {
    var pickNewer = function (a, b) {
      var ta = num(a.at), tb = num(b.at);
      if (ta !== tb) return ta > tb ? a : b;
      return canon(a) >= canon(b) ? a : b;
    };
    var out = {};
    unionKeys(bm, lm, rm).forEach(function (k) {
      var hasB = has(bm, k), hasL = has(lm, k), hasR = has(rm, k);
      var b = bm[k], l = lm[k], r = rm[k], res;
      if (hasL && hasR) {
        if (same(l, r)) res = l;
        else if (!hasB) res = pickNewer(l, r);
        else {
          var cl = !same(l, b), cr = !same(r, b);
          if (cl && !cr) res = l;
          else if (!cl && cr) res = r;
          else if (!cl && !cr) res = b;
          else res = pickNewer(l, r);
        }
      } else if (hasL || hasR) {
        var x = hasL ? l : r;
        if (!hasB) res = x;
        else if (!same(x, b)) res = x;
      }
      if (res) out[k] = clone(res);
    });
    return out;
  }

  function mergeWrong(bm, lm, rm) {
    var out = {};
    unionKeys(bm, lm, rm).forEach(function (k) {
      var hasB = has(bm, k), hasL = has(lm, k), hasR = has(rm, k);
      var b = bm[k], l = lm[k], r = rm[k], res;
      if (hasL && hasR) {
        if (!hasB) {
          res = same(l, r) ? l : combineWrong(null, l, r);
        } else {
          var cl = !same(l, b), cr = !same(r, b);
          if (!cl && !cr) res = b;
          else if (cl && !cr) res = l;
          else if (!cl && cr) res = r;
          else res = combineWrong(b, l, r);
        }
      } else if (hasL || hasR) {
        var x = hasL ? l : r;
        if (!hasB) res = x;
        else if (x.wrongCount > b.wrongCount) res = x; // 出现新的答错，保留
        // 否则是“连续答对移出/清除”的进度，按删除处理
      }
      if (res !== undefined && res !== null) out[k] = res;
    });
    return out;
  }

  function newerExam(a, b) {
    var d = num(a.submittedAt) - num(b.submittedAt);
    if (d !== 0) return d > 0 ? a : b;
    return canon(a) >= canon(b) ? a : b;
  }

  function mergeExamHistory(bs, ls, rs) {
    var bMap = {}, lMap = {}, rMap = {};
    (bs || []).forEach(function (e) { bMap[e.id] = e; });
    (ls || []).forEach(function (e) { lMap[e.id] = e; });
    (rs || []).forEach(function (e) { rMap[e.id] = e; });
    var out = [];
    var ids = {};
    [bMap, lMap, rMap].forEach(function (m) { Object.keys(m).forEach(function (k) { ids[k] = 1; }); });
    Object.keys(ids).forEach(function (id) {
      var hasB = has(bMap, id), hasL = has(lMap, id), hasR = has(rMap, id);
      var b = bMap[id], l = lMap[id], r = rMap[id], res;
      if (hasL && hasR) {
        if (same(l, r)) res = l;
        else if (!hasB) res = newerExam(l, r);
        else {
          var cl = !same(l, b), cr = !same(r, b);
          if (cl && !cr) res = l;
          else if (!cl && cr) res = r;
          else if (!cl && !cr) res = b;
          else res = newerExam(l, r);
        }
      } else if (hasL || hasR) {
        var x = hasL ? l : r;
        if (!hasB) res = x;
        else if (!same(x, b)) res = x;
      }
      if (res) out.push(res);
    });
    out.sort(function (a, b) {
      var d = num(b.submittedAt) - num(a.submittedAt);
      if (d !== 0) return d;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return out.slice(0, EXAM_LIMIT);
  }

  function betterRedo(a, b) {
    var aa = Object.keys(a.answers || {}).length, ab = Object.keys(b.answers || {}).length;
    if (aa !== ab) return aa > ab ? a : b;
    if (num(a.idx) !== num(b.idx)) return num(a.idx) > num(b.idx) ? a : b;
    if (num(a.startedAt) !== num(b.startedAt)) return num(a.startedAt) > num(b.startedAt) ? a : b;
    return canon(a) >= canon(b) ? a : b;
  }

  function mergeRedos(bm, lm, rm) {
    var out = {};
    unionKeys(bm, lm, rm).forEach(function (k) {
      var hasB = has(bm, k), hasL = has(lm, k), hasR = has(rm, k);
      var b = bm[k], l = lm[k], r = rm[k], res;
      if (hasL && hasR) {
        if (same(l, r)) res = l;
        else if (!hasB) res = betterRedo(l, r);
        else {
          var cl = !same(l, b), cr = !same(r, b);
          if (cl && !cr) res = l;
          else if (!cl && cr) res = r;
          else if (!cl && !cr) res = b;
          else res = betterRedo(l, r);
        }
      } else if (hasL || hasR) {
        var x = hasL ? l : r;
        if (!hasB) res = x;
        else if (!same(x, b)) res = x;
      }
      if (res) out[k] = res;
    });
    return out;
  }

  function newerTrash(a, b) {
    if (num(a.deletedAt) !== num(b.deletedAt)) return num(a.deletedAt) > num(b.deletedAt) ? a : b;
    return canon(a) >= canon(b) ? a : b;
  }

  function mergeRedoTrash(bs, ls, rs) {
    var bMap = {}, lMap = {}, rMap = {};
    (bs || []).forEach(function (e) { bMap[e.key] = e; });
    (ls || []).forEach(function (e) { lMap[e.key] = e; });
    (rs || []).forEach(function (e) { rMap[e.key] = e; });
    var out = [];
    var keys = {};
    [bMap, lMap, rMap].forEach(function (m) { Object.keys(m).forEach(function (k) { keys[k] = 1; }); });
    Object.keys(keys).forEach(function (k) {
      var hasB = has(bMap, k), hasL = has(lMap, k), hasR = has(rMap, k);
      var b = bMap[k], l = lMap[k], r = rMap[k], res;
      if (hasL && hasR) {
        if (same(l, r)) res = l;
        else if (!hasB) res = newerTrash(l, r);
        else {
          var cl = !same(l, b), cr = !same(r, b);
          if (cl && !cr) res = l;
          else if (!cl && cr) res = r;
          else if (!cl && !cr) res = b;
          else res = newerTrash(l, r);
        }
      } else if (hasL || hasR) {
        var x = hasL ? l : r;
        if (!hasB) res = x;
        else if (!same(x, b)) res = x;
      }
      if (res) out.push(res);
    });
    out.sort(function (a, b) {
      var d = num(b.deletedAt) - num(a.deletedAt);
      if (d !== 0) return d;
      var sa = canon(a), sb = canon(b);
      return sa === sb ? 0 : (sa > sb ? -1 : 1);
    });
    return out.slice(0, TRASH_LIMIT);
  }

  function newerPointer(x, y) {
    var tx = num(x && x.ts), ty = num(y && y.ts);
    if (tx !== ty) return tx > ty ? x : y;
    return canon(x) >= canon(y) ? x : y;
  }

  function pickActiveExam(x, y) {
    // 一方已交卷/退出（null）而另一方还在改：视为考试已结束
    if (!x || !y) return null;
    var sx = num(x.startedAt), sy = num(y.startedAt);
    if (sx !== sy) return sx > sy ? x : y;
    var dx = num(x.deadline), dy = num(y.deadline);
    if (dx !== dy) return dx > dy ? x : y;
    return canon(x) >= canon(y) ? x : y;
  }

  function mergeAtomic(b, l, r, prefer) {
    if (same(l, r)) return clone(l);
    var cl = !same(l, b), cr = !same(r, b);
    if (cl && !cr) return clone(l);
    if (!cl && cr) return clone(r);
    if (!cl && !cr) return clone(b);
    return clone(prefer(l, r));
  }

  /* base / local / remote 任一可为 null；返回归一化后的合并结果（新对象，不修改入参） */
  function mergeSlice(base, local, remote) {
    var b = normalizeSlice(base);
    var l = normalizeSlice(local);
    var r = normalizeSlice(remote);
    var out = emptySlice();
    out.history = mergeCounterMap(b.history, l.history, r.history, combineHistory);
    out.days = mergeCounterMap(b.days, l.days, r.days, combineDays);
    out.firstTry = mergeFirstTry(b.firstTry, l.firstTry, r.firstTry);
    // 历史记录被重置/删除时，对应的首次对错标记也一起清掉
    Object.keys(out.firstTry).forEach(function (qid) { if (!has(out.history, qid)) delete out.firstTry[qid]; });
    out.dayFirst = mergeDayFirstMap(b.dayFirst, l.dayFirst, r.dayFirst, out.days);
    out.fav = mergeFav(b.fav, l.fav, r.fav);
    out.wrong = mergeWrong(b.wrong, l.wrong, r.wrong);
    out.examHistory = mergeExamHistory(b.examHistory, l.examHistory, r.examHistory);
    out.redos = mergeRedos(b.redos, l.redos, r.redos);
    out.redoTrash = mergeRedoTrash(b.redoTrash, l.redoTrash, r.redoTrash);
    out.mastered = mergeTimedMap(b.mastered, l.mastered, r.mastered);
    out.doubts = mergeTimedMap(b.doubts, l.doubts, r.doubts);
    out.last = mergeAtomic(b.last, l.last, r.last, newerPointer);
    out.lastExam = mergeAtomic(b.lastExam, l.lastExam, r.lastExam, newerPointer);
    out.activeExam = mergeAtomic(b.activeExam, l.activeExam, r.activeExam, pickActiveExam);
    out.redo = deriveRedo(out.redos);
    return out;
  }

  return {
    SYNC_FIELDS: SYNC_FIELDS,
    EXAM_LIMIT: EXAM_LIMIT,
    TRASH_LIMIT: TRASH_LIMIT,
    emptySlice: emptySlice,
    normalizeSlice: normalizeSlice,
    sliceFromStore: sliceFromStore,
    mergeSlice: mergeSlice,
    canon: canon,
    same: same
  };
});
