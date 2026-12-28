/* 执医刷题 · offline study app */
(() => {
  "use strict";

  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));
  const view = $("#view");
  const INDEX = (window.QB_INDEX && window.QB_INDEX.papers) || [];
  const TOTAL_Q = INDEX.reduce((s, p) => s + (p.count || 0), 0);
  const PAPERS = window.QB_PAPERS || (window.QB_PAPERS = {});
  const LS_KEY = "qb.v1";
  const LS_BAK_KEY = "qb.v1.bak";
  const SYNC_CFG_KEY = "qb.sync.v1";
  const SYNC_BASE_KEY = "qb.syncBase.v1"; // 旧版单独存放的同步基线；现迁移进 qb.v1 内原子保存
  const SYNC_BASE_FIELD = "__syncBase"; // qb.v1 内与 store 一起保存的同步基线（不进入 store 对象/导出/同步切片）
  const SYNC_DEVICE_KEY = "qb.device.v1";
  const SYNC_THROTTLE_KEY = "qb.syncThrottle.v1";
  // 同步频率控制：防止频繁请求 GitHub Gist 触发次级限流、临时禁用 Token。
  // 本机进度仍在每次答题时立即写入 localStorage；这里只限制向云端发请求的节奏。
  const SYNC_MIN_INTERVAL_MS = 60 * 1000; // 两次自动同步实际网络请求的最小间隔
  const SYNC_DEBOUNCE_MS = 10 * 1000; // 本地修改后等待合并连续答题的最短时间
  const SYNC_POLL_INTERVAL_MS = 2 * 60 * 1000; // 无本地修改时轮询拉取的最短间隔
  const APP_VERSION = Object.assign({ version: "dev", builtAt: "", note: "" }, window.QB_VERSION || {});
  // 在线版地址：单文件版 / 本地 file:// 打开时也向这个地址检查更新
  const UPDATE_REMOTE_BASE = "https://floatingclouds02.github.io/yikao-qbank/";
  const UPDATE_CHECK_INTERVAL = 30 * 60 * 1000;
  const SYNC_MERGE = window.QBankSyncMerge || null;
  const SYNC_LIB = window.QBankSync || null;
  const esc = (s) =>
    String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const bold = (s) => esc(s).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const tableHtml = (tb) => {
    const head = (tb.head || []).map((c) => `<th>${bold(c)}</th>`).join("");
    const rows = (tb.rows || []).map((r) => `<tr>${r.map((c) => `<td>${bold(c)}</td>`).join("")}</tr>`).join("");
    return `<div class="qtable-wrap"><table class="qtable">${head ? `<thead><tr>${head}</tr></thead>` : ""}<tbody>${rows}</tbody></table></div>`;
  };
  // 表格占位符 [[TABLE]] 按域 (shared/stem/explain) 顺序消费 q.tables 中 at 匹配的表
  const fmt = (s, tables, at) => {
    let t = bold(s);
    const list = (tables || []).filter((tb) => (tb.at || "explain") === at);
    let i = 0;
    t = t.replace(/\[\[TABLE\]\]/g, () => (i < list.length ? tableHtml(list[i++]) : ""));
    return t;
  };
  const qImageHtml = (q) => (q.image ? `<img class="qimg" src="${esc(q.image)}" alt="原卷配图" data-full="${esc(q.image)}" loading="lazy">` : "");

  /* ---------------- store ---------------- */
  const fresh = () => ({
    history: {},
    firstTry: {},
    dayFirst: {},
    wrong: {},
    fav: {},
    days: {},
    last: null,
    lastExam: null,
    examHistory: [],
    redo: null,
    redos: {},
    redoTrash: [],
    mastered: {},
    doubts: {},
    searchHistory: [],
    settings: {
      theme: "auto", fontScale: 1, dailyGoal: 50, shuffleOptions: true,
      dailyReviewCap: 30, autoNextCorrect: false,
      accExcludeRedo: false, accTrendGran: "day",
      smartRandom: true,
      autoUpdateCheck: true,
      randomPractice: { count: 30, onlyNew: false, years: [], units: [] },
      subjectPractice: {},
      casesPractice: {
        shared: { count: 20, onlyNew: false, years: [], units: [] },
        a34: { count: 20, onlyNew: false, years: [], units: [] },
      },
    },
  });

  // settings 是嵌套对象，浅合并会让新增的默认项（如 dailyGoal）丢失
  const hydrateStore = (parsed) => {
    const base = fresh();
    const merged = Object.assign(base, parsed || {});
    merged.settings = Object.assign(base.settings, (parsed && parsed.settings) || {});
    // 笔记功能已移除：旧存档/旧备份里的 notes 不再保留
    delete merged.notes;
    return merged;
  };

  // 云同步运行时状态（save() 里会调用 scheduleSync，因此提前声明）
  let syncCfg = null;
  let syncStatus = { state: "idle" };
  let syncEngine = null;
  let syncTimer = null;
  let syncLastAttempt = 0;
  let syncPendingSince = 0; // 首个未推送本地修改的时间
  let syncDirtyAt = 0; // 最近一次未推送本地修改的时间
  let syncCooldownUntil = 0; // 限流/失败退避暂停截止时间（与 qb.syncThrottle.v1 持久化，刷新页面不绕过）
  let syncApplying = false;
  let syncTab = "create";
  let restoredFromBackup = false;

  let store = fresh();
  // 同步基线必须与 store 存在同一个 localStorage 键里一起原子写入：
  // 否则手机端重载/存储写入异常时可能出现 base 已更新而 qb.v1 还是旧进度，
  // 三路合并就会把旧进度里缺少的记录误判为“本机删除”，把电脑上的进展覆盖掉。
  let syncBaseState = null;
  let syncBaseNeedsFlush = false;
  const takeEmbeddedBase = (obj) => {
    if (obj && typeof obj === "object" && !Array.isArray(obj) && Object.prototype.hasOwnProperty.call(obj, SYNC_BASE_FIELD)) {
      const b = obj[SYNC_BASE_FIELD];
      syncBaseState = b && typeof b === "object" && !Array.isArray(b) ? b : null;
      delete obj[SYNC_BASE_FIELD];
      return true;
    }
    return false;
  };
  const storeJsonWithBase = () => {
    const raw = JSON.stringify(store);
    if (!syncBaseState) return raw;
    return `{"${SYNC_BASE_FIELD}":${JSON.stringify(syncBaseState)},${raw.slice(1)}`;
  };
  let storeLoaded = false;
  let baseEmbedded = false;
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        baseEmbedded = takeEmbeddedBase(parsed);
        store = hydrateStore(parsed);
        storeLoaded = true;
        // 每次成功加载后留一份最近可用的备份
        try { localStorage.setItem(LS_BAK_KEY, raw); } catch (e0) { /* ignore quota */ }
      } catch (parseErr) {
        // 主存档损坏：尝试回退到最近一次成功加载的备份，避免直接重置并覆盖
        try {
          const bak = localStorage.getItem(LS_BAK_KEY);
          if (bak) {
            const parsed = JSON.parse(bak);
            baseEmbedded = takeEmbeddedBase(parsed);
            store = hydrateStore(parsed);
            storeLoaded = true;
            restoredFromBackup = true;
          }
        } catch (e1) { /* ignore */ }
      }
    }
    // 旧版把基线单独放在 qb.syncBase.v1：只在确实读到了旧存档时迁移，避免空存档配上旧基线反而删记录
    if (storeLoaded && !baseEmbedded) {
      try {
        const legacyBase = localStorage.getItem(SYNC_BASE_KEY);
        if (legacyBase) {
          const b = JSON.parse(legacyBase);
          syncBaseState = b && typeof b === "object" && !Array.isArray(b) ? b : null;
          syncBaseNeedsFlush = !!syncBaseState;
        }
      } catch (e2) { syncBaseState = null; }
    }
  } catch (e) {
    console.warn("storage unavailable", e);
  }
  const save = () => {
    try {
      localStorage.setItem(LS_KEY, storeJsonWithBase());
      // 新格式已把基线嵌入 qb.v1，旧键不再保留，避免旧标签页/旧缓存写入造成两份基线不一致
      try { localStorage.removeItem(SYNC_BASE_KEY); } catch (e0) { /* ignore */ }
      syncBaseNeedsFlush = false;
      if (save._failed) {
        save._failed = false;
        toast("存储已恢复，进度可以正常保存了");
      }
      scheduleSync();
      return true;
    } catch (e) {
      if (!save._failed) {
        save._failed = true;
        toast("保存失败：浏览器存储空间已满，请在设置页导出进度后清理旧记录", {
          label: "去设置",
          duration: 12000,
          onClick: () => (location.hash = "#/settings"),
        });
      }
      return false;
    }
  };
  if (syncBaseNeedsFlush) save();

  // give older exam-history records a stable id
  let migratedExam = false;
  store.examHistory = (store.examHistory || []).map((r, i) => {
    if (r.id) return r;
    migratedExam = true;
    return { ...r, id: `${r.submittedAt || Date.now()}-${i}` };
  });
  if (migratedExam) save();

  // migrate the old single redo slot into per-kind/per-filter slots
  let migratedRedo = false;
  store.redos = store.redos || {};
  if (store.redo && store.redo.kind && Array.isArray(store.redo.ids) && store.redo.ids.length) {
    const key = redoSlotKey(store.redo.kind, store.redo.filter);
    if (!store.redos[key]) {
      store.redos[key] = Object.assign({ key }, store.redo);
      migratedRedo = true;
    }
  }
  if (!store.redo && Object.keys(store.redos).length) {
    store.redo = Object.values(store.redos).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0];
    migratedRedo = true;
  }
  if (migratedRedo) save();
  const MAX_DAILY_GOAL = 999;
  const todayKey = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  // 每日目标只统计新题（未做过的题）；旧题作答仍记在 day.n 中，用 n - fresh 得到旧题量
  function dayCounts(k = todayKey()) {
    const day = store.days[k] || {};
    const total = Math.max(0, Number(day.n) || 0);
    const fresh = Math.min(total, Math.max(0, Number(day.fresh) || 0));
    return {
      total,
      fresh,
      old: Math.max(0, total - fresh),
      review: Math.max(0, Number(day.review) || 0),
    };
  }
  function parseDailyGoal(raw) {
    const s = String(raw == null ? "" : raw).trim();
    if (!s) return 0;
    const n = Math.floor(Number(s));
    return Number.isFinite(n) && n >= 1 && n <= MAX_DAILY_GOAL ? n : 0;
  }
  function currentDailyGoal() {
    return Math.max(1, Math.min(MAX_DAILY_GOAL, Math.floor(Number(store.settings.dailyGoal) || 50)));
  }
  // 旧存档的今日记录没有 fresh：按「只答过一次且最近作答在今天」保守回填，避免更新后今日新题数清零
  (function backfillTodayFresh() {
    store.days = store.days || {};
    const day = store.days[todayKey()];
    if (!day || day.fresh != null) return;
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const startMs = start.getTime();
    let fresh = 0;
    for (const h of Object.values(store.history || {})) {
      if (h && Number(h.n) === 1 && (Number(h.ts) || 0) >= startMs) fresh++;
    }
    day.fresh = Math.min(Math.max(0, Number(day.n) || 0), fresh);
    save();
  })();

  /* ---------------- accuracy helpers (不计重做 / 各时间段正确率) ---------------- */
  // 旧存档没有逐题「首次作答对错」字段，按已有次数/对错推断回填：
  // 全对 → 首次答对；全错 → 首次答错；n=2 对 1 次可由最近一次精确推出；
  // 其余多次作答且有对有错的情况，按「首次答错、之后重做逐渐答对」估计。
  function legacyFirstOk(h) {
    const n = Math.max(0, Number(h && h.n) || 0);
    const ok = Math.min(n, Math.max(0, Number(h && h.ok) || 0));
    if (!n || !ok) return false;
    if (ok >= n) return true;
    return !h.lastOk;
  }
  function ensureAccuracyMaps() {
    if (!store.firstTry || typeof store.firstTry !== "object" || Array.isArray(store.firstTry)) store.firstTry = {};
    if (!store.dayFirst || typeof store.dayFirst !== "object" || Array.isArray(store.dayFirst)) store.dayFirst = {};
  }
  function accExcludeRedo() {
    return !!(store.settings && store.settings.accExcludeRedo === true);
  }
  function firstOkOf(id) {
    const h = store.history && store.history[id];
    if (!h || !(Number(h.n) > 0)) return false;
    const v = store.firstTry && store.firstTry[id];
    return typeof v === "boolean" ? v : legacyFirstOk(h);
  }
  function dayFirstOf(key, day) {
    const n = Math.max(0, Number(day && day.n) || 0);
    const ok = Math.min(n, Math.max(0, Number(day && day.ok) || 0));
    const df = store.dayFirst && store.dayFirst[key];
    if (df && Number.isFinite(Number(df.n))) {
      const fn = Math.min(n, Math.max(0, Math.floor(Number(df.n))));
      const fok = Math.min(fn, Math.max(0, Number(df.ok) || 0));
      return { n: fn, ok: fok };
    }
    const freshRaw = day && day.fresh != null ? Number(day.fresh) : n;
    const fn = Math.min(n, Math.max(0, Number.isFinite(freshRaw) ? freshRaw : n));
    return { n: fn, ok: n ? Math.min(fn, Math.round((fn * ok) / n)) : 0 };
  }
  // 回填旧存档缺失的首次作答记录（独立存放，不改变 history / days 原有字段）
  function backfillAccuracyMaps() {
    ensureAccuracyMaps();
    let changed = false;
    for (const [id, h] of Object.entries(store.history || {})) {
      if (!h || !(Number(h.n) > 0)) continue;
      if (typeof store.firstTry[id] !== "boolean") {
        store.firstTry[id] = legacyFirstOk(h);
        changed = true;
      }
    }
    for (const [k, d] of Object.entries(store.days || {})) {
      if (!d || !(Number(d.n) > 0)) continue;
      if (!store.dayFirst[k] || !Number.isFinite(Number(store.dayFirst[k].n))) {
        const n = Math.max(0, Number(d.n) || 0);
        const ok = Math.min(n, Math.max(0, Number(d.ok) || 0));
        const freshRaw = d.fresh != null ? Number(d.fresh) : n;
        const fn = Math.min(n, Math.max(0, Number.isFinite(freshRaw) ? freshRaw : n));
        store.dayFirst[k] = { n: fn, ok: n ? Math.min(fn, Math.round((fn * ok) / n)) : 0 };
        changed = true;
      }
    }
    return changed;
  }
  if (backfillAccuracyMaps()) save();
  function currentStreak() {
    let streak = 0;
    for (let i = 0; i < 400; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      if (store.days[k] && store.days[k].n > 0) streak++;
      else if (i === 0) continue; // 今天还没做，连续天数先看昨天起
      else break;
    }
    return streak;
  }

  function recordAnswer(q, choice, correct, durationMs) {
    const now = Date.now();
    ensureAccuracyMaps();
    const prevWrong = store.wrong[q.id];
    // 保存本次作答前的状态，供「点错了，本题不计入错题」回退本次作答
    const prevWrongCopy = prevWrong ? Object.assign({}, prevWrong) : null;
    const prevHistoryCopy = store.history[q.id] ? Object.assign({}, store.history[q.id]) : null;
    const prevMasteredCopy = store.mastered && store.mastered[q.id] ? Object.assign({}, store.mastered[q.id]) : null;
    const prevFirstTry = Object.prototype.hasOwnProperty.call(store.firstTry, q.id) ? store.firstTry[q.id] : undefined;
    const wasDue = !!prevWrong && isWrongDue(prevWrong, now);
    const h = store.history[q.id] || { n: 0, ok: 0 };
    const hadAttempts = Number(h.n) > 0;
    const isFirstAttempt = !hadAttempts;
    const isNewQ = !hadAttempts && !prevWrong;
    if (isFirstAttempt) {
      store.firstTry[q.id] = !!correct;
    } else if (typeof store.firstTry[q.id] !== "boolean") {
      // 旧记录补全：在更新 n / ok 之前按旧数据冻结首次对错估计值
      store.firstTry[q.id] = legacyFirstOk(h);
    }
    h.n += 1;
    if (correct) h.ok += 1;
    h.last = choice;
    h.lastOk = correct;
    h.ts = now;
    if (durationMs != null) {
      const d = Math.max(1, Math.min(600000, Math.round(Number(durationMs) || 0)));
      h.ms = (Number(h.ms) || 0) + d;
      h.msN = (Number(h.msN) || 0) + 1;
      h.lastMs = d;
    }
    store.history[q.id] = h;

    if (correct) {
      if (store.wrong[q.id]) {
        const w = store.wrong[q.id];
        w.streak = (w.streak || 0) + 1;
        w.last = now;
        if (w.streak >= 2) {
          store.mastered = store.mastered || {};
          const arc = {
            at: now,
            wrongCount: w.wrongCount || 1,
            lastWrong: w.lastWrong || "",
          };
          if (w.cause) arc.cause = w.cause;
          store.mastered[q.id] = arc;
          delete store.wrong[q.id];
        }
      }
    } else {
      // 保留错误次数、最近错选与最近答错时间：错题本排序和遗忘曲线复习要用
      const prev = store.wrong[q.id];
      const rec = {
        streak: 0,
        last: now,
        lastWrong: choice || "",
        wrongCount: prev ? (prev.wrongCount || 1) + 1 : 1,
      };
      if (prev && prev.cause) rec.cause = prev.cause;
      store.wrong[q.id] = rec;
      if (store.mastered && store.mastered[q.id]) delete store.mastered[q.id];
    }

    const dk = todayKey();
    const day = store.days[dk] || { n: 0, ok: 0, fresh: 0 };
    let df = store.dayFirst[dk];
    if (!df || !Number.isFinite(Number(df.n))) {
      // 兜底：当天已有旧记录但没有首次作答统计时，先补齐基线再累加
      const baseN = Math.max(0, Number(day.n) || 0);
      const baseOk = Math.min(baseN, Math.max(0, Number(day.ok) || 0));
      if (baseN > 0) {
        const freshRaw = day.fresh != null ? Number(day.fresh) : baseN;
        const fn = Math.min(baseN, Math.max(0, Number.isFinite(freshRaw) ? freshRaw : baseN));
        df = { n: fn, ok: Math.min(fn, Math.round((fn * baseOk) / baseN)) };
      } else {
        df = { n: 0, ok: 0 };
      }
      store.dayFirst[dk] = df;
    }
    day.n = (Number(day.n) || 0) + 1;
    if (correct) day.ok = (Number(day.ok) || 0) + 1;
    if (isNewQ) day.fresh = (Number(day.fresh) || 0) + 1;
    if (wasDue) day.review = (Number(day.review) || 0) + 1;
    store.days[dk] = day;
    if (isFirstAttempt) {
      df.n = (Number(df.n) || 0) + 1;
      if (correct) df.ok = (Number(df.ok) || 0) + 1;
    }
    df.ok = Math.min(df.n, Math.max(0, Number(df.ok) || 0));
    save();
    return {
      attemptTs: now,
      dayKey: dk,
      freshAdd: isNewQ ? 1 : 0,
      reviewAdd: wasDue ? 1 : 0,
      firstAdd: isFirstAttempt ? 1 : 0,
      firstOkAdd: isFirstAttempt && correct ? 1 : 0,
      prevFirstTry,
      prevHistory: prevHistoryCopy,
      prevWrong: prevWrongCopy,
      prevMastered: prevMasteredCopy,
    };
  }

  // 取本题仍可回退的误点凭据：仅当存档里仍是这次误点留下的作答结果时才有效，
  // 避免在别的练习里重新答过本题后，从旧练习里点「点错了」覆盖新的作答记录。
  function misclickSnapOf(q, s) {
    const snap = s && s.misclick && s.misclick[q.id];
    if (!snap) return null;
    const h = store.history[q.id];
    const w = store.wrong[q.id];
    if (!h || h.ts !== snap.attemptTs || h.lastOk !== false || !w || w.last !== snap.attemptTs) return null;
    const expectCount = snap.prevWrong ? (Number(snap.prevWrong.wrongCount) || 1) + 1 : 1;
    if ((Number(w.wrongCount) || 1) !== expectCount) return null;
    return snap;
  }

  // 「点错了，本题不计入错题」：撤销本题本次作答，恢复作答前的历史/错题/已攻克记录，
  // 扣掉本次贡献的今日计数，并让题目回到未作答状态，方便重新选择。
  function undoWrongAttempt(q, s) {
    const snap = misclickSnapOf(q, s);
    if (!snap) return false;
    delete s.misclick[q.id];
    if (snap.prevHistory) store.history[q.id] = Object.assign({}, snap.prevHistory);
    else delete store.history[q.id];
    ensureAccuracyMaps();
    if (snap.prevFirstTry === undefined) delete store.firstTry[q.id];
    else store.firstTry[q.id] = snap.prevFirstTry;
    if (snap.prevWrong) store.wrong[q.id] = Object.assign({}, snap.prevWrong);
    else delete store.wrong[q.id];
    if (snap.prevMastered) {
      store.mastered = store.mastered || {};
      store.mastered[q.id] = Object.assign({}, snap.prevMastered);
    } else if (store.mastered) {
      delete store.mastered[q.id];
    }
    const day = store.days[snap.dayKey];
    if (day) {
      day.n = Math.max(0, (Number(day.n) || 0) - 1);
      if (snap.freshAdd) day.fresh = Math.min(day.n, Math.max(0, (Number(day.fresh) || 0) - snap.freshAdd));
      if (snap.reviewAdd) day.review = Math.max(0, (Number(day.review) || 0) - snap.reviewAdd);
      const df = store.dayFirst && store.dayFirst[snap.dayKey];
      if (df) {
        df.n = Math.max(0, (Number(df.n) || 0) - (snap.firstAdd || 0));
        df.ok = Math.min(df.n, Math.max(0, (Number(df.ok) || 0) - (snap.firstOkAdd || 0)));
      }
      if (!day.n && !(Number(day.ok) || 0) && !(Number(day.fresh) || 0) && !(Number(day.review) || 0)) {
        delete store.days[snap.dayKey];
        if (store.dayFirst) delete store.dayFirst[snap.dayKey];
      }
    } else if (store.dayFirst && snap.firstAdd) {
      const df = store.dayFirst[snap.dayKey];
      if (df) {
        df.n = Math.max(0, (Number(df.n) || 0) - snap.firstAdd);
        df.ok = Math.min(df.n, Math.max(0, (Number(df.ok) || 0) - (snap.firstOkAdd || 0)));
      }
    }
    delete s.answers[q.id];
    if (s.revealed) delete s.revealed[q.id];
    if (s.timed) delete s.timed[q.id];
    s.qShown = { id: q.id, at: Date.now() };
    save();
    saveRedo();
    return true;
  }

  /* ---------------- theme ---------------- */
  const prefersDark = () => {
    try {
      return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    } catch (e) {
      return false;
    }
  };
  function applyTheme() {
    // theme 为 "auto" 时跟随系统；旧存档没有该字段，默认也走 auto
    const pref = store.settings.theme || "auto";
    const t = pref === "auto" ? (prefersDark() ? "dark" : "light") : pref === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = t;
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "dark" ? "#101413" : "#0f766e");
  }
  function applyFontScale() {
    const s = Number(store.settings.fontScale) || 1;
    document.documentElement.style.setProperty("--font-scale", String(Math.min(1.3, Math.max(0.9, s))));
  }
  applyTheme();
  applyFontScale();
  $("#themeBtn").addEventListener("click", () => {
    // auto → dark → light → auto
    const cur = store.settings.theme || "auto";
    store.settings.theme = cur === "auto" ? "dark" : cur === "dark" ? "light" : "auto";
    applyTheme();
    save();
    toast(store.settings.theme === "auto" ? "已跟随系统外观" : store.settings.theme === "dark" ? "已切换深色模式" : "已切换浅色模式");
  });
  try {
    const mq = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
    if (mq) {
      const onChange = () => {
        if ((store.settings.theme || "auto") === "auto") applyTheme();
      };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }
  } catch (e) {
    /* 老浏览器忽略 */
  }
  $("#searchBtn").addEventListener("click", () => {
    location.hash = "#/search";
    setTimeout(() => {
      const q = $("#q");
      if (q) q.focus();
    }, 80);
  });
  $("#settingsBtn").addEventListener("click", () => (location.hash = "#/settings"));

  function auxToastEl() {
    let el = $("#toastAux");
    if (!el) {
      el = document.createElement("div");
      el.id = "toastAux";
      el.className = "toast toast-aux";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    return el;
  }

  function toast(msg, action) {
    const main = $("#toast");
    const useMain = !!action || !toast._activeUndo;
    const el = useMain ? main : auxToastEl();
    el.textContent = "";
    const text = document.createElement("span");
    text.textContent = msg;
    el.appendChild(text);
    if (useMain) clearTimeout(toast._t);
    else clearTimeout(toast._auxT);
    let delay = 1900;
    if (action) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action";
      btn.textContent = action.label || "撤销";
      btn.addEventListener("click", () => {
        clearTimeout(toast._t);
        el.classList.remove("show");
        el.style.pointerEvents = "none";
        toast._activeUndo = false;
        action.onClick();
      });
      el.appendChild(btn);
      delay = action.duration || 8000;
    }
    el.style.pointerEvents = action ? "auto" : "none";
    el.classList.add("show");
    const hide = () => {
      el.classList.remove("show");
      el.style.pointerEvents = "none";
      if (action) toast._activeUndo = false;
      if (action && action.onExpire) action.onExpire();
    };
    if (useMain) {
      toast._activeUndo = !!action;
      toast._t = setTimeout(hide, delay);
    } else {
      toast._auxT = setTimeout(hide, delay);
    }
  }

  const UNDO_KEY = "qb.undoRedo.v1";
  function persistPendingUndo(rec) {
    const raw = JSON.stringify(rec);
    try {
      localStorage.setItem(UNDO_KEY, raw);
    } catch (e) {
      try {
        sessionStorage.setItem(UNDO_KEY, raw);
      } catch (e2) {
        /* storage unavailable */
      }
    }
  }
  function clearPendingUndo(id) {
    try {
      if (!id) {
        localStorage.removeItem(UNDO_KEY);
      } else {
        const raw = localStorage.getItem(UNDO_KEY);
        if (raw) {
          let cur = null;
          try {
            cur = JSON.parse(raw);
          } catch (e) {
            /* malformed */
          }
          if (!cur || !cur.id || cur.id === id) localStorage.removeItem(UNDO_KEY);
        }
      }
    } catch (e) {
      /* storage unavailable */
    }
    try {
      sessionStorage.removeItem(UNDO_KEY);
    } catch (e) {
      /* storage unavailable */
    }
  }
  function readPendingUndo() {
    let raw = null;
    try {
      raw = localStorage.getItem(UNDO_KEY) || sessionStorage.getItem(UNDO_KEY);
    } catch (e) {
      return null;
    }
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }
  function hideUndoToast() {
    if (!toast._activeUndo) return;
    clearTimeout(toast._t);
    const el = $("#toast");
    el.classList.remove("show");
    el.style.pointerEvents = "none";
    toast._activeUndo = false;
    toast._undoRec = null;
  }
  function clearPendingUndoForKeys(keys) {
    const set = new Set(keys || []);
    const stored = readPendingUndo();
    const active = toast._undoRec;
    const hasKey = (rec) => rec && rec.snapshot && Object.keys(rec.snapshot).some((k) => set.has(k));
    if (!hasKey(stored) && !hasKey(active)) return false;
    clearPendingUndo(stored ? stored.id : active ? active.id : null);
    hideUndoToast();
    return true;
  }
  function showUndoToast(rec, persist = true) {
    if (!rec || !rec.expiresAt || !rec.snapshot) return;
    const remaining = rec.expiresAt - Date.now();
    if (remaining <= 0) {
      clearPendingUndo(rec.id);
      return;
    }
    if (!rec.id) rec.id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (persist) persistPendingUndo(rec);
    toast._undoRec = rec;
    toast(rec.message, {
      label: "撤销",
      duration: remaining,
      onExpire: () => {
        if (toast._undoRec === rec) toast._undoRec = null;
        clearPendingUndo(rec.id);
      },
      onClick: () => {
        if (toast._undoRec === rec) toast._undoRec = null;
        clearPendingUndo(rec.id);
        restoreRedoSnapshot(rec.snapshot, rec.selectionKeys || []);
        toast(rec.restoreMessage || "已恢复未完成练习");
      },
    });
  }
  function resumePendingUndo() {
    let rec = null;
    try {
      let raw = localStorage.getItem(UNDO_KEY);
      if (!raw) {
        raw = sessionStorage.getItem(UNDO_KEY);
        if (raw) {
          sessionStorage.removeItem(UNDO_KEY);
          localStorage.setItem(UNDO_KEY, raw);
        }
      }
      if (raw) rec = JSON.parse(raw);
    } catch (e) {
      /* ignore */
    }
    if (!rec) return;
    if (!rec.expiresAt || rec.expiresAt <= Date.now() || !rec.snapshot) {
      clearPendingUndo(rec.id);
      return;
    }
    showUndoToast(rec);
  }

  window.addEventListener("storage", (e) => {
    if (e.key !== UNDO_KEY) return;
    if (!e.newValue) {
      hideUndoToast();
      return;
    }
    let rec = null;
    try {
      rec = JSON.parse(e.newValue);
    } catch (err) {
      return;
    }
    if (!rec || !rec.expiresAt || rec.expiresAt <= Date.now() || !rec.snapshot) return;
    showUndoToast(rec, false);
  });

  window.addEventListener("storage", (e) => {
    if (e.key !== LS_KEY || !e.newValue) return;
    try {
      store = hydrateStore(JSON.parse(e.newValue));
      backfillAccuracyMaps();
    } catch (err) {
      return;
    }
    applyTheme();
    applyFontScale();
    const h = location.hash;
    if (!h || h.startsWith("#/home")) renderHome();
    else if (h.startsWith("#/wrong")) renderCollection("wrong");
    else if (h.startsWith("#/fav")) renderCollection("fav");
    else if (h.startsWith("#/mastered")) renderMastered();
    else if (h.startsWith("#/doubts")) renderDoubts();
    else if (h.startsWith("#/stats")) renderStats();
    else if (h.startsWith("#/trash")) renderTrash();
    else if (h.startsWith("#/settings") && !$("#modalRoot").children.length && !(document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName))) renderSettings();
  });

  // 同一浏览器的其他标签页开启/关闭/更新了云同步配置（或同步节流时间戳）
  window.addEventListener("storage", (e) => {
    if (e.key === SYNC_THROTTLE_KEY) {
      loadSyncThrottle();
      if (syncPendingSince) scheduleSync();
      return;
    }
    if (e.key !== SYNC_CFG_KEY) return;
    syncCfg = loadSyncConfig();
    if (syncCfg && syncCfg.lastSyncAt) syncLastAttempt = Math.max(syncLastAttempt, syncCfg.lastSyncAt);
    updateSyncDot();
    if (location.hash.startsWith("#/settings") && !$("#modalRoot").children.length && !(document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName))) renderSettings();
    else updateSyncPanelDom();
  });

  // 方括号开头为原占位注释
  let modalPrevFocus = null;
  function modal(html, onMount) {
    const root = $("#modalRoot");
    modalPrevFocus = document.activeElement;
    root.innerHTML = `<div class="modal-mask"><div class="modal" role="dialog" aria-modal="true" tabindex="-1">${html}</div></div>`;
    const mask = root.firstElementChild;
    const box = mask.firstElementChild;
    const close = () => {
      root.innerHTML = "";
      document.removeEventListener("keydown", onKey, true);
      const back = modalPrevFocus;
      modalPrevFocus = null;
      if (back && back.isConnected && typeof back.focus === "function") {
        try { back.focus(); } catch (e) { /* ignore */ }
      }
    };
    const focusables = () =>
      $$('button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])', box)
        .filter((el) => el.offsetParent !== null || el === document.activeElement);
    // Esc 关闭；Tab 在弹窗内循环，避免焦点跑回背景页面
    const onKey = (e) => {
      if (!root.firstElementChild) return;
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== "Tab") return;
      const list = focusables();
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    mask.addEventListener("click", (e) => {
      if (e.target === mask) close();
    });
    $$("[data-close]", root).forEach((btn) => btn.addEventListener("click", close));
    if (onMount) onMount(root, close);
    const inits = focusables().filter((el) => !el.hasAttribute("data-close"));
    (inits[0] || box).focus();
    return close;
  }

  function showImage(src) {
    modal(
      `<h3>原卷配图</h3><img class="qimg-full" src="${esc(src)}" alt="原卷配图"><div class="modal-actions"><button class="btn" data-close>关闭</button></div>`,
      null
    );
  }
  document.addEventListener("click", (e) => {
    const img = e.target && e.target.closest ? e.target.closest(".qimg") : null;
    if (img) showImage(img.dataset.full || img.src);
  });

  /* ---------------- data loading ---------------- */
  const loading = {};
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error("加载失败：" + src));
      document.head.appendChild(s);
    });
  }
  function loadPaper(id) {
    if (PAPERS[id]) return Promise.resolve(PAPERS[id]);
    if (loading[id]) return loading[id];
    loading[id] = loadScript(`data/${id}.js`).then(() => {
      if (!PAPERS[id]) throw new Error("题库数据缺失：" + id);
      return PAPERS[id];
    });
    return loading[id];
  }
  async function loadPapers(ids) {
    await Promise.all([...new Set(ids)].map(loadPaper));
  }
  const paperOf = (qid) => qid.replace(/-\d+$/, "");
  const paperMetaOf = (qid) => INDEX.find((p) => p.id === paperOf(qid)) || {};

  const SUBJECT_GROUPS = [
    { name: "基础医学", subjects: ["基础医学", "生理", "病理", "药理", "生化", "解剖", "免疫", "微生物"] },
    {
      name: "临床系统",
      subjects: [
        "循环", "呼吸", "消化", "泌尿", "血液", "内分泌", "神经", "神经外科", "精神",
        "风湿", "外科", "儿科", "妇产", "传染病", "中医", "运动系统", "内科综合", "其他系统", "其他",
      ],
    },
    { name: "预防医学", subjects: ["预防", "预防综合"] },
    { name: "人文医学", subjects: ["医学人文", "医学心理", "医学伦理", "卫生法"] },
    { name: "未归类", subjects: ["未标注"] },
  ];
  const SUBJECT_MAP = {
    "基础-生理": "生理", "生理": "生理",
    "基础-病理": "病理", "病理": "病理",
    "基础-药理": "药理", "基础-生化": "生化",
    "基础-解剖": "解剖", "解剖": "解剖",
    "基础-免疫": "免疫", "免疫": "免疫",
    "微生物": "微生物", "基础医学": "基础医学",
    "循环": "循环", "呼吸": "呼吸", "呼吸/胸外科": "呼吸",
    "消化": "消化", "消化内+外": "消化",
    "泌尿": "泌尿", "血液": "血液", "内分泌": "内分泌",
    "神经": "神经", "其他-神经": "神经", "神外": "神经外科",
    "精神": "精神", "风湿": "风湿", "外科": "外科",
    "儿科": "儿科", "妇产": "妇产",
    "传染": "传染病", "传染病": "传染病", "其他-传染": "传染病",
    "中医": "中医", "运动": "运动系统", "内科": "内科综合",
    "其他": "其他", "其他系统零碎考点": "其他系统", "抑血管收缩+抑异常放电": "其他",
    "预防": "预防", "统计、预防、法规、伦理": "预防综合",
    "人文": "医学人文", "心理": "医学心理", "人文-心理": "医学心理",
    "伦理": "医学伦理", "人文-伦理": "医学伦理",
    "卫生法": "卫生法", "法规": "卫生法", "人文-法规": "卫生法",
  };
  const SUBJECT_GROUP_OF = {};
  SUBJECT_GROUPS.forEach((g) => g.subjects.forEach((s) => (SUBJECT_GROUP_OF[s] = g.name)));
  const WRONG_CAUSES = [
    ["point", "知识点不熟"],
    ["confuse", "混淆"],
    ["read", "审题失误"],
    ["guess", "蒙对/猜的"],
    ["other", "其他"],
  ];
  const WRONG_CAUSE_LABEL = {};
  WRONG_CAUSES.forEach(([k, v]) => (WRONG_CAUSE_LABEL[k] = v));
  const CASE_CATEGORIES = {
    shared: { label: "共用题干题", match: (q) => !!(q.shared && String(q.shared).trim()) },
    a34: { label: "A3/A4 病例题", match: (q) => /^(A3|A4)/i.test(String(q.type || "")) },
  };
  const normalizeSubject = (raw) => {
    const s = String(raw == null ? "" : raw).trim();
    return SUBJECT_MAP[s] || s || "未标注";
  };
  const subjectGroupOf = (s) => SUBJECT_GROUP_OF[s] || "未归类";
  const subjectOf = (q) => normalizeSubject(q && q.subject);
  function metaSubjectById(meta) {
    const byId = new Map();
    if (meta && meta.papers && Array.isArray(meta.subjects)) {
      for (const pid of Object.keys(meta.papers)) {
        const rows = meta.papers[pid] || [];
        for (let i = 0; i + 1 < rows.length; i += 2) {
          byId.set(rows[i], normalizeSubject(meta.subjects[rows[i + 1]]));
        }
      }
    }
    return byId;
  }
  window.QB_SUBJECTS = { map: SUBJECT_MAP, groups: SUBJECT_GROUPS, normalize: normalizeSubject, groupOf: subjectGroupOf };
  function allQuestions(paper) {
    return (PAPERS[paper] && PAPERS[paper].questions) || [];
  }
  function findQuestion(id) {
    const p = PAPERS[paperOf(id)];
    return p ? p.questions.find((q) => q.id === id) : null;
  }

  /* ---------------- 同题干题组（共用题干） ---------------- */
  // 同一套卷里共用同一段题干材料的几道题视为一个题组（A3/A4 题组）。
  // 个别题干材料存在 OCR 差异（如「前囟」缺字、「Ⅲ°」误识），按二元组相似度兜底归并。
  const STEM_GROUP_MODES = new Set(["random", "subject", "fav", "task"]);
  const stemGroupCache = {};
  const normSharedText = (s) =>
    String(s || "").replace(/\s+/g, "").replace(/[，。；、：:,.()（）【】\[\]"“”'‘’～~\-—_]/g, "");
  function sharedBigrams(s) {
    const m = new Map();
    for (let i = 0; i + 1 < s.length; i++) {
      const k = s.slice(i, i + 2);
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  }
  function sharedTextSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const ma = sharedBigrams(a);
    const mb = sharedBigrams(b);
    let inter = 0;
    ma.forEach((v, k) => {
      const w = mb.get(k);
      if (w) inter += Math.min(v, w);
    });
    return (2 * inter) / (a.length + b.length - 2);
  }
  function stemGroupsOfPaper(paperId) {
    if (stemGroupCache[paperId]) return stemGroupCache[paperId];
    const qs = allQuestions(paperId).filter((q) => q.shared && String(q.shared).trim());
    const parent = qs.map((_, i) => i);
    const find = (x) => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const norms = qs.map((q) => normSharedText(q.shared));
    for (let i = 0; i < qs.length; i++) {
      for (let j = i + 1; j < qs.length; j++) {
        if (norms[i] === norms[j] || sharedTextSimilarity(norms[i], norms[j]) >= 0.82) {
          const a = find(i);
          const b = find(j);
          if (a !== b) parent[a] = b;
        }
      }
    }
    const buckets = new Map();
    qs.forEach((q, i) => {
      const r = find(i);
      if (!buckets.has(r)) buckets.set(r, []);
      buckets.get(r).push(q);
    });
    const byQid = new Map();
    let gi = 0;
    for (const list of buckets.values()) {
      if (list.length < 2) continue;
      const g = {
        id: `${paperId}#stem${gi++}`,
        paperId,
        ids: list.slice().sort((a, b) => a.no - b.no).map((q) => q.id),
      };
      g.ids.forEach((qid) => byQid.set(qid, g));
    }
    stemGroupCache[paperId] = byQid;
    return byQid;
  }
  function stemGroupOf(q) {
    if (!q || !q.shared || !String(q.shared).trim()) return null;
    return stemGroupsOfPaper(paperOf(q.id)).get(q.id) || null;
  }
  function stemGroupState(s, q) {
    if (!s || !q || s.exam || s.reveal || !STEM_GROUP_MODES.has(s.mode)) return null;
    const group = stemGroupOf(q);
    if (!group) return null;
    const inSession = new Set(s.ids);
    const missing = group.ids.filter((id) => !inSession.has(id));
    return { group, missing };
  }
  function addStemGroupSiblings(s, q) {
    const st = stemGroupState(s, q);
    if (!st || !st.missing.length) return { added: [], group: null };
    const { group } = st;
    const groupSet = new Set(group.ids);
    const existing = new Set(s.ids);
    const added = group.ids.filter((id) => !existing.has(id) && findQuestion(id));
    if (!added.length) return { added: [], group: null };
    // 把整组按原卷题号顺序排在一起：放在题组在本次练习中最早出现的位置，并跳到该组第 1 题
    let start = s.idx;
    for (let i = 0; i < s.ids.length; i++) {
      if (groupSet.has(s.ids[i])) {
        start = i;
        break;
      }
    }
    const prevQid = s.ids[s.idx];
    const rest = s.ids.filter((id) => !groupSet.has(id));
    s.ids = rest.slice(0, start).concat(group.ids, rest.slice(start));
    s.extra = s.extra || {};
    added.forEach((id) => {
      s.extra[id] = true;
    });
    s.idx = start;
    if (s.ids[s.idx] !== prevQid) s.qShown = null;
    if (s.skippedGroups) delete s.skippedGroups[group.id];
    return { added, group };
  }
  function stemGroupBarHtml(s, q) {
    const st = stemGroupState(s, q);
    if (!st || !st.missing.length) return "";
    const { group, missing } = st;
    if (s.skippedGroups && s.skippedGroups[group.id]) return "";
    const nos = missing
      .map((id) => {
        const mq = findQuestion(id);
        return mq ? mq.no : "";
      })
      .filter((n) => n !== "");
    return `<div class="stem-group-bar" id="stemGroupBar">
      <span class="sg-text"><span class="tag gold">同题干</span> 本题所在题组共 <b>${group.ids.length}</b> 题，还有 <b>${missing.length}</b> 题${nos.length ? `（第 ${nos.join("、")} 题）` : ""}未加入本次练习。</span>
      <span class="sg-actions">
        <button type="button" class="btn sm" id="addStemGroupBtn">临时加入其余 ${missing.length} 题</button>
        <button type="button" class="chip-btn" id="skipStemGroupBtn">不用</button>
      </span>
    </div>`;
  }

  /* ---------------- session ---------------- */
  let session = null;
  let redoSelection = new Set();
  let trashSelection = new Set();
  let collSelection = new Set();
  let collSelectionKind = null;

  function redoQuery(filter) {
    const parts = [];
    if (filter && filter.year) parts.push(`year=${filter.year}`);
    if (filter && filter.paper) parts.push(`paper=${filter.paper}`);
    if (filter && filter.subject) parts.push(`subject=${encodeURIComponent(filter.subject)}`);
    if (filter && filter.due) parts.push("due=1");
    if (filter && filter.cause) parts.push(`cause=${encodeURIComponent(filter.cause)}`);
    if (filter && filter.kw) parts.push(`kw=${encodeURIComponent(filter.kw)}`);
    return parts.length ? `?${parts.join("&")}` : "";
  }

  function redoRandomKeyParts(f) {
    const years = Array.isArray(f.years)
      ? f.years.map(Number).filter(Number.isFinite).sort((a, b) => a - b).join(",")
      : "";
    const units = Array.isArray(f.units)
      ? f.units.map(Number).filter(Number.isFinite).sort((a, b) => a - b).join(",")
      : "";
    return { years, units };
  }

  function redoSlotKey(kind, filter) {
    const f = filter || {};
    if (kind === "task") return "task|daily";
    if (kind === "random") {
      const { years, units } = redoRandomKeyParts(f);
      return `random|${years}|${units}|${f.onlyNew ? "new" : "all"}${f.category ? `|cat=${f.category}` : ""}`;
    }
    let key = `${kind}|${f.year || ""}|${f.paper || ""}|${f.subject || ""}${f.due ? "|due" : ""}`;
    if (f.cause) key += `|cause=${encodeURIComponent(f.cause)}`;
    if (f.kw) key += `|kw=${encodeURIComponent(f.kw)}`;
    if (f.onlyNew) key += "|new";
    if (!f.due) {
      const { years, units } = redoRandomKeyParts(f);
      if (years) key += `|years=${years}`;
      if (units) key += `|units=${units}`;
    }
    return key;
  }

  function redoSlotId(rec) {
    return rec && rec.key ? rec.key : redoSlotKey(rec && rec.kind, rec && rec.filter);
  }

  function wrongCauseLabel(code) {
    return WRONG_CAUSE_LABEL[code] || "";
  }

  function redoSlotLabel(rec) {
    const f = (rec && rec.filter) || {};
    if (rec && rec.kind === "task") return "今日任务";
    if (rec && rec.kind === "random") {
      if (f.category && CASE_CATEGORIES[f.category]) {
        const bits = [CASE_CATEGORIES[f.category].label];
        bits.push(Array.isArray(f.years) && f.years.length ? [...f.years].sort((a, b) => b - a).join("、") + " 年" : "全部年份");
        bits.push(Array.isArray(f.units) && f.units.length ? [...f.units].sort((a, b) => a - b).map((u) => `U${u}`).join("、") : "全部单元");
        if (f.onlyNew) bits.push("只选新题");
        return `病例题 · ${bits.join(" · ")}`;
      }
      const bits = [];
      bits.push(Array.isArray(f.years) && f.years.length ? [...f.years].sort((a, b) => b - a).join("、") + " 年" : "全部年份");
      bits.push(Array.isArray(f.units) && f.units.length ? [...f.units].sort((a, b) => a - b).map((u) => `U${u}`).join("、") : "全部单元");
      if (f.onlyNew) bits.push("只选新题");
      return `随机 · ${bits.join(" · ")}`;
    }
    if (f.due) return "错题 · 今日到期";
    if (rec.kind === "subject") {
      let label = f.subject ? `学科 · ${f.subject}` : "学科练习";
      if (f.onlyNew) label += " · 只选新题";
      return label;
    }
    const bits = [];
    if (f.paper) {
      const p = INDEX.find((x) => x.id === f.paper);
      bits.push(p ? `${p.year} U${p.unit}` : f.paper);
    } else if (f.year) {
      bits.push(`${f.year} 年`);
    } else if (Array.isArray(f.years) && f.years.length) {
      bits.push([...f.years].sort((a, b) => b - a).join("、") + " 年");
    }
    if (Array.isArray(f.units) && f.units.length) {
      bits.push([...f.units].sort((a, b) => a - b).map((u) => `U${u}`).join("、"));
    }
    if (f.subject) bits.push(f.subject);
    if (f.cause) bits.push(f.cause === "none" ? "错因未标记" : `错因：${wrongCauseLabel(f.cause) || f.cause}`);
    if (f.kw) bits.push(`搜索：${f.kw}`);
    if (f.onlyNew) bits.push("只选新题");
    const base = rec.kind === "fav" ? "收藏" : "错题";
    return bits.length ? `${base} · ${bits.join(" · ")}` : `全部${base}`;
  }

  function redoResumeHref(rec, back) {
    let href = `#/practice?inline=1&redo=1&slot=${encodeURIComponent(redoSlotId(rec))}`;
    if (back) href += `&back=${encodeURIComponent(back)}`;
    return href;
  }

  function redoSlotsOf(kind) {
    return Object.values(store.redos || {})
      .filter((r) => r.kind === kind && Array.isArray(r.ids) && r.ids.length)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  function redoSlotRowsHtml(slots, delAttr = "data-del-slot", back = "", withCheckbox = false) {
    return slots.map((s) => {
      const done = Object.keys(s.answers || {}).length;
      const key = redoSlotId(s);
      return `<div class="redo-slot">
        ${withCheckbox ? `<input type="checkbox" class="redo-check" data-slot-check="${esc(key)}" aria-label="选择 ${esc(redoSlotLabel(s))}">` : ""}
        <a class="rs-body" href="${redoResumeHref(s, back)}">
          <span class="rs-label">${esc(redoSlotLabel(s))}</span>
          <span class="rs-meta">已答 ${done}/${s.ids.length} · 第 ${Math.min((s.idx || 0) + 1, s.ids.length)} 题 · 继续 →</span>
        </a>
        <button class="chip-btn" ${delAttr}="${esc(key)}" title="删除该进度">×</button>
      </div>`;
    }).join("");
  }

  function redoSlotsHtml(slots) {
    if (!slots.length) return "";
    return `<div class="redo-slots">
      <p class="hint">未完成的重做 · ${slots.length} 组</p>
      ${redoSlotRowsHtml(slots)}
    </div>`;
  }

  function addRedoTrash(snapshot) {
    const list = store.redoTrash || (store.redoTrash = []);
    const deletedAt = Date.now();
    const h = location.hash;
    const sourceHash = !h || h.startsWith("#/home")
      ? h || "#/home"
      : h.startsWith("#/wrong") || h.startsWith("#/fav")
        ? h
        : "#/home";
    Object.entries(snapshot || {}).forEach(([key, rec]) => {
      if (!rec || !Array.isArray(rec.ids) || !rec.ids.length) return;
      const i = list.findIndex((x) => redoSlotId(x) === key);
      if (i >= 0) list.splice(i, 1);
      const copy = JSON.parse(JSON.stringify(rec));
      copy.key = key;
      copy.deletedAt = deletedAt;
      copy.sourceHash = sourceHash;
      list.unshift(copy);
    });
    store.redoTrash = list.slice(0, 30);
  }

  function removeRedoTrashKeys(keys) {
    if (!store.redoTrash || !keys.length) return;
    const set = new Set(keys);
    store.redoTrash = store.redoTrash.filter((x) => !set.has(redoSlotId(x)));
    keys.forEach((k) => trashSelection.delete(k));
  }

  function deleteRedoSlot(key) {
    const rec = store.redos && store.redos[key];
    if (rec) addRedoTrash({ [key]: JSON.parse(JSON.stringify(rec)) });
    if (store.redos) delete store.redos[key];
    if (store.redo && redoSlotId(store.redo) === key) store.redo = null;
    if (store.last && store.last.inline && store.last.slot === key) store.last = null;
    if (session && session.inline) {
      const sk = session.slotKey || redoSlotKey(session.mode, session.filter);
      if (sk === key) session = null;
    }
    redoSelection.delete(key);
    save();
  }

  function deleteRedoKeys(keys) {
    const set = new Set(keys);
    const snapshot = {};
    keys.forEach((k) => {
      if (store.redos && store.redos[k]) snapshot[k] = JSON.parse(JSON.stringify(store.redos[k]));
    });
    addRedoTrash(snapshot);
    if (store.redos) keys.forEach((k) => delete store.redos[k]);
    if (store.redo && set.has(redoSlotId(store.redo))) store.redo = null;
    if (store.last && store.last.inline && set.has(store.last.slot)) store.last = null;
    if (session && session.inline) {
      const sk = session.slotKey || redoSlotKey(session.mode, session.filter);
      if (set.has(sk)) session = null;
    }
    keys.forEach((k) => redoSelection.delete(k));
    save();
  }

  function restoreRedoSnapshot(snapshot, selectionKeys) {
    store.redos = store.redos || {};
    Object.entries(snapshot || {}).forEach(([k, rec]) => {
      if (!store.redos[k]) store.redos[k] = JSON.parse(JSON.stringify(rec));
    });
    removeRedoTrashKeys(Object.keys(snapshot || {}));
    const newest = Object.values(store.redos).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null;
    store.redo = newest;
    if (selectionKeys) {
      selectionKeys.forEach((k) => {
        if (store.redos[k]) redoSelection.add(k);
      });
    }
    save();
    const h = location.hash;
    if (!h || h.startsWith("#/home")) renderHome();
    else if (h.startsWith("#/wrong")) renderCollection("wrong");
    else if (h.startsWith("#/fav")) renderCollection("fav");
    else if (h.startsWith("#/trash")) renderTrash();
  }

  function clearAllRedoSlots() {
    addRedoTrash(store.redos || {});
    store.redos = {};
    store.redo = null;
    if (store.last && store.last.inline) store.last = null;
    redoSelection.clear();
    if (session && session.inline) session = null;
    save();
  }

  function confirmDeleteRedoSlot(key, onDone) {
    const rec = (store.redos || {})[key];
    const label = rec ? redoSlotLabel(rec) : "未完成练习";
    const progress = rec ? `已答 ${Object.keys(rec.answers || {}).length}/${rec.ids.length} 题。` : "";
    modal(
      `<h3>删除未完成练习？</h3><p class="sub">${esc(label)} · ${progress}删除后可在提示中撤销，不影响答题统计和错题本。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doDeleteRedoSlot" style="background:var(--red);border-color:var(--red)">删除</button></div>`,
      (root, close) => {
        $("#doDeleteRedoSlot", root).addEventListener("click", () => {
          const snapshot = rec ? { [key]: JSON.parse(JSON.stringify(rec)) } : {};
          const wasSelected = redoSelection.has(key);
          deleteRedoSlot(key);
          close();
          showUndoToast({
            message: `已删除「${label}」`,
            restoreMessage: `已恢复「${label}」`,
            snapshot,
            selectionKeys: wasSelected ? [key] : [],
            expiresAt: Date.now() + 8000,
          });
          if (onDone) onDone();
        });
      }
    );
  }

  function bindRedoSlotDeletes(kind) {
    $$("[data-del-slot]").forEach((b) =>
      b.addEventListener("click", () => {
        confirmDeleteRedoSlot(b.dataset.delSlot, () => renderCollection(kind));
      })
    );
  }

  function saveRedo() {
    if (!session || !session.inline) return;
    const mode = session.mode;
    if (!["wrong", "fav", "subject", "random", "task"].includes(mode)) return;
    const filter = Object.assign({}, session.filter || {});
    const key = redoSlotKey(mode, filter);
    session.slotKey = key;
    const rec = {
      key,
      kind: mode,
      ids: session.ids.slice(),
      idx: session.idx,
      answers: Object.assign({}, session.answers),
      flags: Object.assign({}, session.flags),
      revealed: Object.assign({}, session.revealed || {}),
      startedAt: session.startedAt,
      filter,
      // 只存盐：顺序由 (题目 id + 盐) 确定性推导，不必把每题的排列都写进存档
      shuffleOpts: session.shuffleOpts,
      orderSalt: session.orderSalt,
    };
    if (session.extra && Object.keys(session.extra).length) rec.extra = Object.assign({}, session.extra);
    if (session.skippedGroups && Object.keys(session.skippedGroups).length) rec.skippedGroups = Object.assign({}, session.skippedGroups);
    if (session.misclick && Object.keys(session.misclick).length) rec.misclick = Object.assign({}, session.misclick);
    store.redos = store.redos || {};
    store.redos[key] = rec;
    store.redo = rec;
    save();
  }

  function clearRedo() {
    if (!session) return;
    const key = session.slotKey || redoSlotKey(session.mode, session.filter);
    let changed = false;
    if (store.redos && store.redos[key]) {
      delete store.redos[key];
      changed = true;
    }
    if (store.redo && redoSlotKey(store.redo.kind, store.redo.filter) === key) {
      store.redo = null;
      changed = true;
    }
    if (store.last && store.last.inline && store.last.slot === key) {
      store.last = null;
      changed = true;
    }
    if (changed) save();
  }

  function setLastForSession(sess, idx) {
    if (!sess || !sess.ids || !sess.ids[idx]) return;
    const entry = { paperId: sess.paperId, idx, mode: sess.mode, ts: Date.now(), qid: sess.ids[idx] };
    if (sess.inline) {
      entry.inline = true;
      entry.slot = sess.slotKey || redoSlotKey(sess.mode, sess.filter);
    }
    store.last = entry;
  }

  function lastResumeInfo() {
    const last = store.last;
    if (!last) return null;
    if (last.inline) {
      const rec = last.slot && store.redos ? store.redos[last.slot] : null;
      if (!rec || !Array.isArray(rec.ids) || !rec.ids.length) return null;
      const idx = Math.max(0, Math.min(Number(rec.idx) || 0, rec.ids.length - 1));
      return { href: redoResumeHref(rec), label: `${redoSlotLabel(rec)} · 第 ${idx + 1} 题` };
    }
    return { href: "#/resume", label: `${String(last.paperId || "").replace("-", " ")} 第 ${(Number(last.idx) || 0) + 1} 题` };
  }

  function saveExam() {
    if (!session || !session.exam) return;
    store.activeExam = {
      paperId: session.paperId,
      ids: session.ids,
      idx: session.idx,
      answers: session.answers,
      flags: session.flags,
      qTimes: Object.assign({}, session.qTimes || {}),
      startedAt: session.startedAt,
      deadline: session.deadline,
      // 续考时必须复用同一个盐，否则刷新后选项会重新洗牌
      shuffleOpts: session.shuffleOpts,
      orderSalt: session.orderSalt,
    };
    save();
  }

  function clearExam() {
    if (store.activeExam) {
      delete store.activeExam;
      save();
    }
  }

  function examFromStore(paperId) {
    const ex = store.activeExam;
    if (!ex || ex.paperId !== paperId || !Array.isArray(ex.ids) || !ex.ids.length) return null;
    return {
      paperId: ex.paperId,
      mode: "exam",
      ids: ex.ids,
      idx: Math.max(0, Math.min(Number(ex.idx) || 0, ex.ids.length - 1)),
      answers: ex.answers || {},
      flags: ex.flags || {},
      qTimes: Object.assign({}, ex.qTimes || {}),
      startedAt: ex.startedAt || Date.now(),
      deadline: ex.deadline || Date.now() + 150 * 60 * 1000,
      exam: true,
      shuffleOpts: ex.shuffleOpts != null ? ex.shuffleOpts : optionShuffleOn(),
      orderSalt: ex.orderSalt || Math.floor(Math.random() * 0x7fffffff),
    };
  }

  function buildSession(paperId, mode, startNo) {
    const paper = PAPERS[paperId];
    if (!paper) return null;
    let qs = paper.questions.slice();
    if (mode === "random") qs = shuffle(qs);
    if (mode === "wrong") qs = qs.filter((q) => store.wrong[q.id]);
    if (!qs.length) return null;
    let idx = 0;
    if (startNo) {
      const i = qs.findIndex((q) => q.no === Number(startNo));
      if (i >= 0) idx = i;
    } else if (mode === "seq") {
      const i = qs.findIndex((q) => !store.history[q.id]);
      idx = i >= 0 ? i : 0;
    }
    session = {
      paperId,
      mode,
      ids: qs.map((q) => q.id),
      idx,
      answers: {},
      flags: {},
      startedAt: Date.now(),
      exam: false,
      shuffleOpts: optionShuffleOn(),
      orderSalt: Math.floor(Math.random() * 0x7fffffff),
    };
    store.last = { paperId, idx, mode, ts: Date.now(), qid: qs[idx] ? qs[idx].id : null };
    save();
    return session;
  }

  function optionShuffleOn() {
    return store.settings.shuffleOptions !== false;
  }

  function shuffle(a) {
    a = a.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /* ---------------- 薄弱章节智能加权抽题 ---------------- */
  // 以「学科（章节）」为单位衡量薄弱程度并给题目加权：
  // 1) 各章节正确率先按先验作答次数向整体正确率平滑，避免只做了一两题就大起大落；
  // 2) 低于整体正确率的章节按差距提权（最高约 1 + SMART_WEAK_STRENGTH 倍），未攻克错题再额外加成；
  // 3) 抽题时用加权随机排列（Efraimidis–Spirakis，key = U^(1/w)）按权重不放回抽样；
  //    若权重全部相同（如还没有作答记录）则退回普通 shuffle，保证纯随机体验。
  const SMART_PRIOR_ATT = 6;
  const SMART_WEAK_STRENGTH = 2.5;
  const SMART_WRONG_STEP = 0.1;
  const SMART_WRONG_CAP = 0.5;
  const SMART_MAX_WEIGHT = 4;
  const SMART_FALLBACK_ACC = 0.6;
  let metaSubjectCache = { meta: null, map: null };
  const paperSubjectCache = {};

  function smartRandomOn() {
    return store.settings.smartRandom !== false;
  }

  function metaSubjectMap(meta) {
    if (!meta) return null;
    if (metaSubjectCache.meta === meta && metaSubjectCache.map) return metaSubjectCache.map;
    const map = metaSubjectById(meta);
    metaSubjectCache = { meta, map };
    return map;
  }

  function fallbackSubjectMap() {
    const map = new Map();
    for (const pid of Object.keys(PAPERS)) {
      for (const q of allQuestions(pid)) map.set(q.id, subjectOf(q));
    }
    return map;
  }

  function subjectWeightModel() {
    const cached = metaSubjectMap(window.QB_META);
    const subjectMap = cached && cached.size ? cached : fallbackSubjectMap();
    const exclude = accExcludeRedo();
    const stats = {};
    const ensure = (s) => stats[s] || (stats[s] = { name: s, total: 0, att: 0, ok: 0, wrong: 0 });
    const wrong = store.wrong || {};
    const history = store.history || {};
    let globalAtt = 0;
    let globalOk = 0;
    for (const [qid, s] of subjectMap) {
      const st = ensure(s);
      st.total++;
      if (wrong[qid]) st.wrong++;
      const h = history[qid];
      if (!h || !(Number(h.n) > 0)) continue;
      if (exclude) {
        st.att += 1;
        if (firstOkOf(qid)) st.ok += 1;
      } else {
        const n = Math.max(0, Number(h.n) || 0);
        const ok = Math.min(n, Math.max(0, Number(h.ok) || 0));
        st.att += n;
        st.ok += ok;
      }
    }
    for (const st of Object.values(stats)) {
      globalAtt += st.att;
      globalOk += st.ok;
    }
    const prior = Math.max(0.05, globalAtt ? globalOk / globalAtt : SMART_FALLBACK_ACC);
    const top = [];
    for (const st of Object.values(stats)) {
      const smoothed = (st.ok + SMART_PRIOR_ATT * prior) / (st.att + SMART_PRIOR_ATT);
      const gap = Math.max(0, 1 - smoothed / prior);
      const bonus = Math.min(SMART_WRONG_CAP, SMART_WRONG_STEP * st.wrong);
      let w = 1 + SMART_WEAK_STRENGTH * gap + bonus;
      w = Math.min(SMART_MAX_WEIGHT, Math.max(1, w));
      st.acc = st.att ? st.ok / st.att : null;
      st.smoothed = smoothed;
      st.weight = w;
      if (w > 1.02) top.push(st);
    }
    top.sort(
      (a, b) =>
        b.weight - a.weight ||
        (a.acc == null ? 1 : a.acc) - (b.acc == null ? 1 : b.acc) ||
        a.name.localeCompare(b.name, "zh-Hans")
    );
    return {
      prior,
      globalAtt,
      globalOk,
      stats,
      top,
      subjectOfId: (qid) => subjectMap.get(qid) || "",
      weightOf: (s) => (stats[s] ? stats[s].weight : 1),
    };
  }

  // 按题目的章节权重加权抽取 take 道题（ids 或含 id 的题目对象均可），返回抽中的题目 id 列表
  function weightedPickIds(items, take, smart, model) {
    const ids = (items || []).map((x) => (typeof x === "string" ? x : x.id));
    if (!(take > 0) || !ids.length) return [];
    const n = Math.min(Math.floor(take), ids.length);
    if (!smart || !model) return shuffle(ids).slice(0, n);
    let minW = Infinity;
    let maxW = -Infinity;
    const rows = ids.map((id, i) => {
      const w = model.weightOf(model.subjectOfId(id));
      if (w < minW) minW = w;
      if (w > maxW) maxW = w;
      return { id, w, r: Math.random(), i };
    });
    if (maxW - minW < 1e-9) return shuffle(ids).slice(0, n);
    rows.forEach((x) => {
      x.key = Math.pow(x.r, 1 / x.w);
    });
    rows.sort((a, b) => b.key - a.key || a.i - b.i);
    return rows.slice(0, n).map((x) => x.id);
  }

  // 取某套卷包含的章节集合（来自 meta 索引）
  function paperSubjects(pid) {
    if (paperSubjectCache[pid]) return paperSubjectCache[pid];
    const set = new Set();
    const rows = window.QB_META && window.QB_META.papers ? window.QB_META.papers[pid] : null;
    if (rows) {
      for (let i = 1; i < rows.length; i += 2) set.add(normalizeSubject(window.QB_META.subjects[rows[i]]));
      paperSubjectCache[pid] = set;
    }
    return set;
  }

  function subjectsInPapers(paperIds) {
    const set = new Set();
    paperIds.forEach((pid) => paperSubjects(pid).forEach((s) => set.add(s)));
    return set;
  }

  function subjectsOfIds(ids) {
    const cached = metaSubjectMap(window.QB_META);
    const map = cached && cached.size ? cached : fallbackSubjectMap();
    const set = new Set();
    ids.forEach((id) => {
      const s = map.get(id);
      if (s) set.add(s);
    });
    return set;
  }

  // 薄弱章节摘要 HTML（只列当前范围内出现的章节；无可展示项时返回空串）
  function weakTopText(model, presentSubjects, limit = 4) {
    if (!model) return "";
    let list = model.top;
    if (presentSubjects && presentSubjects.size) list = list.filter((x) => presentSubjects.has(x.name));
    if (!list.length) return "";
    const parts = list.slice(0, limit).map((x) => {
      const info = [];
      if (x.acc != null) info.push(`正确率 ${Math.round(x.acc * 100)}%`);
      if (x.wrong) info.push(`错题 ${x.wrong}`);
      return `${esc(x.name)} <b>×${x.weight.toFixed(1)}</b>${info.length ? `（${info.join(" · ")}）` : ""}`;
    });
    const more = list.length > limit ? ` 等 ${list.length} 个章节` : "";
    return parts.join("、") + more;
  }

  /* ---------------- 随机选项 ---------------- */
  // 打乱的是「选项在屏幕上的纵向位置」，字母始终跟着自己的原文走。
  // 这样题干/解析里「选A」「干扰：B」「排除 C、D」这类字母引用依然指向正确选项，
  // q.answer、答题记录和统计也完全不用改。做完题可切回原顺序对照。
  const OPTION_KEYS = ["A", "B", "C", "D", "E"];

  function shuffledOrder(seed) {
    const arr = OPTION_KEYS.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const j = seed % (i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  // 同一道题在整个会话里保持同一个顺序，避免重渲染时选项乱跳
  function optionOrderFor(q, session) {
    if (!session || session.reveal) return OPTION_KEYS;
    // 该题已选「按原顺序查看」时优先显示原序
    if (session.originalShown && session.originalShown[q.id]) return OPTION_KEYS;
    if (!session.shuffleOpts) return OPTION_KEYS;
    if (!session.orderSalt) session.orderSalt = Math.floor(Math.random() * 0x7fffffff);
    const cache = session.optOrderCache || (session.optOrderCache = {});
    if (!cache[q.id]) {
      let seed = 0;
      for (const ch of q.id) seed = (seed * 31 + ch.charCodeAt(0)) & 0x7fffffff;
      seed = (seed + session.orderSalt) & 0x7fffffff;
      cache[q.id] = shuffledOrder(seed || 1);
    }
    return cache[q.id];
  }

  // 键盘 A–E 要按「屏幕上的位置」选，不能直接用字符对应的原始字母
  function optionAtPosition(q, session, pos) {
    const order = optionOrderFor(q, session);
    const key = order[pos];
    return key && q.options[key] != null ? key : null;
  }

  function orderIsShuffled(order) {
    return order.join("") !== OPTION_KEYS.join("");
  }

  /* ---------------- home ---------------- */
  function overall() {
    const ids = Object.keys(store.history || {});
    let attempts = 0, ok = 0, firstOk = 0;
    for (const id of ids) {
      const h = store.history[id];
      attempts += Number(h && h.n) || 0;
      ok += Number(h && h.ok) || 0;
      if (firstOkOf(id)) firstOk++;
    }
    const exclude = accExcludeRedo();
    const accN = exclude ? ids.length : attempts;
    const accOk = exclude ? firstOk : ok;
    return {
      answered: ids.length, attempts, ok, firstOk,
      redo: Math.max(0, attempts - ids.length),
      exclude, accN, accOk,
      acc: accN ? Math.round((accOk / accN) * 100) : 0,
    };
  }

  function paperStat(id) {
    const p = PAPERS[id] || (INDEX.find((x) => x.id === id) || {});
    const total = p.count || (p.meta && p.meta.count) || 150;
    let done = 0, ok = 0, att = 0, firstOk = 0;
    const prefix = id + "-";
    for (const qid of Object.keys(store.history || {})) {
      if (!qid.startsWith(prefix)) continue;
      const h = store.history[qid];
      done++;
      ok += Number(h && h.ok) || 0;
      att += Number(h && h.n) || 0;
      if (firstOkOf(qid)) firstOk++;
    }
    const exclude = accExcludeRedo();
    const accN = exclude ? done : att;
    const accOk = exclude ? firstOk : ok;
    return {
      total, done, ok, att, firstOk, exclude, accN, accOk,
      acc: accN ? Math.round((accOk / accN) * 100) : 0,
    };
  }

  /* ---------------- accuracy mode & time trend ---------------- */
  const TREND_GRANS = [["day", "按日"], ["week", "按周"], ["month", "按月"]];
  const TREND_WINDOW = { day: 14, week: 8, month: 6 };

  function localDayKey(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  function parseLocalDayKey(k) {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(k || ""));
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  function mondayOf(d) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
    return x;
  }
  function accTrendGran() {
    const g = store.settings && store.settings.accTrendGran;
    return g === "week" || g === "month" ? g : "day";
  }
  function accTrendData(gran) {
    if (gran !== "week" && gran !== "month") gran = "day";
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const monthKeyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const buckets = [];
    const byKey = new Map();
    const add = (b) => { buckets.push(b); byKey.set(b.key, b); };
    if (gran === "week") {
      const first = mondayOf(today);
      first.setDate(first.getDate() - 7 * (TREND_WINDOW.week - 1));
      for (let i = 0; i < TREND_WINDOW.week; i++) {
        const s = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i * 7);
        const e = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 6);
        add({
          key: localDayKey(s), n: 0, ok: 0, fn: 0, fok: 0,
          label: `${s.getMonth() + 1}/${s.getDate()}`,
          title: `${s.getFullYear()}年${s.getMonth() + 1}月${s.getDate()}日–${e.getFullYear() !== s.getFullYear() ? e.getFullYear() + "年" : ""}${e.getMonth() + 1}月${e.getDate()}日`,
        });
      }
    } else if (gran === "month") {
      for (let i = TREND_WINDOW.month - 1; i >= 0; i--) {
        const s = new Date(today.getFullYear(), today.getMonth() - i, 1);
        add({
          key: monthKeyOf(s), n: 0, ok: 0, fn: 0, fok: 0,
          label: `${s.getMonth() + 1}月`,
          title: `${s.getFullYear()}年${s.getMonth() + 1}月`,
        });
      }
    } else {
      for (let i = TREND_WINDOW.day - 1; i >= 0; i--) {
        const s = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
        add({
          key: localDayKey(s), n: 0, ok: 0, fn: 0, fok: 0,
          label: `${s.getMonth() + 1}/${s.getDate()}`,
          title: `${s.getFullYear()}年${s.getMonth() + 1}月${s.getDate()}日`,
        });
      }
    }
    for (const [k, day] of Object.entries(store.days || {})) {
      if (!day) continue;
      const d = parseLocalDayKey(k);
      if (!d) continue;
      const bk = gran === "week" ? localDayKey(mondayOf(d)) : gran === "month" ? monthKeyOf(d) : k;
      const b = byKey.get(bk);
      if (!b) continue;
      const n = Math.max(0, Number(day.n) || 0);
      const ok = Math.min(n, Math.max(0, Number(day.ok) || 0));
      const df = dayFirstOf(k, day);
      b.n += n; b.ok += ok; b.fn += df.n; b.fok += df.ok;
    }
    const exclude = accExcludeRedo();
    const summary = { n: 0, ok: 0, fn: 0, fok: 0, att: 0, hit: 0, acc: null };
    const accLabel = exclude ? "首做正确率" : "正确率";
    const unit = exclude ? "首次作答" : "作答";
    buckets.forEach((b) => {
      b.att = exclude ? b.fn : b.n;
      b.hit = exclude ? b.fok : b.ok;
      b.acc = b.att ? Math.round((b.hit / b.att) * 100) : null;
      summary.n += b.n; summary.ok += b.ok; summary.fn += b.fn; summary.fok += b.fok;
      summary.att += b.att; summary.hit += b.hit;
      b.tip = b.att
        ? `${b.title}：${accLabel} ${b.acc}%（${unit} ${b.att} 题，答对 ${b.hit} 题）`
        : (exclude && b.n > 0
          ? `${b.title}：该时间段只有重做，不计入首做正确率`
          : `${b.title}：暂无${unit}`);
    });
    summary.acc = summary.att ? Math.round((summary.hit / summary.att) * 100) : null;
    return {
      gran, exclude, buckets, summary,
      hasData: buckets.some((b) => b.n > 0),
      rangeText: gran === "week" ? "近 8 周" : gran === "month" ? "近 6 个月" : "近 14 天",
    };
  }

  function accModeControlHtml(scope, o) {
    const exclude = accExcludeRedo();
    const redoN = o ? Math.max(0, o.attempts - o.answered) : 0;
    const note = exclude
      ? (redoN ? `已排除重做 ${redoN} 次` : "只统计首次作答")
      : (redoN ? `已含重做 ${redoN} 次` : "");
    return `<div class="acc-mode-row" id="accMode-${scope}" role="group" aria-label="正确率统计方式">
      <span class="acc-mode-label">正确率口径</span>
      <button type="button" class="acc-mode-btn ${exclude ? "" : "on"}" data-acc-mode="all" aria-pressed="${!exclude}">全部作答</button>
      <button type="button" class="acc-mode-btn ${exclude ? "on" : ""}" data-acc-mode="first" aria-pressed="${exclude}">不计重做（仅首次）</button>
      ${note ? `<span class="acc-mode-note">${esc(note)}</span>` : ""}
    </div>`;
  }

  function bindAccModeControls(rerender) {
    $$("[data-acc-mode]").forEach((b) => b.addEventListener("click", () => {
      const next = b.dataset.accMode === "first";
      if (accExcludeRedo() === next) return;
      store.settings.accExcludeRedo = next;
      save();
      rerender();
      toast(next ? "正确率已改为不计重做（只统计每题首次作答）" : "正确率已改为统计全部作答");
    }));
  }

  function accTrendHtml() {
    const gran = accTrendGran();
    const data = accTrendData(gran);
    const s = data.summary;
    const accLabel = data.exclude ? "首做正确率" : "正确率";
    const unit = data.exclude ? "首次作答" : "作答";
    const excludedNote = data.exclude && s.n > s.att ? `（另有重做 ${s.n - s.att} 次不计入）` : "";
    const summaryText = `${data.rangeText} · ${unit} ${s.att} 题${excludedNote} · ${accLabel} ${s.acc == null ? "—" : s.acc + "%"}`;
    const bars = data.buckets.map((b) => {
      const hasBar = b.acc != null;
      const h = hasBar ? Math.max(2, b.acc) : 0;
      return `<div class="acc-bar${hasBar ? "" : " empty"}" title="${esc(b.tip)}" aria-label="${esc(b.tip)}">
        <div class="acc-col">${hasBar ? `<i style="height:${h}%"></i><b style="bottom:calc(${h}% + 3px)">${b.acc}%</b>` : ""}</div>
        <span class="acc-count">${b.att ? b.att + " 题" : "—"}</span>
        <span class="acc-label">${esc(b.label)}</span>
      </div>`;
    }).join("");
    const foot = `柱高表示${accLabel}，柱下为题量；${gran === "week" ? "按周统计以周一为一周起点。" : "可切换按日 / 按周 / 按月查看。"}`;
    return `<div class="acc-trend-head">
        <div>
          <h2>正确率变化</h2>
          <p class="hint">${esc(summaryText)}${data.exclude ? " · 不含重做，只统计每题首次作答" : ""}</p>
        </div>
        <div class="filter-row acc-trend-tabs" role="group" aria-label="统计时间段">
          ${TREND_GRANS.map(([g, label]) => `<button type="button" class="chip-btn ${gran === g ? "on" : ""}" data-trend-gran="${g}" aria-pressed="${gran === g}">${label}</button>`).join("")}
        </div>
      </div>
      ${data.hasData
        ? `<div class="acc-chart" role="img" aria-label="各时间段正确率变化">${bars}</div>`
        : `<div class="empty">还没有作答记录，完成练习后会显示各时间段正确率变化</div>`}
      <p class="hint acc-trend-foot">${esc(foot)}</p>`;
  }

  function bindAccTrend() {
    const panel = $("#accTrendPanel");
    if (!panel) return;
    $$("[data-trend-gran]", panel).forEach((b) => b.addEventListener("click", () => {
      const g = b.dataset.trendGran;
      if (accTrendGran() === g) return;
      store.settings.accTrendGran = g;
      save();
      panel.innerHTML = accTrendHtml();
      bindAccTrend();
    }));
    const chart = $(".acc-chart", panel);
    if (chart) chart.scrollLeft = chart.scrollWidth;
  }

  function openGoalModal() {
    const cur = currentDailyGoal();
    const presets = [30, 50, 80, 100, 150];
    modal(
      `<h3>调整每日目标</h3>
       <p class="sub">今日目标只统计新题（未做过的题），旧题会记录但不计入完成度。可设 1–${MAX_DAILY_GOAL} 题。</p>
       <div class="filter-row rand-row goal-presets">
         ${presets.map((n) => `<button type="button" class="chip-btn ${cur === n ? "on" : ""}" data-goal-pick="${n}">${n} 题</button>`).join("")}
       </div>
       <div class="goal-custom">
         <label class="filter-label" for="goalModalInput">自定义</label>
         <input type="number" id="goalModalInput" min="1" max="${MAX_DAILY_GOAL}" step="1" inputmode="numeric" value="${cur}" aria-label="每日目标题数">
         <span class="rand-custom-unit">题</span>
       </div>
       <div class="modal-actions">
         <button type="button" class="btn ghost" data-close>取消</button>
         <button type="button" class="btn" id="goalModalSave">保存目标</button>
       </div>`,
      (root, close) => {
        const input = $("#goalModalInput", root);
        const picks = $$("[data-goal-pick]", root);
        const syncPicks = () => {
          const v = parseDailyGoal(input.value);
          picks.forEach((b) => b.classList.toggle("on", Number(b.dataset.goalPick) === v));
        };
        picks.forEach((b) => b.addEventListener("click", () => {
          input.value = b.dataset.goalPick;
          syncPicks();
        }));
        input.addEventListener("input", syncPicks);
        const apply = () => {
          const n = parseDailyGoal(input.value);
          if (!n) {
            toast(`请输入 1–${MAX_DAILY_GOAL} 的整数`);
            input.focus();
            return;
          }
          store.settings.dailyGoal = n;
          save();
          close();
          if (!location.hash || location.hash === "#/" || location.hash.startsWith("#/home")) renderHome();
          else if (location.hash.startsWith("#/settings")) renderSettings();
          toast(`每日目标已调整为 ${n} 题`);
        };
        $("#goalModalSave", root).addEventListener("click", apply);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); apply(); }
        });
      }
    );
  }

  function renderHome() {
    const o = overall();
    const activeExam = store.activeExam;
    const activeMin = activeExam && activeExam.deadline ? Math.max(0, Math.ceil((activeExam.deadline - Date.now()) / 60000)) : 0;
    const totalQ = INDEX.reduce((s, p) => s + (p.count || 0), 0) || 3600;
    const lastInfo = lastResumeInfo();
    const years = [...new Set(INDEX.map((p) => p.year))].sort((a, b) => b - a);
    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    const redoSlots = Object.values(store.redos || {})
      .filter((r) => Array.isArray(r.ids) && r.ids.length)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const redoKeys = new Set(redoSlots.map((r) => redoSlotId(r)));
    redoSelection = new Set([...redoSelection].filter((k) => redoKeys.has(k)));
    const redoCounts = { all: redoSlots.length, wrong: 0, fav: 0, subject: 0, random: 0, task: 0 };
    redoSlots.forEach((r) => {
      if (redoCounts[r.kind] != null) redoCounts[r.kind]++;
    });
    const redoKinds = [["all", "全部"], ["wrong", "错题"], ["fav", "收藏"], ["subject", "学科"]];
    if (redoCounts.random > 0) redoKinds.push(["random", "随机"]);
    if (redoCounts.task > 0) redoKinds.push(["task", "今日任务"]);
    let redoKind = params.get("rkind") || "all";
    if (!redoKinds.some(([k]) => k === redoKind)) redoKind = "all";
    const filteredRedos = redoKind === "all" ? redoSlots : redoSlots.filter((r) => r.kind === redoKind);
    const REDO_PAGE = 5;
    const redoPages = Math.max(1, Math.ceil(filteredRedos.length / REDO_PAGE));
    const redoPage = Math.min(Math.max(1, Number(params.get("rpage")) || 1), redoPages);
    const pageRedos = filteredRedos.slice((redoPage - 1) * REDO_PAGE, redoPage * REDO_PAGE);
    const homeQS = (kind = redoKind, page = redoPage) => {
      const arr = [];
      if (kind && kind !== "all") arr.push(`rkind=${kind}`);
      if (page > 1) arr.push(`rpage=${page}`);
      return arr.length ? `?${arr.join("&")}` : "";
    };
    const redoHome = redoSlots.length ? `
      <div class="section-head"><h2>未完成练习</h2><span class="sub">${redoSlots.length} 组</span><span class="spacer"></span><button class="chip-btn" id="clearAllRedos">清空全部</button></div>
      <div class="panel" id="homeRedos">
        <p class="hint">错题、收藏、学科、随机和今日任务分别保存，可单独继续或删除。</p>
        <div class="filter-row home-redo-filter">
          ${redoKinds.map(([k, label]) =>
            `<button class="chip-btn ${redoKind === k ? "on" : ""}" data-redo-kind="${k}">${label} · ${redoCounts[k] || 0}</button>`
          ).join("")}
        </div>
        <div class="redo-select-row">
          <button class="chip-btn" id="redoSelectPage">全选本页</button>
          <button class="chip-btn" id="redoSelectFiltered">全选当前筛选</button>
        </div>
        <div class="redo-bulk">
          <span class="rs-selected" id="redoSelected">已选 ${redoSelection.size} 组</span>
          <span class="spacer"></span>
          <button class="chip-btn" id="redoClearSelection" ${redoSelection.size ? "" : "disabled"}>取消选择</button>
          <button class="chip-btn" id="redoDeleteSelected" ${redoSelection.size ? "" : "disabled"}>删除选中</button>
        </div>
        ${filteredRedos.length ? `<div class="redo-slots home-redo-list">
          ${redoSlotRowsHtml(pageRedos, "data-home-del-slot", `#/home${homeQS(redoKind, redoPage)}`, true)}
        </div>` : `<div class="empty">该类型暂无未完成练习<br><br><a class="btn ghost sm" href="#/home">查看全部</a></div>`}
        ${redoPages > 1 ? `<div class="pager">
          ${redoPage > 1 ? `<a class="chip-btn" href="#/home${homeQS(redoKind, redoPage - 1)}">← 上一页</a>` : `<span class="chip-btn disabled">← 上一页</span>`}
          <span class="pager-info">第 ${redoPage} / ${redoPages} 页 · 共 ${filteredRedos.length} 组</span>
          ${redoPage < redoPages ? `<a class="chip-btn" href="#/home${homeQS(redoKind, redoPage + 1)}">下一页 →</a>` : `<span class="chip-btn disabled">下一页 →</span>`}
        </div>` : ""}
      </div>` : "";

    const cards = years
      .map((y) => {
        const papers = INDEX.filter((p) => p.year === y);
        return `
        <div class="section-head"><h2>${y} 年</h2><span class="sub">${papers.length} 个单元</span></div>
        <div class="grid">
          ${papers.map(paperCard).join("")}
        </div>`;
      })
      .join("");

    const goal = currentDailyGoal();
    const today = dayCounts();
    const doneToday = today.fresh;
    const oldToday = today.old;
    const goalPct = Math.min(100, Math.round((doneToday / goal) * 100));
    const goalMet = doneToday >= goal;
    const goalHtml = `
        <div class="goal-card">
          <div class="goal-head">
            <span>今日目标 <b>${doneToday}</b> / ${goal} 题<small>（仅计新题）</small></span>
            <span class="goal-state">${goalMet ? "已达成 ✓" : `还差 ${goal - doneToday} 题`}</span>
          </div>
          <div class="bar"><i style="width:${goalPct}%"></i></div>
          <div class="goal-sub">
            <span>今日旧题 ${oldToday} 题（已记录，不计入目标）</span>
            <button type="button" class="goal-edit" id="goalEditBtn">调整目标</button>
          </div>
        </div>`;
    const review = wrongDueStats();
    const task = dailyTaskPlan();
    const taskDone = task.total === 0;
    const smartOn = smartRandomOn();
    let taskSmartNote = "";
    if (task.newCount > 0) {
      if (!smartOn) taskSmartNote = "新题按普通随机抽取（薄弱章节加权已关闭）。";
      else {
        const taskModel = subjectWeightModel();
        const weakTxt = weakTopText(taskModel, null, 3);
        taskSmartNote = weakTxt
          ? `新题按薄弱章节智能加权抽取：${weakTxt}。`
          : taskModel.globalAtt
            ? "新题按薄弱章节智能加权抽取（暂无明显薄弱章节，暂等同普通随机）。"
            : "新题按薄弱章节智能加权抽取（暂无作答记录，暂等同普通随机）。";
      }
    }
    const taskNote = (task.dueAll > task.dueCount
      ? `今日有 <b>${task.dueAll}</b> 道错题到期，按每日上限 <b>${task.cap}</b> 题安排（今日已复习 ${task.reviewedToday} 题）；错题不计入新题目标。`
      : task.dueAll
        ? `先复习到期错题，再补足今日新题目标；错题不计入目标。`
        : `今天没有到期错题，做新题补足今日目标即可。`) + taskSmartNote;
    const taskHtml = `
        <div class="today-task ${taskDone ? "done" : ""}" id="todayTask">
          <div class="tt-head"><b>今日任务</b><span>${taskDone ? "已完成 ✓" : `共 ${task.total} 题`}</span></div>
          <div class="tt-parts">
            <div class="tt-part ${task.dueCount ? "due" : ""}"><span>到期错题</span><b>${task.dueCount}</b></div>
            <div class="tt-part"><span>目标还差</span><b>${task.remaining}</b></div>
            <div class="tt-part"><span>推荐新题</span><b>${task.newCount}</b></div>
          </div>
          <div class="tt-foot">
            <span class="hint">${taskNote}</span>
            <span class="tt-actions">
              <button type="button" class="chip-btn ${smartOn ? "on" : ""}" id="taskSmartToggle" title="切换随机抽题与今日任务的薄弱章节智能加权（越薄弱越容易被抽中）">薄弱章节加权：${smartOn ? "开" : "关"}</button>
              ${taskDone ? "" : `<button class="btn sm" id="startTodayTask">开始今日任务（${task.total} 题）</button>`}
            </span>
          </div>
        </div>`;
    const streak = currentStreak();
    const checkedInToday = today.total > 0;
    const reviewHtml = `
      <div class="panel today-review" id="todayReview">
        <div class="tr-head">
          <div>
            <h2>今日任务</h2>
            <p class="hint">按遗忘曲线安排：先清到期错题，再补足每日新题目标（旧题会记录但不计入完成度）。</p>
          </div>
          <div class="tr-pills">
            <span class="tr-pill ${checkedInToday ? "ok" : ""}">${checkedInToday ? "今日已打卡 ✓" : "今日待打卡"}</span>
            <span class="tr-pill">连续打卡 <b>${streak}</b> 天</span>
          </div>
        </div>
        <div class="tr-grid">
          <div class="tr-box ${review.due ? "due" : ""}"><b>${review.due}</b><span>今日到期错题</span></div>
          <div class="tr-box"><b>${review.total}</b><span>错题本总数</span></div>
          <div class="tr-box"><b>${redoSlots.length}</b><span>未完成练习</span></div>
        </div>
        <div class="tr-actions">
          ${review.due ? `<a class="btn sm" id="startDueReview" href="#/redo?kind=wrong&due=1">开始复习到期错题（${review.due} 题）</a>` : ""}
          ${!review.due && review.total ? `<span class="tr-ok">✓ 今天的到期错题已经复习完</span>` : ""}
          ${!review.total ? `<span class="tr-ok muted">暂无错题；先去刷一组新题，答错的题会自动进入错题本。</span>` : ""}
          ${review.total ? `<a class="btn ghost sm" href="#/wrong?order=review">错题本（按推荐复习排序）</a>` : ""}
        </div>
        ${taskHtml}
      </div>`;

    view.innerHTML = `
      <section class="hero">
        <h1>2026 执医笔试 · 六年套卷</h1>
        <p>2020–2025 年真题 · 全库 ${TOTAL_Q} 题 · 随时离线刷</p>
        <div class="hero-stats">
          <div class="hero-stat"><b>${o.answered}</b><span>已做题目</span></div>
          <div class="hero-stat"><b>${o.acc}%</b><span>${o.exclude ? "首做正确率" : "总正确率"}</span></div>
          <div class="hero-stat"><b>${Object.keys(store.wrong).length}</b><span>待攻克错题</span></div>
          <div class="hero-stat"><b>${o.attempts}</b><span>累计作答</span></div>
        </div>
        ${accModeControlHtml("home", o)}
        ${goalHtml}
        <div class="hero-actions">
          ${activeExam ? `<a class="btn" href="#/exam?paper=${activeExam.paperId}&run=1">继续考试 · ${activeMin ? "剩 " + activeMin + " 分钟" : "已超时"}</a>` : ""}
          ${lastInfo ? `<a class="btn" href="${esc(lastInfo.href)}">继续上次 · ${esc(lastInfo.label)}</a>` : ""}
          <button class="btn ghost" id="quickRandom" title="自选随机范围、题量与是否只做新题">随机练习</button>
          <a class="btn ghost" href="#/wrong">错题本</a>
        </div>
        <form class="hero-search" id="heroSearch">
          <input id="heroQ" placeholder="搜索题干、选项、考点、解析… 如：龛影、卡介苗" aria-label="搜索题库">
          <button class="btn" type="submit">搜索</button>
        </form>
      </section>
      ${reviewHtml}
      <div class="panel acc-trend-panel" id="accTrendPanel">${accTrendHtml()}</div>
      ${redoHome}
      <div class="section-head"><h2>选择套卷</h2><span class="sub">共 ${INDEX.length} 套 · ${totalQ} 题</span><span class="spacer"></span><a class="btn sm soft" href="#/search">全库搜索</a></div>
      ${cards}
      <div class="section-head"><h2>快捷入口</h2></div>
      <div class="grid">
        <a class="paper-card" href="#/wrong"><h3>错题本 <span class="unit-chip">${Object.keys(store.wrong).length}</span></h3><div class="meta"><span>答错自动收录，连对 2 次移出</span></div></a>
        <a class="paper-card" href="#/fav"><h3>收藏夹 <span class="unit-chip">${Object.keys(store.fav).length}</span></h3><div class="meta"><span>手动标记的重点题目</span></div></a>
        <a class="paper-card" href="#/cases"><h3>病例题专项</h3><div class="meta"><span>共用题干与 A3/A4 病例题</span></div></a>
        <a class="paper-card" href="#/trash"><h3>回收站 <span class="unit-chip">${(store.redoTrash || []).length}</span></h3><div class="meta"><span>最近删除的练习可恢复</span></div></a>
      </div>
    `;

    const qr = $("#quickRandom");
    if (qr) qr.addEventListener("click", openRandomPractice);
    bindAccModeControls(() => renderHome());
    bindAccTrend();
    const goalEditBtn = $("#goalEditBtn");
    if (goalEditBtn) goalEditBtn.addEventListener("click", openGoalModal);
    const todayTaskBtn = $("#startTodayTask");
    if (todayTaskBtn) todayTaskBtn.addEventListener("click", startTodayTask);
    const taskSmartBtn = $("#taskSmartToggle");
    if (taskSmartBtn) taskSmartBtn.addEventListener("click", () => {
      store.settings.smartRandom = !smartRandomOn();
      save();
      renderHome();
      toast(store.settings.smartRandom ? "已开启薄弱章节智能加权抽题" : "已关闭薄弱章节智能加权，改为纯随机抽题");
    });
    const hs = $("#heroSearch");
    if (hs) hs.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = $("#heroQ").value.trim();
      location.hash = v ? `#/search?q=${encodeURIComponent(v)}` : "#/search";
    });
    $$("[data-home-del-slot]").forEach((b) =>
      b.addEventListener("click", () => {
        confirmDeleteRedoSlot(b.dataset.homeDelSlot, () => renderHome());
      })
    );
    const pageKeys = pageRedos.map(redoSlotId);
    const filteredKeys = filteredRedos.map(redoSlotId);
    const syncVisibleChecks = () => $$("[data-slot-check]").forEach((cb) => {
      cb.checked = redoSelection.has(cb.dataset.slotCheck);
    });
    const syncRedoBulk = () => {
      const count = redoSelection.size;
      const selected = $("#redoSelected");
      if (selected) selected.textContent = `已选 ${count} 组`;
      const del = $("#redoDeleteSelected");
      if (del) del.disabled = count === 0;
      const clear = $("#redoClearSelection");
      if (clear) clear.disabled = count === 0;
      const pageAll = pageKeys.length > 0 && pageKeys.every((k) => redoSelection.has(k));
      const pageBtn = $("#redoSelectPage");
      if (pageBtn) {
        pageBtn.textContent = pageAll ? "取消本页" : "全选本页";
        pageBtn.disabled = pageKeys.length === 0;
      }
      const filteredBtn = $("#redoSelectFiltered");
      if (filteredBtn) filteredBtn.disabled = filteredKeys.length === 0 || filteredKeys.every((k) => redoSelection.has(k));
    };
    $$("[data-slot-check]").forEach((cb) => {
      cb.checked = redoSelection.has(cb.dataset.slotCheck);
      cb.addEventListener("change", () => {
        if (cb.checked) redoSelection.add(cb.dataset.slotCheck);
        else redoSelection.delete(cb.dataset.slotCheck);
        syncRedoBulk();
      });
    });
    syncRedoBulk();
    const selectPageBtn = $("#redoSelectPage");
    if (selectPageBtn) {
      selectPageBtn.addEventListener("click", () => {
        const all = pageKeys.length > 0 && pageKeys.every((k) => redoSelection.has(k));
        pageKeys.forEach((k) => (all ? redoSelection.delete(k) : redoSelection.add(k)));
        syncVisibleChecks();
        syncRedoBulk();
      });
    }
    const selectFilteredBtn = $("#redoSelectFiltered");
    if (selectFilteredBtn) {
      selectFilteredBtn.addEventListener("click", () => {
        filteredKeys.forEach((k) => redoSelection.add(k));
        syncVisibleChecks();
        syncRedoBulk();
      });
    }
    const clearSelectionBtn = $("#redoClearSelection");
    if (clearSelectionBtn) {
      clearSelectionBtn.addEventListener("click", () => {
        redoSelection.clear();
        syncVisibleChecks();
        syncRedoBulk();
      });
    }
    const delSelected = $("#redoDeleteSelected");
    if (delSelected) {
      delSelected.addEventListener("click", () => {
        const keys = [...redoSelection].filter((k) => store.redos && store.redos[k]);
        if (!keys.length) return toast("请先选择要删除的练习");
        const counts = { wrong: 0, fav: 0, subject: 0, random: 0, task: 0 };
        keys.forEach((k) => {
          const r = store.redos[k];
          if (r && counts[r.kind] != null) counts[r.kind]++;
        });
        const detail = [
          counts.wrong ? `错题 ${counts.wrong} 组` : "",
          counts.fav ? `收藏 ${counts.fav} 组` : "",
          counts.subject ? `学科 ${counts.subject} 组` : "",
          counts.random ? `随机 ${counts.random} 组` : "",
          counts.task ? `今日任务 ${counts.task} 组` : "",
        ].filter(Boolean).join(" · ");
        modal(
          `<h3>删除选中的 ${keys.length} 组练习？</h3><p class="sub">${detail}。删除后可在提示中撤销，不影响答题统计和错题本。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doDeleteSelectedRedos" style="background:var(--red);border-color:var(--red)">删除</button></div>`,
          (root, close) => {
            $("#doDeleteSelectedRedos", root).addEventListener("click", () => {
              const snapshot = {};
              keys.forEach((k) => {
                if (store.redos[k]) snapshot[k] = JSON.parse(JSON.stringify(store.redos[k]));
              });
              deleteRedoKeys(keys);
              close();
              showUndoToast({
                message: `已删除 ${keys.length} 组未完成练习`,
                restoreMessage: `已恢复 ${Object.keys(snapshot).length} 组未完成练习`,
                snapshot,
                selectionKeys: keys,
                expiresAt: Date.now() + 8000,
              });
              renderHome();
            });
          }
        );
      });
    }
    const clearAllBtn = $("#clearAllRedos");
    if (clearAllBtn) {
      clearAllBtn.addEventListener("click", () => {
        const counts = { wrong: 0, fav: 0, subject: 0, random: 0, task: 0 };
        redoSlots.forEach((r) => {
          counts[r.kind] = (counts[r.kind] || 0) + 1;
        });
        const detail = [
          counts.wrong ? `错题 ${counts.wrong} 组` : "",
          counts.fav ? `收藏 ${counts.fav} 组` : "",
          counts.subject ? `学科 ${counts.subject} 组` : "",
          counts.random ? `随机 ${counts.random} 组` : "",
          counts.task ? `今日任务 ${counts.task} 组` : "",
        ].filter(Boolean).join(" · ");
        modal(
          `<h3>清空全部未完成练习？</h3><p class="sub">共 ${redoSlots.length} 组（${detail}）。清空后可在提示中撤销，不影响答题统计和错题本。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doClearAllRedos" style="background:var(--red);border-color:var(--red)">清空</button></div>`,
          (root, close) => {
            $("#doClearAllRedos", root).addEventListener("click", () => {
              const snapshot = JSON.parse(JSON.stringify(store.redos || {}));
              clearAllRedoSlots();
              close();
              showUndoToast({
                message: "已清空未完成练习",
                restoreMessage: `已恢复 ${Object.keys(snapshot).length} 组未完成练习`,
                snapshot,
                selectionKeys: [],
                expiresAt: Date.now() + 8000,
              });
              renderHome();
            });
          }
        );
      });
    }
    $$("[data-redo-kind]").forEach((b) =>
      b.addEventListener("click", () => {
        location.hash = `#/home${homeQS(b.dataset.redoKind, 1)}`;
      })
    );
    if (params.get("rkind") || Number(params.get("rpage")) > 1) {
      const el = $("#homeRedos");
      if (el) {
        requestAnimationFrame(() => {
          window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - 72) });
        });
      }
    }
    setNav("home");
  }

  function paperCard(p) {
    const st = paperStat(p.id);
    const pct = Math.round((st.done / st.total) * 100);
    return `
      <a class="paper-card" href="#/paper/${p.id}">
        <h3>${p.year} 一试 <span class="unit-chip">U${p.unit}</span></h3>
        <div class="meta"><span>${st.total} 题</span><span>${st.done ? st.done + " 已做" : "未开始"}</span></div>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <div class="foot">
          <span class="acc">${st.exclude ? "首做正确率" : "正确率"} <b>${st.accN ? st.acc + "%" : "—"}</b></span>
          <span class="btn sm soft">${st.done ? "继续" : "开始"}</span>
        </div>
      </a>`;
  }

  function randomPracticeOptions() {
    const saved = store.settings.randomPractice || {};
    const years = [...new Set(INDEX.map((p) => p.year))].sort((a, b) => b - a);
    const units = [...new Set(INDEX.map((p) => p.unit))].sort((a, b) => a - b);
    const validYears = new Set(years.map(String));
    const validUnits = new Set(units.map(String));
    const selYears = new Set((Array.isArray(saved.years) ? saved.years : []).map(String).filter((y) => validYears.has(y)));
    const selUnits = new Set((Array.isArray(saved.units) ? saved.units : []).map(String).filter((u) => validUnits.has(u)));
    if (selYears.size === years.length) selYears.clear();
    if (selUnits.size === units.length) selUnits.clear();
    const rawCount = Math.floor(Number(saved.count));
    return {
      years,
      units,
      selYears,
      selUnits,
      count: rawCount >= 1 ? rawCount : 30,
      onlyNew: !!saved.onlyNew,
    };
  }

  function randomDoneByPaper() {
    const done = {};
    for (const id of Object.keys(store.history || {})) {
      const pid = paperOf(id);
      done[pid] = (done[pid] || 0) + 1;
    }
    return done;
  }

  function randomPoolStats(opt, doneByPaper) {
    let total = 0;
    let fresh = 0;
    for (const p of INDEX) {
      if (opt.selYears.size && !opt.selYears.has(String(p.year))) continue;
      if (opt.selUnits.size && !opt.selUnits.has(String(p.unit))) continue;
      const count = Number(p.count) || 0;
      total += count;
      fresh += Math.max(0, count - (doneByPaper[p.id] || 0));
    }
    return { total, fresh };
  }

  function openPickerModal(cfg) {
    const years = (cfg.years || []).map(Number).filter(Number.isFinite);
    const units = (cfg.units || []).map(Number).filter(Number.isFinite);
    const showYears = years.length > 0;
    const showUnits = units.length > 0;
    const validYears = new Set(years.map(String));
    const validUnits = new Set(units.map(String));
    const selYears = new Set(showYears ? (cfg.defaultYears || []).map(String).filter((y) => validYears.has(y)) : []);
    const selUnits = new Set(showUnits ? (cfg.defaultUnits || []).map(String).filter((u) => validUnits.has(u)) : []);
    if (showYears && selYears.size === years.length) selYears.clear();
    if (showUnits && selUnits.size === units.length) selUnits.clear();
    const presets = cfg.presets || [10, 20, 30, 50, 100, 150];
    const maxCount = Math.max(1, TOTAL_Q || 3600);
    const statsNow = () => cfg.stats(selYears, selUnits);
    const yearText = () =>
      selYears.size ? [...selYears].sort((a, b) => Number(b) - Number(a)).join("、") + " 年" : "全部年份";
    const unitText = () =>
      selUnits.size
        ? [...selUnits].sort((a, b) => Number(a) - Number(b)).map((u) => `U${u}`).join("、")
        : "全部单元";
    const initial = statsNow();
    const initialAvail = cfg.defaultOnlyNew ? initial.fresh : initial.total;
    const defaultCount = cfg.defaultAll
      ? Math.max(1, initialAvail || 1)
      : Math.max(1, Math.floor(Number(cfg.count)) || 30);
    const smartEnabled = cfg.smart !== false;
    const smartModel = smartEnabled ? subjectWeightModel() : null;
    const scopeText = () => {
      const bits = [];
      if (cfg.scopePrefix) bits.push(cfg.scopePrefix);
      if (showYears) bits.push(yearText());
      if (showUnits) bits.push(unitText());
      return bits.join(" · ") || "当前范围";
    };
    modal(
      `<h3>${esc(cfg.title || "随机练习")}</h3>
       <p class="sub">${esc(cfg.subtitle || "自选范围、题量与是否只做新题，从符合条件的题目中随机抽题。")}</p>
       <div class="rand-group">
         ${showYears ? `<div class="filter-row rand-row">
           <span class="filter-label">年份</span>
           <button type="button" class="chip-btn" data-rand-year="all">全部</button>
           ${years.map((y) => `<button type="button" class="chip-btn" data-rand-year="${y}">${y}</button>`).join("")}
         </div>` : ""}
         ${showUnits ? `<div class="filter-row rand-row">
           <span class="filter-label">单元</span>
           <button type="button" class="chip-btn" data-rand-unit="all">全部</button>
           ${units.map((u) => `<button type="button" class="chip-btn" data-rand-unit="${u}">U${u}</button>`).join("")}
         </div>` : ""}
         <div class="filter-row rand-row">
           <span class="filter-label">题量</span>
           ${presets.map((n) => `<button type="button" class="chip-btn" data-rand-count="${n}">${n} 题</button>`).join("")}
           <button type="button" class="chip-btn" data-rand-count="all" title="抽取当前范围内全部可用题目">全部</button>
         </div>
         <div class="rand-custom">
           <label class="filter-label" for="randCount">自定义</label>
           <input type="number" id="randCount" min="1" max="${maxCount}" step="1" inputmode="numeric" value="${defaultCount}" aria-label="随机题量">
           <span class="rand-custom-unit">题</span>
         </div>
         <label class="rand-check"><input type="checkbox" id="randOnlyNew" ${cfg.defaultOnlyNew ? "checked" : ""}><span>只选新题（未做过的题）</span></label>
         ${smartEnabled ? `<label class="rand-check"><input type="checkbox" id="randSmart" ${smartRandomOn() ? "checked" : ""}><span>薄弱章节智能加权（越薄弱的章节越容易被抽中）</span></label>` : ""}
       </div>
       <p class="rand-summary" id="randSummary" role="status" aria-live="polite"></p>
       <div class="modal-actions">
         <button type="button" class="btn ghost" data-close>取消</button>
         <button type="button" class="btn" id="randStart">开始随机</button>
       </div>`,
      (root, close) => {
        const countInput = $("#randCount", root);
        const onlyNewInput = $("#randOnlyNew", root);
        const smartInput = $("#randSmart", root);
        const summary = $("#randSummary", root);
        const startBtn = $("#randStart", root);
        let starting = false;
        const readCount = () => {
          const raw = countInput.value.trim();
          if (!raw) return 0;
          const n = Math.floor(Number(raw));
          return Number.isFinite(n) && n >= 1 ? n : 0;
        };
        const update = () => {
          root.querySelectorAll("[data-rand-year]").forEach((b) =>
            b.classList.toggle("on", b.dataset.randYear === "all" ? selYears.size === 0 : selYears.has(b.dataset.randYear))
          );
          root.querySelectorAll("[data-rand-unit]").forEach((b) =>
            b.classList.toggle("on", b.dataset.randUnit === "all" ? selUnits.size === 0 : selUnits.has(b.dataset.randUnit))
          );
          const req = readCount();
          const stats = statsNow();
          const onlyNew = onlyNewInput.checked;
          const smart = smartInput ? smartInput.checked : false;
          const available = onlyNew ? stats.fresh : stats.total;
          const take = req > 0 ? Math.min(req, available) : 0;
          root.querySelectorAll("[data-rand-count]").forEach((b) => {
            const v = b.dataset.randCount;
            b.classList.toggle("on", v === "all" ? available > 0 && req === available : Number(v) === req);
          });
          const scoped = scopeText();
          let text = `当前范围：<span class="nowrap">${esc(scoped)}</span> · 共 <span class="nowrap"><b>${stats.total}</b> 题</span>，其中新题 <span class="nowrap"><b>${stats.fresh}</b> 题</span>`;
          if (!req) {
            text += "<br>请输入 1 题以上的随机题量。";
            startBtn.disabled = true;
            startBtn.textContent = cfg.startLabel || "开始随机";
          } else if (!available) {
            text += `<br>${onlyNew && stats.total ? "所选范围的新题已全部做完，可取消「只选新题」" : "所选范围没有可抽取的题目"}`;
            startBtn.disabled = true;
            startBtn.textContent = cfg.startLabel || "开始随机";
          } else {
            text += `<br>将随机抽取 <span class="nowrap"><b>${take}</b> 题</span>${take < req ? "（可用题目不足，按全部可抽题计）" : ""}`;
            startBtn.disabled = starting;
            startBtn.textContent = starting ? "正在抽题…" : `${cfg.startLabel || "开始随机"}（${take} 题）`;
          }
          if (smartEnabled) {
            if (!smart) {
              text += "<br>本次不加权：范围内题目等概率抽取（纯随机）。";
            } else {
              const present = cfg.scopeSubjects ? cfg.scopeSubjects(selYears, selUnits) : null;
              const weakTxt = weakTopText(smartModel, present, 4);
              if (weakTxt) text += `<br><span class="weak-top">薄弱章节智能加权：${weakTxt}</span>`;
              else if (smartModel && smartModel.globalAtt) text += "<br>当前范围内没有明显的薄弱章节，本次等同普通随机。";
              else text += "<br>暂无作答记录，薄弱章节智能加权暂等同普通随机。";
            }
          }
          summary.innerHTML = text;
        };
        countInput.addEventListener("input", update);
        countInput.addEventListener("change", () => {
          const n = readCount();
          if (n) countInput.value = String(Math.min(n, maxCount));
          update();
        });
        onlyNewInput.addEventListener("change", update);
        if (smartInput) smartInput.addEventListener("change", update);
        root.querySelectorAll("[data-rand-year]").forEach((b) =>
          b.addEventListener("click", () => {
            const v = b.dataset.randYear;
            if (v === "all") selYears.clear();
            else if (selYears.has(v)) selYears.delete(v);
            else selYears.add(v);
            if (selYears.size === years.length) selYears.clear();
            update();
          })
        );
        root.querySelectorAll("[data-rand-unit]").forEach((b) =>
          b.addEventListener("click", () => {
            const v = b.dataset.randUnit;
            if (v === "all") selUnits.clear();
            else if (selUnits.has(v)) selUnits.delete(v);
            else selUnits.add(v);
            if (selUnits.size === units.length) selUnits.clear();
            update();
          })
        );
        root.querySelectorAll("[data-rand-count]").forEach((b) =>
          b.addEventListener("click", () => {
            const v = b.dataset.randCount;
            if (v === "all") {
              const stats = statsNow();
              const avail = onlyNewInput.checked ? stats.fresh : stats.total;
              if (avail > 0) countInput.value = String(avail);
            } else {
              countInput.value = v;
            }
            update();
          })
        );
        startBtn.addEventListener("click", async () => {
          if (starting) return;
          const req = readCount();
          if (!req) return;
          starting = true;
          update();
          try {
            const result = await cfg.onStart({
              selYears,
              selUnits,
              requested: req,
              onlyNew: onlyNewInput.checked,
              smart: smartInput ? smartInput.checked : false,
              close,
            });
            if (result === false && startBtn.isConnected) {
              starting = false;
              update();
            }
          } catch (e) {
            if (startBtn.isConnected) {
              starting = false;
              update();
              toast(e.message);
            }
          }
        });
        update();
      }
    );
  }

  function openRandomPractice() {
    if (!INDEX.length) return toast("题库为空");
    const opt = randomPracticeOptions();
    const doneByPaper = randomDoneByPaper();
    openPickerModal({
      title: "随机练习",
      subtitle: "自选年份、单元（可多选）、题量与是否只做新题，从符合条件的题目中随机抽题；可开启薄弱章节智能加权。",
      years: opt.years,
      units: opt.units,
      defaultYears: [...opt.selYears],
      defaultUnits: [...opt.selUnits],
      count: opt.count,
      defaultOnlyNew: opt.onlyNew,
      stats: (selY, selU) => randomPoolStats({ selYears: selY, selUnits: selU }, doneByPaper),
      scopeSubjects: (selY, selU) =>
        subjectsInPapers(
          INDEX.filter(
            (p) =>
              (!selY.size || selY.has(String(p.year))) &&
              (!selU.size || selU.has(String(p.unit)))
          ).map((p) => p.id)
        ),
      onStart: async ({ selYears, selUnits, requested, onlyNew, smart, close }) => {
        const paperIds = INDEX.filter(
          (p) =>
            (!selYears.size || selYears.has(String(p.year))) &&
            (!selUnits.size || selUnits.has(String(p.unit)))
        ).map((p) => p.id);
        if (!paperIds.length) {
          toast("所选范围没有可抽取的题目");
          return false;
        }
        await loadPapers(paperIds);
        const pool = [];
        for (const pid of paperIds) {
          for (const q of allQuestions(pid)) {
            if (onlyNew && store.history[q.id]) continue;
            pool.push(q.id);
          }
        }
        if (!pool.length) {
          toast(onlyNew ? "所选范围的新题已全部做完，可取消「只选新题」" : "所选范围没有可抽取的题目");
          return false;
        }
        const take = Math.min(requested, pool.length);
        const ids = weightedPickIds(pool, take, smart, smart ? subjectWeightModel() : null);
        store.settings.randomPractice = {
          count: requested,
          onlyNew,
          years: selYears.size ? [...selYears].sort((a, b) => Number(b) - Number(a)) : [],
          units: selUnits.size ? [...selUnits].sort((a, b) => Number(a) - Number(b)) : [],
        };
        session = {
          paperId: paperOf(ids[0]),
          mode: "random",
          ids,
          idx: 0,
          answers: {},
          flags: {},
          startedAt: Date.now(),
          exam: false,
          shuffleOpts: optionShuffleOn(),
          orderSalt: Math.floor(Math.random() * 0x7fffffff),
          inline: true,
          filter: {
            years: [...selYears].map(Number),
            units: [...selUnits].map(Number),
            onlyNew,
          },
        };
        saveRedo();
        setLastForSession(session, 0);
        save();
        close();
        if (take < requested) toast(`符合条件的题目共 ${pool.length} 道，已全部抽取`);
        location.hash = `#/practice?inline=1&redo=1&slot=${encodeURIComponent(session.slotKey)}`;
        renderPractice();
      },
    });
  }

  function openPaperRandomPicker(paperId) {
    const paper = PAPERS[paperId];
    if (!paper) return toast("题库缺失");
    const meta = paper.meta || {};
    const total = paper.questions.length;
    const scope = `${meta.year || ""} 一试 U${meta.unit || ""}`;
    openPickerModal({
      title: "随机练习",
      subtitle: "自选本卷随机题量与是否只做新题，可按薄弱章节智能加权；退出后可在「未完成练习」继续。",
      scopePrefix: scope,
      years: [],
      units: [],
      defaultAll: true,
      stats: () => ({ total, fresh: paper.questions.filter((q) => !store.history[q.id]).length }),
      scopeSubjects: () => subjectsInPapers([paperId]),
      onStart: async ({ requested, onlyNew, smart, close }) => {
        const pool = paper.questions.filter((q) => !(onlyNew && store.history[q.id]));
        if (!pool.length) {
          toast(onlyNew ? "本卷的新题已全部做完，可取消「只选新题」" : "本卷没有题目");
          return false;
        }
        const take = Math.min(requested, pool.length);
        const ids = weightedPickIds(pool, take, smart, smart ? subjectWeightModel() : null);
        session = {
          paperId,
          mode: "random",
          ids,
          idx: 0,
          answers: {},
          flags: {},
          startedAt: Date.now(),
          exam: false,
          shuffleOpts: optionShuffleOn(),
          orderSalt: Math.floor(Math.random() * 0x7fffffff),
          inline: true,
          filter: { years: [meta.year], units: [meta.unit], onlyNew, paperId },
        };
        saveRedo();
        setLastForSession(session, 0);
        save();
        close();
        if (take < requested) toast(`符合条件的题目共 ${pool.length} 道，已全部抽取`);
        location.hash = `#/practice?inline=1&redo=1&slot=${encodeURIComponent(session.slotKey)}`;
        renderPractice();
      },
    });
  }

  function openFavPicker() {
    const favIds = Object.keys(store.fav || {});
    if (!favIds.length) return toast("收藏夹是空的");
    const years = [...new Set(INDEX.map((p) => p.year))].sort((a, b) => b - a);
    const units = [...new Set(INDEX.map((p) => p.unit))].sort((a, b) => a - b);
    const saved = store.settings.favPractice || {};
    const savedYears = (Array.isArray(saved.years) ? saved.years : []).map(String).filter((y) => years.includes(Number(y)));
    const savedUnits = (Array.isArray(saved.units) ? saved.units : []).map(String).filter((u) => units.includes(Number(u)));
    const hasSavedCount = Number(saved.count) > 0;
    const statsOf = (selY, selU) => {
      let total = 0;
      let fresh = 0;
      for (const id of favIds) {
        const m = paperMetaOf(id);
        if (selY.size && !selY.has(String(m.year))) continue;
        if (selU.size && !selU.has(String(m.unit))) continue;
        total++;
        if (!store.history[id]) fresh++;
      }
      return { total, fresh };
    };
    openPickerModal({
      title: "收藏重做 · 自选抽题",
      subtitle: "从收藏夹中按年份、单元、题量随机抽题，可只选未做过的新题，可按薄弱章节智能加权。",
      scopePrefix: "收藏夹",
      years,
      units,
      defaultYears: savedYears,
      defaultUnits: savedUnits,
      defaultAll: !hasSavedCount,
      count: hasSavedCount ? Number(saved.count) : undefined,
      defaultOnlyNew: !!saved.onlyNew,
      stats: statsOf,
      scopeSubjects: (selY, selU) =>
        subjectsOfIds(
          favIds.filter((id) => {
            const m = paperMetaOf(id);
            return (!selY.size || selY.has(String(m.year))) && (!selU.size || selU.has(String(m.unit)));
          })
        ),
      onStart: async ({ selYears, selUnits, requested, onlyNew, smart, close }) => {
        const chosen = favIds.filter((id) => {
          const m = paperMetaOf(id);
          return (
            (!selYears.size || selYears.has(String(m.year))) &&
            (!selUnits.size || selUnits.has(String(m.unit))) &&
            (!onlyNew || !store.history[id])
          );
        });
        if (!chosen.length) {
          toast(onlyNew ? "所选范围的收藏题都已做过，可取消「只选新题」" : "所选范围没有收藏题");
          return false;
        }
        await loadPapers([...new Set(chosen.map(paperOf))]);
        const validIds = chosen.filter((id) => findQuestion(id));
        if (!validIds.length) {
          toast("所选范围没有可抽题目");
          return false;
        }
        const take = Math.min(requested, validIds.length);
        const ids = weightedPickIds(validIds, take, smart, smart ? subjectWeightModel() : null);
        const filter = {};
        if (selYears.size) filter.years = [...selYears].map(Number);
        if (selUnits.size) filter.units = [...selUnits].map(Number);
        if (onlyNew) filter.onlyNew = true;
        store.settings.favPractice = {
          count: requested,
          onlyNew,
          years: selYears.size ? [...selYears].sort((a, b) => Number(b) - Number(a)) : [],
          units: selUnits.size ? [...selUnits].sort((a, b) => Number(a) - Number(b)) : [],
        };
        session = {
          paperId: paperOf(ids[0]),
          mode: "fav",
          ids,
          idx: 0,
          answers: {},
          flags: {},
          startedAt: Date.now(),
          exam: false,
          shuffleOpts: optionShuffleOn(),
          orderSalt: Math.floor(Math.random() * 0x7fffffff),
          inline: true,
          filter,
        };
        saveRedo();
        setLastForSession(session, 0);
        save();
        close();
        if (take < requested) toast(`符合条件的题目共 ${validIds.length} 道，已全部抽取`);
        location.hash = `#/practice?inline=1&redo=1&slot=${encodeURIComponent(session.slotKey)}`;
        renderPractice();
      },
    });
  }

  async function renderCases() {
    setNav("home");
    view.innerHTML = `<div class="practice-top"><a class="chip-btn" href="#/home">← 题库</a><span class="title">病例题专项</span></div><div class="empty">正在加载病例题…</div>`;
    try {
      await loadPapers(INDEX.map((p) => p.id));
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}<br><br><a class="btn ghost" href="#/home">返回题库</a></div>`;
      return;
    }
    const pools = {};
    for (const cat of Object.keys(CASE_CATEGORIES)) {
      pools[cat] = [];
      for (const p of INDEX) {
        for (const q of allQuestions(p.id)) {
          if (CASE_CATEGORIES[cat].match(q)) pools[cat].push(q);
        }
      }
    }
    view.innerHTML = `
      <div class="practice-top"><a class="chip-btn" href="#/home">← 题库</a><span class="title">病例题专项</span><span class="count">${pools.shared.length} / ${pools.a34.length} 题</span></div>
      <div class="panel">
        <h2>病例题 / 共用题干专项</h2>
        <p class="hint">病例题题干较长、信息关联多。选择类别后可按年份、单元、题量与是否只做新题抽取练习。</p>
        <div class="grid case-grid">
          ${Object.entries(CASE_CATEGORIES).map(([cat, info]) => {
            const pool = pools[cat] || [];
            const fresh = pool.filter((q) => !store.history[q.id]).length;
            return `<button type="button" class="paper-card case-card" data-case-cat="${cat}">
              <h3>${esc(info.label)} <span class="unit-chip">${pool.length} 题</span></h3>
              <div class="meta"><span>已做 ${pool.length - fresh}/${pool.length}</span><span>未做 ${fresh} 题</span></div>
              <div class="foot"><span class="acc">${cat === "shared" ? "含共用题干材料" : "A3/A4 病例题"}</span><span class="btn sm soft">自选抽题</span></div>
            </button>`;
          }).join("")}
        </div>
        <p class="hint" style="margin:14px 0 0">共用题干题会显示完整病例材料；A3/A4 病例题按题型标签筛选。退出后可在「未完成练习」继续。</p>
      </div>`;
    $$("[data-case-cat]").forEach((b) =>
      b.addEventListener("click", () => openCasesPicker(b.dataset.caseCat))
    );
  }

  function openCasesPicker(category) {
    const info = CASE_CATEGORIES[category];
    if (!info) return;
    const pool = [];
    for (const p of INDEX) {
      for (const q of allQuestions(p.id)) {
        if (info.match(q)) pool.push(q);
      }
    }
    if (!pool.length) return toast("暂无该类题目");
    const years = [...new Set(INDEX.map((p) => p.year))].sort((a, b) => b - a);
    const units = [...new Set(INDEX.map((p) => p.unit))].sort((a, b) => a - b);
    const saved = (store.settings.casesPractice && store.settings.casesPractice[category]) || {};
    const savedYears = (Array.isArray(saved.years) ? saved.years : []).map(String).filter((y) => years.includes(Number(y)));
    const savedUnits = (Array.isArray(saved.units) ? saved.units : []).map(String).filter((u) => units.includes(Number(u)));
    const statsOf = (selY, selU) => {
      let total = 0;
      let fresh = 0;
      for (const q of pool) {
        const m = paperMetaOf(q.id);
        if (selY.size && !selY.has(String(m.year))) continue;
        if (selU.size && !selU.has(String(m.unit))) continue;
        total++;
        if (!store.history[q.id]) fresh++;
      }
      return { total, fresh };
    };
    openPickerModal({
      title: `病例题专项 · ${info.label}`,
      subtitle: "自选年份、单元、题量与是否只做新题，抽取该类题练习；可开启薄弱章节智能加权。",
      scopePrefix: info.label,
      years,
      units,
      defaultYears: savedYears,
      defaultUnits: savedUnits,
      count: Number(saved.count) > 0 ? Number(saved.count) : 20,
      defaultOnlyNew: !!saved.onlyNew,
      stats: statsOf,
      scopeSubjects: (selY, selU) => {
        const set = new Set();
        for (const q of pool) {
          const m = paperMetaOf(q.id);
          if (selY.size && !selY.has(String(m.year))) continue;
          if (selU.size && !selU.has(String(m.unit))) continue;
          set.add(subjectOf(q));
        }
        return set;
      },
      onStart: async ({ selYears, selUnits, requested, onlyNew, smart, close }) => {
        const chosen = pool.filter((q) => {
          const m = paperMetaOf(q.id);
          return (
            (!selYears.size || selYears.has(String(m.year))) &&
            (!selUnits.size || selUnits.has(String(m.unit))) &&
            (!onlyNew || !store.history[q.id])
          );
        });
        if (!chosen.length) {
          toast(onlyNew ? "所选范围的新题已全部做完" : "所选范围没有可抽题目");
          return false;
        }
        const take = Math.min(requested, chosen.length);
        const ids = weightedPickIds(chosen, take, smart, smart ? subjectWeightModel() : null);
        const filter = {
          category,
          years: [...selYears].map(Number),
          units: [...selUnits].map(Number),
          onlyNew,
        };
        store.settings.casesPractice = Object.assign({}, store.settings.casesPractice || {});
        store.settings.casesPractice[category] = {
          count: requested,
          onlyNew,
          years: selYears.size ? [...selYears].sort((a, b) => Number(b) - Number(a)) : [],
          units: selUnits.size ? [...selUnits].sort((a, b) => Number(a) - Number(b)) : [],
        };
        session = {
          paperId: paperOf(ids[0]),
          mode: "random",
          ids,
          idx: 0,
          answers: {},
          flags: {},
          startedAt: Date.now(),
          exam: false,
          shuffleOpts: optionShuffleOn(),
          orderSalt: Math.floor(Math.random() * 0x7fffffff),
          inline: true,
          filter,
        };
        saveRedo();
        setLastForSession(session, 0);
        save();
        close();
        if (take < requested) toast(`符合条件的题目共 ${chosen.length} 道，已全部抽取`);
        location.hash = `#/practice?inline=1&redo=1&slot=${encodeURIComponent(session.slotKey)}`;
        renderPractice();
      },
    });
  }

  function shortDate(ts) {
    const d = new Date(Number(ts) || Date.now());
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  async function renderMastered() {
    setNav("wrong");
    const mastered = store.mastered || {};
    const ids = Object.keys(mastered);
    if (!ids.length) {
      view.innerHTML = `<div class="practice-top"><a class="chip-btn" href="#/wrong">← 错题本</a><span class="title">已攻克档案</span><span class="count">0 题</span></div>
        <div class="panel"><h2>已攻克错题</h2><p class="hint">错题连续答对 2 次移出错题本后，会在这里留档，可随时重新加入错题本。</p><div class="empty">还没有攻克的错题</div></div>`;
      return;
    }
    view.innerHTML = `<div class="empty">正在加载…</div>`;
    try {
      await loadPapers(ids.map(paperOf));
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    const kw = (params.get("kw") || "").trim();
    const all = ids
      .map((id) => ({ id, q: findQuestion(id), rec: mastered[id] || {} }))
      .filter((x) => x.q)
      .sort((a, b) => (Number(b.rec.at) || 0) - (Number(a.rec.at) || 0));
    const filtered = kw ? all.filter(({ q }) => questionMatchesKw(q, kw)) : all;
    const PAGE_SIZE = 12;
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    const page = Math.min(Math.max(1, Number(params.get("mpage")) || 1), pages);
    const pageItems = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const makeQS = (o = {}) => {
      const k = o.kw !== undefined ? o.kw : kw;
      const pg = o.page !== undefined ? o.page : page;
      const arr = [];
      if (k) arr.push(`kw=${encodeURIComponent(k)}`);
      if (pg > 1) arr.push(`mpage=${pg}`);
      return arr.length ? `?${arr.join("&")}` : "";
    };
    view.innerHTML = `
      <div class="practice-top"><a class="chip-btn" href="#/wrong">← 错题本</a><span class="title">已攻克档案</span><span class="count">${all.length} 题</span></div>
      <div class="panel">
        <h2>已攻克错题</h2>
        <p class="hint">错题连续答对 2 次后保留在这里，可重新加入错题本或从档案移除。共 ${all.length} 题${kw ? ` · 搜索匹配 ${filtered.length} 题` : ""}</p>
        <div class="filter-row coll-search-row">
          <span class="filter-label">搜索</span>
          <input class="search-input coll-kw" id="masteredKw" type="search" placeholder="搜题干、选项、考点、解析…" value="${esc(kw)}" aria-label="搜索已攻克错题">
          <button type="button" class="chip-btn" id="masteredKwBtn">搜索</button>
          ${kw ? `<a class="chip-btn" href="#/mastered">清除</a>` : ""}
        </div>
        ${filtered.length ? `<div class="list">
          ${pageItems.map(({ id, q, rec }) => {
            const m = paperMetaOf(id);
            return `<div class="list-item">
              <div class="body">
                <div class="s">${q.no}. ${esc(q.stem)}</div>
                <div class="m">${m.year} U${m.unit} · 正确答案 ${esc(q.answer)} · ${esc(subjectOf(q))} · 历史错误 ${rec.wrongCount || 1} 次${rec.cause ? ` · 错因：${esc(wrongCauseLabel(rec.cause) || rec.cause)}` : ""}${rec.at ? ` · 攻克于 ${shortDate(rec.at)}` : ""}</div>
              </div>
              <button type="button" class="btn sm soft" data-readd-mastered="${esc(id)}">重新加入错题本</button>
              <button type="button" class="chip-btn" data-remove-mastered="${esc(id)}" title="从档案移除">×</button>
            </div>`;
          }).join("")}
        </div>
        ${pages > 1 ? `<div class="pager">
          ${page > 1 ? `<a class="chip-btn" href="#/mastered${makeQS({ page: page - 1 })}">← 上一页</a>` : `<span class="chip-btn disabled">← 上一页</span>`}
          <span class="pager-info">第 ${page} / ${pages} 页 · 共 ${filtered.length} 题</span>
          ${page < pages ? `<a class="chip-btn" href="#/mastered${makeQS({ page: page + 1 })}">下一页 →</a>` : `<span class="chip-btn disabled">下一页 →</span>`}
        </div>` : ""}` : `<div class="empty">没有匹配的已攻克错题</div>`}
      </div>`;
    const kwInput = $("#masteredKw");
    const applyKw = () => {
      if (!kwInput) return;
      location.hash = `#/mastered${makeQS({ kw: kwInput.value.trim() || null, page: 1 })}`;
    };
    const kwBtn = $("#masteredKwBtn");
    if (kwBtn) kwBtn.addEventListener("click", applyKw);
    if (kwInput) kwInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        applyKw();
      }
    });
    $$("[data-readd-mastered]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = b.dataset.readdMastered;
        const rec = (store.mastered || {})[id] || {};
        store.wrong = store.wrong || {};
        const w = { streak: 0, last: Date.now(), lastWrong: "", wrongCount: Math.max(1, Number(rec.wrongCount) || 1) };
        if (rec.cause) w.cause = rec.cause;
        store.wrong[id] = w;
        if (store.mastered) delete store.mastered[id];
        save();
        renderMastered();
        toast("已重新加入错题本");
      })
    );
    $$("[data-remove-mastered]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = b.dataset.removeMastered;
        if (store.mastered) delete store.mastered[id];
        save();
        renderMastered();
        toast("已从已攻克档案移除");
      })
    );
  }

  async function renderDoubts() {
    setNav("settings");
    const doubts = store.doubts || {};
    const ids = Object.keys(doubts);
    if (!ids.length) {
      view.innerHTML = `<div class="practice-top"><a class="chip-btn" href="#/settings">← 设置</a><span class="title">存疑题目</span><span class="count">0 题</span></div>
        <div class="panel"><h2>存疑题目清单</h2><p class="hint">做题时点「？存疑」可标记有疑问的题目，汇总后可在这里查看或导出。</p><div class="empty">还没有标记存疑的题目</div></div>`;
      return;
    }
    view.innerHTML = `<div class="empty">正在加载…</div>`;
    try {
      await loadPapers(ids.map(paperOf));
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    const kw = (params.get("kw") || "").trim();
    const all = ids
      .map((id) => ({ id, q: findQuestion(id), rec: doubts[id] || {} }))
      .filter((x) => x.q)
      .sort((a, b) => (Number(b.rec.at) || 0) - (Number(a.rec.at) || 0));
    const filtered = kw ? all.filter(({ q }) => questionMatchesKw(q, kw)) : all;
    const PAGE_SIZE = 12;
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    const page = Math.min(Math.max(1, Number(params.get("dpage")) || 1), pages);
    const pageItems = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const makeQS = (o = {}) => {
      const k = o.kw !== undefined ? o.kw : kw;
      const pg = o.page !== undefined ? o.page : page;
      const arr = [];
      if (k) arr.push(`kw=${encodeURIComponent(k)}`);
      if (pg > 1) arr.push(`dpage=${pg}`);
      return arr.length ? `?${arr.join("&")}` : "";
    };
    view.innerHTML = `
      <div class="practice-top"><a class="chip-btn" href="#/settings">← 设置</a><span class="title">存疑题目</span><span class="count">${all.length} 题</span></div>
      <div class="panel">
        <h2>存疑题目清单</h2>
        <p class="hint">共 ${all.length} 题${kw ? ` · 搜索匹配 ${filtered.length} 题` : ""}。可导出成文本，方便集中核对题干、答案或解析。</p>
        <div class="filter-row coll-search-row">
          <span class="filter-label">搜索</span>
          <input class="search-input coll-kw" id="doubtKw" type="search" placeholder="搜题干、选项、考点、解析…" value="${esc(kw)}" aria-label="搜索存疑题目">
          <button type="button" class="chip-btn" id="doubtKwBtn">搜索</button>
          ${kw ? `<a class="chip-btn" href="#/doubts">清除</a>` : ""}
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:4px">
          ${filtered.length ? `<button type="button" class="btn" id="exportDoubts">导出存疑题目（${filtered.length} 题）</button>` : ""}
        </div>
        ${filtered.length ? `<div class="list" id="doubtList">
          ${pageItems.map(({ id, q, rec }) => {
            const m = paperMetaOf(id);
            return `<div class="list-item">
              <div class="body">
                <div class="s">${q.no}. ${esc(q.stem)}</div>
                <div class="m">${m.year} U${m.unit} · 正确答案 ${esc(q.answer)} · ${esc(subjectOf(q))}${rec.at ? ` · 标记于 ${shortDate(rec.at)}` : ""}</div>
              </div>
              <a class="btn sm soft" href="#/practice?paper=${paperOf(id)}&mode=seq&start=${q.no}">查看</a>
              <button type="button" class="chip-btn" data-remove-doubt="${esc(id)}" title="移除存疑标记">×</button>
            </div>`;
          }).join("")}
        </div>
        ${pages > 1 ? `<div class="pager">
          ${page > 1 ? `<a class="chip-btn" href="#/doubts${makeQS({ page: page - 1 })}">← 上一页</a>` : `<span class="chip-btn disabled">← 上一页</span>`}
          <span class="pager-info">第 ${page} / ${pages} 页 · 共 ${filtered.length} 题</span>
          ${page < pages ? `<a class="chip-btn" href="#/doubts${makeQS({ page: page + 1 })}">下一页 →</a>` : `<span class="chip-btn disabled">下一页 →</span>`}
        </div>` : ""}` : `<div class="empty">没有匹配的存疑题目</div>`}
      </div>`;
    const kwInput = $("#doubtKw");
    const applyKw = () => {
      if (!kwInput) return;
      location.hash = `#/doubts${makeQS({ kw: kwInput.value.trim() || null, page: 1 })}`;
    };
    const kwBtn = $("#doubtKwBtn");
    if (kwBtn) kwBtn.addEventListener("click", applyKw);
    if (kwInput) kwInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        applyKw();
      }
    });
    const exportBtn = $("#exportDoubts");
    if (exportBtn) {
      exportBtn.addEventListener("click", () => {
        exportQuestionsText(filtered.map((x) => x.q), `存疑题目-${todayKey()}.txt`, "存疑题目");
      });
    }
    $$("[data-remove-doubt]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = b.dataset.removeDoubt;
        if (store.doubts) delete store.doubts[id];
        save();
        renderDoubts();
        toast("已移除存疑标记");
      })
    );
  }

  /* ---------------- paper detail ---------------- */
  async function renderPaper(id) {
    setNav("home");
    view.innerHTML = `<div class="empty">正在加载 ${esc(id)} …</div>`;
    try {
      await loadPaper(id);
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}<br><br><a class="btn ghost" href="#/home">返回题库</a></div>`;
      return;
    }
    const p = PAPERS[id];
    const st = paperStat(id);
    const excludeRedo = st.exclude;
    const accLabel = excludeRedo ? "首做正确率" : "正确率";
    const wrongN = p.questions.filter((q) => store.wrong[q.id]).length;
    const pct = Math.round((st.done / st.total) * 100);
    view.innerHTML = `
      <div class="practice-top">
        <a class="chip-btn" href="#/home">← 题库</a>
        <span class="title">${p.meta.year} 一试 · 第 ${p.meta.unit} 单元</span>
        <span class="count">${p.questions.length} 题</span>
      </div>
      <div class="panel">
        <h2>${p.meta.year} 一试 U${p.meta.unit}</h2>
        <p class="hint">进度 ${st.done}/${st.total} · ${accLabel} ${st.accN ? st.acc + "%" : "—"} · 错题 ${wrongN}</p>
        ${p.meta.note ? `<p class="hint" style="color:var(--amber)">${esc(p.meta.note)}</p>` : ""}
        <div class="bar"><i style="width:${pct}%"></i></div>
        <div class="stat-row" style="margin-top:18px">
          <div class="stat-box"><b>${st.done}</b><span>已做</span></div>
          <div class="stat-box"><b>${st.accN ? st.acc + "%" : "—"}</b><span>${accLabel}</span></div>
          <div class="stat-box"><b>${wrongN}</b><span>错题</span></div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:20px">
          <a class="btn" href="#/practice?paper=${id}&mode=seq">顺序练习</a>
          <button class="btn ghost" id="paperRandomBtn" type="button">随机练习</button>
          <a class="btn ghost" href="#/practice?paper=${id}&mode=wrong">只做错题</a>
          <a class="btn ghost" href="#/exam?paper=${id}">模拟考试</a>
        </div>
        ${st.done ? `<div style="margin-top:12px"><button class="chip-btn" id="resetPaper" style="color:var(--red);border-color:var(--red)">重置本卷进度</button></div>` : ""}
      </div>
      <div class="panel">
        <h2>答题卡</h2>
        <p class="hint">点击题号可直接跳题</p>
        <div class="sheet-grid" id="paperSheet"></div>
      </div>
    `;
    const grid = $("#paperSheet");
    p.questions.forEach((q) => {
      const h = store.history[q.id];
      const b = document.createElement("a");
      b.className = "sheet-cell" + (h ? (h.lastOk ? " ok" : " bad") : "");
      b.textContent = q.no;
      b.href = `#/practice?paper=${id}&mode=seq&start=${q.no}`;
      grid.appendChild(b);
    });
    const paperRandomBtn = $("#paperRandomBtn");
    if (paperRandomBtn) paperRandomBtn.addEventListener("click", () => openPaperRandomPicker(id));
    const resetBtn = $("#resetPaper");
    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        modal(
          `<h3>重置「${esc(p.meta.year)} 一试 U${esc(p.meta.unit)}」？</h3><p class="sub">将清除本卷 ${st.done} 道题的作答记录与错题标记，其他套卷不受影响。统计中的正确率会随之下降。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doResetPaper" style="background:var(--red);border-color:var(--red)">重置</button></div>`,
          (root, close) => {
            $("#doResetPaper", root).addEventListener("click", () => {
              const prefix = id + "-";
              let removed = 0;
              for (const qid of Object.keys(store.history)) {
                if (qid.startsWith(prefix)) {
                  delete store.history[qid];
                  if (store.firstTry) delete store.firstTry[qid];
                  removed++;
                }
              }
              p.questions.forEach((q) => {
                delete store.wrong[q.id];
                delete store.fav[q.id];
                if (store.mastered) delete store.mastered[q.id];
                if (store.doubts) delete store.doubts[q.id];
              });
              if (store.last && store.last.paperId === id) store.last = null;
              save();
              close();
              toast(`已重置本卷 ${removed} 道题的记录`);
              renderPaper(id);
            });
          }
        );
      });
    }
  }

  /* ---------------- practice ---------------- */
  async function ensureSessionFromHash(params) {
    const inline = params.get("inline");
    const paperId = params.get("paper");
    const mode = params.get("mode") || "seq";
    const start = params.get("start");
    const wantReview = mode === "review";
    const effectiveMode = wantReview ? "seq" : mode;
    if (session) {
      if (inline && session.inline) {
        const slot = params.get("slot") || null;
        const current = session.slotKey || redoSlotKey(session.mode, session.filter);
        if (!slot || slot === current) return session;
      }
      if (
        !inline && !session.inline && paperId && session.paperId === paperId &&
        session.mode === effectiveMode && !!session.reveal === wantReview
      ) return session;
      session = null;
    }
    if (inline) {
      const slot = params.get("slot") || null;
      const r = slot
        ? (store.redos || {})[slot]
        : store.redo || Object.values(store.redos || {}).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0];
      if (!r || !Array.isArray(r.ids) || !r.ids.length) return null;
      try {
        await loadPapers(r.ids.map(paperOf));
      } catch (e) {
        toast(e.message);
        return null;
      }
      store.redo = r;
      session = {
        paperId: paperOf(r.ids[0]),
        mode: r.kind || "wrong",
        ids: r.ids.slice(),
        idx: Math.max(0, Math.min(Number(r.idx) || 0, r.ids.length - 1)),
        answers: Object.assign({}, r.answers || {}),
        flags: Object.assign({}, r.flags || {}),
        revealed: Object.assign({}, r.revealed || {}),
        misclick: Object.assign({}, r.misclick || {}),
        startedAt: r.startedAt || Date.now(),
        exam: false,
        inline: true,
        shuffleOpts: r.shuffleOpts != null ? r.shuffleOpts : optionShuffleOn(),
        orderSalt: r.orderSalt || Math.floor(Math.random() * 0x7fffffff),
        slotKey: redoSlotId(r),
        filter: Object.assign({}, r.filter || {}),
        extra: Object.assign({}, r.extra || {}),
        skippedGroups: Object.assign({}, r.skippedGroups || {}),
      };
      return session;
    }
    if (!paperId) return null;
    try {
      await loadPaper(paperId);
    } catch (e) {
      toast(e.message);
      return null;
    }
    if (mode === "review") {
      const ex = store.lastExam;
      if (!ex || ex.paperId !== paperId) return null;
      buildSession(paperId, "seq");
      session.ids = ex.ids.slice();
      session.answers = Object.assign({}, ex.answers);
      session.reveal = true;
      session.exam = false;
      const focusId = ex.focusId && session.ids.includes(ex.focusId) ? ex.focusId : null;
      let idx = focusId ? session.ids.indexOf(focusId) : 0;
      if (start) {
        const q = findQuestion(paperId + "-" + String(Number(start)).padStart(3, "0"));
        if (q) {
          const i = session.ids.indexOf(q.id);
          if (i >= 0) idx = i;
        }
      }
      session.idx = Math.max(0, idx);
      return session;
    }
    return buildSession(paperId, mode, start);
  }

  async function renderPractice() {
    const params = new URLSearchParams((location.hash.split("?")[1] || ""));
    const s = await ensureSessionFromHash(params);
    if (!s) {
      view.innerHTML = `<div class="empty">练习已结束或数据缺失。<br><br><a class="btn ghost" href="#/home">返回题库</a></div>`;
      return;
    }
    const q = findQuestion(s.ids[s.idx]);
    if (!q) {
      view.innerHTML = `<div class="empty">题目不存在。<br><br><a class="btn ghost" href="#/home">返回题库</a></div>`;
      return;
    }
    const answered = s.answers[q.id] !== undefined;
    const isReview = s.reveal;
    const revealed = !!(s.revealed && s.revealed[q.id]);
    const choice = s.answers[q.id];
    const correct = choice === q.answer;
    const p = PAPERS[s.paperId] || { meta: {} };
    const headerMeta = s.inline ? `${s.ids.length} 题` : `${p.meta.year || ""} U${p.meta.unit || ""}`;
    const isCase = !!(s.mode === "random" && s.filter && s.filter.category && CASE_CATEGORIES[s.filter.category]);
    const title = s.mode === "task" ? "今日任务" : s.mode === "random" ? (isCase ? "病例题专项" : "随机练习") : s.mode === "wrong" ? "错题重做" : s.mode === "fav" ? "收藏重做" : s.mode === "subject" ? `学科练习${s.filter && s.filter.subject ? ` · ${s.filter.subject}` : ""}` : isReview ? "试卷回顾" : "顺序练习";
    if (s.inline) {
      const backParam = params.get("back");
      s.backTo = backParam && /^#\/(home|cases|paper)(\/|\?|$)/.test(backParam) ? backParam : null;
    }
    const defaultBack = s.mode === "wrong" || s.mode === "fav" ? `#/${s.mode}${redoQuery(s.filter)}`
      : s.mode === "subject" ? "#/stats"
        : isCase ? "#/cases"
          : s.mode === "random" && s.filter && s.filter.paperId ? `#/paper/${s.filter.paperId}` : "#/home";
    const backHref = s.backTo || (s.inline ? defaultBack : `#/paper/${s.paperId}`);
    const prevH = store.history[q.id];
    const fav = !!store.fav[q.id];
    const flag = !!s.flags[q.id];
    const doubt = !!(store.doubts && store.doubts[q.id]);
    const isExtra = !!(s.extra && s.extra[q.id]);
    const groupBarHtml = stemGroupBarHtml(s, q);
    if (!answered && !isReview) {
      if (!s.qShown || s.qShown.id !== q.id) s.qShown = { id: q.id, at: Date.now() };
    } else if (s.qShown && s.qShown.id !== q.id) {
      s.qShown = null;
    }

    const order = optionOrderFor(q, s);
    const shuffledNow = orderIsShuffled(order);
    // 打乱状态下答完题，给一个「按原顺序查看」的入口，方便对照解析里的字母
    const wasShuffled = !!(s.optOrderCache && orderIsShuffled(s.optOrderCache[q.id] || OPTION_KEYS));
    const orderBarHtml = shuffledNow && answered
      ? `<div class="opt-order-bar"><span>选项已随机打乱</span><button class="chip-btn" id="restoreOrderBtn">按原顺序查看</button></div>`
      : !shuffledNow && wasShuffled && s.originalShown && s.originalShown[q.id]
        ? `<div class="opt-order-bar"><span>当前为原卷选项顺序</span><button class="chip-btn" id="shuffleOrderBtn">恢复随机顺序</button></div>`
        : "";
    let optsHtml = "";
    order.forEach((k, i) => {
      if (q.options[k] == null) return;
      let cls = "opt";
      if (answered || isReview) {
        cls += " locked";
        if (!isReview && k === choice) cls += correct ? " correct" : " wrong";
        if (isReview && k === q.answer) cls += " correct";
        if (isReview && k === choice && choice !== q.answer) cls += " wrong";
        if (isReview && k !== q.answer && k !== choice) cls += " dim";
        if (!isReview && k === q.answer) cls += " correct";
      }
      // 打乱时用 A/B/C/D/E 标注位置，真选项字母放在 data-opt 里
      // 用 div 而不是 button：按钮内文字无法拖选复制；role/tabindex 保留点击与键盘操作
      const label = shuffledNow ? OPTION_KEYS[i] : k;
      const locked = answered || isReview;
      optsHtml += `<div class="${cls}" data-opt="${k}" role="button"${locked ? ` aria-disabled="true"` : ` tabindex="0"`}>
        <span class="letter">${label}</span><span class="body">${esc(q.options[k])}</span></div>`;
    });
    // 打乱后「答案」行的字母会与原卷不同，补一句位置提示，避免和解析里的字母混淆
    const answerLetterHint = shuffledNow && answered
      ? `（本题位置 ${OPTION_KEYS[order.indexOf(q.answer)]}，原卷为 ${esc(q.answer)}）`
      : "";

    const ansText = q.options[q.answer] || "";
    let expBody = q.explain || "";
    if (ansText) {
      // 解析首行常常就是「（答案）」，与上方答案行重复，去掉。比较时忽略粗体标记、括号与空白差异
      const norm = (v) => String(v || "").replace(/\*\*/g, "").replace(/[\s（）()［］【】]/g, "");
      const first = expBody.split("\n")[0] || "";
      const plain = norm(first);
      const ansNorm = norm(ansText);
      if (ansNorm && (plain === ansNorm || plain.startsWith(ansNorm) && plain.length <= ansNorm.length + 5)) {
        expBody = expBody.split("\n").slice(1).join("\n");
      }
    }

    const canUndoMisclick = answered && !isReview && !s.exam && !revealed && !correct && !!misclickSnapOf(q, s);
    const expHtml = (answered || isReview) && !s.exam
      ? `<div class="feedback">
          <div class="verdict ${revealed ? "neutral" : correct || isReview ? "ok" : "bad"}"><span class="dot"></span>${revealed ? "已查看答案" : isReview ? "本题回顾" : correct ? "回答正确" : "回答错误"}${!isReview && prevH && prevH.lastMs ? `<span class="ans-time">本题用时 ${(prevH.lastMs / 1000).toFixed(1)} 秒</span>` : ""}</div>
          <div class="ans-line"><span class="ans-label">答案</span><b>${esc(q.answer || "?")}</b><span>${fmt(ansText)}</span>${answerLetterHint ? `<span class="ans-hint">${answerLetterHint}</span>` : ""}</div>
          <div class="explain">
            ${q.point ? `<div class="point"><b>考点</b><br>${esc(q.point)}</div>` : ""}
            <h4>解析</h4>
            <div class="exp-text">${fmt(expBody || "暂无解析", q.tables, "explain")}</div>
            ${prevH && prevH.n > 1 ? `<p style="color:var(--muted);font-size:12.5px">累计作答 ${prevH.n} 次，答对 ${prevH.ok} 次</p>` : ""}
          </div>
          ${canUndoMisclick ? `<div class="misclick-row"><span>手误点错了？</span><button type="button" class="chip-btn" id="misclickBtn">点错了，本题不计入错题</button></div>` : ""}
        </div>`
      : "";

    view.innerHTML = `
      <div class="practice-shell">
        <div class="practice-top">
          <a class="chip-btn" href="${backHref}">← 退出</a>
          <span class="title">${esc(title)} · ${headerMeta}</span>
          <span class="count">${s.idx + 1} / ${s.ids.length}</span>
        </div>
        <div class="pbar"><i style="width:${((s.idx + 1) / s.ids.length) * 100}%"></i></div>
        <article class="qcard">
          <div class="qhead">
            ${q.type ? `<span class="tag">${esc(q.type)}</span>` : ""}
            ${q.repeats && q.repeats.length ? `<span class="tag gold">同题 ${esc(q.repeats.slice(0, 2).join("、"))}</span>` : ""}
            ${isExtra ? `<span class="tag extra">同题干补充</span>` : ""}
            <span class="qno">${q.no}</span>
          </div>
          ${groupBarHtml}
          ${q.shared ? `<div class="shared">${fmt(q.shared, q.tables, "shared")}</div>` : ""}
          <p class="stem">${fmt(q.stem, q.tables, "stem")}</p>
          ${qImageHtml(q)}
          ${isReview ? `<div class="review-banner">回顾模式 · 选项不可修改<a class="chip-btn" href="#/practice?paper=${s.paperId}&mode=seq">重新练习</a></div>` : ""}
          <div class="options" id="opts">${optsHtml}</div>
          ${orderBarHtml}
          ${expHtml}
          <div class="ques-actions">
            <button class="btn ghost sm" id="prevBtn" ${s.idx === 0 ? "disabled" : ""}>← 上一题</button>
            <button class="chip-btn ${fav ? "on" : ""}" id="favBtn">${fav ? "★ 已收藏" : "☆ 收藏"}</button>
            <button class="chip-btn ${flag ? "on" : ""}" id="flagBtn">${flag ? "● 已标记" : "○ 标记"}</button>
            <button class="chip-btn ${doubt ? "on" : ""}" id="doubtBtn" title="标记题目存疑，可在设置页汇总导出">${doubt ? "！已存疑" : "？存疑"}</button>
            ${!answered && !isReview ? `<button class="chip-btn" id="revealBtn">看答案</button>` : ""}
            <span class="spacer"></span>
            <button class="btn sm ghost" id="sheetBtn">答题卡</button>
            <button class="btn sm" id="nextBtn">${s.idx + 1 >= s.ids.length ? "完成" : "下一题 →"}</button>
          </div>
        </article>
        <p class="kbd-hint">A–E 选择 · Enter 下一题 · ← 上一题 · F 收藏 · / 搜索</p>
      </div>`;

    setNav("home");

    bindOptionEvents((btn) => chooseOption(btn.dataset.opt));
    const misclickBtn = $("#misclickBtn");
    if (misclickBtn) {
      misclickBtn.addEventListener("click", () => {
        if (!undoWrongAttempt(q, s)) return;
        renderPractice();
        toast("已撤销本次作答，本题不计入错题，可重新选择");
      });
    }
    $("#prevBtn").addEventListener("click", () => go(-1));
    $("#nextBtn").addEventListener("click", () => go(1));
    $("#sheetBtn").addEventListener("click", showSheet);
    $("#favBtn").addEventListener("click", () => {
      if (store.fav[q.id]) delete store.fav[q.id];
      else store.fav[q.id] = true;
      save();
      renderPractice();
    });
    $("#flagBtn").addEventListener("click", () => {
      s.flags[q.id] = !s.flags[q.id];
      saveRedo();
      renderPractice();
    });
    $("#doubtBtn").addEventListener("click", () => {
      store.doubts = store.doubts || {};
      if (store.doubts[q.id]) delete store.doubts[q.id];
      else store.doubts[q.id] = { at: Date.now() };
      save();
      toast(store.doubts[q.id] ? "已标记存疑，可在设置页汇总导出" : "已取消存疑");
      renderPractice();
    });
    const addGroupBtn = $("#addStemGroupBtn");
    if (addGroupBtn) {
      addGroupBtn.addEventListener("click", () => {
        const res = addStemGroupSiblings(s, q);
        if (!res.added.length) return;
        setLastForSession(s, s.idx);
        save();
        saveRedo();
        toast(`已临时加入其余 ${res.added.length} 题，按原卷顺序从本组第 1 题开始做`);
        window.scrollTo(0, 0);
        renderPractice();
      });
    }
    const skipGroupBtn = $("#skipStemGroupBtn");
    if (skipGroupBtn) {
      skipGroupBtn.addEventListener("click", () => {
        const group = stemGroupOf(q);
        if (!group) return;
        s.skippedGroups = s.skippedGroups || {};
        s.skippedGroups[group.id] = true;
        saveRedo();
        renderPractice();
      });
    }
    const revealBtn = $("#revealBtn");
    if (revealBtn) {
      revealBtn.addEventListener("click", () => {
        s.answers[q.id] = "";
        s.revealed = s.revealed || {};
        s.revealed[q.id] = true;
        s.qShown = null;
        save();
        saveRedo();
        renderPractice();
      });
    }
    const restoreBtn = $("#restoreOrderBtn");
    if (restoreBtn) {
      restoreBtn.addEventListener("click", () => {
        s.originalShown = s.originalShown || {};
        s.originalShown[q.id] = true;
        renderPractice();
      });
    }
    const shuffleBtn = $("#shuffleOrderBtn");
    if (shuffleBtn) {
      shuffleBtn.addEventListener("click", () => {
        if (s.originalShown) delete s.originalShown[q.id];
        renderPractice();
      });
    }
    // 手机左右滑动切题（避开选项、按钮、可横向滚动的表格与图片）
    const card = $(".qcard");
    if (card) {
      let sx = 0, sy = 0, st = 0, tracking = false;
      card.addEventListener("touchstart", (e) => {
        if (e.touches.length !== 1) { tracking = false; return; }
        const t = e.target;
        if (t && t.closest && t.closest("button, a, input, select, textarea, .qtable-wrap, .qimg, .opt")) {
          tracking = false;
          return;
        }
        tracking = true;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        st = Date.now();
      }, { passive: true });
      card.addEventListener("touchend", (e) => {
        if (!tracking) return;
        tracking = false;
        if (Date.now() - st > 900) return;
        const t = e.changedTouches && e.changedTouches[0];
        if (!t) return;
        const dx = t.clientX - sx;
        const dy = t.clientY - sy;
        if (Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
        if (dx < 0) go(1); else go(-1);
      }, { passive: true });
    }
  }


  // 选项是带 role="button" 的 div（不用 button 才能拖选复制文字）：
  // 拖选文字后松手会触发 click，需判断选区是否落在当前选项内，避免误作答；
  // 键盘 Enter / 空格仍等同于点击；已作答/回顾的选项（aria-disabled）不绑定。
  function hasSelectedTextIn(el) {
    const sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    if (!sel.toString().trim()) return false;
    return el.contains(sel.getRangeAt(0).commonAncestorContainer);
  }

  function bindOptionEvents(pick) {
    $$("#opts .opt").forEach((el) => {
      if (el.getAttribute("aria-disabled") === "true") return;
      el.addEventListener("click", () => {
        if (hasSelectedTextIn(el)) return;
        pick(el);
      });
      el.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        pick(el);
      });
    });
  }

  function chooseOption(k) {
    if (!session) return;
    const q = findQuestion(session.ids[session.idx]);
    if (!q) return;
    if (session.answers[q.id] !== undefined && !session.reveal) return;
    if (session.reveal) return;
    session.answers[q.id] = k;
    if (!session.exam) {
      const shown = session.qShown && session.qShown.id === q.id ? Date.now() - session.qShown.at : null;
      session.qShown = null;
      const ok = k === q.answer;
      let snap;
      if (shown != null) {
        const d = Math.max(1, Math.min(600000, Math.round(shown)));
        session.timed = session.timed || {};
        session.timed[q.id] = d;
        snap = recordAnswer(q, k, ok, d);
      } else {
        snap = recordAnswer(q, k, ok);
      }
      if (!ok && snap) {
        session.misclick = session.misclick || {};
        session.misclick[q.id] = snap;
      } else if (session.misclick) {
        delete session.misclick[q.id];
      }
      setLastForSession(session, session.idx);
      save();
      saveRedo();
      renderPractice();
      setTimeout(() => {
        const fb = $(".feedback");
        if (fb && fb.getBoundingClientRect().bottom > window.innerHeight) {
          fb.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }, 60);
      if (k === q.answer && store.settings.autoNextCorrect && session.idx + 1 < session.ids.length) {
        const autoSess = session;
        setTimeout(() => {
          if (session !== autoSess || !location.hash.startsWith("#/practice")) return;
          if (!autoSess.ids || autoSess.ids[autoSess.idx] !== q.id) return;
          if (autoSess.answers && autoSess.answers[q.id] !== k) return;
          if ($("#modalRoot").children.length) return;
          go(1);
        }, 700);
      }
    } else {
      save();
      renderPractice();
    }
  }

  function go(delta) {
    if (!session) return;
    const next = session.idx + delta;
    if (next < 0) return;
    if (next >= session.ids.length) {
      if (session.exam) return submitExam();
      finishPractice();
      return;
    }
    session.idx = next;
    session.qShown = null;
    saveRedo();
    if (!session.reveal) {
      setLastForSession(session, next);
      save();
    }
    renderPractice();
  }

  function finishPractice() {
    const s = session;
    if (s.inline) clearRedo();
    let done = 0, ok = 0, peeked = 0;
    for (const id of s.ids) {
      const q = findQuestion(id);
      if (s.revealed && s.revealed[id]) { peeked++; continue; }
      if (s.answers[id] !== undefined) {
        done++;
        if (s.answers[id] === q.answer) ok++;
      }
    }
    const timedVals = Object.values(s.timed || {});
    const avgSec = timedVals.length ? timedVals.reduce((a, b) => a + b, 0) / timedVals.length / 1000 : null;
    const isCase = s.mode === "random" && s.filter && s.filter.category;
    const secondary = s.mode === "subject"
      ? `<a class="btn ghost" href="#/stats" data-close>学科统计</a>`
      : s.mode === "fav"
        ? `<a class="btn ghost" href="#/fav${redoQuery(s.filter)}" data-close>去收藏夹</a>`
        : s.mode === "task"
          ? `<a class="btn ghost" href="#/stats" data-close>查看统计</a>`
          : isCase
            ? `<a class="btn ghost" href="#/cases" data-close>返回病例题</a>`
            : `<a class="btn ghost" href="#/wrong${redoQuery(s.filter)}" data-close>去错题本</a>`;
    const defaultBack = isCase ? "#/cases" : s.mode === "random" && s.filter && s.filter.paperId ? `#/paper/${s.filter.paperId}` : "#/home";
    const backAction = s.backTo
      ? `<a class="btn" href="${esc(s.backTo)}" data-close>返回未完成练习</a>`
      : `<a class="btn" href="${esc(defaultBack)}" data-close>${isCase ? "返回病例题" : defaultBack.startsWith("#/paper/") ? "返回该套卷" : "返回题库"}</a>`;
    modal(
      `<h3>本组练习完成</h3>
       <p class="sub">共 ${s.ids.length} 题，作答 ${done} 题，答对 ${ok} 题。${avgSec != null ? `平均每题用时 ${avgSec.toFixed(1)} 秒。` : ""}${peeked ? `另有 ${peeked} 题查看了答案，未计入正确率。` : ""}</p>
       <div class="stat-row">
         <div class="stat-box"><b>${done}</b><span>作答</span></div>
         <div class="stat-box"><b>${done ? Math.round((ok / done) * 100) : 0}%</b><span>正确率</span></div>
         <div class="stat-box"><b>${Object.keys(store.wrong).length}</b><span>错题总数</span></div>
       </div>
       <div class="modal-actions">
         <button class="btn ghost" data-close>留在此页</button>
         ${secondary}
         ${backAction}
       </div>`
    );
  }

  function showSheet() {
    const s = session;
    let extraCount = 0;
    const cells = s.ids
      .map((id, i) => {
        const q = findQuestion(id);
        const a = s.answers[id];
        const isExtra = !!(s.extra && s.extra[id]);
        if (isExtra) extraCount++;
        let cls = "sheet-cell";
        if (a !== undefined) cls += !s.exam && a === q.answer ? " ok" : s.exam ? "" : " bad";
        if (i === s.idx) cls += " cur";
        if (s.flags[id]) cls += " flag";
        if (isExtra) cls += " extra";
        return `<button class="${cls}" data-jump="${i}"${isExtra ? ' title="同题干临时补充"' : ""}>${q.no}</button>`;
      })
      .join("");
    modal(
      `<button class="close" data-close>×</button>
       <h3>答题卡</h3>
       <p class="sub">${s.ids.length} 题 · 已答 ${Object.keys(s.answers).length} 题${extraCount ? ` · 含同题干补充 ${extraCount} 题（虚线格为补充题）` : ""}</p>
       <div class="sheet-grid">${cells}</div>`,
      (root, close) => {
        $$("[data-jump]", root).forEach((b) =>
          b.addEventListener("click", () => {
            s.idx = Number(b.dataset.jump);
            s.qShown = null;
            saveRedo();
            if (!s.reveal) {
              setLastForSession(s, s.idx);
              save();
            }
            close();
            renderPractice();
          })
        );
      }
    );
  }

  /* ---------------- exam ---------------- */
  async function renderExamStart() {
    const params = new URLSearchParams((location.hash.split("?")[1] || ""));
    const id = params.get("paper");
    const active = store.activeExam;
    if (id) {
      try { await loadPaper(id); } catch (e) { return toast(e.message); }
      const p = INDEX.find((x) => x.id === id) || {};
      const label = `${p.year || ""} 一试 · 第 ${p.unit || ""} 单元`;
      if (active && active.paperId === id && !params.get("fresh")) {
        location.hash = `#/exam?paper=${id}&run=1`;
        return;
      }
      if (active && active.paperId !== id) {
        const left = Math.max(0, Math.ceil((active.deadline - Date.now()) / 60000));
        const ap = INDEX.find((x) => x.id === active.paperId) || {};
        modal(
          `<h3>已有一场考试进行中</h3><p class="sub">当前正在进行「${esc(ap.year || "")} 一试 U${esc(ap.unit || "")}」，剩余 ${left} 分钟。开始新考试会放弃该场进度（不计入成绩）。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><a class="btn ghost" href="#/exam?paper=${esc(active.paperId)}&run=1" data-close>继续原来那场</a><button class="btn" id="startNewExam" style="background:var(--red);border-color:var(--red)">放弃并开考</button></div>`,
          (root, close) => {
            $("#startNewExam", root).addEventListener("click", () => {
              close();
              clearExam();
              session = null;
              beginExam(id);
            });
          }
        );
        return;
      }
      modal(
        `<h3>开始模拟考试？</h3><p class="sub">${esc(label)} · ${PAPERS[id].questions.length} 题 · 150 分钟。开始后立即计时，中途退出本次考试不计入成绩。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="confirmStartExam">开始考试</button></div>`,
        (root, close) => {
          $("#confirmStartExam", root).addEventListener("click", () => {
            close();
            beginExam(id);
          });
        }
      );
      return;
    }
    // choose paper
    view.innerHTML = `
      <div class="practice-top"><a class="chip-btn" href="#/home">← 题库</a><span class="title">模拟考试</span></div>
      <div class="panel">
        <h2>选择一套试卷</h2>
        <p class="hint">150 题 · 150 分钟 · 交卷后统一评分</p>
        ${active ? `<p class="hint" style="color:var(--amber)">有一场考试尚未交卷：<a href="#/exam?paper=${esc(active.paperId)}&run=1">继续考试 →</a></p>` : ""}
        <div class="list">
          ${INDEX.map((p) => `<a class="list-item" href="#/exam?paper=${p.id}"><div class="body"><div class="s">${p.year} 一试 · 第 ${p.unit} 单元</div><div class="m">${p.count} 题</div></div><span class="btn sm soft">开考</span></a>`).join("")}
        </div>
      </div>`;
  }

  async function beginExam(paperId) {
    await loadPaper(paperId);
    if (!PAPERS[paperId]) return toast("题库缺失");
    session = {
      paperId,
      mode: "exam",
      ids: PAPERS[paperId].questions.map((q) => q.id),
      idx: 0,
      answers: {},
      flags: {},
      qTimes: {},
      startedAt: Date.now(),
      deadline: Date.now() + 150 * 60 * 1000,
      exam: true,
      shuffleOpts: optionShuffleOn(),
      orderSalt: Math.floor(Math.random() * 0x7fffffff),
    };
    saveExam();
    location.hash = `#/exam?paper=${paperId}&run=1`;
    renderExam();
  }

  async function renderExam() {
    if (!session || !session.exam) {
      const params = new URLSearchParams((location.hash.split("?")[1] || ""));
      const id = params.get("paper") || (store.activeExam && store.activeExam.paperId);
      if (!id) {
        renderExamStart();
        return;
      }
      if (!PAPERS[id]) {
        try {
          await loadPaper(id);
        } catch (e) {
          toast(e.message);
          renderExamStart();
          return;
        }
      }
      const restored = examFromStore(id);
      if (restored) {
        session = restored;
      } else if (PAPERS[id]) {
        session = {
          paperId: id,
          mode: "exam",
          ids: PAPERS[id].questions.map((q) => q.id),
          idx: 0,
          answers: {},
          flags: {},
          qTimes: {},
          startedAt: Date.now(),
          deadline: Date.now() + 150 * 60 * 1000,
          shuffleOpts: optionShuffleOn(),
          orderSalt: Math.floor(Math.random() * 0x7fffffff),
          exam: true,
        };
        saveExam();
      } else {
        renderExamStart();
        return;
      }
    }
    const s = session;
    const q = findQuestion(s.ids[s.idx]);
    const p = PAPERS[s.paperId];
    if (!s.qTimes) s.qTimes = {};
    if (s.answers[q.id] === undefined && !(s.qShown && s.qShown.id === q.id)) {
      s.qShown = { id: q.id, at: Date.now() };
    }
    const left = Math.max(0, s.deadline - Date.now());
    const mm = String(Math.floor(left / 60000)).padStart(2, "0");
    const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
    const doubt = !!(store.doubts && store.doubts[q.id]);

    let opts = "";
    const examOrder = optionOrderFor(q, s);
    const examShuffled = orderIsShuffled(examOrder);
    examOrder.forEach((k, i) => {
      if (q.options[k] == null) return;
      const picked = s.answers[q.id] === k;
      const label = examShuffled ? OPTION_KEYS[i] : k;
      opts += `<div class="opt ${picked ? "picked" : ""}" data-opt="${k}" role="button" tabindex="0"><span class="letter">${label}</span><span class="body">${esc(q.options[k])}</span></div>`;
    });

    view.innerHTML = `
      <div class="practice-shell">
        <div class="practice-top">
          <a class="chip-btn" id="examExit" href="javascript:void(0)">← 退出</a>
          <span class="title">模拟考试 · ${p.meta.year} U${p.meta.unit}</span>
          <span class="count" id="clock">${mm}:${ss}</span>
        </div>
        <div class="pbar"><i style="width:${((s.idx + 1) / s.ids.length) * 100}%"></i></div>
        <article class="qcard">
            <div class="qhead">
            ${q.type ? `<span class="tag">${esc(q.type)}</span>` : ""}
            <span class="qno">${q.no} / ${s.ids.length}</span>
          </div>
          ${q.shared ? `<div class="shared">${fmt(q.shared, q.tables, "shared")}</div>` : ""}
          <p class="stem">${fmt(q.stem, q.tables, "stem")}</p>
          ${qImageHtml(q)}
          <div class="options" id="opts">${opts}</div>
          <div class="ques-actions">
            <button class="btn ghost sm" id="prevBtn" ${s.idx === 0 ? "disabled" : ""}>← 上一题</button>
            <button class="chip-btn ${s.flags[q.id] ? "on" : ""}" id="flagBtn">${s.flags[q.id] ? "● 标记" : "○ 标记"}</button>
            <button class="chip-btn ${doubt ? "on" : ""}" id="doubtBtn" title="标记题目存疑，可在设置页汇总导出">${doubt ? "！已存疑" : "？存疑"}</button>
            <span class="spacer"></span>
            <button class="btn sm ghost" id="sheetBtn">答题卡</button>
            <button class="btn sm" id="nextBtn">${s.idx + 1 >= s.ids.length ? "交卷" : "下一题 →"}</button>
          </div>
        </article>
      </div>`;

    bindOptionEvents((b) => {
      if (s.answers[q.id] === undefined) {
        if (s.qShown && s.qShown.id === q.id) {
          const d = Math.max(1, Math.min(600000, Math.round(Date.now() - s.qShown.at)));
          s.qTimes[q.id] = d;
        }
        s.qShown = null;
      }
      s.answers[q.id] = b.dataset.opt;
      saveExam();
      renderExam();
    });
    $("#prevBtn").addEventListener("click", () => { s.idx = Math.max(0, s.idx - 1); s.qShown = null; saveExam(); renderExam(); });
    $("#nextBtn").addEventListener("click", () => {
      if (s.idx + 1 >= s.ids.length) submitExam();
      else { s.idx++; s.qShown = null; saveExam(); renderExam(); }
    });
    $("#flagBtn").addEventListener("click", () => { s.flags[q.id] = !s.flags[q.id]; saveExam(); renderExam(); });
    $("#doubtBtn").addEventListener("click", () => {
      store.doubts = store.doubts || {};
      if (store.doubts[q.id]) delete store.doubts[q.id];
      else store.doubts[q.id] = { at: Date.now() };
      save();
      toast(store.doubts[q.id] ? "已标记存疑，可在设置页汇总导出" : "已取消存疑");
      renderExam();
    });
    $("#sheetBtn").addEventListener("click", () => {
      const cells = s.ids.map((id, i) => {
        const qq = findQuestion(id);
        return `<button class="sheet-cell ${s.answers[id] !== undefined ? "done" : ""} ${i === s.idx ? "cur" : ""} ${s.flags[id] ? "flag" : ""}" data-jump="${i}">${qq.no}</button>`;
      }).join("");
      modal(`<button class="close" data-close>×</button><h3>答题卡</h3><p class="sub">已答 ${Object.keys(s.answers).length}/${s.ids.length}</p><div class="sheet-grid">${cells}</div><div class="modal-actions"><button class="btn" data-close>继续答题</button><button class="btn ghost" id="submitFromSheet">交卷</button></div>`, (root, close) => {
        $$("[data-jump]", root).forEach((b) => b.addEventListener("click", () => { s.idx = Number(b.dataset.jump); s.qShown = null; saveExam(); close(); renderExam(); }));
        $("#submitFromSheet", root).addEventListener("click", () => { close(); submitExam(); });
      });
    });
    $("#examExit").addEventListener("click", () => {
      modal(`<h3>退出考试？</h3><p class="sub">退出后本次考试进度会被清除，不会计入成绩。</p><div class="modal-actions"><button class="btn ghost" data-close>继续考试</button><a class="btn" href="#/home" id="confirmExit">退出</a></div>`, (root) => {
        $("#confirmExit", root).addEventListener("click", () => { clearExam(); session = null; });
      });
    });
    clearInterval(renderExam._t);
    renderExam._t = setInterval(() => {
      const el = $("#clock");
      if (!el) return clearInterval(renderExam._t);
      const l = Math.max(0, s.deadline - Date.now());
      el.textContent = `${String(Math.floor(l / 60000)).padStart(2, "0")}:${String(Math.floor((l % 60000) / 1000)).padStart(2, "0")}`;
      if (l <= 0) { clearInterval(renderExam._t); submitExam(); }
    }, 1000);
  }

  function submitExam() {
    clearInterval(renderExam._t);
    const s = session;
    let ok = 0, done = 0;
    const wrongIds = [];
    for (const id of s.ids) {
      const q = findQuestion(id);
      const a = s.answers[id];
      if (a !== undefined) {
        done++;
        const c = a === q.answer;
        if (c) ok++;
        else wrongIds.push(id);
        recordAnswer(q, a, c, s.qTimes ? s.qTimes[id] : undefined);
      } else {
        wrongIds.push(id);
        recordAnswer(q, "", false);
      }
    }
    const qTimes = Object.assign({}, s.qTimes || {});
    store.lastExam = {
      paperId: s.paperId,
      ids: s.ids.slice(),
      answers: Object.assign({}, s.answers),
      qTimes: Object.assign({}, qTimes),
      wrongIds,
      total: s.ids.length,
      done,
      ok,
      focusId: s.ids[s.idx] || s.ids[0],
      ts: Date.now(),
    };
    const submittedAt = Date.now();
    store.examHistory = [
      {
        id: `${submittedAt}-${Math.random().toString(36).slice(2, 7)}`,
        paperId: s.paperId,
        total: s.ids.length,
        done,
        ok,
        score: Math.round((ok / s.ids.length) * 100),
        startedAt: s.startedAt || submittedAt,
        submittedAt,
        durationSec: Math.max(0, Math.round((submittedAt - (s.startedAt || submittedAt)) / 1000)),
        answers: Object.assign({}, s.answers),
        qTimes: Object.assign({}, qTimes),
        wrongIds: wrongIds.slice(),
      },
      ...(store.examHistory || []),
    ].slice(0, 100);
    clearExam();
    save();
    session = null;
    location.hash = `#/result`;
    renderResult();
  }

  async function renderResult() {
    const ex = store.lastExam;
    if (!ex) { location.hash = "#/home"; return; }
    if (!PAPERS[ex.paperId]) {
      try { await loadPaper(ex.paperId); } catch (e) { /* keep going */ }
    }
    const p = PAPERS[ex.paperId] || { meta: {} };
    const score = Math.round((ex.ok / ex.total) * 100);
    const exTimes = Object.values(ex.qTimes || {}).filter((n) => Number(n) > 0);
    const avgExamSec = exTimes.length ? exTimes.reduce((a, b) => a + Number(b), 0) / exTimes.length / 1000 : null;
    view.innerHTML = `
      <div class="panel">
        <div class="score-hero">
          <div class="big">${ex.ok}<small> / ${ex.total} 题</small></div>
          <p>${p.meta.year || ""} 一试 U${p.meta.unit || ""} · 正确率 ${score}%${avgExamSec != null ? ` · 平均每题 ${avgExamSec.toFixed(1)} 秒` : ""}</p>
        </div>
        <div class="result-grid">
          <div class="stat-box"><b>${ex.done}</b><span>作答</span></div>
          <div class="stat-box"><b>${ex.ok}</b><span>答对</span></div>
          <div class="stat-box"><b>${ex.total - ex.ok}</b><span>答错/未答</span></div>
          <div class="stat-box"><b>${Math.round((ex.done / ex.total) * 100)}%</b><span>完成度</span></div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <a class="btn" href="#/practice?paper=${ex.paperId}&mode=review">逐题回顾</a>
          <a class="btn ghost" href="#/practice?paper=${ex.paperId}&mode=wrong">重做错题</a>
          <a class="btn ghost" href="#/stats">考试历史</a>
          <a class="btn ghost" href="#/home">返回题库</a>
        </div>
      </div>
      <div class="panel">
        <h2>错题清单</h2>
        <p class="hint">共 ${ex.wrongIds.length} 题，点击直达解析</p>
        <div class="list">
          ${ex.wrongIds.slice(0, 40).map((id) => {
            const q = findQuestion(id);
            if (!q) return "";
            return `<a class="list-item" href="#/practice?paper=${ex.paperId}&mode=review&start=${q.no}"><div class="body"><div class="s">${q.no}. ${esc(q.stem)}</div><div class="m">正确答案 ${esc(q.answer)} · ${esc(subjectOf(q))}</div></div></a>`;
          }).join("")}
          ${ex.wrongIds.length > 40 ? `<div class="empty">仅显示前 40 题，其余请在“逐题回顾”中查看</div>` : ""}
        </div>
      </div>`;
    setNav("home");
  }

  /* ---------------- exam history detail ---------------- */
  async function renderExamHistory(key) {
    setNav("stats");
    const hist = store.examHistory || [];
    let index = hist.findIndex((r) => String(r.id) === String(key));
    if (index < 0 && /^\d+$/.test(String(key)) && Number(key) < hist.length) index = Number(key);
    const rec = hist[index];
    if (!rec) {
      view.innerHTML = `<div class="panel"><h2>考试回顾</h2><div class="empty">记录不存在</div></div>`;
      return;
    }
    try {
      await loadPaper(rec.paperId);
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    const paper = PAPERS[rec.paperId];
    if (!paper) {
      view.innerHTML = `<div class="empty">题库缺失</div>`;
      return;
    }
    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    const showAll = params.get("all") === "1";
    const backPage = params.get("epage") || "1";
    const answers = rec.answers || null;
    const entries = paper.questions.map((q) => {
      const my = answers ? answers[q.id] : undefined;
      return { q, my, ok: my === q.answer };
    });
    const wrongEntries = entries.filter((e) => !e.ok);
    const list = showAll ? entries : wrongEntries;
    const d = new Date(rec.submittedAt);
    const mins = Math.max(1, Math.round((rec.durationSec || 0) / 60));
    const p = paper.meta || {};
    const dateText = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    view.innerHTML = `
      <div class="practice-top">
        <a class="chip-btn" href="#/stats?epage=${backPage}">← 统计</a>
        <span class="title">考试回顾</span>
        <span class="count">${p.year || ""} 一试 U${p.unit || ""}</span>
      </div>
      <div class="panel">
        <div class="score-hero" style="padding:12px 0 6px">
          <div class="big">${rec.score}<small> 分</small></div>
          <p>答对 ${rec.ok}/${rec.total} · 用时 ${mins} 分钟 · ${dateText}</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
          <a class="btn ghost sm" href="#/exam-history/${rec.id}?all=${showAll ? "0" : "1"}&epage=${backPage}">${showAll ? "只看错题" : "查看全部"}</a>
          <a class="btn ghost sm" href="#/exam?paper=${rec.paperId}">再做一次</a>
          <button class="btn ghost sm" id="deleteExam" style="color:var(--red);border-color:var(--red)">删除本次记录</button>
        </div>
      </div>
      <div class="panel">
        <h2>${showAll ? "全部题目" : "错题与未答"}</h2>
        <p class="hint">${answers ? `共 ${list.length} 题` : "这场考试是旧版本记录，没有保存答题明细。"}</p>
        ${answers ? `<div class="review-list">
          ${list.length ? list.map(({ q, my, ok }) => `
            <article class="review-q">
              <div class="review-head"><b>第 ${q.no} 题</b><span class="tag ${ok ? "" : "gold"}">${ok ? "答对" : my ? "答错" : "未答"}</span>${rec.qTimes && Number(rec.qTimes[q.id]) > 0 ? `<span class="ans-hint">用时 ${(Number(rec.qTimes[q.id]) / 1000).toFixed(1)} 秒</span>` : ""}</div>
              <div class="review-stem">${fmt(q.stem, q.tables, "stem")}</div>
              ${qImageHtml(q)}
              <div class="review-opts">
                ${["A", "B", "C", "D", "E"].filter((k) => q.options[k] != null).map((k) => `<div class="ro ${k === q.answer ? "ok" : ""} ${k === my && k !== q.answer ? "bad" : ""}">${k}. ${esc(q.options[k])}${k === my ? " ← 你的答案" : ""}</div>`).join("")}
              </div>
              <div class="review-ans">正确答案：${esc(q.answer)}</div>
              ${q.explain ? `<details class="review-exp"><summary>解析</summary><div class="exp-text">${fmt(q.explain, q.tables, "explain")}</div></details>` : ""}
            </article>`).join("") : `<div class="empty">本卷没有错题</div>`}
        </div>` : ""}
      </div>`;

    const delBtn = $("#deleteExam");
    if (delBtn) {
      delBtn.addEventListener("click", () => {
        modal(
          `<h3>删除这场考试记录？</h3><p class="sub">只删除本次回顾记录，不影响答题统计和错题。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doDeleteExam" style="background:var(--red);border-color:var(--red)">删除</button></div>`,
          (root, close) => {
            $("#doDeleteExam", root).addEventListener("click", () => {
              store.examHistory = (store.examHistory || []).filter((x) => String(x.id) !== String(rec.id));
              save();
              close();
              location.hash = `#/stats?epage=${backPage}`;
            });
          }
        );
      });
    }
  }

  /* ---------------- wrong / fav ---------------- */
  // 遗忘曲线间隔（天）：最近答错越久、错得越多、越没连对的题越优先复习
  const REVIEW_INTERVALS = [1, 2, 4, 7, 15, 30];
  function wrongReviewInterval(w) {
    const streak = Math.max(0, Number((w && w.streak) || 0) || 0);
    return REVIEW_INTERVALS[Math.min(streak, REVIEW_INTERVALS.length - 1)];
  }
  // 距上次作答达到当前间隔即“今天到期”
  function isWrongDue(w, now = Date.now()) {
    if (!w) return false;
    const last = Number(w.last) || 0;
    if (!last) return true;
    return (now - last) / 86400000 >= wrongReviewInterval(w);
  }
  function wrongDueStats() {
    const now = Date.now();
    let due = 0, total = 0;
    for (const qid of Object.keys(store.wrong || {})) {
      const w = store.wrong[qid];
      if (!w) continue;
      total++;
      if (isWrongDue(w, now)) due++;
    }
    return { due, total };
  }
  function reviewPriority(qid) {
    const w = store.wrong[qid];
    if (!w) return -1;
    const interval = wrongReviewInterval(w);
    const last = Number(w.last) || 0;
    const overdue = (Date.now() - last) / 86400000 - interval;
    return overdue + (w.wrongCount || 1) * 0.35;
  }
  function sortWrongIds(ids, mode) {
    const arr = ids.slice();
    if (mode === "count") {
      return arr.sort((a, b) => {
        const wa = store.wrong[a] || {}, wb = store.wrong[b] || {};
        return (wb.wrongCount || 1) - (wa.wrongCount || 1) || (Number(wa.last) || 0) - (Number(wb.last) || 0);
      });
    }
    if (mode === "recent") {
      return arr.sort((a, b) => (Number((store.wrong[b] || {}).last) || 0) - (Number((store.wrong[a] || {}).last) || 0));
    }
    return arr.sort((a, b) => reviewPriority(b) - reviewPriority(a));
  }

  function dailyTaskPlan() {
    const today = dayCounts();
    const doneToday = today.fresh;
    const goal = currentDailyGoal();
    const remaining = Math.max(0, goal - doneToday);
    const dueAllIds = sortWrongIds(
      Object.keys(store.wrong || {}).filter((id) => isWrongDue(store.wrong[id])),
      "review"
    );
    const rawCap = store.settings.dailyReviewCap;
    const cap = rawCap == null ? 30 : Math.max(0, Number(rawCap) || 0);
    const reviewedToday = today.review;
    const capLeft = cap > 0 ? Math.max(0, cap - reviewedToday) : dueAllIds.length;
    const dueTaskIds = dueAllIds.slice(0, Math.min(dueAllIds.length, capLeft));
    const historyCount = Object.keys(store.history || {}).length;
    const newAvail = Math.max(0, TOTAL_Q - historyCount);
    // 到期错题属于旧题，不计入新题目标，所以目标还差多少新题就推荐多少新题
    const newWanted = Math.max(0, remaining);
    const newCount = Math.min(newWanted, newAvail);
    return {
      goal, doneToday, remaining,
      dueAll: dueAllIds.length, dueTaskIds, dueCount: dueTaskIds.length,
      reviewedToday, cap, capLeft,
      newAvail, newCount,
      total: dueTaskIds.length + newCount,
    };
  }

  function pickTaskNewQuestions(need, smart = smartRandomOn()) {
    if (!(need > 0)) return [];
    const pool = [];
    for (const p of INDEX) {
      for (const q of allQuestions(p.id)) {
        if (!(store.history || {})[q.id]) pool.push(q);
      }
    }
    if (!pool.length) return [];
    if (!smart) return shuffle(pool.map((q) => q.id)).slice(0, need);
    return weightedPickIds(pool, need, true, subjectWeightModel());
  }

  async function startTodayTask() {
    const plan = dailyTaskPlan();
    if (plan.total <= 0) return toast("今日任务已完成");
    try {
      if (plan.newCount > 0) await loadPapers(INDEX.map((p) => p.id));
      else if (plan.dueTaskIds.length) await loadPapers(plan.dueTaskIds.map(paperOf));
    } catch (e) {
      return toast(e.message);
    }
    const dueIds = plan.dueTaskIds.filter((id) => findQuestion(id));
    const newIds = plan.newCount > 0 ? pickTaskNewQuestions(plan.newCount) : [];
    const ids = dueIds.concat(newIds);
    if (!ids.length) return toast("今日任务已完成");
    const filter = { date: todayKey() };
    session = {
      paperId: paperOf(ids[0]),
      mode: "task",
      ids,
      idx: 0,
      answers: {},
      flags: {},
      startedAt: Date.now(),
      exam: false,
      shuffleOpts: optionShuffleOn(),
      orderSalt: Math.floor(Math.random() * 0x7fffffff),
      inline: true,
      filter,
    };
    saveRedo();
    setLastForSession(session, 0);
    save();
    if (ids.length < plan.total) toast(`今日任务可抽 ${ids.length} 题`);
    location.hash = `#/practice?inline=1&redo=1&slot=${encodeURIComponent(session.slotKey)}`;
    renderPractice();
  }

  function questionMatchesKw(q, kw) {
    const terms = String(kw || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return true;
    const m = paperMetaOf(q.id);
    const hay = [
      q.stem, q.shared, q.point, q.explain,
      Object.values(q.options || {}).join(" "),
      subjectOf(q), m.year, `U${m.unit}`,
    ].join(" ").toLowerCase();
    return terms.every((t) => hay.includes(t));
  }

  function wrongMatchesCause(qid, cause) {
    if (!cause) return true;
    const w = (store.wrong || {})[qid] || {};
    if (cause === "none") return !w.cause;
    return w.cause === cause;
  }

  async function renderCollection(kind) {
    setNav(kind);
    const map = kind === "wrong" ? store.wrong : store.fav;
    const ids = Object.keys(map);
    const slots = redoSlotsOf(kind);
    if (!ids.length) {
      const masteredN = Object.keys(store.mastered || {}).length;
      view.innerHTML = `<div class="panel"><h2>${kind === "wrong" ? "错题本" : "收藏夹"}</h2><p class="hint">${kind === "wrong" ? "答错的题会自动收录，连续答对 2 次后移出。" : "在练习页点☆即可收藏。"}${kind === "wrong" && masteredN ? ` · <a href="#/mastered" style="color:var(--teal)">已攻克档案 ${masteredN} →</a>` : ""}</p><div class="empty">这里还是空的</div>${redoSlotsHtml(slots)}</div>`;
      bindRedoSlotDeletes(kind);
      return;
    }
    view.innerHTML = `<div class="empty">正在加载…</div>`;
    try {
      await loadPapers(ids.map(paperOf));
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    const items = ids
      .map((id) => findQuestion(id))
      .filter(Boolean)
      .sort((a, b) => paperMetaOf(b.id).year - paperMetaOf(a.id).year || paperMetaOf(a.id).unit - paperMetaOf(b.id).unit || a.no - b.no);

    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    let paper = params.get("paper") || null;
    if (paper && !INDEX.some((p) => p.id === paper)) paper = null;
    let year = Number(params.get("year")) || null;
    if (!year && paper) year = (INDEX.find((p) => p.id === paper) || {}).year || null;
    const rawSubject = (params.get("subject") || "").trim() || null;
    const subject = rawSubject ? normalizeSubject(rawSubject) : null;
    let order = params.get("order") || (kind === "wrong" ? "review" : "paper");
    if (!["review", "count", "recent", "paper"].includes(order)) order = "paper";
    const kw = (params.get("kw") || "").trim();
    let cause = kind === "wrong" ? (params.get("cause") || "").trim() : "";
    if (cause && cause !== "none" && !WRONG_CAUSE_LABEL[cause]) cause = "";
    if (collSelectionKind !== kind) {
      collSelection.clear();
      collSelectionKind = kind;
    }
    collSelection = new Set([...collSelection].filter((id) => map[id]));

    const scope = items.filter((q) => {
      const m = paperMetaOf(q.id);
      return (!year || m.year === year) && (!paper || paperOf(q.id) === paper);
    });
    const subjectCounts = new Map();
    scope.forEach((q) => {
      const s = subjectOf(q);
      subjectCounts.set(s, (subjectCounts.get(s) || 0) + 1);
    });
    const subjectGroups = SUBJECT_GROUPS.map((g) => {
      const list = [...subjectCounts.entries()]
        .filter(([s]) => subjectGroupOf(s) === g.name)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans"));
      if (subject && subjectGroupOf(subject) === g.name && !subjectCounts.has(subject)) list.unshift([subject, 0]);
      return { name: g.name, subjects: list };
    }).filter((g) => g.subjects.length);
    const groupTotal = (g) => g.subjects.reduce((n, x) => n + x[1], 0);
    let filtered = subject ? scope.filter((q) => subjectOf(q) === subject) : scope;
    if (kind === "wrong" && cause) filtered = filtered.filter((q) => wrongMatchesCause(q.id, cause));
    if (kw) filtered = filtered.filter((q) => questionMatchesKw(q, kw));
    const dueAll = kind === "wrong" ? wrongDueStats().due : 0;
    const ordered = kind === "wrong" && order !== "paper"
      ? sortWrongIds(filtered.map((q) => q.id), order).map(findQuestion).filter(Boolean)
      : filtered;
    const years = [...new Set(items.map((q) => paperMetaOf(q.id).year))].sort((a, b) => b - a);
    const papers = year ? INDEX.filter((p) => p.year === year) : [];
    const countBy = (pid) => items.filter((q) => paperOf(q.id) === pid && (!subject || subjectOf(q) === subject)).length;
    const PAGE_SIZE = 12;
    const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
    const page = Math.min(Math.max(1, Number(params.get("page")) || 1), totalPages);
    const pageItems = ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const makeQS = (o = {}) => {
      const y = o.year !== undefined ? o.year : year;
      const p = o.paper !== undefined ? o.paper : paper;
      const s = o.subject !== undefined ? o.subject : subject;
      const pg = o.page !== undefined ? o.page : page;
      const od = o.order !== undefined ? o.order : order;
      const k = o.kw !== undefined ? o.kw : kw;
      const c = o.cause !== undefined ? o.cause : cause;
      const arr = [];
      if (y) arr.push(`year=${y}`);
      if (p) arr.push(`paper=${p}`);
      if (s) arr.push(`subject=${encodeURIComponent(s)}`);
      if (od && od !== "paper") arr.push(`order=${od}`);
      if (kind === "wrong" && c) arr.push(`cause=${encodeURIComponent(c)}`);
      if (k) arr.push(`kw=${encodeURIComponent(k)}`);
      if (pg > 1) arr.push(`page=${pg}`);
      return arr.length ? `?${arr.join("&")}` : "";
    };
    const filterQS = `${year ? `&year=${year}` : ""}${paper ? `&paper=${paper}` : ""}${subject ? `&subject=${encodeURIComponent(subject)}` : ""}${kind === "wrong" && cause ? `&cause=${encodeURIComponent(cause)}` : ""}${kw ? `&kw=${encodeURIComponent(kw)}` : ""}`;

    view.innerHTML = `
      <div class="panel">
        <h2>${kind === "wrong" ? "错题本" : "收藏夹"}</h2>
        <p class="hint">${kind === "wrong" ? "答错自动收录，连续答对 2 次移出。" : "手动收藏的重点题。"} 共 ${items.length} 题${filtered.length !== items.length ? ` · 当前筛选 ${filtered.length} 题` : ""}${kind === "wrong" ? ` · <a href="#/mastered" style="color:var(--teal)">已攻克错题 ${Object.keys(store.mastered || {}).length} →</a>` : ""}</p>
        ${kind === "wrong" && dueAll ? `<div class="due-banner" id="dueBanner"><span>按遗忘曲线，今天有 <b>${dueAll}</b> 道错题到期，建议优先复习。</span><a class="btn sm" href="#/redo?kind=wrong&due=1">只复习到期错题</a></div>` : ""}
        <div class="filter-bar">
          <div class="filter-row">
            <span class="filter-label">年份</span>
            <button class="chip-btn ${!year ? "on" : ""}" data-fyear="">全部</button>
            ${years.map((y) => `<button class="chip-btn ${year === y ? "on" : ""}" data-fyear="${y}">${y}</button>`).join("")}
          </div>
          ${year ? `<div class="filter-row">
            <span class="filter-label">套卷</span>
            <button class="chip-btn ${!paper ? "on" : ""}" data-fpaper="${year}">全部</button>
            ${papers.map((p) => {
              const n = countBy(p.id);
              return `<button class="chip-btn ${paper === p.id ? "on" : ""} ${n ? "" : "disabled"}" data-fpaper="${p.id}">U${p.unit}${n ? ` · ${n}` : ""}</button>`;
            }).join("")}
          </div>` : ""}
          <div class="filter-row">
            <span class="filter-label">学科</span>
            <select id="subjectFilter" aria-label="学科筛选">
              <option value="">全部学科（${scope.length}）</option>
              ${subjectGroups.map((g) => `<optgroup label="${esc(g.name)}（${groupTotal(g)}）">
                ${g.subjects.map(([s, n]) => `<option value="${esc(s)}" ${subject === s ? "selected" : ""}>${esc(s)}（${n}）</option>`).join("")}
              </optgroup>`).join("")}
            </select>
          </div>
          ${kind === "wrong" ? `<div class="filter-row">
            <span class="filter-label">错因</span>
            <select id="causeFilter" aria-label="错因筛选">
              <option value="">全部错因</option>
              <option value="none" ${cause === "none" ? "selected" : ""}>未标记</option>
              ${WRONG_CAUSES.map(([k, label]) => `<option value="${k}" ${cause === k ? "selected" : ""}>${label}</option>`).join("")}
            </select>
          </div>` : ""}
          <div class="filter-row coll-search-row">
            <span class="filter-label">搜索</span>
            <input class="search-input coll-kw" id="collKw" type="search" placeholder="在${kind === "wrong" ? "错题本" : "收藏夹"}中搜题干、选项、考点、解析…" value="${esc(kw)}" aria-label="关键词筛选">
            <button type="button" class="chip-btn" id="collKwBtn">搜索</button>
            ${kw ? `<a class="chip-btn" href="#/${kind}${makeQS({ kw: null, page: 1 })}">清除</a>` : ""}
          </div>
          ${kind === "wrong" ? `<div class="filter-row">
            <span class="filter-label">排序</span>
            ${[["review", "推荐复习"], ["count", "错误最多"], ["recent", "最近答错"], ["paper", "按套卷"]].map(([k, label]) =>
              `<button class="chip-btn ${order === k ? "on" : ""}" data-forder="${k}">${label}</button>`
            ).join("")}
          </div>` : ""}
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          ${filtered.length ? `<a class="btn" href="#/redo?kind=${kind}${filterQS}">重做筛选结果（${filtered.length} 题）</a>` : ""}
          ${kind === "fav" && items.length ? `<button class="btn ghost" id="pickFav" type="button">自选抽题</button>` : ""}
          ${filtered.length ? `<button class="btn ghost" id="exportTxt">导出纯文本</button>
          <button class="btn ghost" id="exportAnki">导出 Anki 卡片</button>` : ""}
          ${kind === "fav" && filtered.length ? `<a class="btn ghost" href="#/practice?paper=${paperOf(filtered[0].id)}&mode=seq&start=${filtered[0].no}">从第一题开始</a>` : ""}
        </div>
        ${redoSlotsHtml(slots)}
        ${ordered.length ? `<div class="redo-select-row">
          <button type="button" class="chip-btn" id="collSelectPage">全选本页</button>
          <button type="button" class="chip-btn" id="collSelectFiltered">全选筛选结果</button>
        </div>
        <div class="redo-bulk">
          <span class="rs-selected" id="collSelected">已选 ${collSelection.size} 题</span>
          <span class="spacer"></span>
          <button type="button" class="chip-btn" id="collClearSelection" ${collSelection.size ? "" : "disabled"}>取消选择</button>
          ${kind === "wrong"
            ? `<button type="button" class="chip-btn" id="collAddFav" ${collSelection.size ? "" : "disabled"}>加入收藏</button>
               <button type="button" class="chip-btn" id="collRemove" ${collSelection.size ? "" : "disabled"}>移出错题本</button>`
            : `<button type="button" class="chip-btn" id="collAddWrong" ${collSelection.size ? "" : "disabled"}>加入错题本</button>
               <button type="button" class="chip-btn" id="collRemove" ${collSelection.size ? "" : "disabled"}>移出收藏夹</button>`}
        </div>` : ""}
        ${filtered.length ? `<div class="list" id="collList">
          ${pageItems.map((q) => {
            const m = paperMetaOf(q.id);
            const w = kind === "wrong" ? store.wrong[q.id] || {} : {};
            const extra = kind === "wrong"
              ? ` · 错误 ${w.wrongCount || 1} 次${w.lastWrong ? ` · 上次选 ${esc(w.lastWrong)}` : ""}${isWrongDue(w) ? " · 今日到期" : ""}`
              : "";
            return `
            <div class="list-item">
              <input type="checkbox" class="redo-check" data-coll-check="${esc(q.id)}" aria-label="选择第 ${q.no} 题">
              <div class="body">
                <div class="s">${q.no}. ${esc(q.stem)}</div>
                <div class="m">${m.year} U${m.unit} · 正确答案 ${esc(q.answer)} · ${esc(subjectOf(q))}${extra}</div>
                ${kind === "wrong" ? `<div class="wrong-cause-row"><span>错因</span><select class="wrong-cause-select" data-cause-for="${esc(q.id)}" aria-label="错因标签">
                  ${[["", "未标记"], ...WRONG_CAUSES].map(([k, label]) => `<option value="${k}" ${(w.cause || "") === k ? "selected" : ""}>${label}</option>`).join("")}
                </select></div>` : ""}
              </div>
              <a class="btn sm soft" href="#/practice?paper=${paperOf(q.id)}&mode=seq&start=${q.no}">查看</a>
              <button class="chip-btn" data-remove="${q.id}" title="移出">×</button>
            </div>`;
          }).join("")}
        </div>
        ${totalPages > 1 ? `<div class="pager">
          ${page > 1 ? `<a class="chip-btn" href="#/${kind}${makeQS({ page: page - 1 })}">← 上一页</a>` : `<span class="chip-btn disabled">← 上一页</span>`}
          <span class="pager-info">第 ${page} / ${totalPages} 页 · 共 ${ordered.length} 题</span>
          ${page < totalPages ? `<a class="chip-btn" href="#/${kind}${makeQS({ page: page + 1 })}">下一页 →</a>` : `<span class="chip-btn disabled">下一页 →</span>`}
        </div>` : ""}` : `<div class="empty">该筛选下没有题目<br><br><a class="btn ghost sm" href="#/${kind}">查看全部</a></div>`}
      </div>`;

    $$("[data-fyear]").forEach((b) =>
      b.addEventListener("click", () => {
        const y = b.dataset.fyear;
        location.hash = `#/${kind}${makeQS({ year: y || null, paper: null, page: 1 })}`;
      })
    );
    $$("[data-fpaper]").forEach((b) =>
      b.addEventListener("click", () => {
        const v = b.dataset.fpaper;
        location.hash = `#/${kind}${makeQS({ paper: v === String(year) ? null : v, page: 1 })}`;
      })
    );
    const subjectSelect = $("#subjectFilter");
    if (subjectSelect) {
      subjectSelect.addEventListener("change", () => {
        location.hash = `#/${kind}${makeQS({ subject: subjectSelect.value || null, page: 1 })}`;
      });
    }
    $$("[data-forder]").forEach((b) =>
      b.addEventListener("click", () => {
        location.hash = `#/${kind}${makeQS({ order: b.dataset.forder, page: 1 })}`;
      })
    );
    const txtBtn = $("#exportTxt");
    if (txtBtn) {
      txtBtn.addEventListener("click", () => {
        const label = kind === "wrong" ? "错题本" : "收藏夹";
        exportQuestionsText(ordered, `${label}-${todayKey()}.txt`, label);
      });
    }
    const ankiBtn = $("#exportAnki");
    if (ankiBtn) {
      ankiBtn.addEventListener("click", () => {
        const label = kind === "wrong" ? "错题本" : "收藏夹";
        exportQuestionsAnki(ordered, `${label}-Anki-${todayKey()}.txt`);
      });
    }
    const causeFilter = $("#causeFilter");
    if (causeFilter) {
      causeFilter.addEventListener("change", () => {
        location.hash = `#/${kind}${makeQS({ cause: causeFilter.value || null, page: 1 })}`;
      });
    }
    const collKw = $("#collKw");
    const collKwBtn = $("#collKwBtn");
    const applyCollKw = () => {
      if (!collKw) return;
      location.hash = `#/${kind}${makeQS({ kw: collKw.value.trim() || null, page: 1 })}`;
    };
    if (collKwBtn) collKwBtn.addEventListener("click", applyCollKw);
    if (collKw) collKw.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        applyCollKw();
      }
    });
    const pickFav = $("#pickFav");
    if (pickFav) pickFav.addEventListener("click", openFavPicker);
    $$("[data-cause-for]").forEach((sel) =>
      sel.addEventListener("change", () => {
        const id = sel.dataset.causeFor;
        const w = store.wrong[id];
        if (!w) return;
        if (sel.value) w.cause = sel.value;
        else delete w.cause;
        save();
        renderCollection("wrong");
        toast(sel.value ? `已标记错因：${wrongCauseLabel(sel.value)}` : "已取消错因标记");
      })
    );
    const filteredIds = ordered.map((q) => q.id);
    const pageIds = pageItems.map((q) => q.id);
    const syncVisibleCollChecks = () => $$("[data-coll-check]").forEach((cb) => {
      cb.checked = collSelection.has(cb.dataset.collCheck);
    });
    const syncCollBulk = () => {
      const count = collSelection.size;
      const selected = $("#collSelected");
      if (selected) selected.textContent = `已选 ${count} 题`;
      ["collClearSelection", "collAddFav", "collRemove", "collAddWrong"].forEach((id) => {
        const b = $(`#${id}`);
        if (b) b.disabled = count === 0;
      });
      const pageAll = pageIds.length > 0 && pageIds.every((id) => collSelection.has(id));
      const pageBtn = $("#collSelectPage");
      if (pageBtn) {
        pageBtn.textContent = pageAll ? "取消本页" : "全选本页";
        pageBtn.disabled = pageIds.length === 0;
      }
      const filteredBtn = $("#collSelectFiltered");
      if (filteredBtn) {
        filteredBtn.disabled = filteredIds.length === 0 || filteredIds.every((id) => collSelection.has(id));
      }
    };
    $$("[data-coll-check]").forEach((cb) => {
      cb.checked = collSelection.has(cb.dataset.collCheck);
      cb.addEventListener("change", () => {
        if (cb.checked) collSelection.add(cb.dataset.collCheck);
        else collSelection.delete(cb.dataset.collCheck);
        syncCollBulk();
      });
    });
    syncCollBulk();
    const collSelectPage = $("#collSelectPage");
    if (collSelectPage) {
      collSelectPage.addEventListener("click", () => {
        const all = pageIds.length > 0 && pageIds.every((id) => collSelection.has(id));
        pageIds.forEach((id) => (all ? collSelection.delete(id) : collSelection.add(id)));
        syncVisibleCollChecks();
        syncCollBulk();
      });
    }
    const collSelectFiltered = $("#collSelectFiltered");
    if (collSelectFiltered) {
      collSelectFiltered.addEventListener("click", () => {
        filteredIds.forEach((id) => collSelection.add(id));
        syncVisibleCollChecks();
        syncCollBulk();
      });
    }
    const collClearSelection = $("#collClearSelection");
    if (collClearSelection) {
      collClearSelection.addEventListener("click", () => {
        collSelection.clear();
        syncVisibleCollChecks();
        syncCollBulk();
      });
    }
    const collAddFav = $("#collAddFav");
    if (collAddFav) {
      collAddFav.addEventListener("click", () => {
        const picked = [...collSelection].filter((id) => store.wrong && store.wrong[id]);
        if (!picked.length) return;
        store.fav = store.fav || {};
        picked.forEach((id) => (store.fav[id] = true));
        save();
        collSelection.clear();
        renderCollection("wrong");
        toast(`已加入收藏 ${picked.length} 题`);
      });
    }
    const collAddWrong = $("#collAddWrong");
    if (collAddWrong) {
      collAddWrong.addEventListener("click", () => {
        const picked = [...collSelection].filter((id) => store.fav && store.fav[id]);
        if (!picked.length) return;
        store.wrong = store.wrong || {};
        let added = 0;
        picked.forEach((id) => {
          if (!store.wrong[id]) {
            store.wrong[id] = { streak: 0, last: Date.now(), lastWrong: "", wrongCount: 1 };
            added++;
          }
          if (store.mastered && store.mastered[id]) delete store.mastered[id];
        });
        save();
        collSelection.clear();
        renderCollection("fav");
        toast(`已加入错题本 ${added} 题`);
      });
    }
    const collRemove = $("#collRemove");
    if (collRemove) {
      collRemove.addEventListener("click", () => {
        const picked = [...collSelection].filter((id) => map[id]);
        if (!picked.length) return;
        picked.forEach((id) => delete map[id]);
        save();
        collSelection.clear();
        renderCollection(kind);
        toast(`已移出${kind === "wrong" ? "错题本" : "收藏夹"} ${picked.length} 题`);
      });
    }
    $$("[data-remove]").forEach((b) =>
      b.addEventListener("click", () => {
        delete map[b.dataset.remove];
        save();
        renderCollection(kind);
      })
    );
    bindRedoSlotDeletes(kind);
  }

  async function startRedo(kind, params = new URLSearchParams()) {
    const map = kind === "wrong" ? store.wrong : store.fav;
    const ids = Object.keys(map);
    const year = Number(params.get("year")) || null;
    const paper = params.get("paper") || null;
    const rawSubject = (params.get("subject") || "").trim() || null;
    const subject = rawSubject ? normalizeSubject(rawSubject) : null;
    const dueOnly = kind === "wrong" && params.get("due") === "1";
    const kw = (params.get("kw") || "").trim();
    let cause = kind === "wrong" ? (params.get("cause") || "").trim() : "";
    if (cause && cause !== "none" && !WRONG_CAUSE_LABEL[cause]) cause = "";
    const collectionSuffix = (() => {
      const p = [];
      if (year) p.push(`year=${year}`);
      if (paper) p.push(`paper=${paper}`);
      if (subject) p.push(`subject=${encodeURIComponent(subject)}`);
      if (cause) p.push(`cause=${encodeURIComponent(cause)}`);
      if (kw) p.push(`kw=${encodeURIComponent(kw)}`);
      return p.length ? `?${p.join("&")}` : "";
    })();
    if (!ids.length) return (location.hash = `#/${kind}`);
    try { await loadPapers(ids.map(paperOf)); } catch (e) { return toast(e.message); }
    const qs = ids
      .map(findQuestion)
      .filter(Boolean)
      .filter((q) => {
        const m = paperMetaOf(q.id);
        return (
          (!year || m.year === year) &&
          (!paper || paperOf(q.id) === paper) &&
          (!subject || subjectOf(q) === subject) &&
          (!dueOnly || isWrongDue(store.wrong[q.id])) &&
          (kind !== "wrong" || !cause || wrongMatchesCause(q.id, cause)) &&
          (!kw || questionMatchesKw(q, kw))
        );
      });
    if (!qs.length) return (location.hash = `#/${kind}${collectionSuffix}`);
    // 错题按遗忘曲线优先级出题（最该复习的排前面），收藏仍随机
    const orderedIds = kind === "wrong" ? sortWrongIds(qs.map((q) => q.id), "review") : shuffle(qs.map((q) => q.id));
    const filter = { year, paper, subject };
    if (dueOnly) filter.due = true;
    if (cause) filter.cause = cause;
    if (kw) filter.kw = kw;
    session = {
      paperId: paperOf(qs[0].id),
      mode: kind,
      ids: orderedIds,
      idx: 0,
      answers: {},
      flags: {},
      startedAt: Date.now(),
      exam: false,
      shuffleOpts: optionShuffleOn(),
      orderSalt: Math.floor(Math.random() * 0x7fffffff),
      inline: true,
      filter,
    };
    saveRedo();
    setLastForSession(session, 0);
    save();
    location.hash = `#/practice?inline=1&redo=1&slot=${encodeURIComponent(session.slotKey)}`;
    renderPractice();
  }

  async function startSubjectPractice(rawName) {
    const raw = String(rawName || "").trim();
    if (!raw) return (location.hash = "#/stats");
    const subject = normalizeSubject(raw);
    const meta = await loadMeta();
    const subjectMap = meta ? metaSubjectById(meta) : null;
    let subjectIds = [];
    if (subjectMap && subjectMap.size) {
      for (const [id, s] of subjectMap) {
        if (s === subject) subjectIds.push(id);
      }
    } else {
      try { await loadPapers(INDEX.map((p) => p.id)); } catch (e) { return toast(e.message); }
      for (const p of INDEX) {
        for (const q of allQuestions(p.id)) {
          if (subjectOf(q) === subject) subjectIds.push(q.id);
        }
      }
    }
    if (!subjectIds.length) {
      toast("该学科暂无题目");
      return (location.hash = "#/stats");
    }
    const years = [...new Set(INDEX.map((p) => p.year))].sort((a, b) => b - a);
    const units = [...new Set(INDEX.map((p) => p.unit))].sort((a, b) => a - b);
    const savedMap = store.settings.subjectPractice || {};
    const saved = savedMap[subject] || {};
    const savedYears = (Array.isArray(saved.years) ? saved.years : []).map(String).filter((y) => years.includes(Number(y)));
    const savedUnits = (Array.isArray(saved.units) ? saved.units : []).map(String).filter((u) => units.includes(Number(u)));
    const hasSavedCount = Number(saved.count) > 0;
    const statsOf = (selY, selU) => {
      let total = 0;
      let fresh = 0;
      for (const id of subjectIds) {
        const m = paperMetaOf(id);
        if (selY.size && !selY.has(String(m.year))) continue;
        if (selU.size && !selU.has(String(m.unit))) continue;
        total++;
        if (!store.history[id]) fresh++;
      }
      return { total, fresh };
    };
    openPickerModal({
      title: `学科练习 · ${subject}`,
      subtitle: "自选年份、单元、题量与是否只做新题；退出后可在未完成练习或统计页继续。",
      scopePrefix: subject,
      years,
      units,
      defaultYears: savedYears,
      defaultUnits: savedUnits,
      defaultAll: !hasSavedCount,
      count: hasSavedCount ? Number(saved.count) : undefined,
      defaultOnlyNew: !!saved.onlyNew,
      stats: statsOf,
      smart: false,
      onStart: async ({ selYears, selUnits, requested, onlyNew, close }) => {
        const chosen = subjectIds.filter((id) => {
          const m = paperMetaOf(id);
          return (
            (!selYears.size || selYears.has(String(m.year))) &&
            (!selUnits.size || selUnits.has(String(m.unit))) &&
            (!onlyNew || !store.history[id])
          );
        });
        if (!chosen.length) {
          toast(onlyNew ? "所选范围的新题已全部做完" : "所选范围没有题目");
          return false;
        }
        const paperIds = [...new Set(chosen.map(paperOf))];
        await loadPapers(paperIds);
        const take = Math.min(requested, chosen.length);
        const ids = shuffle(chosen).slice(0, take);
        const filter = { subject };
        if (selYears.size) filter.years = [...selYears].map(Number);
        if (selUnits.size) filter.units = [...selUnits].map(Number);
        if (onlyNew) filter.onlyNew = true;
        store.settings.subjectPractice = Object.assign({}, savedMap);
        store.settings.subjectPractice[subject] = {
          count: requested,
          onlyNew,
          years: selYears.size ? [...selYears].sort((a, b) => Number(b) - Number(a)) : [],
          units: selUnits.size ? [...selUnits].sort((a, b) => Number(a) - Number(b)) : [],
        };
        session = {
          paperId: paperOf(ids[0]),
          mode: "subject",
          ids,
          idx: 0,
          answers: {},
          flags: {},
          startedAt: Date.now(),
          exam: false,
          shuffleOpts: optionShuffleOn(),
          orderSalt: Math.floor(Math.random() * 0x7fffffff),
          inline: true,
          filter,
        };
        saveRedo();
        setLastForSession(session, 0);
        save();
        close();
        if (take < requested) toast(`符合条件的题目共 ${chosen.length} 道，已全部抽取`);
        location.hash = `#/practice?inline=1&redo=1&slot=${encodeURIComponent(session.slotKey)}`;
        renderPractice();
      },
    });
  }

  /* ---------------- trash ---------------- */
  function restoreTrashEntries(keys) {
    const list = store.redoTrash || [];
    const set = new Set(keys);
    const recs = list.filter((x) => set.has(redoSlotId(x)));
    if (!recs.length) return;
    const sources = new Set();
    let restored = 0;
    let existing = 0;
    store.redos = store.redos || {};
    recs.forEach((entry) => {
      const key = redoSlotId(entry);
      const rec = JSON.parse(JSON.stringify(entry));
      delete rec.deletedAt;
      delete rec.sourceHash;
      sources.add(entry.sourceHash && /^#\/(home|wrong|fav)(\?|$)/.test(entry.sourceHash) ? entry.sourceHash : "#/home");
      if (!store.redos[key]) {
        store.redos[key] = rec;
        restored++;
      } else {
        existing++;
      }
    });
    store.redoTrash = list.filter((x) => !set.has(redoSlotId(x)));
    keys.forEach((k) => trashSelection.delete(k));
    clearPendingUndoForKeys(keys);
    store.redo = Object.values(store.redos).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null;
    save();
    if (sources.size === 1) location.hash = [...sources][0];
    else renderTrash();
    if (recs.length === 1) {
      toast(existing ? "该练习已在未完成列表中" : `已恢复「${redoSlotLabel(recs[0])}」`);
    } else if (sources.size > 1) {
      toast(`已恢复 ${restored} 条记录，来源不同，已留在回收站${existing ? `（${existing} 条已存在）` : ""}`);
    } else {
      toast(`已恢复 ${restored} 条记录${existing ? `，${existing} 条已存在` : ""}`);
    }
  }

  function removeTrashEntries(keys) {
    const set = new Set(keys);
    const count = (store.redoTrash || []).filter((x) => set.has(redoSlotId(x))).length;
    if (!count) return;
    clearPendingUndoForKeys(keys);
    store.redoTrash = (store.redoTrash || []).filter((x) => !set.has(redoSlotId(x)));
    keys.forEach((k) => trashSelection.delete(k));
    save();
    renderTrash();
    toast(`已彻底删除 ${count} 条记录`);
  }

  function renderTrash() {
    setNav("home");
    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    const trash = store.redoTrash || [];
    const validKeys = new Set(trash.map((x) => redoSlotId(x)));
    trashSelection = new Set([...trashSelection].filter((k) => validKeys.has(k)));
    const counts = { all: trash.length, wrong: 0, fav: 0, subject: 0, random: 0, task: 0 };
    trash.forEach((r) => {
      if (counts[r.kind] != null) counts[r.kind]++;
    });
    const trashKinds = [["all", "全部"], ["wrong", "错题"], ["fav", "收藏"], ["subject", "学科"]];
    if (counts.random > 0) trashKinds.push(["random", "随机"]);
    if (counts.task > 0) trashKinds.push(["task", "今日任务"]);
    let tkind = params.get("tkind") || "all";
    if (!trashKinds.some(([k]) => k === tkind)) tkind = "all";
    const filtered = tkind === "all" ? trash : trash.filter((r) => r.kind === tkind);
    const PAGE = 10;
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
    const page = Math.min(Math.max(1, Number(params.get("tpage")) || 1), pages);
    const pageItems = filtered.slice((page - 1) * PAGE, page * PAGE);
    const pageKeys = pageItems.map((r) => redoSlotId(r));
    const filteredKeys = filtered.map((r) => redoSlotId(r));
    const makeQS = (kind = tkind, pg = page) => {
      const arr = [];
      if (kind && kind !== "all") arr.push(`tkind=${kind}`);
      if (pg > 1) arr.push(`tpage=${pg}`);
      return arr.length ? `?${arr.join("&")}` : "";
    };
    const dateText = (ts) => {
      const d = new Date(ts || Date.now());
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    view.innerHTML = `
      <div class="practice-top">
        <a class="chip-btn" href="#/home">← 题库</a>
        <span class="title">回收站</span>
        <span class="count">${trash.length} 条</span>
      </div>
      <div class="panel">
        <h2>最近删除</h2>
        <p class="hint">删除的未完成练习会保留在这里，可恢复或彻底删除；最多保留 30 条。</p>
        ${trash.length ? `
          <div class="filter-row home-redo-filter">
            ${trashKinds.map(([k, label]) =>
              `<button class="chip-btn ${tkind === k ? "on" : ""}" data-trash-kind="${k}">${label} · ${counts[k] || 0}</button>`
            ).join("")}
          </div>
          <div class="redo-select-row">
            <button class="chip-btn" id="trashSelectPage">全选本页</button>
            <button class="chip-btn" id="trashSelectFiltered">全选当前筛选</button>
          </div>
          <div class="redo-bulk">
            <span class="rs-selected" id="trashSelected">已选 ${trashSelection.size} 条</span>
            <span class="spacer"></span>
            <button class="chip-btn" id="trashClearSelection" ${trashSelection.size ? "" : "disabled"}>取消选择</button>
            <button class="chip-btn" id="trashRestoreSelected" ${trashSelection.size ? "" : "disabled"}>恢复选中</button>
            <button class="chip-btn" id="trashDeleteSelected" ${trashSelection.size ? "" : "disabled"}>彻底删除</button>
          </div>
          ${filtered.length ? `<div class="list">
            ${pageItems.map((rec) => {
              const key = redoSlotId(rec);
              const done = Object.keys(rec.answers || {}).length;
              return `<div class="list-item">
                <input type="checkbox" class="redo-check" data-trash-check="${esc(key)}" aria-label="选择 ${esc(redoSlotLabel(rec))}">
                <div class="body">
                  <div class="s">${esc(redoSlotLabel(rec))}</div>
                  <div class="m">已答 ${done}/${rec.ids.length} 题 · 删除于 ${dateText(rec.deletedAt)}</div>
                </div>
                <button class="btn sm soft" data-restore-trash="${esc(key)}">恢复</button>
                <button class="chip-btn" data-del-trash="${esc(key)}" title="彻底删除">×</button>
              </div>`;
            }).join("")}
          </div>` : `<div class="empty">该类型暂无记录<br><br><a class="btn ghost sm" href="#/trash">查看全部</a></div>`}
          ${pages > 1 ? `<div class="pager">
            ${page > 1 ? `<a class="chip-btn" href="#/trash${makeQS(tkind, page - 1)}">← 上一页</a>` : `<span class="chip-btn disabled">← 上一页</span>`}
            <span class="pager-info">第 ${page} / ${pages} 页 · 共 ${filtered.length} 条</span>
            ${page < pages ? `<a class="chip-btn" href="#/trash${makeQS(tkind, page + 1)}">下一页 →</a>` : `<span class="chip-btn disabled">下一页 →</span>`}
          </div>` : ""}
          <div style="margin-top:12px"><button class="chip-btn" id="clearTrash">清空回收站</button></div>
        ` : `<div class="empty">回收站是空的</div>`}
      </div>`;

    $$("[data-trash-kind]").forEach((b) =>
      b.addEventListener("click", () => {
        location.hash = `#/trash${makeQS(b.dataset.trashKind, 1)}`;
      })
    );
    const syncVisibleChecks = () => $$("[data-trash-check]").forEach((cb) => {
      cb.checked = trashSelection.has(cb.dataset.trashCheck);
    });
    const syncTrashBulk = () => {
      const count = trashSelection.size;
      const selected = $("#trashSelected");
      if (selected) selected.textContent = `已选 ${count} 条`;
      const clear = $("#trashClearSelection");
      if (clear) clear.disabled = count === 0;
      const restore = $("#trashRestoreSelected");
      if (restore) restore.disabled = count === 0;
      const del = $("#trashDeleteSelected");
      if (del) del.disabled = count === 0;
      const pageAll = pageKeys.length > 0 && pageKeys.every((k) => trashSelection.has(k));
      const pageBtn = $("#trashSelectPage");
      if (pageBtn) {
        pageBtn.textContent = pageAll ? "取消本页" : "全选本页";
        pageBtn.disabled = pageKeys.length === 0;
      }
      const filterBtn = $("#trashSelectFiltered");
      if (filterBtn) filterBtn.disabled = filteredKeys.length === 0 || filteredKeys.every((k) => trashSelection.has(k));
    };
    $$("[data-trash-check]").forEach((cb) => {
      cb.checked = trashSelection.has(cb.dataset.trashCheck);
      cb.addEventListener("change", () => {
        if (cb.checked) trashSelection.add(cb.dataset.trashCheck);
        else trashSelection.delete(cb.dataset.trashCheck);
        syncTrashBulk();
      });
    });
    syncTrashBulk();
    const selectPage = $("#trashSelectPage");
    if (selectPage) {
      selectPage.addEventListener("click", () => {
        const all = pageKeys.length > 0 && pageKeys.every((k) => trashSelection.has(k));
        pageKeys.forEach((k) => (all ? trashSelection.delete(k) : trashSelection.add(k)));
        syncVisibleChecks();
        syncTrashBulk();
      });
    }
    const selectFiltered = $("#trashSelectFiltered");
    if (selectFiltered) {
      selectFiltered.addEventListener("click", () => {
        filteredKeys.forEach((k) => trashSelection.add(k));
        syncVisibleChecks();
        syncTrashBulk();
      });
    }
    const clearSelection = $("#trashClearSelection");
    if (clearSelection) {
      clearSelection.addEventListener("click", () => {
        trashSelection.clear();
        syncVisibleChecks();
        syncTrashBulk();
      });
    }
    const restoreSelected = $("#trashRestoreSelected");
    if (restoreSelected) {
      restoreSelected.addEventListener("click", () => {
        const keys = [...trashSelection].filter((k) => (store.redoTrash || []).some((x) => redoSlotId(x) === k));
        if (!keys.length) return toast("请先选择要恢复的记录");
        restoreTrashEntries(keys);
      });
    }
    const deleteSelected = $("#trashDeleteSelected");
    if (deleteSelected) {
      deleteSelected.addEventListener("click", () => {
        const keys = [...trashSelection].filter((k) => (store.redoTrash || []).some((x) => redoSlotId(x) === k));
        if (!keys.length) return toast("请先选择要删除的记录");
        const counts2 = { wrong: 0, fav: 0, subject: 0 };
        keys.forEach((k) => {
          const rec = (store.redoTrash || []).find((x) => redoSlotId(x) === k);
          if (rec && counts2[rec.kind] != null) counts2[rec.kind]++;
        });
        const detail = [
          counts2.wrong ? `错题 ${counts2.wrong} 条` : "",
          counts2.fav ? `收藏 ${counts2.fav} 条` : "",
          counts2.subject ? `学科 ${counts2.subject} 条` : "",
        ].filter(Boolean).join(" · ");
        modal(
          `<h3>彻底删除选中的 ${keys.length} 条记录？</h3><p class="sub">${detail}。删除后无法恢复，不影响答题统计和错题本。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doDeleteSelectedTrash" style="background:var(--red);border-color:var(--red)">彻底删除</button></div>`,
          (root, close) => {
            $("#doDeleteSelectedTrash", root).addEventListener("click", () => {
              close();
              removeTrashEntries(keys);
            });
          }
        );
      });
    }
    $$("[data-restore-trash]").forEach((b) =>
      b.addEventListener("click", () => restoreTrashEntries([b.dataset.restoreTrash]))
    );
    $$("[data-del-trash]").forEach((b) =>
      b.addEventListener("click", () => {
        const key = b.dataset.delTrash;
        const rec = (store.redoTrash || []).find((x) => redoSlotId(x) === key);
        modal(
          `<h3>彻底删除这条记录？</h3><p class="sub">${esc(rec ? redoSlotLabel(rec) : "未完成练习")} 将无法恢复，不影响答题统计和错题本。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doDeleteTrash" style="background:var(--red);border-color:var(--red)">彻底删除</button></div>`,
          (root, close) => {
            $("#doDeleteTrash", root).addEventListener("click", () => {
              close();
              removeTrashEntries([key]);
            });
          }
        );
      })
    );
    const clear = $("#clearTrash");
    if (clear) {
      clear.addEventListener("click", () => {
        modal(
          `<h3>清空回收站？</h3><p class="sub">回收站中的 ${trash.length} 条记录将被彻底删除，无法恢复。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doClearTrash" style="background:var(--red);border-color:var(--red)">清空</button></div>`,
          (root, close) => {
            $("#doClearTrash", root).addEventListener("click", () => {
              clearPendingUndo();
              hideUndoToast();
              store.redoTrash = [];
              trashSelection.clear();
              save();
              close();
              renderTrash();
              toast("已清空回收站");
            });
          }
        );
      });
    }
  }

  /* ---------------- stats ---------------- */
  function renderStats() {
    setNav("stats");
    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    const o = overall();
    const excludeRedo = accExcludeRedo();
    const accLabel = excludeRedo ? "首做正确率" : "正确率";
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      days.push({ k, label: `${d.getMonth() + 1}/${d.getDate()}`, v: (store.days[k] || {}).n || 0 });
    }
    const max = Math.max(1, ...days.map((d) => d.v));
    const streak = currentStreak();
    const byPaper = INDEX.map((p) => ({ p, st: paperStat(p.id) })).filter((x) => x.st.done > 0);
    const allExams = store.examHistory || [];
    const PAGE_SIZE = 12;
    const totalPages = Math.max(1, Math.ceil(allExams.length / PAGE_SIZE));
    const page = Math.min(Math.max(1, Number(params.get("epage")) || 1), totalPages);
    const pageItems = allExams.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const best = allExams.length ? Math.max(...allExams.map((e) => e.score)) : null;
    const avg = allExams.length ? Math.round(allExams.reduce((s, e) => s + e.score, 0) / allExams.length) : null;
    const trend = allExams.slice(0, 10).reverse();
    const paperLabel = (pid) => {
      const p = INDEX.find((x) => x.id === pid);
      return p ? `${p.year} 一试 U${p.unit}` : pid;
    };
    let timedN = 0, timedMs = 0;
    for (const h of Object.values(store.history || {})) {
      timedN += Number(h && h.msN) || 0;
      timedMs += Number(h && h.ms) || 0;
    }
    const avgSec = timedN ? timedMs / timedN / 1000 : null;
    const timedList = Object.entries(store.history || {})
      .filter(([, h]) => Number(h && h.lastMs) > 0)
      .sort((a, b) => Number(b[1].lastMs) - Number(a[1].lastMs) || (Number(b[1].ts) || 0) - (Number(a[1].ts) || 0));
    const lastTimed = timedList.slice().sort((a, b) => (Number(b[1].ts) || 0) - (Number(a[1].ts) || 0))[0];
    const slowList = timedList.slice(0, 5);
    view.innerHTML = `
      <div class="panel">
        <h2>总览</h2>
        <p class="hint">所有套卷合计${excludeRedo ? " · 正确率按每题第一次作答统计（不含重做）" : ""}</p>
        <div class="stat-row">
          <div class="stat-box"><b>${o.answered}</b><span>做过题数</span></div>
          <div class="stat-box"><b>${o.acc}%</b><span>${excludeRedo ? "首做正确率" : "正确率"}</span></div>
          <div class="stat-box"><b>${o.attempts}</b><span>累计作答</span></div>
        </div>
        ${accModeControlHtml("stats", o)}
      </div>
      <div class="panel acc-trend-panel" id="accTrendPanel">${accTrendHtml()}</div>
      <div class="panel">
        <h2>答题速度</h2>
        <p class="hint">开始单题计时后的作答统计；旧记录没有单题用时，不计入平均。</p>
        <div class="stat-row">
          <div class="stat-box"><b>${avgSec != null ? avgSec.toFixed(1) + " 秒" : "—"}</b><span>平均每题用时</span></div>
          <div class="stat-box"><b>${timedN}</b><span>已计时作答</span></div>
          <div class="stat-box"><b>${lastTimed ? (Number(lastTimed[1].lastMs) / 1000).toFixed(1) + " 秒" : "—"}</b><span>最近一次用时</span></div>
        </div>
        ${slowList.length ? `<p class="hint" style="margin:14px 0 0">最近一次作答最慢的题（前 5 题）</p>
        <div class="list">
          ${slowList.map(([id, h]) => {
            const pid = paperOf(id);
            const no = Number(String(id).split("-").pop()) || "";
            return `<a class="list-item" href="#/practice?paper=${esc(pid)}&mode=seq&start=${no}"><div class="body"><div class="s">${esc(paperLabel(pid))} · 第 ${no} 题</div><div class="m">最近一次用时 ${(Number(h.lastMs) / 1000).toFixed(1)} 秒 · 累计作答 ${Number(h.n) || 0} 次 · 答对 ${Number(h.ok) || 0} 次</div></div></a>`;
          }).join("")}
        </div>` : ""}
      </div>
      <div class="panel">
        <h2>模拟考试</h2>
        <p class="hint" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">共 ${allExams.length} 次 · 最好 ${best == null ? "—" : best + " 分"} · 平均 ${avg == null ? "—" : avg + " 分"}${allExams.length ? `<button class="chip-btn" id="clearExamHistory" style="margin-left:auto">清空考试历史</button>` : ""}</p>
        ${allExams.length ? `
          <div class="exam-trend">
            ${trend.map((e) => {
              const d = new Date(e.submittedAt);
              return `<div class="exam-bar"><div class="exam-col"><i style="height:${Math.max(2, e.score)}%"></i><b style="bottom:calc(${Math.max(2, e.score)}% + 3px)">${e.score}</b></div><span>${d.getMonth() + 1}/${d.getDate()}</span></div>`;
            }).join("")}
          </div>
          <div class="list">
            ${pageItems.map((e) => {
              const d = new Date(e.submittedAt);
              const mins = Math.max(1, Math.round((e.durationSec || 0) / 60));
              return `<div class="list-item">
                <a class="body" href="#/exam-history/${e.id}?epage=${page}">
                  <div class="s">${paperLabel(e.paperId)} · ${e.score} 分</div>
                  <div class="m">答对 ${e.ok}/${e.total} · 用时 ${mins} 分钟 · ${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}</div>
                </a>
                <a class="btn sm soft" href="#/exam-history/${e.id}?epage=${page}">回顾</a>
                <button class="chip-btn" data-del-exam="${e.id}" title="删除记录">×</button>
              </div>`;
            }).join("")}
          </div>
          ${totalPages > 1 ? `<div class="pager">
            ${page > 1 ? `<a class="chip-btn" href="#/stats?epage=${page - 1}">← 上一页</a>` : `<span class="chip-btn disabled">← 上一页</span>`}
            <span class="pager-info">第 ${page} / ${totalPages} 页 · 共 ${allExams.length} 条</span>
            ${page < totalPages ? `<a class="chip-btn" href="#/stats?epage=${page + 1}">下一页 →</a>` : `<span class="chip-btn disabled">下一页 →</span>`}
          </div>` : ""}` : `<div class="empty">还没有模拟考试记录</div>`}
      </div>
      <div class="panel">
        <h2>最近 7 天</h2>
        <p class="hint">连续打卡 ${streak} 天</p>
        <div class="days">
          ${days.map((d) => `<div class="day"><b>${d.v || ""}</b><div class="col"><i style="height:${(d.v / max) * 100}%"></i></div><span>${d.label}</span></div>`).join("")}
        </div>
      </div>
      <div class="panel">
        <h2>各套卷正确率</h2>
        <p class="hint">${excludeRedo ? "按每题首次作答统计（不含重做）" : "按已作答题目统计"}</p>
        ${byPaper.length ? `<div class="list">${byPaper.map(({ p, st }) => `
          <div class="list-item"><div class="body">
            <div class="s">${p.year} 一试 U${p.unit}</div>
            <div class="m">${st.done}/${st.total} 题 · ${excludeRedo ? "首做正确率" : "正确率"} ${st.acc}%</div>
            <div class="bar" style="margin-top:8px"><i style="width:${st.acc}%"></i></div>
          </div></div>`).join("")}</div>` : `<div class="empty">还没有作答记录</div>`}
      </div>
      <div class="panel">
        <h2>学科正确率</h2>
        <div id="subjectStats"><div class="empty">正在统计学科…</div></div>
      </div>`;

    bindAccModeControls(() => renderStats());
    bindAccTrend();
    $$("[data-del-exam]").forEach((b) =>
      b.addEventListener("click", () => {
        store.examHistory = (store.examHistory || []).filter((x) => String(x.id) !== String(b.dataset.delExam));
        save();
        renderStats();
      })
    );
    const clearBtn = $("#clearExamHistory");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        modal(
          `<h3>清空考试历史？</h3><p class="sub">只删除模拟考试记录，不影响答题统计和错题。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doClearExams" style="background:var(--red);border-color:var(--red)">清空</button></div>`,
          (root, close) => {
            $("#doClearExams", root).addEventListener("click", () => {
              store.examHistory = [];
              save();
              close();
              renderStats();
            });
          }
        );
      });
    }
    renderSubjectStats();
  }

  async function loadMeta() {
    if (window.QB_META) return window.QB_META;
    try {
      await loadScript("data/meta.js");
    } catch (e) {
      return null;
    }
    return window.QB_META || null;
  }

  async function renderSubjectStats() {
    const box = $("#subjectStats");
    if (!box) return;
    // 优先用 meta.js 的逐题学科索引，避免为此加载 3.6MB 题库
    let meta = await loadMeta();
    if (!meta) {
      try {
        await loadPapers(INDEX.map((p) => p.id));
      } catch (e) {
        if (box.isConnected) box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
        return;
      }
    }
    if (!box.isConnected) return;

    const exclude = accExcludeRedo();
    const groups = SUBJECT_GROUPS.map((g) => ({
      name: g.name,
      subjects: new Map(),
      total: 0,
      done: 0,
      att: 0,
      ok: 0,
      attAll: 0,
    }));
    const groupByName = new Map(groups.map((g) => [g.name, g]));
    let total = 0, done = 0, att = 0, ok = 0, attAll = 0;
    for (const p of INDEX) {
      const rows = meta ? meta.papers[p.id] || [] : null;
      const questions = meta ? null : (PAPERS[p.id] || {}).questions || [];
      const count = meta ? rows.length / 2 : questions.length;
      for (let i = 0; i < count; i++) {
        // meta.js 存 [题目id, 学科下标] 平铺数组；题库未加载时走原始学科标签
        const qid = meta ? rows[i * 2] : questions[i].id;
        const rawSubject = meta ? meta.subjects[rows[i * 2 + 1]] : questions[i].subject;
        const s = normalizeSubject(rawSubject);
        const g = groupByName.get(subjectGroupOf(s)) || groupByName.get("未归类");
        if (!g) continue;
        let rec = g.subjects.get(s);
        if (!rec) {
          rec = { name: s, total: 0, done: 0, att: 0, ok: 0, attAll: 0, wrong: 0 };
          g.subjects.set(s, rec);
        }
        rec.total++;
        g.total++;
        total++;
        if (store.wrong[qid]) rec.wrong++;
        const h = store.history[qid];
        if (!h) continue;
        const hN = Math.max(0, Number(h.n) || 0);
        const hOk = Math.min(hN, Math.max(0, Number(h.ok) || 0));
        const fOk = firstOkOf(qid) ? 1 : 0;
        const aN = exclude ? 1 : hN;
        const aOk = exclude ? fOk : hOk;
        rec.done++;
        g.done++;
        done++;
        rec.attAll += hN;
        g.attAll += hN;
        attAll += hN;
        rec.att += aN;
        rec.ok += aOk;
        g.att += aN;
        g.ok += aOk;
        att += aN;
        ok += aOk;
      }
    }

    const accOf = (rec) => (rec.att ? Math.round((rec.ok / rec.att) * 100) : null);
    const accText = (rec) => (rec.att ? accOf(rec) + "%" : "—");
    const barOf = (rec) => `<div class="bar"><i style="width:${accOf(rec) || 0}%"></i></div>`;
    const totalAcc = accText({ att, ok });
    const accTitle = exclude ? "首做正确率" : "正确率";
    const subjectSlots = {};
    Object.values(store.redos || {}).forEach((r) => {
      if (r.kind === "subject" && r.filter && r.filter.subject && Array.isArray(r.ids) && r.ids.length) {
        subjectSlots[r.filter.subject] = r;
      }
    });

    box.innerHTML = `
      <div class="subject-toolbar">
        <p class="hint">全库 ${total} 题 · 已做 ${done} 题 · 累计作答 ${attAll} 次 · ${accTitle} ${totalAcc}${exclude ? `（只计首次作答 ${att} 题）` : ""}</p>
        <button class="chip-btn" id="subjectExpand">展开全部学科</button>
      </div>
      <div class="subject-groups">
        ${groups.map((g) => {
          const rows = [...g.subjects.values()].sort((a, b) => b.done - a.done || b.total - a.total || a.name.localeCompare(b.name, "zh-Hans"));
          return `<details class="subject-group" data-group="${esc(g.name)}" data-total="${g.total}" data-done="${g.done}" data-att="${g.att}" data-acc="${accOf(g) == null ? "" : accOf(g)}">
            <summary>
              <b>${esc(g.name)}</b>
              <span>${g.total} 题 · 已做 ${g.done} · ${accTitle} ${accText(g)}</span>
            </summary>
            ${barOf(g)}
            <div class="subject-list">
              ${rows.map((s) => {
                const slot = subjectSlots[s.name];
                return `<div class="subject-row" data-subject="${esc(s.name)}" data-total="${s.total}" data-done="${s.done}" data-att="${s.att}" data-acc="${accOf(s) == null ? "" : accOf(s)}" data-wrong="${s.wrong}">
                <div class="sr-head"><b>${esc(s.name)}</b><span>${s.total} 题</span></div>
                <div class="sr-meta">已做 ${s.done}/${s.total} · 作答 ${s.attAll} 次 · ${accTitle} ${accText(s)}${exclude ? `（首次 ${s.att} 题）` : ""}</div>
                ${barOf(s)}
                <div class="sr-actions">
                  ${s.wrong ? `<a class="chip-btn" href="#/wrong?subject=${encodeURIComponent(s.name)}">看错题 · ${s.wrong}</a>` : `<span class="chip-btn disabled">看错题 · 0</span>`}
                  ${slot ? `<a class="chip-btn" href="${redoResumeHref(slot)}">继续练 · ${Math.min((slot.idx || 0) + 1, slot.ids.length)}/${slot.ids.length}</a>` : ""}
                  <a class="chip-btn" href="#/subject?name=${encodeURIComponent(s.name)}">${slot ? "重新练" : "练该科"}</a>
                </div>
              </div>`;
              }).join("")}
            </div>
          </details>`;
        }).join("")}
      </div>`;

    const expandBtn = $("#subjectExpand");
    if (expandBtn) {
      const all = $$("#subjectStats .subject-group");
      const syncExpand = () => {
        expandBtn.textContent = all.length && all.every((d) => d.open) ? "收起全部学科" : "展开全部学科";
      };
      expandBtn.addEventListener("click", () => {
        const expand = !all.every((d) => d.open);
        all.forEach((d) => (d.open = expand));
        syncExpand();
      });
      all.forEach((d) => d.addEventListener("toggle", syncExpand));
      syncExpand();
    }
  }

  /* ---------------- search ---------------- */
  function hl(text, terms) {
    let out = esc(text);
    for (const t of terms) {
      if (!t) continue;
      const re = new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      out = out.replace(re, (m) => `<mark>${m}</mark>`);
    }
    return out;
  }

  function searchSnippet(text, terms, len) {
    const lower = (text || "").toLowerCase();
    let pos = -1;
    for (const t of terms) {
      const i = lower.indexOf(t.toLowerCase());
      if (i >= 0 && (pos < 0 || i < pos)) pos = i;
    }
    if (pos < 0) return (text || "").slice(0, len) + ((text || "").length > len ? "…" : "");
    const start = Math.max(0, pos - 12);
    const s = (text || "").slice(start, start + len);
    return (start > 0 ? "…" : "") + s + (start + len < (text || "").length ? "…" : "");
  }

  function parseTerms(raw) {
    return raw.trim().split(/\s+/).filter(Boolean);
  }

  function queryId(raw) {
    const m = raw.trim().match(/^(20\d{2})\s*[-–—]?\s*[Uu]?\s*(\d)\s*[-–—]?\s*(\d{1,3})$/);
    if (!m) return null;
    return `${m[1]}-U${m[2]}-${String(Number(m[3])).padStart(3, "0")}`;
  }

  async function ensureSearchIndex() {
    if (window.QB_SEARCH) return window.QB_SEARCH;
    const ids = Object.keys(PAPERS);
    if (ids.length && ids.length >= INDEX.length) {
      const arr = [];
      for (const pid of ids) {
        for (const q of PAPERS[pid].questions) {
          arr.push({
            id: q.id,
            p: pid,
            n: q.no,
            s: q.stem,
            o: Object.values(q.options).join(" "),
            t: q.point || "",
            e: (q.explain || "").replace(/\*\*/g, ""),
            h: q.shared || "",
          });
        }
      }
      window.QB_SEARCH = arr;
      return arr;
    }
    await loadScript("data/search.js");
    return window.QB_SEARCH || [];
  }

  // 搜索只在索引加载时做一次小写化，避免每次输入都重复转换 3MB 文本
  function prepareSearchIndex(idx) {
    const fields = ["s", "o", "t", "e", "h"];
    return idx.map((it) => {
      const lower = {};
      let hay = "";
      for (const f of fields) {
        const v = it[f] || "";
        lower[f] = v.toLowerCase();
        hay += lower[f] + " ";
      }
      return { it, lower, hay };
    });
  }

  async function renderSearch() {
    setNav("search");
    const params = new URLSearchParams(location.hash.split("?")[1] || "");
    const initial = params.get("q") || "";
    const years = [...new Set(INDEX.map((p) => p.year))].sort((a, b) => b - a);
    view.innerHTML = `
      <div class="practice-top">
        <a class="chip-btn" href="#/home">← 题库</a>
        <span class="title">全库搜索</span>
        <span class="count" id="count"></span>
      </div>
      <div class="panel">
        <div class="search-wrap"><input class="search-input" id="q" placeholder="搜索题干、选项、考点、解析… 例如：龛影、卡介苗、清除率" autocomplete="off" value="${esc(initial)}"></div>
        <div class="filters">
          <select id="fYear"><option value="">全部年份</option>${years.map((y) => `<option value="${y}">${y} 年</option>`).join("")}</select>
          <select id="fUnit"><option value="">全部单元</option>${[1, 2, 3, 4].map((u) => `<option value="${u}">第 ${u} 单元</option>`).join("")}</select>
          <select id="fSubject" aria-label="学科筛选"><option value="">全部学科</option></select>
          <button type="button" class="chip-btn" id="fWrong" title="只看错题本中的题目">只看错题</button>
          <button type="button" class="chip-btn" id="fNew" title="只看还没有做过的题">只看未做</button>
          <span class="search-tip">按 <kbd>/</kbd> 或 <kbd>Ctrl K</kbd> 快速聚焦</span>
        </div>
        <div class="history" id="history"></div>
        <div id="results" class="list"></div>
      </div>`;
    const input = $("#q");
    input.focus();
    let idx;
    try {
      idx = prepareSearchIndex(await ensureSearchIndex());
    } catch (e) {
      $("#results").innerHTML = `<div class="empty">搜索索引缺失</div>`;
      return;
    }
    let subjectById = new Map();
    try {
      const meta = await loadMeta();
      if (meta) subjectById = metaSubjectById(meta);
    } catch (e) { /* ignore */ }
    const fSubject = $("#fSubject");
    if (fSubject && subjectById.size) {
      const subjCounts = new Map();
      for (const entry of idx) {
        const s = subjectById.get(entry.it.id);
        if (s) subjCounts.set(s, (subjCounts.get(s) || 0) + 1);
      }
      const totalSubj = [...subjCounts.values()].reduce((a, b) => a + b, 0);
      fSubject.innerHTML = `<option value="">全部学科（${totalSubj}）</option>` +
        SUBJECT_GROUPS.map((g) => {
          const list = [...subjCounts.entries()]
            .filter(([s]) => subjectGroupOf(s) === g.name)
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans"));
          if (!list.length) return "";
          return `<optgroup label="${esc(g.name)}">${list.map(([s, n]) => `<option value="${esc(s)}">${esc(s)}（${n}）</option>`).join("")}</optgroup>`;
        }).join("");
    }
    let onlyWrong = false;
    let onlyNew = false;

    const renderHistory = () => {
      const hist = store.searchHistory || [];
      const box = $("#history");
      if (!hist.length) { box.innerHTML = ""; return; }
      box.innerHTML = `<span class="hist-label">最近</span>` +
        hist.map((h) => `<button class="hist-chip" data-h="${esc(h)}">${esc(h)}</button>`).join("");
      $$("[data-h]", box).forEach((b) =>
        b.addEventListener("click", () => {
          input.value = b.dataset.h;
          doSearch(true);
        })
      );
    };

    const doSearch = (remember) => {
      const raw = input.value.trim();
      const terms = parseTerms(raw);
      const box = $("#results");
      const count = $("#count");
      if (!terms.length) {
        box.innerHTML = "";
        count.textContent = "";
        renderHistory();
        return;
      }
      if (remember) {
        store.searchHistory = [raw, ...(store.searchHistory || []).filter((x) => x !== raw)].slice(0, 8);
        save();
        renderHistory();
      }
      try {
        history.replaceState(null, "", "#/search?q=" + encodeURIComponent(raw));
      } catch (e) { /* file:// may restrict */ }
      const y = $("#fYear").value;
      const u = $("#fUnit").value;
      const subj = $("#fSubject") ? $("#fSubject").value : "";
      const exact = queryId(raw);
      const exactItem = exact ? idx.find((x) => x.it.id === exact) : null;
      const lowerTerms = terms.map((t) => t.toLowerCase());
      const hits = [];
      for (const entry of idx) {
        const it = entry.it;
        if (y && !it.p.startsWith(y + "-")) continue;
        if (u && !it.p.endsWith("-U" + u)) continue;
        if (subj && subjectById.get(it.id) !== subj) continue;
        if (onlyWrong && !(store.wrong || {})[it.id]) continue;
        if (onlyNew && (store.history || {})[it.id]) continue;
        if (!lowerTerms.every((t) => entry.hay.includes(t)) && !(exactItem && it.id === exact)) continue;
        let score = 0;
        for (const t of lowerTerms) {
          if (entry.lower.s.includes(t)) score += 5;
          if (entry.lower.o.includes(t)) score += 3;
          if (entry.lower.t.includes(t)) score += 2;
          if (entry.lower.h.includes(t)) score += 2;
          if (entry.lower.e.includes(t)) score += 1;
        }
        if (exact && it.id === exact) score += 100;
        hits.push({ it, score });
      }
      hits.sort((a, b) => b.score - a.score || b.it.p.localeCompare(a.it.p) || a.it.n - b.it.n);
      count.textContent = `${hits.length} 条`;
      if (!hits.length) {
        const filteredHint = y || u || subj || onlyWrong || onlyNew ? `<br><span style="font-size:12px">当前有筛选条件，可清除筛选后再试</span>` : "";
        box.innerHTML = `<div class="empty">没有找到「${esc(raw)}」${filteredHint}<br><span style="font-size:12px">试试考点关键词，如“龛影”“IgE”“P5”</span></div>`;
        return;
      }
      box.innerHTML = hits.slice(0, 80).map(({ it }) => {
        const idHit = exactItem && it.id === exact;
        const lowerTerms = terms.map((t) => t.toLowerCase());
        const has = (v) => lowerTerms.some((t) => String(v || "").toLowerCase().includes(t));
        const inStem = idHit || has(it.s);
        const inShared = has(it.h);
        const inPoint = has(it.t);
        const inExp = has(it.e);
        const src = inStem ? it.s : inShared ? it.h : inPoint ? it.t : inExp ? it.e : it.o;
        const label = idHit ? "题号" : inStem ? "题干" : inShared ? "共用题干" : inPoint ? "考点" : inExp ? "解析" : "选项";
        return `<a class="list-item search-hit" href="#/practice?paper=${it.p}&mode=seq&start=${it.n}">
          <div class="body"><div class="s">${hl(searchSnippet(src, terms, 100), terms)}</div>
          <div class="m">${it.p.replace("-U", " U")} · 第 ${it.n} 题 · <span class="hit-tag">${label}</span></div></div>
          <span class="btn sm soft">打开</span></a>`;
      }).join("") + (hits.length > 80 ? `<div class="empty">仅显示前 80 条，请补充关键词</div>` : "");
    };

    input.addEventListener("input", debounce(() => doSearch(false), 180));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        doSearch(true);
      }
    });
    $("#fYear").addEventListener("change", () => doSearch(false));
    $("#fUnit").addEventListener("change", () => doSearch(false));
    if (fSubject) fSubject.addEventListener("change", () => doSearch(false));
    const fWrong = $("#fWrong");
    if (fWrong) {
      fWrong.addEventListener("click", () => {
        onlyWrong = !onlyWrong;
        fWrong.classList.toggle("on", onlyWrong);
        doSearch(false);
      });
    }
    const fNew = $("#fNew");
    if (fNew) {
      fNew.addEventListener("click", () => {
        onlyNew = !onlyNew;
        fNew.classList.toggle("on", onlyNew);
        doSearch(false);
      });
    }
    renderHistory();
    if (initial) doSearch(true);
  }

  async function gotoSearch(id) {
    const pid = paperOf(id);
    try { await loadPaper(pid); } catch (e) { return toast(e.message); }
    const q = findQuestion(id);
    if (!q) return toast("题目不存在");
    location.hash = `#/practice?paper=${pid}&mode=seq&start=${q.no}`;
  }

  function debounce(fn, ms) {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  }

  /* ---------------- export ---------------- */
  function downloadText(text, filename, mime = "text/plain") {
    const blob = new Blob([text], { type: `${mime};charset=utf-8` });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // 导出时把 [[TABLE]] 占位符展开为文本表格行 (sep 为单元格分隔符)
  const detable = (s, tables, at, sep) => {
    const list = (tables || []).filter((tb) => (tb.at || "explain") === at);
    let i = 0;
    return String(s || "").replace(/\[\[TABLE\]\]/g, () => {
      const tb = list[i++];
      if (!tb) return "";
      const lines = [];
      if (tb.head && tb.head.length) lines.push(tb.head.map((c) => String(c).replace(/\*\*/g, "")).join(sep));
      for (const r of tb.rows || []) lines.push(r.map((c) => String(c).replace(/\*\*/g, "")).join(sep));
      return "\n" + lines.join("\n") + "\n";
    });
  };
  const plainExplain = (q) => detable(q.explain || "", q.tables, "explain", "\t").replace(/\*\*/g, "");

  function exportQuestionsText(questions, filename, label) {
    if (!questions.length) return toast("没有可导出的题目");
    const lines = [
      `执医刷题 · ${label}`,
      `导出时间：${backupTimeText(Date.now())} · 共 ${questions.length} 题`,
      "",
    ];
    questions.forEach((q, i) => {
      const m = paperMetaOf(q.id);
      lines.push(`${i + 1}. [${m.year} U${m.unit} 第 ${q.no} 题 · ${subjectOf(q)}]`);
      if (q.shared) lines.push(`共用题干：${detable(q.shared, q.tables, "shared", "\t")}`);
      lines.push(detable(q.stem, q.tables, "stem", "\t"));
      if (q.image) lines.push("［配图：见网页版］");
      for (const k of ["A", "B", "C", "D", "E"]) {
        if (q.options[k] == null) continue;
        lines.push(`  ${k}. ${q.options[k]}`);
      }
      lines.push(`答案：${q.answer}`);
      if (q.point) lines.push(`考点：${q.point}`);
      const exp = plainExplain(q).trim();
      if (exp) lines.push(`解析：${exp}`);
      lines.push("");
    });
    downloadText(lines.join("\n"), filename);
    toast(`已导出 ${questions.length} 题`);
  }

  function exportQuestionsAnki(questions, filename) {
    if (!questions.length) return toast("没有可导出的题目");
    // Anki 导入格式：正面<tab>背面；# 开头是注释行，需转义字段内的制表符与换行
    const cell = (v) => String(v || "").replace(/\t/g, " ").replace(/\r?\n/g, "<br>");
    const rows = questions.map((q) => {
      const m = paperMetaOf(q.id);
      const opts = ["A", "B", "C", "D", "E"]
        .filter((k) => q.options[k] != null)
        .map((k) => `${k}. ${q.options[k]}`)
        .join("<br>");
      const sharedText = q.shared ? `${cell(detable(q.shared, q.tables, "shared", "｜"))}<br>` : "";
      const front = `${m.year} U${m.unit} · 第 ${q.no} 题<br>${sharedText}${cell(detable(q.stem, q.tables, "stem", "｜"))}${q.image ? "<br>[网页版有配图]" : ""}<br><br>${opts}`;
      const back = [
        `答案：${q.answer}. ${q.options[q.answer] || ""}`,
        q.point ? `考点：${q.point}` : "",
        plainExplain(q).trim() ? `解析：${plainExplain(q).trim()}` : "",
      ].filter(Boolean).join("<br><br>");
      return `${cell(front)}\t${cell(back)}`;
    });
    downloadText(["#separator:tab", "#html:true", ...rows].join("\n"), filename);
    toast(`已导出 ${questions.length} 张 Anki 卡片`);
  }

  /* ---------------- cloud sync（GitHub secret Gist + AES-GCM 端到端加密） ---------------- */
  function loadSyncConfig() {
    try {
      const raw = localStorage.getItem(SYNC_CFG_KEY);
      if (!raw) return null;
      const c = JSON.parse(raw);
      if (!c || !c.token || !c.gistId || !c.key) return null;
      return {
        token: String(c.token),
        gistId: String(c.gistId),
        key: String(c.key),
        lastSyncAt: Number(c.lastSyncAt) || 0,
        connectedAt: Number(c.connectedAt) || 0,
      };
    } catch (e) { return null; }
  }
  function storeSyncConfig(cfg) {
    try {
      if (cfg) localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(cfg));
      else localStorage.removeItem(SYNC_CFG_KEY);
    } catch (e) { toast("无法保存同步设置：浏览器存储不可用"); }
  }
  function syncIsOn() { return !!(syncCfg && syncCfg.token && syncCfg.gistId && syncCfg.key); }
  /* 同步节流状态跨刷新/跨标签页共享：上次实际请求时间与限流暂停截止时间。
   * 只用时间戳（不含 Token），多标签页共用同一 Token 时避免叠加请求、限流期刷新也不立即重试。 */
  function loadSyncThrottle() {
    try {
      const raw = localStorage.getItem(SYNC_THROTTLE_KEY);
      if (!raw) return;
      const t = JSON.parse(raw);
      if (!t) return;
      syncLastAttempt = Math.max(syncLastAttempt, Number(t.attemptAt) || 0);
      syncCooldownUntil = Math.max(syncCooldownUntil, Number(t.cooldownUntil) || 0);
    } catch (e) { /* ignore */ }
  }
  function storeSyncThrottle() {
    try {
      localStorage.setItem(SYNC_THROTTLE_KEY, JSON.stringify({ attemptAt: syncLastAttempt || 0, cooldownUntil: syncCooldownUntil || 0 }));
    } catch (e) { /* ignore */ }
  }
  function syncEffectiveLastAttempt() {
    loadSyncThrottle();
    return syncLastAttempt || 0;
  }
  function syncFormatPause(ms) {
    ms = Math.max(0, Number(ms) || 0);
    if (ms >= 60000) return `${Math.ceil(ms / 60000)} 分钟`;
    return `${Math.max(1, Math.ceil(ms / 1000))} 秒`;
  }
  function loadSyncBase() {
    return syncBaseState;
  }
  function storeSyncBase(slice) {
    // 深拷贝一份基线：store 后续答题会原地修改 history/wrong 等对象，不能与基线共享引用
    syncBaseState = slice && typeof slice === "object" && !Array.isArray(slice) ? JSON.parse(JSON.stringify(slice)) : null;
    try {
      // 与当前 store 一起原子写回 qb.v1：要么进度和基线同时更新，要么都保持上一次版本
      localStorage.setItem(LS_KEY, storeJsonWithBase());
      try { localStorage.removeItem(SYNC_BASE_KEY); } catch (e0) { /* ignore */ }
      syncBaseNeedsFlush = false;
    } catch (e) {
      // 写入失败不推进磁盘基线；内存中的 store 与基线仍一致，下次成功 save() 会一起落盘
    }
  }
  function getSyncDeviceId() {
    try {
      let id = localStorage.getItem(SYNC_DEVICE_KEY);
      if (!id) {
        id = "dev-" + (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10));
        localStorage.setItem(SYNC_DEVICE_KEY, id);
      }
      return id;
    } catch (e) { return "dev-anon"; }
  }
  function syncSliceNow() {
    return SYNC_MERGE ? SYNC_MERGE.sliceFromStore(store) : null;
  }
  function syncFriendlyTime(ts) {
    if (!ts) return "";
    const d = new Date(ts), n = new Date();
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return d.toDateString() === n.toDateString() ? `今天 ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  }
  function updateSyncDot() {
    const btn = $("#settingsBtn");
    if (!btn) return;
    btn.classList.remove("sync-on", "sync-ok", "sync-syncing", "sync-error", "sync-offline");
    if (!syncIsOn()) {
      btn.title = "设置";
      btn.setAttribute("aria-label", "设置");
      return;
    }
    let cls = "sync-ok", label = "已同步";
    if (syncStatus.state === "syncing") { cls = "sync-syncing"; label = "同步中…"; }
    else if (syncStatus.state === "error") {
      cls = syncStatus.code === "OFFLINE" ? "sync-offline" : "sync-error";
      label = syncStatus.message ? "同步失败：" + syncStatus.message : "同步失败";
    } else if (syncStatus.state === "ok") {
      label = "已同步" + (syncCfg.lastSyncAt ? " · " + syncFriendlyTime(syncCfg.lastSyncAt) : "");
    } else {
      label = "已连接";
    }
    btn.classList.add("sync-on", cls);
    btn.title = "设置 · 云同步：" + label;
    btn.setAttribute("aria-label", "设置 · 云同步：" + label);
  }
  function onSyncStatus(st) {
    syncStatus = st || { state: "idle" };
    const at = Number(syncStatus.at) || Date.now();
    if (syncStatus.state === "syncing") {
      syncLastAttempt = at;
      storeSyncThrottle();
    } else if (syncStatus.state === "error" && syncStatus.retryAfterMs > 0) {
      syncCooldownUntil = Math.max(syncCooldownUntil, at + syncStatus.retryAfterMs);
      storeSyncThrottle();
    } else if (syncStatus.state === "ok") {
      syncCooldownUntil = 0;
      storeSyncThrottle();
    }
    if (syncStatus.state === "ok" && syncCfg) {
      syncCfg.lastSyncAt = Number(syncStatus.at) || Date.now();
      storeSyncConfig(syncCfg);
    }
    updateSyncDot();
    updateSyncPanelDom();
  }
  function applySyncedSlice(merged) {
    syncApplying = true;
    try {
      for (const k of SYNC_MERGE.SYNC_FIELDS) {
        if (k === "activeExam") {
          if (merged.activeExam == null) delete store.activeExam;
          else store.activeExam = merged.activeExam;
        } else {
          store[k] = merged[k];
        }
      }
      save();
    } finally {
      syncApplying = false;
    }
    softRefreshAfterSync();
  }
  function softRefreshAfterSync() {
    if ($("#modalRoot").children.length) return;
    const h = location.hash || "#/home";
    if (h.startsWith("#/home")) renderHome();
    else if (h.startsWith("#/wrong")) renderCollection("wrong");
    else if (h.startsWith("#/fav")) renderCollection("fav");
    else if (h.startsWith("#/mastered")) renderMastered();
    else if (h.startsWith("#/doubts")) renderDoubts();
    else if (h.startsWith("#/stats")) renderStats();
    else if (h.startsWith("#/trash")) renderTrash();
    else if (h.startsWith("#/paper/")) {
      const pid = h.slice(1).split("?")[0].split("/")[1];
      if (pid && INDEX.some((p) => p.id === pid)) renderPaper(pid);
    }
  }
  const SYNC_NON_RETRYABLE = ["AUTH", "NOT_FOUND", "BAD_KEY", "BAD_REMOTE", "FORBIDDEN"];
  function syncNow(reason, callOpts) {
    if (!syncIsOn() || !syncEngine) return Promise.resolve({ ok: true, skipped: true });
    // “立即同步”/加入同步可绕过最小间隔与普通失败退避，但不绕过 GitHub 限流暂停
    const force = !!(callOpts && callOpts.force) || reason === "manual" || reason === "join";
    const dirtyAtStart = syncDirtyAt;
    loadSyncThrottle();
    const now = Date.now();
    if (!force && syncCooldownUntil > now) {
      const retryAfterMs = syncCooldownUntil - now;
      const res = {
        ok: false, skipped: true, cooldown: true, retryAfterMs,
        error: { code: (syncStatus && syncStatus.code) || "RATE_LIMITED", retryAfterMs, message: `同步已暂停，约 ${syncFormatPause(retryAfterMs)}后自动重试` },
      };
      if (syncPendingSince) scheduleSync();
      return Promise.resolve(res);
    }
    const lastAt = syncEffectiveLastAttempt();
    if (!force && lastAt && now - lastAt < SYNC_MIN_INTERVAL_MS) {
      if (syncPendingSince) scheduleSync();
      return Promise.resolve({ ok: true, skipped: true, throttled: true, retryAfterMs: SYNC_MIN_INTERVAL_MS - (now - lastAt) });
    }
    clearTimeout(syncTimer);
    syncTimer = null;
    return syncEngine.syncNow(reason || "manual", { force }).then((res) => {
      if (res && res.throttled) {
        if (syncPendingSince) scheduleSync();
        return res;
      }
      if (res && res.cooldown) {
        if (res.retryAfterMs > 0) {
          syncCooldownUntil = Math.max(syncCooldownUntil, Date.now() + res.retryAfterMs);
          storeSyncThrottle();
        }
        if (syncPendingSince) scheduleSync();
        return res;
      }
      if (res && res.ok) {
        syncCooldownUntil = 0;
        storeSyncThrottle();
        if (syncPendingSince && (!syncDirtyAt || syncDirtyAt <= dirtyAtStart)) {
          syncPendingSince = 0;
          syncDirtyAt = 0;
        } else if (syncPendingSince) {
          scheduleSync(); // 同步期间又有新修改，尾部再推一次（仍受最小间隔约束）
        }
        return res;
      }
      const code = res && res.error && res.error.code;
      const retryAfterMs = (res && res.error && Number(res.error.retryAfterMs)) || 0;
      if (retryAfterMs > 0) {
        syncCooldownUntil = Math.max(syncCooldownUntil, Date.now() + retryAfterMs);
        storeSyncThrottle();
      }
      // Token 无效/同步码不匹配等配置错误靠重试也解决不了，不自动循环重试；在设置页修正后手动同步即可
      if (syncPendingSince && !SYNC_NON_RETRYABLE.includes(code || "")) scheduleSync();
      return res;
    });
  }
  function scheduleSync() {
    if (syncApplying || !syncIsOn() || !syncEngine) return;
    const now = Date.now();
    if (!syncPendingSince) syncPendingSince = now;
    syncDirtyAt = now;
    loadSyncThrottle();
    clearTimeout(syncTimer);
    // 到期点 = max(now+防抖, 上次请求+最小间隔, 退避截止)，但首个修改后最长等一个最小间隔必推一次（硬下限除外）
    const hardFloor = Math.max(syncEffectiveLastAttempt() + SYNC_MIN_INTERVAL_MS, syncCooldownUntil);
    let due = Math.max(now + SYNC_DEBOUNCE_MS, hardFloor);
    due = Math.min(due, Math.max(syncPendingSince + SYNC_MIN_INTERVAL_MS, hardFloor));
    syncTimer = setTimeout(() => {
      syncTimer = null;
      syncNow("change");
    }, Math.max(0, due - now));
  }
  function initSync() {
    syncCfg = loadSyncConfig();
    loadSyncThrottle();
    if (syncCfg && syncCfg.lastSyncAt) syncLastAttempt = Math.max(syncLastAttempt, syncCfg.lastSyncAt);
    if (SYNC_LIB && SYNC_MERGE) {
      syncEngine = SYNC_LIB.createEngine({
        getConfig: () => loadSyncConfig(),
        getBase: () => loadSyncBase(),
        getState: () => syncSliceNow(),
        merge: (base, local, remote) => SYNC_MERGE.mergeSlice(base, local, remote),
        applyState: (merged) => applySyncedSlice(merged),
        setBase: (merged) => storeSyncBase(merged),
        deviceId: () => getSyncDeviceId(),
        onStatus: (st) => onSyncStatus(st),
        minIntervalMs: SYNC_MIN_INTERVAL_MS,
        failureBackoffMs: SYNC_MIN_INTERVAL_MS,
        rateLimitCooldownMs: 5 * SYNC_MIN_INTERVAL_MS,
        maxCooldownMs: 30 * SYNC_MIN_INTERVAL_MS,
      });
    }
    updateSyncDot();
    if (syncIsOn() && syncEngine) setTimeout(() => syncNow("start"), 600);
    window.addEventListener("online", () => { if (syncIsOn()) syncNow("online"); });
    window.addEventListener("focus", () => {
      if (syncIsOn() && Date.now() - syncEffectiveLastAttempt() > SYNC_MIN_INTERVAL_MS) syncNow("focus");
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && syncIsOn() && Date.now() - syncEffectiveLastAttempt() > SYNC_MIN_INTERVAL_MS) syncNow("visible");
    });
    setInterval(() => {
      if (!syncIsOn() || document.hidden) return;
      if (syncPendingSince) {
        if (!syncTimer) scheduleSync();
        return;
      }
      if (Date.now() - syncEffectiveLastAttempt() > SYNC_POLL_INTERVAL_MS) syncNow("interval");
    }, 15000);
  }
  function syncPanelHtml() {
    const missing = !SYNC_LIB || !SYNC_MERGE;
    return `
      <div class="panel sync-panel" id="syncPanel">
        <h2>跨设备云同步 <span class="sync-badge" id="syncBadge">未开启</span></h2>
        <p class="hint" id="syncHint">进度默认只保存在当前浏览器。开启云同步后，电脑、手机浏览器和手机单文件版之间可自动合并进度；数据经 AES-GCM 端到端加密后保存在你自己的 GitHub 私有 Gist 中。</p>
        ${missing ? `<p class="hint" style="color:var(--red)">同步模块未加载：请刷新页面，或重新运行构建脚本后再试。</p>` : `
        <div id="syncOff">
          <div class="sync-tabs">
            <button type="button" class="chip-btn active" id="syncTabCreate" data-sync-tab="create">创建新同步（第一台设备）</button>
            <button type="button" class="chip-btn" id="syncTabJoin" data-sync-tab="join">用同步码加入（已有设备）</button>
          </div>
          <label class="sync-field"><span>GitHub Token（仅需 gist 权限，只保存在本机浏览器）</span>
            <input type="password" id="syncToken" placeholder="ghp_… 或 github_pat_…" autocomplete="off" spellcheck="false">
          </label>
          <label class="sync-field" id="syncCodeField" hidden><span>同步码（在第一台设备的云同步里复制）</span>
            <input type="text" id="syncCode" placeholder="QSYNC1.xxxxxxxx.xxxxxxxx" autocomplete="off" spellcheck="false">
          </label>
          <button type="button" class="btn sm" id="syncStartBtn">创建并上传本机进度</button>
          <div class="sync-msg" id="syncFormMsg" hidden></div>
          <details class="sync-help"><summary>怎么获取 Token？点开看 3 步</summary>
            <ol>
              <li>登录 GitHub → 右上角头像 → <b>Settings</b> → <b>Developer settings</b> → <b>Personal access tokens</b> → <b>Tokens (classic)</b> → <b>Generate new token (classic)</b>。</li>
              <li>Note 随意填（如 qbank-sync），Expiration 选一个较长的有效期，权限只勾选 <b>gist</b>，点 Generate 并复制生成的 Token。</li>
              <li>回到这里粘贴 Token：第一台设备选“创建新同步”，之后把“同步码”复制给其他设备，在“用同步码加入”里粘贴并填写同一个 Token。Token 只保存在本机浏览器，可随时在 GitHub 撤销。</li>
            </ol>
            <p class="sync-note">电脑直接双击 index.html、局域网页面、手机单文件版都可以使用云同步（走 GitHub API）；主题、字号、每日目标等本机偏好与搜索历史不同步。</p>
          </details>
        </div>
        <div id="syncOn" hidden>
          <div class="sync-status-row">
            <span class="sync-pill ok" id="syncStatePill">已连接</span>
            <span class="sync-last" id="syncLast">尚未同步</span>
          </div>
          <div class="sync-code-row">
            <code id="syncCodeText">—</code>
            <button type="button" class="btn ghost sm" id="syncCopyBtn">复制同步码</button>
          </div>
          <p class="hint sync-tip">在另一台设备的“设置 → 跨设备云同步 → 用同步码加入”里粘贴这串同步码，并填写同一个 Token。答题记录、错题、收藏、每日题量、考试历史、未完成练习和回收站会自动合并同步。</p>
          <div class="sync-actions">
            <button type="button" class="btn sm" id="syncNowBtn">立即同步</button>
            <button type="button" class="btn ghost sm" id="syncDisconnectBtn">关闭本机同步</button>
          </div>
          <p class="hint sync-note" style="margin:10px 0 0">换 Token（如过期）：先“关闭本机同步”（云端与本机进度保留），再用同一个同步码 + 新 Token 重新加入。</p>
        </div>`}
        <details class="sync-help"><summary>同步规则与隐私说明</summary>
          <ul>
            <li><b>端到端加密：</b>数据在本机用随机 256 位密钥加密（AES-GCM + gzip 压缩）后再写入你 GitHub 账号下的 secret gist，云端只看到密文；密钥只包含在同步码里。</li>
            <li><b>自动同步（限频）：</b>本机进度每次答题即时保存；云同步在修改后约 10 秒起推送、两次自动同步至少间隔 60 秒（连续答题合并为一次），无修改时每 2 分钟拉取一次，切回页面也会遵守该间隔。若 GitHub 限制频率，同步会自动暂停退避（最长 30 分钟）后再重试，暂停期点“立即同步”也不会重复请求。右上角设置按钮上的小圆点表示状态（绿=已同步，黄闪=同步中，红=失败，灰=离线）。</li>
            <li><b>三路合并：</b>同一道题两边都作答会累加次数；错题、收藏、未完成练习等按“较新操作/删改优先”的确定性规则合并，两台设备最终一致，不会整包覆盖对方进度。</li>
            <li><b>删除与重置：</b>删除错题/收藏、重置单卷、清空全部记录也会同步到其他设备；清空前请确认。Token 与同步码不会出现在导出的进度 JSON 中。</li>
          </ul>
        </details>
      </div>`;
  }
  function updateSyncTabUI() {
    const c = $("#syncTabCreate"), j = $("#syncTabJoin");
    if (c) c.classList.toggle("active", syncTab === "create");
    if (j) j.classList.toggle("active", syncTab === "join");
    const field = $("#syncCodeField");
    if (field) field.hidden = syncTab !== "join";
    const btn = $("#syncStartBtn");
    if (btn && !btn.disabled) btn.textContent = syncTab === "create" ? "创建并上传本机进度" : "连接并合并进度";
  }
  function updateSyncPanelDom() {
    const off = $("#syncOff"), on = $("#syncOn"), badge = $("#syncBadge");
    if (!off || !on) return;
    const onNow = syncIsOn();
    off.hidden = onNow;
    on.hidden = !onNow;
    if (!onNow) {
      if (badge) { badge.textContent = "未开启"; badge.className = "sync-badge"; }
      updateSyncTabUI();
      return;
    }
    const codeEl = $("#syncCodeText");
    if (codeEl) codeEl.textContent = SYNC_LIB ? SYNC_LIB.encodeSyncCode(syncCfg.gistId, syncCfg.key) : "—";
    const st = syncStatus.state;
    const syncing = st === "syncing";
    const label = syncing ? "同步中…" : (st === "error" ? "同步失败" : (st === "ok" ? "已同步" : "已连接"));
    if (badge) {
      badge.textContent = label;
      badge.className = "sync-badge " + (syncing ? "syncing" : (st === "error" ? "error" : "ok"));
    }
    const pill = $("#syncStatePill"), last = $("#syncLast"), nowBtn = $("#syncNowBtn");
    if (pill) {
      pill.textContent = label;
      pill.className = "sync-pill " + (syncing ? "syncing" : (st === "error" ? "error" : "ok"));
    }
    if (last) {
      last.classList.toggle("error", st === "error");
      if (st === "error") last.textContent = (syncStatus.message || "同步失败") + (syncCfg.lastSyncAt ? "（上次成功：" + syncFriendlyTime(syncCfg.lastSyncAt) + "）" : "");
      else if (syncing) last.textContent = "正在与云端合并…";
      else last.textContent = syncCfg.lastSyncAt ? "上次同步：" + syncFriendlyTime(syncCfg.lastSyncAt) : "尚未同步";
    }
    if (nowBtn) {
      nowBtn.disabled = syncing;
      nowBtn.textContent = syncing ? "同步中…" : "立即同步";
    }
  }
  function setSyncFormMsg(text) {
    const el = $("#syncFormMsg");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }
  function clearSyncInputs() {
    const t = $("#syncToken"), c = $("#syncCode");
    if (t) t.value = "";
    if (c) c.value = "";
  }
  function startSyncFlow() {
    const tokenEl = $("#syncToken"), codeEl = $("#syncCode");
    const token = tokenEl ? tokenEl.value.trim() : "";
    if (!SYNC_LIB || !SYNC_MERGE) return setSyncFormMsg("同步模块未加载，请刷新页面");
    if (!SYNC_LIB.hasWebCrypto()) return setSyncFormMsg("当前浏览器环境不支持网页加密，请通过 HTTPS、localhost 或桌面版 Chrome/Edge 使用云同步");
    if (!token) {
      setSyncFormMsg("请先填写 GitHub Token（需要 gist 权限）");
      if (tokenEl) tokenEl.focus();
      return;
    }
    if (syncTab === "join") {
      const parsed = SYNC_LIB.parseSyncCode(codeEl ? codeEl.value : "");
      if (!parsed) {
        setSyncFormMsg("同步码格式不正确，应形如 QSYNC1.xxxx.xxxx（在第一台设备的云同步里复制）");
        if (codeEl) codeEl.focus();
        return;
      }
      runSyncStart("join", token, parsed);
    } else {
      runSyncStart("create", token, null);
    }
  }
  function runSyncStart(mode, token, parsed) {
    const btn = $("#syncStartBtn");
    if (btn) { btn.disabled = true; btn.textContent = mode === "create" ? "正在创建…" : "正在连接…"; }
    setSyncFormMsg("");
    const restoreBtn = () => {
      const b = $("#syncStartBtn");
      if (b) { b.disabled = false; updateSyncTabUI(); }
    };
    if (mode === "create") {
      const key = SYNC_LIB.randomKey();
      const state = syncSliceNow();
      SYNC_LIB.createRemote({ token, key, state, deviceId: getSyncDeviceId() }).then((res) => {
        syncCfg = { token, gistId: res.gistId, key, lastSyncAt: Date.now(), connectedAt: Date.now() };
        storeSyncConfig(syncCfg);
        storeSyncBase(state);
        syncStatus = { state: "ok", at: Date.now() };
        clearSyncInputs();
        if (location.hash.startsWith("#/settings")) renderSettings();
        updateSyncDot();
        toast("云同步已开启，本机进度已加密上传");
      }).catch((err) => {
        restoreBtn();
        setSyncFormMsg((err && err.message) || "创建同步失败，请稍后重试");
      });
      return;
    }
    const cfgTry = { token, gistId: parsed.gistId, key: parsed.key };
    SYNC_LIB.fetchRemote(cfgTry).then(() => {
      syncCfg = { token, gistId: parsed.gistId, key: parsed.key, lastSyncAt: 0, connectedAt: Date.now() };
      storeSyncConfig(syncCfg);
      storeSyncBase(null);
      syncStatus = { state: "idle" };
      clearSyncInputs();
      if (location.hash.startsWith("#/settings")) renderSettings();
      updateSyncDot();
      return syncNow("join").then((res) => {
        if (res && res.ok) toast("已连接，本机与云端进度已合并");
        else toast((res && res.error && res.error.message) || "已连接，但首次同步失败，稍后会自动重试");
      });
    }).catch((err) => {
      restoreBtn();
      setSyncFormMsg((err && err.message) || "连接失败，请检查 Token 与同步码");
    });
  }
  function syncManual() {
    if (!syncIsOn()) return;
    syncNow("manual", { force: true }).then((res) => {
      if (!res) return;
      if (res.cooldown) {
        toast(`GitHub 正在限流，已暂停同步，约 ${syncFormatPause(res.retryAfterMs)}后自动重试，请勿重复点击`);
        return;
      }
      if (res.throttled) {
        toast(`同步过于频繁，约 ${syncFormatPause(res.retryAfterMs)}后再试`);
        return;
      }
      if (res.skipped) return;
      if (res.ok) toast(res.pushed || res.pulled ? "同步完成" : "已是最新，无需同步");
      else toast((res.error && res.error.message) || "同步失败");
    });
  }
  function disconnectSync() {
    if (!syncIsOn()) return;
    modal(
      `<h3>关闭本机云同步？</h3><p class="sub">云端数据不会被删除，本机进度保留。之后可随时用同一个同步码 + Token 重新加入。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doDisconnectSync" style="background:var(--red);border-color:var(--red)">关闭本机同步</button></div>`,
      (root, close) => {
        $("#doDisconnectSync", root).addEventListener("click", () => {
          close();
          clearTimeout(syncTimer);
          syncTimer = null;
          syncPendingSince = 0;
          syncDirtyAt = 0;
          syncCooldownUntil = 0;
          storeSyncThrottle();
          syncCfg = null;
          storeSyncConfig(null);
          storeSyncBase(null);
          syncStatus = { state: "idle" };
          if (location.hash.startsWith("#/settings")) renderSettings();
          updateSyncDot();
          toast("已关闭本机云同步");
        });
      }
    );
  }
  function fallbackCopy(text) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const res = document.execCommand("copy");
      ta.remove();
      return !!res;
    } catch (e) { return false; }
  }
  function copyText(text) {
    const ok = () => toast("同步码已复制");
    const fail = () => toast("复制失败，请手动选中同步码复制");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(ok, () => { if (fallbackCopy(text)) ok(); else fail(); });
    } else if (fallbackCopy(text)) ok();
    else fail();
  }
  function bindSyncPanelEvents() {
    if (!SYNC_LIB || !SYNC_MERGE) return;
    const tabCreate = $("#syncTabCreate"), tabJoin = $("#syncTabJoin");
    if (tabCreate) tabCreate.addEventListener("click", () => { syncTab = "create"; updateSyncTabUI(); setSyncFormMsg(""); });
    if (tabJoin) tabJoin.addEventListener("click", () => { syncTab = "join"; updateSyncTabUI(); setSyncFormMsg(""); });
    const startBtn = $("#syncStartBtn");
    if (startBtn) startBtn.addEventListener("click", startSyncFlow);
    const nowBtn = $("#syncNowBtn");
    if (nowBtn) nowBtn.addEventListener("click", syncManual);
    const disBtn = $("#syncDisconnectBtn");
    if (disBtn) disBtn.addEventListener("click", disconnectSync);
    const copyBtn = $("#syncCopyBtn");
    if (copyBtn) copyBtn.addEventListener("click", () => { if (syncIsOn() && SYNC_LIB) copyText(SYNC_LIB.encodeSyncCode(syncCfg.gistId, syncCfg.key)); });
    updateSyncPanelDom();
  }

  /* ---------------- version & update ---------------- */
  let updateState = { checking: false, applying: false, remote: null, lastCheck: 0, error: "", readyVersion: "", reloading: false, nextRetryAt: 0 };
  function isHttpPage() { return location.protocol === "http:" || location.protocol === "https:"; }
  function autoUpdateOn() { return store.settings.autoUpdateCheck !== false; }
  function updateAvailable() {
    const r = updateState.remote;
    return !!(r && r.version && r.version !== APP_VERSION.version);
  }
  function updateBannerDismissed() {
    try { return sessionStorage.getItem("qb.updateDismissed") === String((updateState.remote || {}).version || ""); } catch (e) { return false; }
  }
  function askSwCache(worker, timeout = 2500) {
    return new Promise((resolve) => {
      if (!worker) return resolve("");
      try {
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolve(""), timeout);
        channel.port1.onmessage = (e) => {
          clearTimeout(timer);
          resolve((e.data && e.data.cache) || "");
        };
        worker.postMessage({ type: "GET_CACHE" }, [channel.port2]);
      } catch (e) { resolve(""); }
    });
  }
  function swCacheMatches(cache, version) {
    return !!(cache && version && cache.indexOf("-" + version + "-") >= 0);
  }
  function updateSafeToReload() {
    const h = location.hash || "#/home";
    if (h.startsWith("#/practice")) return false;
    if (h.startsWith("#/exam") && /[?&]run=/.test(h)) return false;
    const root = $("#modalRoot");
    if (root && root.children.length) return false;
    return true;
  }
  function reloadForUpdate() {
    if (updateState.reloading) return;
    updateState.reloading = true;
    location.reload();
  }
  function tryReloadForUpdate() {
    if (!updateState.readyVersion || updateState.reloading) return false;
    if (!updateSafeToReload()) return false;
    reloadForUpdate();
    return true;
  }
  function scheduleUpdateRetry() {
    updateState.nextRetryAt = Date.now() + 60 * 1000;
    if (updateState.retryTimer) return;
    updateState.retryTimer = setTimeout(() => {
      updateState.retryTimer = 0;
      if (!autoUpdateOn() || updateState.reloading || updateState.applying) return;
      if (updateState.readyVersion) { tryReloadForUpdate(); return; }
      checkForUpdate();
    }, 60 * 1000);
  }
  function loadRemoteVersionViaScript(base) {
    return new Promise((resolve, reject) => {
      const prev = window.QB_VERSION;
      const s = document.createElement("script");
      s.src = base + "data/version.js?t=" + Date.now();
      s.onload = () => {
        const rem = window.QB_VERSION;
        window.QB_VERSION = prev;
        try { s.remove(); } catch (e) {}
        if (rem && rem.version) resolve(rem);
        else reject(new Error("版本信息格式错误"));
      };
      s.onerror = () => {
        window.QB_VERSION = prev;
        try { s.remove(); } catch (e) {}
        reject(new Error("网络错误"));
      };
      document.head.appendChild(s);
    });
  }
  async function fetchRemoteVersion() {
    const base = isHttpPage() ? new URL("./", location.href).href : UPDATE_REMOTE_BASE;
    try {
      const res = await fetch(base + "version.json?t=" + Date.now(), { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      if (!data || !data.version) throw new Error("版本信息格式错误");
      return data;
    } catch (e) {
      // file:// 或跨域 fetch 受限时退回 JSONP 式脚本加载
      if (!isHttpPage()) return await loadRemoteVersionViaScript(base);
      throw e;
    }
  }
  function updateTimeText(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function updatePanelHtml() {
    const cur = APP_VERSION;
    const hosted = isHttpPage();
    let status;
    if (updateState.readyVersion) status = `新版本 v${esc(updateState.readyVersion)} 已就绪，将自动切换`;
    else if (updateState.applying) status = `正在后台下载新版本 v${esc((updateState.remote || {}).version || "")}…`;
    else if (updateState.checking) status = "正在检查更新…";
    else if (updateAvailable()) status = `发现新版本 v${esc(updateState.remote.version)}${updateState.remote.builtAt ? "（" + esc(updateState.remote.builtAt) + "）" : ""}${autoUpdateOn() ? "，将自动更新" : ""}`;
    else if (updateState.error) status = `检查失败：${esc(updateState.error)}`;
    else if (updateState.lastCheck) status = `已是最新版本（上次检查 ${updateTimeText(updateState.lastCheck)}）`;
    else status = "尚未检查，打开页面时会自动检查";
    return `<div class="panel" id="updatePanel">
        <h2>版本与更新</h2>
        <p class="hint">当前版本 <b>v${esc(cur.version)}</b>${cur.builtAt ? " · " + esc(cur.builtAt) : ""}${hosted ? "" : "（离线文件版）"}</p>
        <p class="hint" id="updateStatusText">${status}</p>
        ${updateAvailable() && updateState.remote.note ? `<p class="hint">更新内容：${esc(updateState.remote.note)}</p>` : ""}
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn ghost" id="checkUpdateBtn" type="button" ${updateState.checking ? "disabled" : ""}>${updateState.checking ? "检查中…" : "检查更新"}</button>
          ${updateAvailable() ? `<button class="btn" id="applyUpdateBtn" type="button" ${updateState.applying ? "disabled" : ""}>${updateState.applying ? "更新中…" : (hosted ? "立即更新" : "打开最新版")}</button>` : ""}
        </div>
        <p class="hint" style="margin-top:14px">每次修改并发布网页后会自动生成新版本号。开启自动更新时，打开网页、切回网页或联网会在后台检查并下载新版本，下载完成后在不打断答题时自动切换到最新版，不弹窗询问，答题进度不受影响；关闭后只在点击“检查更新”时才会更新。</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn ${autoUpdateOn() ? "" : "ghost"}" data-auto-update="1">自动更新</button>
          <button class="btn ${autoUpdateOn() ? "ghost" : ""}" data-auto-update="0">仅手动检查</button>
        </div>
        ${hosted ? "" : `<p class="hint" style="margin-top:14px">最新在线版：<a href="${esc(UPDATE_REMOTE_BASE)}" target="_blank" rel="noopener" style="color:var(--teal);text-decoration:underline">${esc(UPDATE_REMOTE_BASE)}</a></p>`}
      </div>`;
  }
  function renderUpdateBanner() {
    let bar = $("#updateBanner");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "updateBanner";
      bar.className = "update-banner";
      bar.setAttribute("role", "status");
      bar.setAttribute("aria-live", "polite");
      bar.hidden = true;
      document.body.appendChild(bar);
    }
    const r = updateState.remote;
    if (!updateAvailable() || updateBannerDismissed() || autoUpdateOn() || !r) {
      bar.hidden = true;
      bar.innerHTML = "";
      return;
    }
    const hosted = isHttpPage();
    bar.hidden = false;
    bar.innerHTML = `
      <div class="ub-text">
        <b>发现新版本 <span class="ub-ver">v${esc(r.version)}</span></b>
        <span>${esc(r.builtAt || "")}${r.note ? " · " + esc(r.note) : ""}</span>
      </div>
      <button class="btn sm" id="ubApplyBtn" type="button" ${updateState.applying ? "disabled" : ""}>${updateState.applying ? "更新中…" : (hosted ? "立即更新" : "打开最新版")}</button>
      <button class="ub-close" id="ubCloseBtn" type="button" aria-label="稍后更新" title="稍后更新">×</button>`;
    const applyBtn = $("#ubApplyBtn", bar);
    if (applyBtn) applyBtn.addEventListener("click", applyUpdate);
    const closeBtn = $("#ubCloseBtn", bar);
    if (closeBtn) closeBtn.addEventListener("click", () => {
      try { sessionStorage.setItem("qb.updateDismissed", String(r.version)); } catch (e) {}
      renderUpdateBanner();
    });
  }
  function refreshUpdateUi() {
    renderUpdateBanner();
    if (location.hash.startsWith("#/settings") && !(document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName))) renderSettings();
  }
  async function checkForUpdate(opts = {}) {
    if (updateState.checking || updateState.applying || updateState.reloading) return;
    updateState.checking = true;
    updateState.error = "";
    if (opts.manual) refreshUpdateUi();
    let autoApply = false;
    try {
      const remote = await fetchRemoteVersion();
      updateState.remote = remote;
      updateState.lastCheck = Date.now();
      if (updateAvailable()) {
        if (autoUpdateOn()) {
          autoApply = true;
          if (opts.manual) toast("发现新版本，正在后台自动更新");
        } else if (opts.manual) toast("发现新版本，可点击更新");
      } else if (opts.manual) toast("已是最新版本");
    } catch (e) {
      updateState.error = (e && e.message) || "网络错误";
      updateState.lastCheck = Date.now();
      if (opts.manual) toast("检查更新失败，请检查网络连接");
    } finally {
      updateState.checking = false;
      refreshUpdateUi();
    }
    if (autoApply) await performUpdate({ manual: opts.manual });
  }
  async function performUpdate(opts = {}) {
    if (updateState.applying || updateState.reloading) return;
    let remote = updateState.remote;
    if (!remote || !updateAvailable()) {
      try {
        remote = await fetchRemoteVersion();
        updateState.remote = remote;
      } catch (e) {
        toast("更新失败：请检查网络连接");
        return;
      }
      if (!updateAvailable()) {
        toast("已是最新版本");
        refreshUpdateUi();
        return;
      }
    }
    if (!isHttpPage()) {
      // 单文件 / file:// 版本：直接打开最新在线版
      location.href = UPDATE_REMOTE_BASE + "?v=" + encodeURIComponent(remote.version);
      return;
    }
    updateState.applying = true;
    updateState.nextRetryAt = 0;
    refreshUpdateUi();
    let ready = false;
    let swControlled = false;
    try {
      if ("serviceWorker" in navigator) {
        let reg = await navigator.serviceWorker.getRegistration();
        if (!reg) {
          try { reg = await navigator.serviceWorker.ready; } catch (e) {}
        }
        swControlled = !!(reg && navigator.serviceWorker.controller);
        if (reg && swControlled) {
          if (swCacheMatches(await askSwCache(navigator.serviceWorker.controller), remote.version)) {
            ready = true;
          } else {
            // 等新 SW 安装并激活（缓存全部写完）后再刷新，避免旧缓存把旧版本又加载回来
            const activated = new Promise((resolve) => {
              let done = false;
              const finish = (v) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
                resolve(v);
              };
              const onControllerChange = () => {
                const w = navigator.serviceWorker.controller;
                if (!w) return;
                askSwCache(w).then((c) => { if (swCacheMatches(c, remote.version)) finish(true); });
              };
              const timer = setTimeout(() => finish(false), 90000);
              navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
            });
            try { await reg.update(); } catch (e) { /* ignore */ }
            ready = await activated;
          }
        }
      }
      if (!ready && !swControlled) {
        // 没有可控的 Service Worker：清掉旧缓存后带时间戳重载
        try {
          if ("caches" in window) {
            const keys = await caches.keys();
            await Promise.all(keys.map((k) => caches.delete(k)));
          }
        } catch (e) {}
        const url = new URL(location.href);
        url.searchParams.set("_u", String(Date.now()));
        location.replace(url.toString());
        return;
      }
      if (!ready) {
        // SW 还在下载新版本：不盲目刷新（否则会再次加载旧版），留到后台下载完成后的检查再切换
        updateState.applying = false;
        scheduleUpdateRetry();
        refreshUpdateUi();
        if (opts.manual) toast("更新包正在后台下载，完成后会自动切换");
        return;
      }
      updateState.applying = false;
      updateState.readyVersion = remote.version;
      refreshUpdateUi();
      tryReloadForUpdate();
      if (!updateState.reloading && opts.manual) toast("新版本已就绪，将在离开答题后自动切换");
    } catch (e) {
      updateState.applying = false;
      scheduleUpdateRetry();
      refreshUpdateUi();
      if (opts.manual) toast("更新失败，请检查网络后重试");
    }
  }
  const applyUpdate = () => performUpdate({ manual: false });
  function initUpdate() {
    renderUpdateBanner();
    const runAuto = () => {
      if (!autoUpdateOn() || updateState.reloading) return;
      if (updateState.applying || updateState.checking) return;
      if (updateState.readyVersion) { tryReloadForUpdate(); return; }
      if (Date.now() < updateState.nextRetryAt) return;
      checkForUpdate();
    };
    setTimeout(runAuto, 1800);
    setInterval(runAuto, UPDATE_CHECK_INTERVAL);
    window.addEventListener("online", runAuto);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        // 切到后台时静默完成切换（答题/考试状态均已持久化）
        const root = $("#modalRoot");
        if (updateState.readyVersion && !(root && root.children.length)) reloadForUpdate();
        return;
      }
      if (tryReloadForUpdate()) return;
      if (autoUpdateOn() && Date.now() - updateState.lastCheck > 5 * 60 * 1000) runAuto();
    });
  }

  /* ---------------- settings ---------------- */
  function renderSettings() {
    setNav("settings");
    const o = overall();
    const fs = Number(store.settings.fontScale) || 1;
    const backups = getImportBackups();
    const syncPanel = syncPanelHtml();
    const today = dayCounts();
    const goal = currentDailyGoal();
    const smartOn = smartRandomOn();
    view.innerHTML = `
      ${syncPanel}
      <div class="panel">
        <h2>显示</h2>
        <p class="hint">深色模式适合夜间刷题</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          ${[["auto", "跟随系统"], ["light", "浅色"], ["dark", "深色"]].map(([v, label]) =>
            `<button class="btn ${(store.settings.theme || "auto") === v ? "" : "ghost"}" data-theme-set="${v}">${label}</button>`
          ).join("")}
        </div>
      </div>
      <div class="panel">
        <h2>字号</h2>
        <p class="hint">手机刷题觉得字小可以调大，立即生效</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn ${Math.abs(fs - 1) < 0.01 ? "" : "ghost"}" data-font="1">标准</button>
          <button class="btn ${Math.abs(fs - 1.12) < 0.01 ? "" : "ghost"}" data-font="1.12">大</button>
          <button class="btn ${Math.abs(fs - 1.25) < 0.01 ? "" : "ghost"}" data-font="1.25">特大</button>
        </div>
        <p class="hint" style="margin-top:14px;font-size:calc(15px * var(--font-scale, 1))">预览：健康管理的首要步骤一般是</p>
      </div>
      <div class="panel">
        <h2>每日目标</h2>
        <p class="hint">今日目标只统计新题（未做过的题）：今日新题 ${today.fresh} / ${goal} 题，旧题 ${today.old} 题已记录、不计入目标。目标会显示在首页，可随时调整。</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          ${[30, 50, 80, 100, 150].map((n) =>
            `<button class="btn ${goal === n ? "" : "ghost"}" data-goal="${n}">${n} 题</button>`
          ).join("")}
        </div>
        <div class="goal-custom">
          <label class="filter-label" for="goalCustomInput">自定义</label>
          <input type="number" id="goalCustomInput" min="1" max="${MAX_DAILY_GOAL}" step="1" inputmode="numeric" value="${goal}" aria-label="自定义每日目标">
          <span class="rand-custom-unit">题</span>
          <button class="btn sm" id="goalCustomSave" type="button">保存目标</button>
        </div>
        <p class="hint" style="margin-top:14px">每日错题复习上限（首页「今日任务」按此安排到期错题，今日已复习的到期错题计入上限）</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          ${[[20, "20 题"], [30, "30 题"], [50, "50 题"], [100, "100 题"], [0, "不限"]].map(([n, label]) => {
            const cap = store.settings.dailyReviewCap == null ? 30 : Math.max(0, Number(store.settings.dailyReviewCap) || 0);
            return `<button class="btn ${cap === n ? "" : "ghost"}" data-review-cap="${n}">${label}</button>`;
          }).join("")}
        </div>
      </div>
      <div class="panel">
        <h2>正确率统计</h2>
        <p class="hint">「不计重做」只统计每题第一次作答，后续重做和错题复习不计入正确率；首页和统计页也可随时切换。</p>
        ${accModeControlHtml("settings", o)}
      </div>
      <div class="panel">
        <h2>练习</h2>
        <p class="hint">选项随机打乱可避免靠位置记忆答案，字母始终跟着各自的选项内容，解析里的「选 A」「排除 C、D」仍然对得上。做完题可一键切回原卷顺序对照。</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn ${optionShuffleOn() ? "" : "ghost"}" data-shuffle="1">随机打乱选项</button>
          <button class="btn ${optionShuffleOn() ? "ghost" : ""}" data-shuffle="0">保持原卷顺序</button>
        </div>
        <p class="hint" style="margin-top:14px">答对后自动跳到下一题（最后一题不会自动结束，仍会停留显示解析）；手机练习页支持左右滑动切题。</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn ${store.settings.autoNextCorrect ? "" : "ghost"}" data-auto-next="1">答对自动下一题</button>
          <button class="btn ${store.settings.autoNextCorrect ? "ghost" : ""}" data-auto-next="0">答对后停留</button>
        </div>
        <p class="hint" style="margin-top:14px">薄弱章节智能加权：随机抽题和「今日任务」的新题会按各学科（章节）的正确率与未攻克错题加权——正确率越低、错题越多的章节越容易被抽中；关闭后为普通纯随机。首页随机练习、试卷随机练习、病例题专项、收藏自选抽题和今日任务均可使用（同一学科内的学科练习不需要加权）。</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn ${smartOn ? "" : "ghost"}" data-smart="1">薄弱章节智能加权</button>
          <button class="btn ${smartOn ? "ghost" : ""}" data-smart="0">关闭（纯随机）</button>
        </div>
      </div>
      <div class="panel">
        <h2>数据</h2>
        <p class="hint">记录默认只保存在本机浏览器，换设备可导出备份，或开启上方跨设备云同步自动合并。</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn ghost" id="exportBtn">导出进度</button>
          <button class="btn ghost" id="importBtn">导入进度</button>
          <a class="btn ghost" href="#/doubts" id="doubtsLink">存疑题目（${Object.keys(store.doubts || {}).length}）</a>
          <button class="btn ghost" style="color:var(--red);border-color:var(--red)" id="resetBtn">清空全部记录</button>
        </div>
        <input type="file" id="importFile" accept="application/json" hidden>
        ${backups.length ? `<div class="backup-list">
          <div style="display:flex;align-items:center;gap:8px;justify-content:space-between">
            <p class="hint" style="margin:0">自动备份（${backups.length}/5）</p>
            <button class="chip-btn" id="clearBackups">清空备份</button>
          </div>
          ${backups.map((b) => `<div class="backup-row">
            <div class="backup-meta">
              <b>${backupTimeText(b.ts)}${b.reason === "restore" ? " · 恢复前" : ""}</b>
              <span>未完成 ${Object.keys(b.store.redos || {}).length} · 回收站 ${(b.store.redoTrash || []).length} · 考试 ${(b.store.examHistory || []).length}</span>
            </div>
            <button class="chip-btn" data-restore-backup="${esc(b.id)}">恢复</button>
            <button class="chip-btn" data-download-backup="${esc(b.id)}">下载</button>
            <button class="chip-btn" data-del-backup="${esc(b.id)}" title="删除这份备份">×</button>
          </div>`).join("")}
        </div>` : ""}
        <p class="hint" style="margin-top:14px">已记录 ${o.answered} 题 · ${o.attempts} 次作答 · 错题 ${Object.keys(store.wrong).length} 道</p>
      </div>
      ${updatePanelHtml()}
      <div class="panel">
        <h2>关于</h2>
        <p class="hint">题目与解析整理自「医学院在逃小番茄 Lynn」六年套卷，仅用于个人复习。答案与解析经过程序校对，如发现错误请以原卷为准。</p>
      </div>`;
    $$("[data-theme-set]").forEach((b) => b.addEventListener("click", () => {
      store.settings.theme = b.dataset.themeSet;
      applyTheme(); save(); renderSettings();
    }));
    $$("[data-font]").forEach((b) => b.addEventListener("click", () => {
      store.settings.fontScale = Number(b.dataset.font);
      applyFontScale(); save(); renderSettings();
    }));
    $$("[data-goal]").forEach((b) => b.addEventListener("click", () => {
      store.settings.dailyGoal = Number(b.dataset.goal);
      save(); renderSettings();
    }));
    const goalCustomInput = $("#goalCustomInput");
    const applyCustomGoal = () => {
      if (!goalCustomInput) return;
      const n = parseDailyGoal(goalCustomInput.value);
      if (!n) {
        toast(`请输入 1–${MAX_DAILY_GOAL} 的整数`);
        goalCustomInput.focus();
        return;
      }
      store.settings.dailyGoal = n;
      save();
      renderSettings();
      toast(`每日目标已调整为 ${n} 题`);
    };
    const goalCustomSave = $("#goalCustomSave");
    if (goalCustomSave) goalCustomSave.addEventListener("click", applyCustomGoal);
    if (goalCustomInput) goalCustomInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); applyCustomGoal(); }
    });
    $$("[data-shuffle]").forEach((b) => b.addEventListener("click", () => {
      store.settings.shuffleOptions = b.dataset.shuffle === "1";
      // 正在进行的练习也跟着切，避免设置改了但当前会话还是旧行为
      if (session) {
        session.shuffleOpts = optionShuffleOn();
        if (session.shuffleOpts && !session.orderSalt) session.orderSalt = Math.floor(Math.random() * 0x7fffffff);
      }
      save(); renderSettings();
    }));
    $$("[data-review-cap]").forEach((b) => b.addEventListener("click", () => {
      store.settings.dailyReviewCap = Number(b.dataset.reviewCap);
      save(); renderSettings();
    }));
    $$("[data-auto-next]").forEach((b) => b.addEventListener("click", () => {
      store.settings.autoNextCorrect = b.dataset.autoNext === "1";
      save(); renderSettings();
    }));
    $$("[data-smart]").forEach((b) => b.addEventListener("click", () => {
      store.settings.smartRandom = b.dataset.smart === "1";
      save(); renderSettings();
      toast(store.settings.smartRandom ? "已开启薄弱章节智能加权抽题" : "已关闭薄弱章节智能加权，改为纯随机抽题");
    }));
    bindAccModeControls(() => renderSettings());
    const checkUpdateBtn = $("#checkUpdateBtn");
    if (checkUpdateBtn) checkUpdateBtn.addEventListener("click", () => checkForUpdate({ manual: true }));
    const applyUpdateBtn = $("#applyUpdateBtn");
    if (applyUpdateBtn) applyUpdateBtn.addEventListener("click", applyUpdate);
    $$("[data-auto-update]").forEach((b) => b.addEventListener("click", () => {
      store.settings.autoUpdateCheck = b.dataset.autoUpdate === "1";
      save();
      renderSettings();
      if (store.settings.autoUpdateCheck) checkForUpdate();
    }));
    $("#exportBtn").addEventListener("click", exportData);
    $("#importBtn").addEventListener("click", () => $("#importFile").click());
    $("#importFile").addEventListener("change", importData);
    $$("[data-restore-backup]").forEach((b) =>
      b.addEventListener("click", () => restoreImportBackup(b.dataset.restoreBackup))
    );
    $$("[data-download-backup]").forEach((b) =>
      b.addEventListener("click", () => exportImportBackup(b.dataset.downloadBackup))
    );
    $$("[data-del-backup]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = b.dataset.delBackup;
        const rec = backups.find((x) => String(x.id) === String(id));
        modal(
          `<h3>删除这份导入备份？</h3><p class="sub">备份时间：${rec ? backupTimeText(rec.ts) : "未知"}。删除后无法恢复，不影响当前进度。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doDeleteBackup" style="background:var(--red);border-color:var(--red)">删除</button></div>`,
          (root, close) => {
            $("#doDeleteBackup", root).addEventListener("click", () => {
              close();
              deleteImportBackup(id);
            });
          }
        );
      })
    );
    const clearBackupsBtn = $("#clearBackups");
    if (clearBackupsBtn) {
      clearBackupsBtn.addEventListener("click", () => {
        modal(
          `<h3>清空全部导入备份？</h3><p class="sub">共 ${backups.length} 份备份将被删除，无法恢复，不影响当前进度。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doClearBackups" style="background:var(--red);border-color:var(--red)">清空</button></div>`,
          (root, close) => {
            $("#doClearBackups", root).addEventListener("click", () => {
              clearImportBackup();
              close();
              toast("已清空导入备份");
              renderSettings();
            });
          }
        );
      });
    }
    $("#resetBtn").addEventListener("click", () => {
      const syncWarn = syncIsOn() ? `<p class="sub sync-reset-warn">云同步已开启：清空后会自动同步到云端和其他设备，其他设备的记录也会被清空。</p>` : "";
      modal(`<h3>清空全部记录？</h3><p class="sub">答题记录、错题、收藏都会删除，且无法恢复。</p>${syncWarn}
        <div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doReset" style="background:var(--red);border-color:var(--red)">确认清空</button></div>`, (root, close) => {
        $("#doReset", root).addEventListener("click", () => {
          store = fresh();
          applyTheme();
          save();
          clearImportBackup();
          clearPendingUndo();
          hideUndoToast();
          close();
          toast("已清空" + (syncIsOn() ? "，正在同步清空云端" : ""));
          renderSettings();
        });
      });
    });
    bindSyncPanelEvents();
  }

  function saveJsonDownload(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function exportData() {
    saveJsonDownload(store, `执医刷题-进度-${todayKey()}.json`);
  }

  function exportImportBackup(id) {
    const rec = getImportBackups().find((b) => String(b.id) === String(id));
    if (!rec) return toast("备份不存在");
    const d = new Date(rec.ts || Date.now());
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
    saveJsonDownload(rec.store, `执医刷题-备份-${stamp}.json`);
    toast("备份已下载");
  }

  const BACKUP_KEY = "qb.importBackups.v1";
  const LEGACY_BACKUP_KEY = "qb.importBackup.v1";
  const MAX_IMPORT_BACKUPS = 5;
  function backupTimeText(ts) {
    const d = new Date(ts || Date.now());
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
  }
  function getImportBackups() {
    try {
      let arr = [];
      const raw = localStorage.getItem(BACKUP_KEY);
      if (raw) {
        arr = JSON.parse(raw);
      } else {
        const old = localStorage.getItem(LEGACY_BACKUP_KEY);
        if (old) {
          const rec = JSON.parse(old);
          if (rec && rec.store) {
            arr = [{ id: `legacy-${rec.ts || Date.now()}`, ts: rec.ts || Date.now(), store: rec.store }];
            localStorage.setItem(BACKUP_KEY, JSON.stringify(arr));
          }
          localStorage.removeItem(LEGACY_BACKUP_KEY);
        }
      }
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((x) => x && x.store)
        .sort((a, b) => (b.ts || 0) - (a.ts || 0))
        .slice(0, MAX_IMPORT_BACKUPS);
    } catch (e) {
      return [];
    }
  }
  function saveImportBackup(reason = "import") {
    try {
      const arr = getImportBackups();
      arr.unshift({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        ts: Date.now(),
        reason,
        store: JSON.parse(JSON.stringify(store)),
      });
      return writeImportBackups(arr);
    } catch (e) {
      return false;
    }
  }
  function writeImportBackups(arr) {
    try {
      if (arr && arr.length) localStorage.setItem(BACKUP_KEY, JSON.stringify(arr.slice(0, MAX_IMPORT_BACKUPS)));
      else localStorage.removeItem(BACKUP_KEY);
      localStorage.removeItem(LEGACY_BACKUP_KEY);
      return true;
    } catch (e) {
      return false;
    }
  }
  function deleteImportBackup(id) {
    const arr = getImportBackups().filter((b) => String(b.id) !== String(id));
    writeImportBackups(arr);
    renderSettings();
    toast("已删除导入备份");
  }
  function clearImportBackup() {
    try {
      localStorage.removeItem(BACKUP_KEY);
      localStorage.removeItem(LEGACY_BACKUP_KEY);
    } catch (e) {
      /* ignore */
    }
  }

  function validateImportData(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("格式不对");
    if (!data.history || typeof data.history !== "object" || Array.isArray(data.history)) throw new Error("格式不对");
    for (const k of ["wrong", "fav", "redos"]) {
      if (data[k] != null && (typeof data[k] !== "object" || Array.isArray(data[k]))) throw new Error(`格式不对：${k}`);
    }
    for (const k of ["examHistory", "redoTrash", "searchHistory"]) {
      if (data[k] != null && !Array.isArray(data[k])) throw new Error(`格式不对：${k}`);
    }
  }

  const MERGE_TYPE_LABEL = { history: "答题记录", wrong: "错题", exam: "考试历史", redo: "未完成练习" };
  function mergeConflictKey(type, id) {
    return `${type}|${id}`;
  }
  function defaultMergeChoice(type, cur, imp) {
    if (type === "history") return "merge";
    if (type === "wrong" || type === "exam") {
      const curTs = Number(type === "exam" ? cur.submittedAt : cur.last) || 0;
      const impTs = Number(type === "exam" ? imp.submittedAt : imp.last) || 0;
      return impTs > curTs ? "imported" : "current";
    }
    return "current";
  }
  function computeMergeConflicts(data) {
    const out = [];
    for (const [id, imp] of Object.entries(data.history || {})) {
      const cur = (store.history || {})[id];
      if (!cur || !imp || typeof imp !== "object") continue;
      const same = Number(cur.n) === Number(imp.n) && Number(cur.ok) === Number(imp.ok) &&
        Number(cur.last) === Number(imp.last) && !!cur.lastOk === !!imp.lastOk;
      if (!same) out.push({ type: "history", id, current: cur, imported: imp });
    }
    for (const [id, imp] of Object.entries(data.wrong || {})) {
      const cur = (store.wrong || {})[id];
      if (!cur || !imp || typeof imp !== "object") continue;
      if (JSON.stringify(cur) !== JSON.stringify(imp)) out.push({ type: "wrong", id, current: cur, imported: imp });
    }
    const examById = new Map((store.examHistory || []).filter((e) => e && e.id).map((e) => [e.id, e]));
    for (const imp of data.examHistory || []) {
      if (!imp || !imp.id) continue;
      const cur = examById.get(imp.id);
      if (!cur) continue;
      if (JSON.stringify(cur) !== JSON.stringify(imp)) out.push({ type: "exam", id: imp.id, current: cur, imported: imp });
    }
    for (const [key, imp] of Object.entries(data.redos || {})) {
      const cur = (store.redos || {})[key];
      if (!cur || !imp) continue;
      if (JSON.stringify(cur) !== JSON.stringify(imp)) out.push({ type: "redo", id: key, current: cur, imported: imp });
    }
    out.forEach((c) => {
      c.key = mergeConflictKey(c.type, c.id);
      c.defaultChoice = defaultMergeChoice(c.type, c.current, c.imported);
    });
    return out;
  }
  function conflictSideText(type, rec) {
    if (type === "history") return `${Number(rec.n) || 0} 次作答 · 对 ${Number(rec.ok) || 0} 次 · 最近 ${backupTimeText(rec.last)}${rec.lastOk ? " · 最近答对" : ""}`;
    if (type === "wrong") return `连续答错 ${Number(rec.streak) || 0} 次 · ${backupTimeText(rec.last)}`;
    if (type === "exam") return `${rec.paperId || "试卷"} · 得分 ${Number(rec.score) || 0} · ${backupTimeText(rec.submittedAt)}`;
    if (type === "redo") return `${rec.kind === "fav" ? "收藏练习" : "错题练习"} · 已答 ${Object.keys(rec.answers || {}).length} 题 · ${backupTimeText(rec.startedAt)}`;
    return "";
  }
  const CONFLICT_TYPES = ["history", "wrong", "exam", "redo"];
  const CONFLICT_PAGE_SIZE = 8;
  function conflictQuestionInfo(c) {
    if (c.type === "exam") {
      const rec = c.current || c.imported || {};
      return { meta: rec.paperId || "", stem: "" };
    }
    let qid = "";
    if (["history", "wrong"].includes(c.type)) qid = c.id;
    else if (c.type === "redo") qid = ((c.current && c.current.ids) || (c.imported && c.imported.ids) || [])[0] || "";
    if (!qid) return { meta: "", stem: "" };
    const q = findQuestion(qid);
    const paper = paperMetaOf(qid);
    const metaText = [paper.year ? `${paper.year} U${paper.unit || ""}` : "", q ? subjectOf(q) : ""].filter(Boolean).join(" · ");
    return { meta: metaText, stem: q ? String(q.stem || "") : "" };
  }
  function loadConflictPapers(conflicts) {
    const ids = new Set();
    conflicts.forEach((c) => {
      if (["history", "wrong"].includes(c.type)) ids.add(paperOf(c.id));
      if (c.type === "redo") {
        const qid = ((c.current && c.current.ids) || (c.imported && c.imported.ids) || [])[0];
        if (qid) ids.add(paperOf(qid));
      }
    });
    return Promise.all([...ids].filter(Boolean).map((id) => loadPaper(id).catch(() => null)));
  }
  function showMergeConflicts(data, conflicts) {
    const counts = conflicts.reduce((m, c) => ((m[c.type] = (m[c.type] || 0) + 1), m), {});
    const countText = Object.entries(counts).map(([t, n]) => `${MERGE_TYPE_LABEL[t]} ${n}`).join(" · ");
    const choices = conflicts.map((c) => c.defaultChoice);
    const questionInfo = conflicts.map(conflictQuestionInfo);
    let filter = "all";
    let page = 0;
    const filtered = () => conflicts.map((c, i) => ({ c, i })).filter((x) => filter === "all" || x.c.type === filter);
    const pageCount = () => Math.max(1, Math.ceil(filtered().length / CONFLICT_PAGE_SIZE));
    const rowHtml = ({ c, i }) => {
      const diff = `<div><b>当前：</b>${esc(conflictSideText(c.type, c.current))}</div><div><b>导入：</b>${esc(conflictSideText(c.type, c.imported))}</div>`;
      const opts = c.type === "history" ? [["merge", "合并两者"], ["current", "保留当前"], ["imported", "采用导入"]] : [["current", "保留当前"], ["imported", "采用导入"]];
      const btns = opts.map(([val, label]) => `<button class="chip-btn${choices[i] === val ? " on" : ""}" data-conflict-index="${i}" data-choice="${val}">${label}</button>`).join("");
      const info = questionInfo[i] || { meta: "", stem: "" };
      const stem = info.stem ? info.stem.replace(/\s+/g, " ").slice(0, 100) : "";
      return `<div class="conflict-item" data-conflict-type="${c.type}" data-conflict-id="${esc(c.id)}">
        <div class="conflict-head"><b>${MERGE_TYPE_LABEL[c.type]}</b><span>${esc(c.id)}</span>${info.meta ? `<span>${esc(info.meta)}</span>` : ""}</div>
        ${stem ? `<div class="conflict-stem" title="${esc(info.stem)}">${esc(stem)}${info.stem.length > 100 ? "…" : ""}</div>` : ""}
        <div class="conflict-diff">${diff}</div>
        <div class="conflict-choices">${btns}</div>
      </div>`;
    };
    const filterBtns = [
      `<button class="chip-btn on" data-conflict-filter="all">全部 <b>${conflicts.length}</b></button>`,
      ...CONFLICT_TYPES.filter((t) => counts[t]).map((t) => `<button class="chip-btn" data-conflict-filter="${t}">${MERGE_TYPE_LABEL[t]} <b>${counts[t]}</b></button>`),
    ].join("");
    modal(
      `<h3>合并冲突明细</h3><p class="sub">共 ${conflicts.length} 处冲突：${countText}。可按类型筛选、分页查看，再逐条选择并应用合并。</p>
      <div class="conflict-filters" id="conflictFilters">${filterBtns}</div>
      <div class="conflict-toolbar"><button class="chip-btn" id="conflictAllCurrent">全部保留当前</button><button class="chip-btn" id="conflictAllImported">全部采用导入</button><button class="chip-btn" id="conflictAllDefault">恢复默认规则</button><span class="hint" style="margin:0">批量操作作用于全部冲突</span></div>
      <div class="conflict-list" id="conflictList"></div>
      <div class="conflict-pager" id="conflictPager"></div>
      <div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="applyMerge">应用合并</button></div>`,
      (root, close) => {
        const listEl = $("#conflictList", root);
        const pagerEl = $("#conflictPager", root);
        const sync = () => {
          $$("[data-conflict-index]", root).forEach((b) => {
            b.classList.toggle("on", choices[Number(b.dataset.conflictIndex)] === b.dataset.choice);
          });
        };
        const render = () => {
          const items = filtered();
          page = Math.min(page, pageCount() - 1);
          const start = page * CONFLICT_PAGE_SIZE;
          listEl.innerHTML = items.slice(start, start + CONFLICT_PAGE_SIZE).map(rowHtml).join("");
          $$("[data-conflict-filter]", root).forEach((b) => b.classList.toggle("on", b.dataset.conflictFilter === filter));
          pagerEl.innerHTML = `<span>第 ${page + 1} / ${pageCount()} 页 · 当前 ${items.length} 处</span><span class="conflict-pager-btns"><button class="chip-btn" data-conflict-page="prev"${page === 0 ? " disabled" : ""}>上一页</button><button class="chip-btn" data-conflict-page="next"${page >= pageCount() - 1 ? " disabled" : ""}>下一页</button></span>`;
        };
        root.addEventListener("click", (e) => {
          const b = e.target.closest("[data-conflict-index]");
          if (b) {
            choices[Number(b.dataset.conflictIndex)] = b.dataset.choice;
            sync();
            return;
          }
          const fb = e.target.closest("[data-conflict-filter]");
          if (fb) {
            filter = fb.dataset.conflictFilter;
            page = 0;
            render();
            return;
          }
          const pb = e.target.closest("[data-conflict-page]");
          if (pb) {
            if (pb.dataset.conflictPage === "prev" && page > 0) page--;
            if (pb.dataset.conflictPage === "next" && page < pageCount() - 1) page++;
            render();
          }
        });
        $("#conflictAllCurrent", root).addEventListener("click", () => { choices.fill("current"); sync(); });
        $("#conflictAllImported", root).addEventListener("click", () => { choices.fill("imported"); sync(); });
        $("#conflictAllDefault", root).addEventListener("click", () => {
          conflicts.forEach((c, i) => (choices[i] = c.defaultChoice));
          sync();
        });
        $("#applyMerge", root).addEventListener("click", () => {
          if (!saveImportBackup("import")) {
            toast("自动备份失败，已取消导入");
            return;
          }
          const resolutions = {};
          conflicts.forEach((c, i) => (resolutions[c.key] = choices[i]));
          const stats = mergeImportData(data, resolutions);
          applyTheme();
          applyFontScale();
          close();
          renderSettings();
          showMergeResult(stats);
        });
        render();
      }
    );
  }

  function mergeImportData(data, resolutions = {}) {
    const stats = {
      historyAdded: 0, historyMerged: 0, wrongAdded: 0, wrongMerged: 0, favAdded: 0,
      examsAdded: 0, examsMerged: 0,
      redosAdded: 0, redosConflict: 0, trashAdded: 0, trashMerged: 0, conflictsResolved: 0,
    };
    store.history = store.history || {};
    ensureAccuracyMaps();
    const importedFirst = data.firstTry && typeof data.firstTry === "object" && !Array.isArray(data.firstTry) ? data.firstTry : {};
    const cleanHist = (h) => {
      const o = { n: Number(h.n) || 0, ok: Number(h.ok) || 0, last: Number(h.last) || 0, lastOk: !!h.lastOk };
      if (Number(h.ts) > 0) o.ts = Number(h.ts);
      if (Number(h.ms) > 0) o.ms = Number(h.ms);
      if (Number(h.msN) > 0) o.msN = Math.min(o.n, Number(h.msN));
      if (Number(h.lastMs) > 0) o.lastMs = Number(h.lastMs);
      return o;
    };
    const importedFirstOk = (id, rec) =>
      typeof importedFirst[id] === "boolean" ? importedFirst[id] : legacyFirstOk(rec);
    for (const [id, h] of Object.entries(data.history || {})) {
      if (!h || typeof h !== "object") continue;
      const cur = store.history[id];
      if (!cur) {
        const rec = cleanHist(h);
        store.history[id] = rec;
        store.firstTry[id] = importedFirstOk(id, rec);
        stats.historyAdded++;
      } else {
        const choice = resolutions[mergeConflictKey("history", id)] || "merge";
        if (choice === "current") {
          if (typeof store.firstTry[id] !== "boolean") store.firstTry[id] = legacyFirstOk(cur);
          stats.historyMerged++;
          continue;
        }
        if (choice === "imported") {
          const rec = cleanHist(h);
          store.history[id] = rec;
          store.firstTry[id] = importedFirstOk(id, rec);
          stats.historyMerged++;
          continue;
        }
        const importedNewer = (Number(h.last) || 0) > (Number(cur.last) || 0);
        const merged = {
          ...cur,
          n: (Number(cur.n) || 0) + (Number(h.n) || 0),
          ok: (Number(cur.ok) || 0) + (Number(h.ok) || 0),
          last: Math.max(Number(cur.last) || 0, Number(h.last) || 0),
          lastOk: importedNewer ? !!h.lastOk : !!cur.lastOk,
        };
        if (Number(h.ts) > 0 || Number(cur.ts) > 0) merged.ts = Math.max(Number(cur.ts) || 0, Number(h.ts) || 0);
        if (Number(h.ms) > 0 || Number(cur.ms) > 0) merged.ms = (Number(cur.ms) || 0) + (Number(h.ms) || 0);
        if (Number(h.msN) > 0 || Number(cur.msN) > 0) merged.msN = Math.min(merged.n, (Number(cur.msN) || 0) + (Number(h.msN) || 0));
        if (importedNewer && Number(h.lastMs) > 0) merged.lastMs = Number(h.lastMs);
        const prevFirst = typeof store.firstTry[id] === "boolean" ? store.firstTry[id] : null;
        store.history[id] = merged;
        store.firstTry[id] = prevFirst !== null ? prevFirst : importedFirstOk(id, merged);
        stats.historyMerged++;
      }
    }
    for (const [id, h] of Object.entries(store.history)) {
      if (!h || !(Number(h.n) > 0)) continue;
      if (typeof store.firstTry[id] !== "boolean") store.firstTry[id] = legacyFirstOk(h);
    }
    store.wrong = store.wrong || {};
    for (const [id, w] of Object.entries(data.wrong || {})) {
      if (!w || typeof w !== "object") continue;
      const cur = store.wrong[id];
      if (!cur) {
        store.wrong[id] = { ...w };
        stats.wrongAdded++;
      } else {
        const choice = resolutions[mergeConflictKey("wrong", id)];
        if (choice === "current") store.wrong[id] = { ...cur };
        else if (choice === "imported") store.wrong[id] = { ...w };
        else store.wrong[id] = (Number(w.last) || 0) > (Number(cur.last) || 0) ? { ...w } : { ...cur };
        stats.wrongMerged++;
      }
    }
    store.fav = store.fav || {};
    for (const id of Object.keys(data.fav || {})) {
      if (!store.fav[id]) {
        store.fav[id] = true;
        stats.favAdded++;
      }
    }
    const exams = Array.isArray(store.examHistory) ? store.examHistory.slice() : [];
    const examById = new Map(exams.filter((e) => e && e.id).map((e) => [e.id, e]));
    for (const e of data.examHistory || []) {
      if (!e || typeof e !== "object") continue;
      const cur = e.id ? examById.get(e.id) : null;
      if (!cur) {
        exams.push(e);
        if (e.id) examById.set(e.id, e);
        stats.examsAdded++;
      } else {
        const choice = resolutions[mergeConflictKey("exam", e.id)];
        const useImported = choice === "imported" || (choice !== "current" && (Number(e.submittedAt) || 0) > (Number(cur.submittedAt) || 0));
        if (useImported) {
          const i = exams.indexOf(cur);
          if (i >= 0) exams[i] = e;
          examById.set(e.id, e);
        }
        stats.examsMerged++;
      }
    }
    exams.sort((a, b) => (Number(b.submittedAt) || 0) - (Number(a.submittedAt) || 0));
    store.examHistory = exams;
    store.days = store.days || {};
    const importedDayFirst = data.dayFirst && typeof data.dayFirst === "object" && !Array.isArray(data.dayFirst) ? data.dayFirst : {};
    for (const [k, d] of Object.entries(data.days || {})) {
      const impN = Math.max(0, Number(d.n) || 0);
      const impOk = Math.min(impN, Math.max(0, Number(d.ok) || 0));
      const impFreshRaw = d.fresh != null ? Number(d.fresh) : impN;
      const impFn = Math.min(impN, Math.max(0, Number.isFinite(impFreshRaw) ? impFreshRaw : impN));
      let impFirst = { n: impFn, ok: impN ? Math.min(impFn, Math.round((impFn * impOk) / impN)) : 0 };
      const impDf = importedDayFirst[k];
      if (impDf && Number.isFinite(Number(impDf.n))) {
        const fn = Math.min(impN, Math.max(0, Math.floor(Number(impDf.n))));
        impFirst = { n: fn, ok: Math.min(fn, Math.max(0, Number(impDf.ok) || 0)) };
      }
      const cur = store.days[k];
      if (!cur) {
        const rec = { n: impN, ok: impOk };
        if (Number(d.review) > 0) rec.review = Number(d.review);
        if (Number(d.fresh) > 0) rec.fresh = Math.min(rec.n, Number(d.fresh));
        store.days[k] = rec;
        store.dayFirst[k] = impFirst;
      } else {
        let curFirst = store.dayFirst[k];
        if (!curFirst || !Number.isFinite(Number(curFirst.n))) {
          const cn = Math.max(0, Number(cur.n) || 0);
          const cok = Math.min(cn, Math.max(0, Number(cur.ok) || 0));
          const cfreshRaw = cur.fresh != null ? Number(cur.fresh) : cn;
          const cfn = Math.min(cn, Math.max(0, Number.isFinite(cfreshRaw) ? cfreshRaw : cn));
          curFirst = { n: cfn, ok: cn ? Math.min(cfn, Math.round((cfn * cok) / cn)) : 0 };
        }
        cur.n = Math.max(Number(cur.n) || 0, Number(d.n) || 0);
        cur.ok = Math.max(Number(cur.ok) || 0, Number(d.ok) || 0);
        if (Number(d.review) > 0) cur.review = Math.max(Number(cur.review) || 0, Number(d.review));
        if (Number(d.fresh) > 0) cur.fresh = Math.max(Number(cur.fresh) || 0, Number(d.fresh));
        const fn = Math.max(Number(curFirst.n) || 0, impFirst.n);
        store.dayFirst[k] = { n: fn, ok: Math.min(fn, Math.max(Number(curFirst.ok) || 0, impFirst.ok)) };
      }
    }
    for (const [k, d] of Object.entries(store.days)) {
      if (!d || !(Number(d.n) > 0)) continue;
      const df = store.dayFirst[k];
      if (!df || !Number.isFinite(Number(df.n))) {
        const est = dayFirstOf(k, d);
        store.dayFirst[k] = { n: est.n, ok: est.ok };
      }
    }
    store.mastered = store.mastered || {};
    for (const [id, m] of Object.entries(data.mastered || {})) {
      if (!m || typeof m !== "object") continue;
      const cur = store.mastered[id];
      if (!cur || (Number(m.at) || 0) > (Number(cur.at) || 0)) store.mastered[id] = JSON.parse(JSON.stringify(m));
    }
    store.doubts = store.doubts || {};
    for (const [id, d] of Object.entries(data.doubts || {})) {
      if (!d || typeof d !== "object") continue;
      const cur = store.doubts[id];
      if (!cur || (Number(d.at) || 0) > (Number(cur.at) || 0)) store.doubts[id] = JSON.parse(JSON.stringify(d));
    }
    store.redos = store.redos || {};
    for (const [key, rec] of Object.entries(data.redos || {})) {
      if (!rec) continue;
      if (!store.redos[key]) {
        store.redos[key] = JSON.parse(JSON.stringify(rec));
        stats.redosAdded++;
      } else {
        if (resolutions[mergeConflictKey("redo", key)] === "imported") store.redos[key] = JSON.parse(JSON.stringify(rec));
        stats.redosConflict++;
      }
    }
    store.redoTrash = Array.isArray(store.redoTrash) ? store.redoTrash : [];
    for (const rec of data.redoTrash || []) {
      if (!rec) continue;
      const key = redoSlotId(rec);
      const i = store.redoTrash.findIndex((x) => redoSlotId(x) === key);
      if (i < 0) {
        store.redoTrash.push(JSON.parse(JSON.stringify(rec)));
        stats.trashAdded++;
      } else {
        if ((Number(rec.deletedAt) || 0) > (Number(store.redoTrash[i].deletedAt) || 0)) {
          store.redoTrash[i] = JSON.parse(JSON.stringify(rec));
        }
        stats.trashMerged++;
      }
    }
    store.redoTrash.sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0));
    store.redoTrash = store.redoTrash.slice(0, 30);
    store.redo = Object.values(store.redos).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null;
    stats.conflictsResolved = Object.keys(resolutions).length;
    save();
    return stats;
  }

  function showMergeResult(stats) {
    const lines = [];
    if (stats.historyAdded || stats.historyMerged) lines.push(`答题记录：新增 ${stats.historyAdded} · 合并 ${stats.historyMerged}`);
    if (stats.wrongAdded || stats.wrongMerged) lines.push(`错题：新增 ${stats.wrongAdded} · 合并 ${stats.wrongMerged}`);
    if (stats.favAdded) lines.push(`收藏：新增 ${stats.favAdded}`);
    if (stats.examsAdded || stats.examsMerged) lines.push(`考试历史：新增 ${stats.examsAdded} · 合并 ${stats.examsMerged}`);
    if (stats.redosAdded || stats.redosConflict) lines.push(`未完成练习：新增 ${stats.redosAdded}${stats.redosConflict ? ` · 冲突 ${stats.redosConflict}（已按选择处理）` : ""}`);
    if (stats.trashAdded || stats.trashMerged) lines.push(`回收站：新增 ${stats.trashAdded} · 合并 ${stats.trashMerged}`);
    if (stats.conflictsResolved) lines.push(`冲突选择：已处理 ${stats.conflictsResolved} 处`);
    modal(
      `<h3>合并完成</h3><p class="sub">${lines.length ? lines.join("<br>") : "没有需要合并的新数据。"}</p><div class="modal-actions"><button class="btn" data-close>知道了</button></div>`
    );
  }

  function importData(e) {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    const r = new FileReader();
    r.onload = () => {
      try {
        const data = JSON.parse(r.result);
        validateImportData(data);
        const objCount = (x) => (x && typeof x === "object" ? Object.keys(x).length : 0);
        const arrCount = (x) => (Array.isArray(x) ? x.length : 0);
        const summary = `答题记录 ${objCount(data.history)} 题 · 错题 ${objCount(data.wrong)} · 收藏 ${objCount(data.fav)} · 考试历史 ${arrCount(data.examHistory)} 条 · 未完成练习 ${objCount(data.redos)} 组 · 回收站 ${arrCount(data.redoTrash)} 条`;
        modal(
          `<h3>导入进度？</h3><p class="sub">文件：${esc(f.name)}<br>${summary}</p><p class="sub">可合并到当前进度，或备份后覆盖。合并时按题目 ID 处理冲突；有冲突会先打开明细，可逐条选择保留当前或采用导入。</p><div class="modal-actions"><button class="btn ghost" id="cancelImport">取消</button><button class="btn ghost" id="doMergeImport">合并到当前</button><button class="btn" id="doImport">备份并覆盖</button></div>`,
          (root, close) => {
            $("#cancelImport", root).addEventListener("click", close);
            $("#doMergeImport", root).addEventListener("click", () => {
              const conflicts = computeMergeConflicts(data);
              close();
              if (conflicts.length) {
                loadConflictPapers(conflicts).then(() => showMergeConflicts(data, conflicts));
                return;
              }
              if (!saveImportBackup("import")) {
                toast("自动备份失败，已取消导入");
                return;
              }
              const stats = mergeImportData(data);
              applyTheme();
              applyFontScale();
              renderSettings();
              showMergeResult(stats);
            });
            $("#doImport", root).addEventListener("click", () => {
              if (!saveImportBackup("import")) {
                close();
                toast("自动备份失败，已取消导入");
                return;
              }
              store = hydrateStore(data);
              backfillAccuracyMaps();
              save();
              applyTheme();
              applyFontScale();
              close();
              toast("导入成功");
              renderSettings();
            });
          }
        );
      } catch (err) {
        toast("导入失败：" + err.message);
      }
    };
    r.readAsText(f);
  }

  function restoreImportBackup(id) {
    const backups = getImportBackups();
    const rec = backups.find((b) => String(b.id) === String(id)) || backups[0];
    if (!rec) return toast("没有可恢复的备份");
    const when = backupTimeText(rec.ts);
    const summary = `未完成练习 ${Object.keys(rec.store.redos || {}).length} 组 · 回收站 ${(rec.store.redoTrash || []).length} 条 · 考试历史 ${(rec.store.examHistory || []).length} 条`;
    modal(
      `<h3>恢复导入前备份？</h3><p class="sub">备份时间：${when}<br>${summary}<br>恢复前会自动保存当前进度快照，可再切换回来；备份列表会保留。</p><div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn" id="doRestoreBackup" style="background:var(--red);border-color:var(--red)">恢复备份</button></div>`,
      (root, close) => {
        $("#doRestoreBackup", root).addEventListener("click", () => {
          if (!saveImportBackup("restore")) {
            close();
            toast("恢复前备份失败，已取消恢复");
            return;
          }
          store = hydrateStore(JSON.parse(JSON.stringify(rec.store)));
          backfillAccuracyMaps();
          applyTheme();
          applyFontScale();
          save();
          close();
          toast("已恢复导入前备份");
          renderSettings();
        });
      }
    );
  }

  /* ---------------- router ---------------- */
  function setNav(key) {
    $$("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === key));
  }

  function route() {
    const raw = location.hash.slice(1) || "/home";
    const [path, qs] = raw.split("?");
    const params = new URLSearchParams(qs || "");
    const parts = path.split("/").filter(Boolean);
    document.title = "执医刷题 · 六年套卷";
    window.scrollTo(0, 0);

    if (parts[0] === "home" || !parts.length) return renderHome();
    if (parts[0] === "paper") return renderPaper(parts[1]);
    if (parts[0] === "practice") return renderPractice();
    if (parts[0] === "exam") {
      if (params.get("run")) return renderExam();
      return renderExamStart();
    }
    if (parts[0] === "result") return renderResult();
    if (parts[0] === "exam-history") return renderExamHistory(decodeURIComponent(parts[1] || "0"));
    if (parts[0] === "wrong") return renderCollection("wrong");
    if (parts[0] === "fav") return renderCollection("fav");
    if (parts[0] === "mastered") return renderMastered();
    if (parts[0] === "doubts") return renderDoubts();
    if (parts[0] === "cases") return renderCases();
    if (parts[0] === "trash") return renderTrash();
    if (parts[0] === "redo") return startRedo(params.get("kind") || "wrong", params);
    if (parts[0] === "subject") return startSubjectPractice(params.get("name") || "");
    if (parts[0] === "stats") return renderStats();
    if (parts[0] === "search") {
      if (parts[1] === "goto") return gotoSearch(params.get("id"));
      return renderSearch();
    }
    if (parts[0] === "settings") return renderSettings();
    if (parts[0] === "resume") {
      const last = store.last;
      if (!last) return (location.hash = "#/home");
      if (last.inline) {
        const rec = last.slot && store.redos ? store.redos[last.slot] : null;
        if (!rec || !Array.isArray(rec.ids) || !rec.ids.length) return (location.hash = "#/home");
        location.hash = redoResumeHref(rec);
        return;
      }
      return (async () => {
        try { await loadPaper(last.paperId); } catch (e) { return toast(e.message); }
        const q = last.qid ? findQuestion(last.qid) : null;
        const no = q ? q.no : last.idx + 1;
        buildSession(last.paperId, "seq", no);
        location.hash = `#/practice?paper=${last.paperId}&mode=seq&start=${no}`;
        renderPractice();
      })();
    }
    return renderHome();
  }

  window.addEventListener("hashchange", () => {
    // 后台已下载好新版本时，离开答题页的瞬间直接切到新版
    if (tryReloadForUpdate()) return;
    if (!location.hash.includes("inline=1")) session = null;
    route();
  });

  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input, textarea, select")) return;
    if (e.key === "/" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) {
      e.preventDefault();
      if (location.hash.startsWith("#/search")) {
        const q = $("#q");
        if (q) q.focus();
      } else {
        location.hash = "#/search";
        setTimeout(() => {
          const q = $("#q");
          if (q) q.focus();
        }, 90);
      }
    }
  });

  document.addEventListener("keydown", (e) => {
    if (!session || !location.hash.startsWith("#/practice")) return;
    if ($("#modalRoot").children.length) return;
    // 带 Ctrl / Cmd / Alt 的是浏览器快捷键（如 Ctrl+C 复制），不能当成 A–E 选项键
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.matches("textarea, input")) return;
    if (e.key === "Enter" && (e.target.tagName === "BUTTON" || (e.target.closest && e.target.closest(".opt")))) return;
    const k = e.key.toUpperCase();
    if (/^[A-E]$/.test(k)) {
      const q = findQuestion(session.ids[session.idx]);
      // 未作答时 A–E 用于选选项；已作答看解析或进入考后回顾时不能改选，
      // 此时 A / D 用来左右切题
      const canPick = q && !session.reveal && session.answers[q.id] === undefined
        && !(session.revealed && session.revealed[q.id]);
      if ((k === "A" || k === "D") && !canPick) {
        go(k === "A" ? -1 : 1);
        return;
      }
      // 选项被随机打乱时，按键对应的是屏幕上第几个位置
      const pos = OPTION_KEYS.indexOf(k);
      const key = q ? optionAtPosition(q, session, pos) : null;
      if (q && key) chooseOption(key);
    } else if (e.key === "ArrowRight" || e.key === "Enter") go(1);
    else if (e.key === "ArrowLeft") go(-1);
    else if (k === "F") {
      const q = findQuestion(session.ids[session.idx]);
      if (q) { store.fav[q.id] ? delete store.fav[q.id] : (store.fav[q.id] = true); save(); renderPractice(); }
    }
  });

  // boot
  if (!INDEX.length) {
    view.innerHTML = `<div class="empty">没有找到题库索引。<br>请先运行构建脚本生成 <code>data/index.js</code>。</div>`;
  } else {
    initSync();
    initUpdate();
    route();
    resumePendingUndo();
    if (restoredFromBackup) {
      save();
      setTimeout(() => toast("检测到本机进度数据损坏，已从最近备份恢复"), 500);
    }
  }

  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch(() => {});
    });
  }
})();
