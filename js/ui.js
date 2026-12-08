/* ==========================================================================
   混元ToKen监控平台 · 界面层
   卡片渲染（增量更新，不整页重绘）· 趋势图 · 设置浮层 · 连通性测试结果 · Toast
   ========================================================================== */
(function (global) {
  'use strict';
  var TOKEY = global.TOKEY;
  var core = TOKEY.core;
  var state = core.state;
  var Adapters = TOKEY.Adapters;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  /* ---------------- 文本与格式化 ---------------- */
  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  var SYMBOL = { CNY: '¥', USD: '$', EUR: '€', JPY: '¥', GBP: '£' };
  function unitOf(cur) { return SYMBOL[cur] || cur || ''; }
  function fmtAmount(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var abs = Math.abs(v);
    var digits = abs >= 1 ? 2 : (abs >= 0.1 ? 3 : 4);
    return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  function fmtWithUnit(v, cur) {
    if (v === null || v === undefined) return '—';
    var s = unitOf(cur);
    return (s.length === 1 ? s : '') + fmtAmount(v) + (s.length === 1 ? '' : (s ? ' ' + s : ''));
  }
  function fmtTokens(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
    return String(Math.round(v));
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtClock(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function fmtRel(ts) {
    if (!ts) return '从未';
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 2) return '刚刚';
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    return Math.floor(s / 3600) + ' 小时前';
  }
  var STATE_TEXT = { ok: '正常', warn: '告警', error: '异常', unconfigured: '待配置', idle: '等待中' };

  /* ---------------- 图标 ---------------- */
  var I = {
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10-6.5a1 1 0 0 0 0-1.72l-10-6.5A1 1 0 0 0 8 5.5z"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v6M15 2v6"/><path d="M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v5"/></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4l10-10a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
    eyeOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 6.2A9.8 9.8 0 0 1 12 6c6.4 0 10 6 10 6a17 17 0 0 1-3.2 3.8M6.2 8.2A17 17 0 0 0 2 12s3.6 6 10 6a9.7 9.7 0 0 0 3.6-.7"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5l9 16H3z"/><path d="M12 10v4M12 17.2v.1"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.8v.1"/></svg>',
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9l7 7 7-7"/></svg>',
    arrowUp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="width:11px;height:11px"><path d="M6 15l6-6 6 6"/></svg>',
    arrowDown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="width:11px;height:11px"><path d="M6 9l6 6 6-6"/></svg>',
    statApi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/></svg>',
    statWallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M16 12.5h2.5"/></svg>',
    statUse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 18a8 8 0 1 1 16 0"/><path d="M12 18l4.2-5"/></svg>',
    statSession: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/></svg>',
    statToken: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7h14M5 12h14M5 17h9"/></svg>',
    statPlan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 10h18M8 15h4"/></svg>',
    logo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:20px;height:20px"><path d="M12 3l7.5 4.3v8.4L12 20l-7.5-4.3V7.3z"/><path d="M12 8.2v7.6M8.6 10.2l6.8 3.6"/></svg>'
  };
  TOKEY.icons = I;

  /* ---------------- 调色板（与 styles.css 的 [data-palette] 一一对应） ---------------- */
  var PALETTES = [
    { id: 'japanese', name: '日系原色侘寂', desc: '米白 × 原木 × 赭红，素净温暖',
      bg: '#fefbf6', text: '#261a17', sw: ['#c35336', '#ddb06f', '#e7f1e8', '#18100e'] },
    { id: 'morandi', name: '莫兰迪梦幻纯真', desc: '奶油黄 × 粉蓝 × 白，轻盈柔软',
      bg: '#fcf5d2', text: '#152229', sw: ['#1c7daf', '#ffec8f', '#c0e3f5', '#0d1519'] },
    { id: 'fuji', name: '昭和钱汤富士蓝', desc: '富士蓝 × 浅青 × 米白，清透怀旧',
      bg: '#f8f6e7', text: '#171e26', sw: ['#356eb5', '#008b5e', '#a2d0e8', '#0e1318'] },
    { id: 'forest', name: '森林绿层次', desc: '单色相拉明度，沉稳自然',
      bg: '#f7faf3', text: '#385b41', sw: ['#3e6b35', '#8dc661', '#e1ebd6', '#14201a'] },
    { id: 'rainy', name: '雨天沉静灰蓝', desc: '雾蓝 × 雨灰 × 淡紫，安静克制',
      bg: '#f6f6f6', text: '#1c1e21', sw: ['#6a7695', '#a0d8ef', '#e2e9f3', '#121215'] }
  ];
  function paletteById(id) {
    for (var i = 0; i < PALETTES.length; i++) if (PALETTES[i].id === id) return PALETTES[i];
    return null;
  }
  TOKEY.palettes = PALETTES;

  /* ---------------- Toast ---------------- */
  function toast(msg, tone) {
    var box = $('#toasts');
    if (!box) return;
    var el = document.createElement('div');
    el.className = 'toast';
    if (tone) el.setAttribute('data-tone', tone);
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () { el.remove(); }, 260);
    }, 2600);
  }

  /* ---------------- 数字动画（弹簧感缓出，减弱动效时直接赋值） ---------------- */
  var reduceMotion = global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function animateNumber(el, to, fmt) {
    if (to === null || to === undefined || !isFinite(to)) { el.textContent = '—'; el.dataset.v = ''; return; }
    var from = parseFloat(el.dataset.v);
    if (reduceMotion || isNaN(from) || from === to) {
      el.textContent = fmt(to); el.dataset.v = String(to); return;
    }
    el.dataset.v = String(to);
    var t0 = performance.now(), dur = 520;
    (function step() {
      // 用 performance.now() 统一时钟，并把进度钳制在 [0,1]，避免 rAF 时间戳早于起点导致外推
      var p = Math.min(1, Math.max(0, (performance.now() - t0) / dur));
      var e = 1 - Math.pow(1 - p, 4);
      el.textContent = fmt(from + (to - from) * e);
      if (p < 1) requestAnimationFrame(step);
    })();
  }

  /* ---------------- 趋势图 ---------------- */
  function sparkMarkup(svgEl, hist) {
    var W = Math.max(140, Math.round(svgEl.clientWidth || 240));
    var H = 56, pad = 5;
    var pts = hist.slice(-48);
    if (pts.length < 2) {
      return '<line class="grid" x1="' + pad + '" y1="' + (H / 2) + '" x2="' + (W - pad) + '" y2="' + (H / 2) + '"/>' +
        '<text x="' + (W / 2) + '" y="' + (H / 2 - 6) + '" text-anchor="middle" font-size="11" fill="var(--muted)">等待采样（需 2 轮以上）</text>';
    }
    var n = pts.length, bw = (W - pad * 2) / n, i;
    var maxD = 0;
    for (i = 0; i < n; i++) if (pts[i].delta > maxD) maxD = pts[i].delta;
    var bars = '';
    if (maxD > 0) {
      for (i = 0; i < n; i++) {
        var d = pts[i].delta;
        if (d === null || d === undefined || d <= 0) continue;
        var h = Math.max(2, (d / maxD) * (H * 0.46));
        var bwBar = Math.min(Math.max(1.5, bw * 0.64), 10);
        bars += '<rect class="bar" x="' + (pad + i * bw + (bw - bwBar) / 2).toFixed(1) + '" y="' + (H - h).toFixed(1) +
          '" width="' + bwBar.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="1"/>';
      }
    }
    var vals = [];
    for (i = 0; i < n; i++) if (pts[i].balance !== null && pts[i].balance !== undefined) vals.push(pts[i].balance);
    var line = '', area = '', dot = '';
    if (vals.length >= 2) {
      var min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
      var span = (max - min) || 1;
      var coords = [];
      for (i = 0; i < n; i++) {
        var v = pts[i].balance;
        if (v === null || v === undefined) { coords.push(null); continue; }
        coords.push([
          +(pad + i * bw + bw / 2).toFixed(1),
          +(6 + (1 - (v - min) / span) * (H * 0.42)).toFixed(1)
        ]);
      }
      var segs = [], cur = [];
      coords.forEach(function (c) { if (c) cur.push(c); else if (cur.length) { segs.push(cur); cur = []; } });
      if (cur.length) segs.push(cur);
      segs.forEach(function (seg) {
        if (seg.length < 2) return;
        var dstr = seg.map(function (c, idx) { return (idx ? 'L' : 'M') + c[0] + ' ' + c[1]; }).join(' ');
        line += '<path class="line" d="' + dstr + '"/>';
        area += '<path class="area" d="' + dstr + ' L' + seg[seg.length - 1][0] + ' ' + H + ' L' + seg[0][0] + ' ' + H + ' Z"/>';
      });
      var last = coords[coords.length - 1];
      if (last) dot = '<circle class="dotlast" cx="' + last[0] + '" cy="' + last[1] + '" r="2.6"/>';
    }
    return '<line class="grid" x1="' + pad + '" y1="' + (H - 1) + '" x2="' + (W - pad) + '" y2="' + (H - 1) + '"/>' + bars + area + line + dot;
  }

  /* ---------------- 总览 ---------------- */
  function groupSum(pickValue) {
    var map = {};
    state.config.endpoints.forEach(function (ep) {
      var rt = state.runtime[ep.id];
      if (!rt || !rt.data) return;
      // 套餐制接口没有货币余额，它的「次数 / 积分」不能和金额加在一起
      if (rt.data.mode === 'plan') return;
      var v = pickValue(rt);
      if (v === null || v === undefined || !isFinite(v)) return;
      var cur = rt.data.currency || '';
      map[cur] = (map[cur] || 0) + v;
    });
    return map;
  }
  function fmtDuration(mins) {
    if (mins === null || mins === undefined || !isFinite(mins) || mins <= 0) return null;
    if (mins < 1) return ['<1', '分钟'];
    if (mins < 60) return [String(Math.round(mins)), '分钟'];
    if (mins < 1440) return [(mins / 60).toFixed(1), '小时'];
    return [(mins / 1440).toFixed(1), '天'];
  }

  /* ---------------- 订阅套餐（Token Plan）视图 ---------------- */
  function isPlanData(d) { return !!(d && d.mode === 'plan' && d.plan); }

  /** 轮询间隔的可读写法：300 → 「5 分钟」，45 → 「45 秒」 */
  function fmtInterval(sec) {
    var s = Number(sec);
    if (!isFinite(s) || s <= 0) return '—';
    if (s < 60) return s + ' 秒';
    if (s % 60 === 0) return (s / 60) + ' 分钟';
    return (s / 60).toFixed(1) + ' 分钟';
  }

  /** 套餐额度：按窗口展示，数值可能是次数 / 积分 / Credit / 百分比 */
  /** 套餐额度：按接口原值显示，带千分位、不做 K/M/B 缩写
      （1.81B 这类取整会把真实数据抹掉，核对账目时对不上） */
  function fmtFull(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var isInt = Math.abs(v - Math.round(v)) < 1e-6;
    var digits = (isInt || Math.abs(v) >= 100) ? 0 : 2;
    return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  function fmtQuota(v, unit) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var s = fmtFull(v);
    return unit && unit !== '%' ? s + ' ' + unit : s;
  }
  function fmtCountdown(ms) {
    if (!ms) return '';
    var mins = Math.round((ms - Date.now()) / 60000);
    if (mins <= 0) return '即将重置';
    if (mins < 60) return mins + ' 分钟后重置';
    if (mins < 1440) {
      var h = Math.floor(mins / 60), m = mins % 60;
      return h + ' 小时' + (m ? ' ' + m + ' 分' : '') + '后重置';
    }
    var d = Math.floor(mins / 1440), hh = Math.floor((mins % 1440) / 60);
    return d + ' 天' + (hh ? ' ' + hh + ' 小时' : '') + '后重置';
  }
  function planWindowsOf(d) { return (d.plan && d.plan.windows) || []; }
  function planHeadline(d) {
    var ws = planWindowsOf(d).filter(function (w) { return w.percentUsed !== null; });
    if (!ws.length) return planWindowsOf(d)[0] || null;
    return ws.reduce(function (a, b) { return b.percentUsed > a.percentUsed ? b : a; }, ws[0]);
  }

  function planBlockHTML(ep, rt, d) {
    var plan = d.plan, ws = planWindowsOf(d), rates = rt.planRates || {};
    var head =
      '<div class="plan-head">' +
        '<div class="plan-name">' + esc(plan.name || '订阅套餐') + '</div>' +
        (plan.level ? '<span class="badge plan-level">' + esc(plan.level) + '</span>' : '') +
        (plan.expiresAt ? '<span class="plan-exp">到期 ' + esc(fmtDate(plan.expiresAt)) + '</span>' : '') +
      '</div>';
    var rows = ws.map(function (w) {
      var r = rates[w.id] || {};
      // 有任意「真实额度 / 百分比 / 无限制」窗口就说明套餐生效中，不能报「额度全为 0」
      var planHasQuota = ws.some(function (x) {
        return x.total > 0 || x.unlimited || x.percentUsed !== null;
      });
      var pct = w.percentUsed;
      var left = pct === null ? null : Math.max(0, 100 - pct);
      var tone = w.unlimited ? '' : (pct === null ? '' : (pct >= 99 ? 'err' : (pct >= 85 ? 'warn' : '')));
      var unitTxt = w.unit && w.unit !== '%' ? w.unit : '';
      var withUnit = function (s) { return unitTxt ? s + ' ' + unitTxt : s; };
      // 主数字：无限制 ∞ → 剩余量 → 剩余百分比 → 只有已用量时直接显示已用（近似监控场景）
      var usedOnly = !w.unlimited && w.remaining === null && left === null && w.used !== null;
      var valTxt = w.unlimited ? '∞'
        : (w.remaining !== null ? fmtFull(w.remaining)
          : (left !== null ? fmtFull(left) + '%'
            : (usedOnly ? fmtFull(w.used) : '—')));
      var valUnit = (!w.unlimited && (w.remaining !== null || usedOnly)) ? unitTxt : '';
      var valTitle = usedOnly
        ? ' title="本周已用（接口未提供总额，无法计算剩余）"'
        : (w.remaining !== null && Math.abs(w.remaining) >= 10000
          ? ' title="约 ' + fmtTokens(w.remaining) + '"' : '');
      // 明细分行：一行一个口径，数字再长也不会挤在一起
      var lines = [];
      if (w.unlimited) {
        lines.push(['额度', '无限制（status=3）']);
      } else {
        if (w.used !== null) lines.push(['已用', withUnit(fmtFull(w.used))]);
        if (w.total !== null) lines.push(['总额', withUnit(fmtFull(w.total))]);
        if (pct !== null) lines.push(['已用占比', fmtFull(pct) + '%']);
        if (!lines.length) lines.push(['额度', '接口未返回']);
      }
      if (r.ratePerMin !== null && r.ratePerMin !== undefined) {
        lines.push(['近期速率', r.ratePerMin > 0
          ? withUnit(fmtFull(r.ratePerMin)) + ' /分钟'
          : '0（当前无消耗）']);
      }
      if (r.avgPerMin > 0) {
        lines.push(['窗口均值', withUnit(fmtFull(r.avgPerMin)) + ' /分钟']);
      }
      var fore = '';
      var longWin = !!(w.spanMs && w.spanMs > 12 * 3600000);   // 周 / 月窗口提前用光只是提示，短窗口才是当务之急
      if (w.unlimited) {
        fore = '<div class="plan-fore" data-tone="ok"><span>该窗口无限制，无需关注额度</span></div>';
      } else if (w.exhausted && pct !== null) {
        fore = '<div class="plan-fore" data-tone="err">' + I.alert +
          '<span><b>额度已用尽</b>（接口 status=2），需等待窗口重置</span></div>';
      } else if (w.remaining !== null && w.remaining <= 0 && w.total > 0) {
        fore = '<div class="plan-fore" data-tone="err">' + I.alert +
          '<span><b>额度已用尽</b>，需等待窗口重置或购买加油包</span></div>';
      } else if (w.total === 0) {
        fore = planHasQuota
          ? '<div class="plan-fore"><span>接口返回该周期额度为 0：套餐可能不含这个周期</span></div>'
          : '<div class="plan-fore" data-tone="err">' + I.alert +
            '<span><b>接口返回的额度全为 0</b>：该 Key 可能没有生效中的套餐（未开通 / 已过期），' +
            '或用的是按量 Key。可在设置里点「测试 → 查看原始响应」核对</span></div>';
      } else if (r.exhaustBeforeReset === true) {
        fore = '<div class="plan-fore" data-tone="' + (longWin ? 'warn' : 'err') + '">' + I.alert +
          '<span>按当前速率约 <b>' + fmtSpanTxt(r.etaMin) + '</b>后用光，早于重置</span></div>';
      } else if (r.exhaustBeforeReset === false) {
        fore = '<div class="plan-fore" data-tone="ok"><span>按当前速率可撑到重置</span></div>';
      } else if (w.remaining !== null && w.remaining > 0) {
        fore = '<div class="plan-fore"><span>暂无消耗速率，暂无法预判</span></div>';
      }
      var reset = w.resetAt
        ? '<span class="plan-reset num">' + esc(fmtCountdown(w.resetAt)) + '</span>'
        : (w.resetText ? '<span class="plan-reset">' + esc(w.resetText) + '</span>' : '');
      var linesHtml = lines.map(function (l) {
        return '<div class="pw-line"><span class="pw-k">' + esc(l[0]) + '</span>' +
          '<span class="pw-v num">' + esc(l[1]) + '</span></div>';
      }).join('');
      return '<div class="plan-win" data-tone="' + tone + '">' +
        '<div class="pw-top">' +
          '<span class="pw-label">' + esc(w.label) + '</span>' + reset +
        '</div>' +
        '<div class="pw-val num"' + valTitle + '>' + esc(valTxt) +
          (valUnit ? '<small>' + esc(valUnit) + '</small>' : '') + '</div>' +
        '<div class="pw-lines">' + linesHtml + '</div>' +
        '<div class="progress"' + (w.unlimited ? ' data-tone="ok"' : '') + '><i style="transform:scaleX(' +
          (w.unlimited ? 1 : (pct === null ? 0 : (Math.max(0, 100 - pct) / 100).toFixed(4))) + ')"></i></div>' +
        (w.note ? '<div class="pw-note">' + esc(w.note) + '</div>' : '') +
        fore +
      '</div>';
    }).join('');
    var models = '';
    if (plan.models && plan.models.length > 1) {
      models = '<details class="plan-models"><summary>按模型拆分（' + plan.models.length + '）</summary>' +
        plan.models.map(function (m) {
          var cells = (m.windows || []).map(function (w) {
            var left = w.percentUsed === null ? null : Math.round(100 - w.percentUsed);
            var cellVal = w.unlimited ? '∞' : (left !== null ? left + '%' : fmtQuota(w.remaining, w.unit));
            return '<span class="pm-cell num">' + esc(w.label) + ' ' + esc(cellVal) + '</span>';
          }).join('');
          return '<div class="pm-row"><span class="pm-name">' + esc(m.name) + '</span>' + cells + '</div>';
        }).join('') +
        (plan.note ? '<div class="pw-note">' + esc(plan.note) + '</div>' : '') +
      '</details>';
    } else if (plan.note) {
      models = '<div class="pw-note">' + esc(plan.note) + '</div>';
    }
    return head + '<div class="plan-wins">' + rows + '</div>' + models;
  }
  function fmtSpanTxt(mins) {
    if (mins === null || mins === undefined || !isFinite(mins)) return '—';
    if (mins < 1) return '不到 1 分钟';
    if (mins < 60) return Math.round(mins) + ' 分钟';
    if (mins < 1440) return (mins / 60).toFixed(1) + ' 小时';
    return (mins / 1440).toFixed(1) + ' 天';
  }
  function fmtDate(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function renderSummary() {
    var eps = state.config.endpoints;
    var counts = { ok: 0, warn: 0, error: 0, unconfigured: 0, idle: 0 };
    eps.forEach(function (ep) {
      var rt = state.runtime[ep.id];
      var st = ep.enabled ? ((rt && rt.status) || 'idle') : 'unconfigured';
      counts[st] = (counts[st] || 0) + 1;
    });
    var bal = groupSum(function (rt) { return rt.data.balance; });
    var usedNow = groupSum(function (rt) { return rt.data.used; });
    var session = groupSum(function (rt) { return rt.sessionUsed; });
    var tokens = 0, tokensTotal = 0;
    eps.forEach(function (ep) {
      var rt = state.runtime[ep.id];
      if (!rt) return;
      if (rt.sessionTokens) tokens += rt.sessionTokens;
      if (rt.data && rt.data.tokensTotal != null) tokensTotal += rt.data.tokensTotal;
    });

    function joined(map) {
      var keys = Object.keys(map);
      if (!keys.length) return '—';
      return keys.map(function (k) { return fmtWithUnit(map[k], k); }).join(' · ');
    }
    /** 已用占总额比例（按币种分别给出） */
    function shareText(usedMap, balMap) {
      var parts = [];
      Object.keys(usedMap).forEach(function (k) {
        var u = usedMap[k], b = balMap[k];
        if (b === undefined || u === null) return;
        var tot = u + b;
        if (tot > 0) parts.push(unitOf(k) + ' 已用 ' + Math.round(u / tot * 100) + '%');
      });
      return parts.length ? parts.join(' · ') : '各接口已用额度合计';
    }
    var abnormal = counts.error + counts.warn;
    var latest = 0;
    eps.forEach(function (ep) { var rt = state.runtime[ep.id]; if (rt && rt.lastOk > latest) latest = rt.lastOk; });

    // 订阅套餐：找出最紧张的窗口（已用比例最高），提前暴露风险
    var planEps = 0, tight = null, tightEp = null, riskyCount = 0;
    eps.forEach(function (ep) {
      var rt = state.runtime[ep.id];
      if (!rt || !isPlanData(rt.data)) return;
      planEps++;
      var rates = rt.planRates || {};
      planWindowsOf(rt.data).forEach(function (w) {
        if (rates[w.id] && rates[w.id].exhaustBeforeReset === true) riskyCount++;
        if (w.percentUsed === null) return;
        if (!tight || w.percentUsed > tight.percentUsed) { tight = w; tightEp = ep; }
      });
    });

    function stat(icon, label, value, sub, cls, tone) {
      return '<div class="stat"' + (tone ? ' data-tone="' + tone + '"' : '') + '>' +
        '<div class="stat-label"><span class="stat-ico">' + icon + '</span>' + label + '</div>' +
        '<div class="stat-value num' + (cls ? ' ' + cls : '') + '">' + value + '</div>' +
        '<div class="stat-sub">' + sub + '</div></div>';
    }

    var html =
      stat(I.statApi, '监控接口', eps.length + '<small>个</small>',
        '正常 ' + counts.ok + ' · 告警 ' + counts.warn + ' · 异常 ' + counts.error) +
      stat(I.statWallet, '当前总余量', esc(joined(bal)), '全部接口余量合计', 'sm') +
      stat(I.statUse, '当前使用量', esc(joined(usedNow)), esc(shareText(usedNow, bal)), 'sm') +
      stat(I.statSession, '会话累计消耗', esc(joined(session)),
        tokens ? 'Token ' + fmtTokens(tokens) + ' · 自页面打开起' : '自页面打开起累计', 'sm') +
      stat(I.statToken, '累计 Token', tokensTotal ? fmtTokens(tokensTotal) : '—',
        tokensTotal ? '全部接口累计用量' : '接口未返回 Token 用量') +
      (planEps
        ? stat(I.statPlan, '订阅套餐', planEps + '<small>个</small>',
            tight
              ? esc(tight.label) + ' 剩 ' + Math.round(100 - tight.percentUsed) + '% · ' + esc(tightEp.name) +
                (riskyCount ? ' · ' + riskyCount + ' 个窗口将提前用尽' : '')
              : '套餐接口暂无窗口数据', '',
            riskyCount ? 'err' : (tight && tight.percentUsed >= 85 ? 'warn' : ''))
        : '') +
      stat(I.alert, '异常状态', abnormal + '<small>个</small>',
        '异常 ' + counts.error + ' · 告警 ' + counts.warn + ' · 更新于 ' + fmtRel(latest), '',
        counts.error ? 'err' : (counts.warn ? 'warn' : ''));
    var el = $('#summary');
    if (el.dataset.sig !== html) { el.innerHTML = html; el.dataset.sig = html; }
  }

  /* ---------------- 过滤器 ---------------- */
  var FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'ok', label: '正常' },
    { id: 'warn', label: '告警' },
    { id: 'error', label: '异常' },
    { id: 'unconfigured', label: '待配置' }
  ];
  function statusOf(ep) {
    if (!ep.enabled) return 'unconfigured';
    var rt = state.runtime[ep.id];
    return (rt && rt.status) || 'idle';
  }
  function renderFilters() {
    var counts = { all: state.config.endpoints.length, ok: 0, warn: 0, error: 0, unconfigured: 0 };
    state.config.endpoints.forEach(function (ep) {
      var s = statusOf(ep);
      if (s === 'idle') s = 'unconfigured';
      counts[s] = (counts[s] || 0) + 1;
    });
    var html = FILTERS.map(function (f) {
      return '<button class="chip" role="tab" data-act="filter" data-filter="' + f.id + '" aria-selected="' +
        (state.filter === f.id) + '">' + f.label + '<span class="count">' + counts[f.id] + '</span></button>';
    }).join('');
    var el = $('#filters');
    if (el.dataset.sig !== html) { el.innerHTML = html; el.dataset.sig = html; }
  }

  /* ---------------- 接口卡片 ---------------- */
  var refs = {};
  function cardTemplate(ep) {
    var adapter = Adapters.get(ep.adapter);
    return '' +
      '<header class="ep-head">' +
        '<div class="ep-title">' +
          '<div class="ep-name-row"><span class="dot"></span><h3 class="ep-name"></h3>' +
            '<span class="badge adapter"></span><span class="badge state"></span></div>' +
          '<div class="ep-url"></div>' +
        '</div>' +
        '<div class="ep-actions">' +
          '<button class="icon-btn" data-act="test" title="连通性测试" aria-label="连通性测试">' + I.plug + '</button>' +
          '<button class="icon-btn" data-act="edit" title="编辑" aria-label="编辑">' + I.edit + '</button>' +
        '</div>' +
      '</header>' +
      '<div class="ep-main">' +
        '<div class="plan-slot" hidden></div>' +
        '<div class="panel panel-balance">' +
          '<div class="panel-label"><span>当前余量</span><span class="balance-total"></span></div>' +
          '<div class="balance-row"><span class="balance num">—</span><span class="balance-unit"></span></div>' +
          '<div class="progress"><i></i></div>' +
          '<div class="progress-meta"><span class="pm-used"></span><span class="pm-pct"></span></div>' +
        '</div>' +
        '<div class="metrics">' +
          '<div class="tile" data-tile="used"><div class="tile-label">当前使用量</div><div class="tile-value num">—</div><div class="tile-sub"></div></div>' +
          '<div class="tile" data-tile="session"><div class="tile-label">会话累计消耗</div><div class="tile-value num">—</div><div class="tile-sub"></div></div>' +
          '<div class="tile" data-tile="token"><div class="tile-label">累计 Token</div><div class="tile-value num">—</div><div class="tile-sub"></div></div>' +
          '<div class="tile" data-tile="eta"><div class="tile-label">预计可用</div><div class="tile-value num">—</div><div class="tile-sub"></div></div>' +
        '</div>' +
        '<div class="panel">' +
          '<div class="panel-label"><span class="trend-title">消耗趋势</span><span class="trend-tag"></span></div>' +
          '<div class="trend-row">' +
            '<svg class="spark" role="img" aria-label="消耗趋势图"></svg>' +
            '<div class="trend-meta"><div class="delta num">—</div><div class="rate num"></div></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="meta-list"></div>' +
      '<div class="alert-slot"></div>' +
      '<footer class="ep-foot">' +
        '<span class="upd"></span><span class="sep"></span><span class="upd-rel"></span>' +
        '<span class="latency"></span>' +
      '</footer>';
  }

  function createCard(ep) {
    var el = document.createElement('article');
    el.className = 'card';
    el.dataset.id = ep.id;
    el.innerHTML = cardTemplate(ep);
    function tile(name) {
      var t = $('[data-tile="' + name + '"]', el);
      return { el: t, v: $('.tile-value', t), s: $('.tile-sub', t) };
    }
    refs[ep.id] = {
      root: el,
      name: $('.ep-name', el), adapter: $('.badge.adapter', el), state: $('.badge.state', el),
      url: $('.ep-url', el),
      planSlot: $('.plan-slot', el), panelBal: $('.panel-balance', el), metrics: $('.metrics', el),
      trendTitle: $('.trend-title', el),
      balance: $('.balance', el), unit: $('.balance-unit', el), total: $('.balance-total', el),
      bar: $('.progress i', el), pmUsed: $('.pm-used', el), pmPct: $('.pm-pct', el),
      tUsed: tile('used'), tSession: tile('session'), tToken: tile('token'), tEta: tile('eta'),
      spark: $('.spark', el), delta: $('.delta', el), rate: $('.rate', el), trend: $('.trend-tag', el),
      meta: $('.meta-list', el), alert: $('.alert-slot', el),
      upd: $('.upd', el), updRel: $('.upd-rel', el), latency: $('.latency', el),
      testBtn: $('[data-act="test"]', el),
      lastBalance: null
    };
    return el;
  }

  function setTile(t, valueHTML, sub, tone) {
    if (t.v.dataset.sig !== valueHTML) { t.v.innerHTML = valueHTML; t.v.dataset.sig = valueHTML; }
    if (t.s.textContent !== sub) t.s.textContent = sub;
    if (tone) t.el.setAttribute('data-tone', tone); else t.el.removeAttribute('data-tone');
  }

  function updateCard(ep) {
    var r = refs[ep.id];
    if (!r) return;
    var rt = core.ensureRuntime(ep.id);
    var adapter = Adapters.get(ep.adapter);
    var st = statusOf(ep);
    var d = rt.data;
    var planMode = isPlanData(d);

    r.root.setAttribute('data-status', st);
    r.root.classList.toggle('is-loading', !!rt.loading && !d);
    r.root.classList.toggle('is-plan', planMode);
    r.name.textContent = ep.name;
    r.adapter.textContent = adapter ? adapter.label : ep.adapter;
    r.url.textContent = ep.url || '(未填写地址)';
    r.state.className = 'badge state state-' + st;
    r.state.textContent = !ep.enabled ? '已停用' : (STATE_TEXT[st] || st);

    // 套餐视图：多窗口配额 + 重置倒计时 + 耗尽预判；余额视图保持原有布局
    if (planMode) {
      var planHtml = planBlockHTML(ep, rt, d);
      if (r.planSlot.dataset.sig !== planHtml) { r.planSlot.innerHTML = planHtml; r.planSlot.dataset.sig = planHtml; }
      r.planSlot.hidden = false;
      r.panelBal.hidden = true;
      r.metrics.hidden = true;
      r.trendTitle.textContent = '窗口消耗趋势';
    } else {
      r.planSlot.hidden = true;
      r.panelBal.hidden = false;
      r.metrics.hidden = false;
      r.trendTitle.textContent = '消耗趋势';
    }

    // 余量
    if (d && !planMode) {
      var bal = d.balance;
      animateNumber(r.balance, bal, fmtAmount);
      if (r.lastBalance !== null && bal !== null && r.lastBalance !== undefined && bal !== r.lastBalance) {
        r.balance.classList.remove('flash-down', 'flash-up');
        void r.balance.offsetWidth;
        r.balance.classList.add(bal < r.lastBalance ? 'flash-down' : 'flash-up');
      }
      r.lastBalance = bal;
      r.unit.textContent = unitOf(d.currency);
      var total = d.total;
      r.total.textContent = total !== null && total !== undefined ? '总额 ' + fmtWithUnit(total, d.currency) : '';
      var ratio = (total && bal !== null) ? Math.max(0, Math.min(1, bal / total)) : null;
      r.bar.style.transform = 'scaleX(' + (ratio === null ? (bal !== null && bal > 0 ? 1 : 0) : ratio.toFixed(4)) + ')';
      r.pmUsed.textContent = d.used !== null && d.used !== undefined
        ? '已用 ' + fmtWithUnit(d.used, d.currency)
        : (d.tokensTotal != null ? '累计 Token ' + fmtTokens(d.tokensTotal) : '未提供已用额度');
      r.pmPct.textContent = ratio === null ? '' : '剩余 ' + Math.round(ratio * 100) + '%';
    } else {
      r.balance.textContent = '—'; r.balance.dataset.v = '';
      r.unit.textContent = ''; r.total.textContent = '';
      r.bar.style.transform = 'scaleX(0)';
      r.pmUsed.textContent = st === 'unconfigured' ? '等待配置' : (rt.loading ? '查询中…' : '暂无数据');
      r.pmPct.textContent = '';
      r.lastBalance = null;
    }

    // 指标砖：当前使用量 / 会话累计 / Token / 预计可用
    var cur = d && d.currency;
    var unit = unitOf(cur);
    if (d && d.used !== null && d.used !== undefined) {
      var tot = d.total !== null && d.total !== undefined ? d.total : (d.used + (d.balance || 0));
      setTile(r.tUsed, fmtAmount(d.used) + '<small>' + esc(unit) + '</small>',
        tot > 0 ? '占总额 ' + Math.round(d.used / tot * 100) + '%' : '已用额度');
    } else if (d && d.tokensTotal != null) {
      setTile(r.tUsed, fmtTokens(d.tokensTotal) + '<small>tok</small>', '接口仅返回 Token 用量');
    } else if (rt.sessionUsed > 0) {
      setTile(r.tUsed, fmtAmount(rt.sessionUsed) + '<small>' + esc(unit) + '</small>', '按会话累计推算');
    } else {
      setTile(r.tUsed, '—', d ? '接口未提供已用额度' : (st === 'unconfigured' ? '等待配置' : '等待数据'));
    }

    if (rt.sessionUsed > 0) {
      setTile(r.tSession, fmtAmount(rt.sessionUsed) + '<small>' + esc(unit) + '</small>',
        rt.sessionTokens ? 'Token ' + fmtTokens(rt.sessionTokens) : '自页面打开起');
    } else {
      setTile(r.tSession, '—', rt.history.length >= 2 ? '本会话暂无消耗' : '等待采样');
    }

    if (d && d.tokensTotal != null) {
      var tkSub = '接口累计';
      if (d.tokensPrompt != null || d.tokensCompletion != null) {
        tkSub = '入 ' + fmtTokens(d.tokensPrompt || 0) + ' · 出 ' + fmtTokens(d.tokensCompletion || 0);
      }
      setTile(r.tToken, fmtTokens(d.tokensTotal) + '<small>tok</small>', tkSub);
    } else if (rt.sessionTokens > 0) {
      setTile(r.tToken, fmtTokens(rt.sessionTokens) + '<small>tok</small>', '本会话累计');
    } else {
      setTile(r.tToken, '—', d ? '接口未返回 Token' : '等待数据');
    }

    if (d && d.balance !== null && d.balance !== undefined) {
      if (d.balance <= 0) {
        setTile(r.tEta, '已耗尽', '余量为 0', 'up');
      } else if (rt.ratePerMin > 0) {
        var mins = d.balance / rt.ratePerMin;
        var dur = fmtDuration(mins);
        setTile(r.tEta, dur ? dur[0] + '<small>' + dur[1] + '</small>' : '—',
          '按当前速率估算', mins < 60 ? 'up' : '');
      } else {
        setTile(r.tEta, '充裕', '当前无消耗', 'ok');
      }
    } else {
      setTile(r.tEta, '—', d ? '缺少余量数据' : '等待数据');
    }

    // 趋势
    r.spark.innerHTML = sparkMarkup(r.spark, rt.history);
    var iv = rt.intervalSec || state.config.interval;
    var hw = planMode ? planHeadline(d) : null;
    var qUnit = hw ? hw.unit : '';
    if (rt.lastDelta !== null && rt.lastDelta !== undefined) {
      var sign = rt.lastDelta > 0 ? '+' : (rt.lastDelta < 0 ? '−' : '');
      var dTxt = planMode ? fmtQuota(Math.abs(rt.lastDelta), qUnit) : fmtAmount(Math.abs(rt.lastDelta));
      r.delta.innerHTML = sign + dTxt + '<small> / ' + fmtInterval(iv) + '</small>';
    } else if (rt.lastTokenDelta !== null && rt.lastTokenDelta !== undefined) {
      r.delta.innerHTML = '+' + fmtTokens(rt.lastTokenDelta) + '<small> tok / ' + fmtInterval(iv) + '</small>';
    } else {
      r.delta.textContent = rt.history.length >= 2 ? '无变化' : '采样中…';
    }
    if (planMode) {
      // 套餐制：与窗口卡片用同一套速率，避免同一页出现两个互相矛盾的「速率」数字
      var wr = hw && rt.planRates ? rt.planRates[hw.id] : null;
      var wRate = wr && wr.ratePerMin !== null && wr.ratePerMin !== undefined ? wr.ratePerMin : null;
      r.rate.textContent = wRate !== null
        ? '速率 ' + fmtQuota(wRate, qUnit) + ' /分钟'
        : (rt.sessionUsed ? '本会话 ' + fmtQuota(rt.sessionUsed, qUnit) : '等待更多采样');
    } else {
      r.rate.textContent = rt.ratePerMin !== null
        ? '速率 ' + fmtWithUnit(rt.ratePerMin, d && d.currency) + ' /min'
        : (rt.sessionUsed ? '会话累计 ' + fmtWithUnit(rt.sessionUsed, d && d.currency) : '等待更多采样');
    }
    var dir = rt.trendDir;
    r.trend.setAttribute('data-dir', dir);
    r.trend.innerHTML = dir === 'up' ? I.arrowUp + ' 消耗加快' : (dir === 'down' ? I.arrowDown + ' 消耗放缓' : '趋势平稳');

    // 附加信息
    var metaHtml = '';
    if (d && d.meta) {
      d.meta.forEach(function (m) {
        if (m.v === null || m.v === undefined || m.v === '') return;
        var v = typeof m.v === 'number' ? fmtAmount(m.v) : m.v;
        metaHtml += '<span class="meta-item">' + esc(m.k) + ' <b>' + esc(v) + '</b></span>';
      });
    }
    if (rt.failures > 1) metaHtml += '<span class="meta-item">连续失败 <b>' + rt.failures + '</b></span>';
    if (r.meta.dataset.sig !== metaHtml) { r.meta.innerHTML = metaHtml; r.meta.dataset.sig = metaHtml; }

    // 异常 / 告警
    var alertHtml = '';
    if (rt.error) {
      var backoff = rt.backoffUntil && rt.backoffUntil > Date.now()
        ? Math.ceil((rt.backoffUntil - Date.now()) / 1000) : 0;
      alertHtml += '<div class="alert" data-tone="err">' + I.alert +
        '<div class="alert-body"><div class="alert-title">' + esc(rt.error.title) + '</div>' +
        (rt.error.detail ? '<div class="alert-detail">' + esc(rt.error.detail) + '</div>' : '') +
        (backoff
          ? '<div class="alert-backoff" data-until="' + rt.backoffUntil + '">已自动退避 · <b class="cd">' + backoff +
            '</b> 秒后重试（第 ' + (rt.backoffLevel || 1) + ' 次限流）</div>'
          : '') +
        (rt.error.hint ? '<div class="alert-hint">建议：' + esc(rt.error.hint) + '</div>' : '') +
        '</div></div>';
    }
    // 套餐视图的告警已经在每个窗口下方逐条预判，不再重复整块提示
    if (rt.warn && !planMode) {
      alertHtml += '<div class="alert" data-tone="warn">' + I.alert +
        '<div class="alert-body"><div class="alert-title">' + esc(rt.warn.title) + '</div>' +
        '<div class="alert-detail">' + esc(rt.warn.detail) + '</div></div></div>';
    }
    if (!ep.enabled) {
      alertHtml += '<div class="alert" data-tone="info">' + I.info +
        '<div class="alert-body"><div class="alert-title">已停用</div>' +
        '<div class="alert-detail">该接口不参与自动查询，可在设置中开启</div></div></div>';
    }
    if (r.alert.dataset.sig !== alertHtml) { r.alert.innerHTML = alertHtml; r.alert.dataset.sig = alertHtml; }

    // 页脚
    r.upd.textContent = '最近更新 ' + fmtClock(rt.lastOk);
    r.updRel.textContent = rt.lastOk ? fmtRel(rt.lastOk) : (rt.lastAttempt ? '尝试于 ' + fmtRel(rt.lastAttempt) : '尚未查询');
    r.latency.textContent = rt.latency !== null && rt.latency !== undefined ? rt.latency + ' ms' : '';
    r.testBtn.classList.toggle('spin', !!state.tests[ep.id] && state.tests[ep.id].pending);
  }

  function renderGrid() {
    var grid = $('#grid');
    var eps = state.config.endpoints;
    var alive = {};
    eps.forEach(function (ep) {
      alive[ep.id] = true;
      if (!refs[ep.id]) grid.appendChild(createCard(ep));
      updateCard(ep);
      var st = statusOf(ep);
      var show = state.filter === 'all' || st === state.filter || (state.filter === 'unconfigured' && st === 'idle');
      refs[ep.id].root.hidden = !show;
    });
    Object.keys(refs).forEach(function (id) {
      if (!alive[id]) { refs[id].root.remove(); delete refs[id]; }
    });
    var visible = eps.filter(function (ep) { return !refs[ep.id].root.hidden; });
    var empty = $('#emptyState');
    var ef = $('#emptyFilter');
    if (!eps.length) {
      if (ef) ef.remove();
      if (!empty) {
        grid.insertAdjacentHTML('beforeend',
          '<div class="empty" id="emptyState"><h3>还没有需要查询的 API</h3>' +
          '<p>在设置中添加接口地址，页面会每 ' + fmtInterval(state.config.interval) + '自动查询一次余量与消耗。</p>' +
          '<button class="btn primary" data-act="open-settings">打开设置</button></div>');
      }
    } else {
      if (empty) empty.remove();
      if (!visible.length) {
        if (!ef) {
          grid.insertAdjacentHTML('beforeend',
            '<div class="empty" id="emptyFilter"><h3>该筛选下没有接口</h3><p>切换到「全部」查看所有接口状态。</p></div>');
        }
      } else if (ef) {
        ef.remove();
      }
    }
  }

  /* ---------------- 连通性测试结果渲染 ---------------- */
  function testResultHTML(res) {
    if (!res) return '';
    if (res.pending) {
      return '<div class="test-result"><div class="test-steps"><div class="step" data-ok="skip">' +
        '<span class="ico">…</span><span class="t">正在测试连通性…</span></div></div></div>';
    }
    var steps = res.steps.map(function (s) {
      var mark = s.ok === true ? '✓' : (s.ok === false ? '✕' : '–');
      return '<div class="step" data-ok="' + s.ok + '"><span class="ico">' + mark + '</span>' +
        '<span><span class="t">' + esc(s.name) + '</span>' +
        (s.detail ? ' <span class="d">· ' + esc(s.detail) + '</span>' : '') + '</span>' +
        (s.ms !== undefined && s.ms !== null ? '<span class="ms">' + s.ms + 'ms</span>' : '') + '</div>';
    }).join('');
    var hint = '';
    if (res.error && res.error.hint) {
      hint = '<div class="alert" data-tone="' + (res.ok ? 'info' : 'err') + '" style="margin-top:8px">' + I.info +
        '<div class="alert-body"><div class="alert-detail">建议：' + esc(res.error.hint) + '</div></div></div>';
    }
    var raw = res.raw
      ? '<details class="raw"><summary>查看原始响应</summary><pre>' + esc(res.raw) + '</pre></details>'
      : '';
    return '<div class="test-result"><div class="test-steps">' + steps + '</div>' +
      '<div class="test-summary" data-ok="' + res.ok + '">' + esc(res.summary || '') + '</div>' + hint + raw + '</div>';
  }
  function renderTest(id) {
    var slot = $('[data-test-for="' + id + '"]');
    if (slot) slot.innerHTML = testResultHTML(state.tests[id]);
  }

  /* ---------------- 设置浮层 ---------------- */
  var sheetOpen = false;
  var formState = { open: false, editingId: null };
  var pendingDelete = null;

  function openSheet(focusId) {
    var root = $('#sheet');
    root.hidden = false;
    renderSettings();
    requestAnimationFrame(function () {
      root.classList.add('open');
      if (focusId) {
        var row = $('[data-row="' + focusId + '"]');
        if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    });
    sheetOpen = true;
    document.body.style.overflow = 'hidden';
  }
  function closeSheet() {
    var root = $('#sheet');
    if (!sheetOpen) return;
    root.classList.remove('open');
    sheetOpen = false;
    document.body.style.overflow = '';
    setTimeout(function () { if (!sheetOpen) root.hidden = true; }, 540);
  }

  function fieldHTML(f, val) {
    var id = 'f_' + f.key;
    var v = val === undefined || val === null ? '' : val;
    if (f.type === 'select') {
      return '<div class="field"><label for="' + id + '">' + esc(f.label) + '</label><select class="select" id="' + id +
        '" name="extra.' + f.key + '">' + f.options.map(function (o) {
          return '<option value="' + esc(o[0]) + '"' + (String(v) === String(o[0]) ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
        }).join('') + '</select></div>';
    }
    return '<div class="field"><label for="' + id + '">' + esc(f.label) + '</label><input class="input" id="' + id +
      '" name="extra.' + f.key + '" type="' + (f.type === 'number' ? 'number' : 'text') + '" step="any" value="' + esc(v) +
      '" placeholder="' + esc(f.placeholder || '') + '"></div>';
  }

  function formHTML() {
    var editing = formState.editingId
      ? state.config.endpoints.filter(function (e) { return e.id === formState.editingId; })[0]
      : null;
    // 切换适配器 / 点预设时会留下草稿，草稿优先，避免重渲染丢输入
    var ep = formState.draft || editing || {
      name: '', url: '', adapter: 'deepseek', apiKey: '', lowThreshold: 0, interval: 0, headers: {}, extra: {}, mapping: {}
    };
    var adapter = Adapters.get(ep.adapter) || Adapters.get('custom');
    var presets = !editing ? '<div class="field"><label>快速预设</label><div class="presets">' +
      Adapters.list().map(function (a) {
        return '<button type="button" class="chip" data-act="preset" data-adapter="' + a.id + '">' + esc(a.label) + '</button>';
      }).join('') + '</div><div class="hint">点击预设自动填入推荐地址与适配器，再补上 API Key 即可</div></div>' : '';

    var extra = (adapter.extraFields || []).map(function (f) { return fieldHTML(f, (ep.extra || {})[f.key]); }).join('');
    var mapping = (adapter.mappingFields || []).map(function (f) {
      return '<div class="field"><label>' + esc(f.label) + '</label><input class="input" name="mapping.' + f.key +
        '" value="' + esc((ep.mapping || {})[f.key] || '') + '" placeholder="' + esc(f.placeholder || '') + '"></div>';
    }).join('');
    var mappingBlock = mapping
      ? '<div class="field"><label>字段映射（JSON 点路径）</label><div class="hint">例：data.balance、data.list[0].quota</div></div>' + mapping
      : '';

    var headersVal = Object.keys(ep.headers || {}).length ? JSON.stringify(ep.headers, null, 2) : '';
    var isPlanAdapter = adapter.mode === 'plan';
    var lowLabel = isPlanAdapter ? '窗口已用百分比告警阈值' : '低余量告警阈值';
    var lowHint = isPlanAdapter
      ? '0~100，窗口已用达到该比例时告警；留空默认 85'
      : '按余额数值告警，0 表示不告警';

    return '<form class="form" id="epForm" data-adapter="' + esc(adapter.id) + '" novalidate>' +
      presets +
      '<div class="row-2">' +
        '<div class="field"><label for="f_name">名称</label><input class="input" id="f_name" name="name" value="' + esc(ep.name) + '" placeholder="例如 DeepSeek 生产密钥" required></div>' +
        '<div class="field"><label for="f_adapter">适配器</label><select class="select" id="f_adapter" name="adapter">' +
          Adapters.list().map(function (a) {
            return '<option value="' + a.id + '"' + (a.id === adapter.id ? ' selected' : '') + '>' +
              (a.mode === 'plan' ? '【套餐】' : '') + esc(a.label) + ' · ' + esc(a.region) + '</option>';
          }).join('') + '</select></div>' +
      '</div>' +
      '<div class="field"><label for="f_url">接口地址</label><input class="input" id="f_url" name="url" value="' + esc(ep.url) +
        '" placeholder="' + esc(adapter.sampleUrl || 'https://') + '"><div class="hint">' + esc(adapter.docs || '') + '</div></div>' +
      '<div class="row-2">' +
        '<div class="field"><label for="f_key">API Key</label><div class="pwd"><input class="input" id="f_key" name="apiKey" type="password" autocomplete="off" value="' + esc(ep.apiKey) + '" placeholder="sk-..."><button type="button" class="icon-btn" data-act="toggle-key" aria-label="显示或隐藏密钥">' + I.eye + '</button></div><div class="hint">' +
          (isPlanAdapter ? '套餐接口通常要用「订阅 Key」，与按量 Key 不通用' : '仅保存在本机浏览器，不会上传') + '</div></div>' +
        '<div class="field"><label for="f_low">' + lowLabel + '</label><input class="input" id="f_low" name="lowThreshold" type="number" step="any" value="' + esc(ep.lowThreshold || 0) + '" placeholder="' + (isPlanAdapter ? '85' : '0 表示不告警') + '"><div class="hint">' + lowHint + '</div></div>' +
      '</div>' +
      '<div class="field"><label for="f_headers">额外请求头（JSON，可选）</label><textarea class="textarea" id="f_headers" name="headers" placeholder="JSON 对象，例如 {&quot;X-Api-Version&quot;: &quot;2024-01&quot;}">' + esc(headersVal) + '</textarea></div>' +
      '<div class="field"><label for="f_iv">单独查询间隔（秒，可选）</label><input class="input" id="f_iv" name="interval" type="number" min="1" max="3600" step="1" value="' + esc(ep.interval > 0 ? ep.interval : '') + '" placeholder="留空跟随全局（' + fmtInterval(state.config.interval) + '）"><div class="hint">某个平台限流严格时，只把它调慢，不影响其他接口的刷新频率</div></div>' +
      extra + mappingBlock +
      '<div class="field-error" id="formError" hidden></div>' +
      '<div class="form-actions">' +
        '<button type="button" class="btn line" data-act="cancel-form">取消</button>' +
        '<button type="submit" class="btn ghost" data-submit="save">保存</button>' +
        '<button type="submit" class="btn primary" data-submit="test">保存并测试连通性</button>' +
      '</div>' +
    '</form>';
  }

  function dotColor(st) {
    return st === 'ok' ? 'var(--ok-dot)' : st === 'warn' ? 'var(--warn-dot)' : st === 'error' ? 'var(--err-dot)' : 'var(--muted)';
  }

  function endpointRowHTML(ep) {
    var adapter = Adapters.get(ep.adapter);
    var st = statusOf(ep);
    var mask = ep.apiKey ? ' · 密钥 ' + esc(ep.apiKey.slice(0, 4)) + '••••' : (adapter && adapter.requiresKey ? ' · 未填密钥' : '');
    return '<div class="set-row" data-row="' + ep.id + '">' +
      '<div class="grow">' +
        '<div class="name"><span class="dot" data-dot-for="' + ep.id + '" style="background:' + dotColor(st) + '"></span>' +
          '<span class="nm">' + esc(ep.name) + '</span>' +
          '<span class="badge">' + esc(adapter ? adapter.label : ep.adapter) + '</span>' +
          '<span class="badge">' + (ep.interval > 0 ? '每 ' + fmtInterval(ep.interval) : '每 ' + fmtInterval(state.config.interval)) + '</span>' +
          '<span class="badge" data-state-for="' + ep.id + '">' + (ep.enabled ? (STATE_TEXT[st] || st) : '已停用') + '</span>' +
        '</div>' +
        '<div class="desc">' + esc(ep.url || '(未填写地址)') + mask + '</div>' +
      '</div>' +
      '<div class="row-actions">' +
        '<button class="btn sm line" data-act="test" data-id="' + ep.id + '">测试</button>' +
        '<button class="icon-btn" data-act="edit" data-id="' + ep.id + '" title="编辑" aria-label="编辑">' + I.edit + '</button>' +
        '<button class="icon-btn" data-act="delete" data-id="' + ep.id + '" title="删除" aria-label="删除">' + I.trash + '</button>' +
        '<button class="switch" data-act="toggle" data-id="' + ep.id + '" role="switch" aria-checked="' + ep.enabled + '" aria-label="启用或停用"><i></i></button>' +
      '</div></div>' +
      '<div data-test-for="' + ep.id + '">' + testResultHTML(state.tests[ep.id]) + '</div>';
  }

  /** 面板打开时，状态徽标跟随轮询实时刷新（不整块重渲染，避免打断输入） */
  function refreshSettingsStatus() {
    if (!sheetOpen) return;
    state.config.endpoints.forEach(function (ep) {
      var st = statusOf(ep);
      var badge = $('[data-state-for="' + ep.id + '"]');
      if (badge) {
        badge.className = 'badge state-' + st;
        badge.textContent = ep.enabled ? (STATE_TEXT[st] || st) : '已停用';
      }
      var dot = $('[data-dot-for="' + ep.id + '"]');
      if (dot) dot.style.background = dotColor(st);
    });
  }

  function renderSettings() {
    var body = $('#sheetBody');
    if (!body) return;
    var c = state.config;
    var intervals = [5, 30, 60, 300, 600, 1800];
    var timeouts = [3, 8, 15, 30];
    var themes = [['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']];

    var html =
      '<section>' +
        '<div class="section-title">需要查询的 API 地址<span class="line"></span>' +
          '<button class="btn sm primary" data-act="add-form">' + I.plus + '添加</button></div>' +
        (formState.open ? '<div class="set-card" style="margin-bottom:12px">' + formHTML() + '</div>' : '') +
        '<div class="set-card">' +
          (c.endpoints.length
            ? c.endpoints.map(endpointRowHTML).join('')
            : '<div class="set-row"><div class="grow"><div class="desc">暂无接口，点击右上角「添加」新增</div></div></div>') +
        '</div>' +
      '</section>' +

      '<section>' +
        '<div class="section-title">主题配色<span class="line"></span></div>' +
        '<div class="set-card">' +
          '<div class="palette-grid">' +
            PALETTES.map(function (p) {
              var on = c.palette === p.id;
              return '<button type="button" class="palette" data-act="set-palette" data-v="' + p.id + '" aria-pressed="' + on + '"' +
                ' style="background:' + p.bg + ';color:' + p.text + '">' +
                '<span class="sw">' + p.sw.map(function (x) { return '<i style="background:' + x + '"></i>'; }).join('') + '</span>' +
                '<span class="pname">' + esc(p.name) + '</span>' +
                '<span class="pdesc">' + esc(p.desc) + '</span>' +
                (on ? '<span class="pcheck" style="color:' + p.sw[0] + '">当前使用</span>' : '') +
                '</button>';
            }).join('') +
          '</div>' +
          '<div class="set-row"><div class="grow"><div class="name">深浅模式</div>' +
            '<div class="desc">跟随系统，或强制浅色 / 深色；每套配色都提供深浅两版</div></div>' +
            '<div class="seg">' + themes.map(function (t) {
              return '<button data-act="set-theme" data-v="' + t[0] + '" aria-pressed="' + (c.theme === t[0]) + '">' + t[1] + '</button>';
            }).join('') + '</div></div>' +
        '</div>' +
      '</section>' +

      '<section>' +
        '<div class="section-title">查询设置<span class="line"></span></div>' +
        '<div class="set-card">' +
          '<div class="set-row"><div class="grow"><div class="name">自动查询间隔</div><div class="desc">默认 5 分钟；间隔越短越容易撞平台限流，被限流后该接口会自动退避</div></div>' +
            '<div class="seg">' + intervals.map(function (v) {
              return '<button data-act="set-interval" data-v="' + v + '" aria-pressed="' + (Number(c.interval) === v) + '">' + fmtInterval(v) + '</button>';
            }).join('') + '</div></div>' +
          '<div class="set-row"><div class="grow"><div class="name">单次请求超时</div><div class="desc">超时后会标记为异常并继续下一轮</div></div>' +
            '<div class="seg">' + timeouts.map(function (v) {
              return '<button data-act="set-timeout" data-v="' + v + '" aria-pressed="' + (Number(c.timeout) === v * 1000) + '">' + v + 's</button>';
            }).join('') + '</div></div>' +
          '<div class="set-row"><div class="grow"><div class="name">请求通道</div><div class="desc">' +
            (state.gateway
              ? '同源代理已启用：请求由服务端转发，不受浏览器跨域限制，可直接填真实 API Key'
              : '当前为纯静态环境：浏览器直连第三方 API 会被跨域拦截，需在下方填写代理前缀') +
            '</div></div><span class="badge ' + (state.gateway ? 'state-ok' : 'state-warn') + '">' +
            (state.gateway ? '同源代理' : '浏览器直连') + '</span></div>' +
          '<div class="set-row"><div class="grow"><div class="name">代理前缀</div><div class="desc">留空则使用默认通道；填写后优先走自定义代理，支持 {url} 占位或以 = 结尾</div></div></div>' +
          '<div class="set-row"><input class="input" id="proxyInput" value="' + esc(c.proxy) + '" placeholder="例如 https://my-proxy.example.com/?url="></div>' +
        '</div>' +
      '</section>' +

      '<section>' +
        '<div class="section-title">数据管理<span class="line"></span></div>' +
        '<div class="set-card">' +
          '<div class="set-row"><div class="grow"><div class="name">导出配置</div><div class="desc">下载 JSON（含接口地址与密钥，请妥善保管）</div></div>' +
            '<button class="btn sm line" data-act="export">导出</button></div>' +
          '<div class="set-row"><div class="grow"><div class="name">导入配置</div><div class="desc">从 JSON 文件恢复接口列表</div></div>' +
            '<button class="btn sm line" data-act="import">导入</button>' +
            '<input type="file" id="importFile" accept="application/json,.json" hidden></div>' +
          '<div class="set-row"><div class="grow"><div class="name">恢复默认</div><div class="desc">重置为内置演示数据源，并清空已添加的接口</div></div>' +
            '<button class="btn sm danger" data-act="reset">恢复默认</button></div>' +
        '</div>' +
      '</section>';

    if (body.dataset.sig !== html) { body.innerHTML = html; body.dataset.sig = html; }
    bindSheetInputs();
  }

  function bindSheetInputs() {
    var proxy = $('#proxyInput');
    if (proxy) {
      proxy.addEventListener('change', function () {
        core.updateGlobal({ proxy: proxy.value.trim() });
        toast(proxy.value.trim() ? '代理前缀已保存' : '已取消代理');
      });
    }
    var file = $('#importFile');
    if (file) file.addEventListener('change', onImportFile);
    var adapterSel = $('#f_adapter');
    if (adapterSel) {
      adapterSel.addEventListener('change', function () {
        syncFormDraft();
        var draft = formState.draft || {};
        draft.adapter = adapterSel.value;
        var a = Adapters.get(draft.adapter);
        if (a && !draft.url) draft.url = a.sampleUrl || '';
        formState.draft = draft;
        formState.editingId = draft.id || null;
        bodyRerender();
      });
    }
    var form = $('#epForm');
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var submitter = e.submitter || form.querySelector('[data-submit]');
        saveForm(submitter && submitter.dataset.submit === 'test');
      });
    }
  }
  function bodyRerender() {
    var body = $('#sheetBody');
    if (body) { body.dataset.sig = ''; renderSettings(); }
  }

  /** 切换适配器前把已填内容暂存，避免重渲染丢失 */
  function syncFormDraft() {
    var form = $('#epForm');
    if (!form) return;
    var draft = readForm(form);
    draft.id = formState.editingId;
    formState.draft = draft;
  }

  function readForm(form) {
    var out = {
      name: (form.elements.name.value || '').trim(),
      url: (form.elements.url.value || '').trim(),
      adapter: form.elements.adapter.value,
      apiKey: (form.elements.apiKey.value || '').trim(),
      lowThreshold: Number(form.elements.lowThreshold.value) || 0,
      interval: Number(form.elements.interval && form.elements.interval.value) > 0
        ? Math.max(1, Math.min(3600, Number(form.elements.interval.value))) : 0,
      headers: {},
      extra: {},
      mapping: {}
    };
    var hv = (form.elements.headers.value || '').trim();
    if (hv) {
      try {
        var parsed = JSON.parse(hv);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.headers = parsed;
        else throw new Error('需为 JSON 对象');
      } catch (e) {
        out.headersError = '额外请求头不是合法 JSON 对象：' + e.message;
      }
    }
    $$('[name^="extra."]', form).forEach(function (el) {
      var k = el.name.slice(6);
      out.extra[k] = el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value;
    });
    $$('[name^="mapping."]', form).forEach(function (el) {
      var k = el.name.slice(8);
      if (el.value.trim()) out.mapping[k] = el.value.trim();
    });
    return out;
  }

  function saveForm(alsoTest) {
    var form = $('#epForm');
    if (!form) return;
    var data = readForm(form);
    var errEl = $('#formError');
    function fail(msg) { errEl.hidden = false; errEl.textContent = msg; }

    if (!data.name) return fail('请填写名称');
    var adapter = Adapters.get(data.adapter);
    if (!adapter) return fail('请选择适配器');
    if (!adapter.offline && !/^https?:\/\//i.test(data.url)) return fail('接口地址需以 http:// 或 https:// 开头');
    if (data.headersError) return fail(data.headersError);

    var ep = {
      id: formState.editingId || core.uid(),
      name: data.name,
      url: adapter.offline ? (data.url || 'mock://' + data.name) : data.url,
      adapter: data.adapter,
      apiKey: data.apiKey,
      enabled: true,
      lowThreshold: data.lowThreshold,
      interval: data.interval,
      headers: data.headers,
      extra: data.extra,
      mapping: data.mapping
    };
    if (formState.editingId) {
      var old = state.config.endpoints.filter(function (e) { return e.id === formState.editingId; })[0];
      if (old) ep.enabled = old.enabled;
    }
    formState.open = false;
    formState.editingId = null;
    formState.draft = null;
    core.upsertEndpoint(ep);
    bodyRerender();
    toast(alsoTest ? '已保存，正在测试连通性…' : '已保存：' + ep.name);
    if (alsoTest) runTest(ep.id, true);
  }

  function runTest(id, scroll) {
    var ep = state.config.endpoints.filter(function (e) { return e.id === id; })[0];
    if (!ep) return;
    state.tests[id] = { id: id, pending: true, steps: [], ok: false, summary: '' };
    renderTest(id);
    if (refs[id]) refs[id].testBtn.classList.add('spin');
    core.testEndpoint(ep).then(function (res) {
      if (refs[id]) refs[id].testBtn.classList.remove('spin');
      if (res.ok) toast('连通性正常：' + ep.name);
      else toast('连通性异常：' + ep.name + '（' + (res.error ? res.error.title : '未知') + '）', 'err');
      if (scroll) {
        var row = $('[data-row="' + id + '"]');
        if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    });
  }

  function openFormFor(id) {
    formState.open = true;
    formState.editingId = id || null;
    formState.draft = null;
    if (!sheetOpen) openSheet();
    bodyRerender();
    var form = $('#epForm');
    if (form) form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /* ---------------- 导入导出 ---------------- */
  function exportConfig() {
    var blob = new Blob([JSON.stringify(state.config, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'tokey-monitor-config-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    toast('配置已导出');
  }
  function onImportFile(e) {
    var f = e.target.files && e.target.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var cfg = JSON.parse(String(reader.result));
        if (!cfg || !Array.isArray(cfg.endpoints)) throw new Error('文件缺少 endpoints 数组');
        state.config.endpoints = cfg.endpoints.map(function (x) {
          return {
            id: x.id || core.uid(), name: x.name || '未命名', url: x.url || '',
            adapter: Adapters.get(x.adapter) ? x.adapter : 'custom',
            apiKey: x.apiKey || '', enabled: x.enabled !== false,
            lowThreshold: Number(x.lowThreshold) || 0,
            interval: Number(x.interval) > 0 ? Math.max(1, Math.min(3600, Number(x.interval))) : 0,
            headers: x.headers || {}, extra: x.extra || {}, mapping: x.mapping || {}
          };
        });
        ['interval', 'timeout', 'proxy', 'theme', 'palette'].forEach(function (k) { if (cfg[k] !== undefined) state.config[k] = cfg[k]; });
        state.runtime = {}; state.tests = {};
        core.save();
        core.emit('config', { reason: 'import' });
        core.refreshNow();
        toast('已导入 ' + state.config.endpoints.length + ' 个接口');
      } catch (err) {
        toast('导入失败：' + err.message, 'err');
      }
      e.target.value = '';
    };
    reader.readAsText(f);
  }

  /* ---------------- 事件委托 ---------------- */
  function findEp(id) {
    return state.config.endpoints.filter(function (e) { return e.id === id; })[0];
  }

  function onClick(e) {
    var t = e.target.closest('[data-act]');
    if (!t) return;
    var act = t.dataset.act;
    var id = t.dataset.id;

    switch (act) {
      case 'open-settings': openSheet(); break;
      case 'close-settings': closeSheet(); break;
      case 'refresh': core.refreshNow(); toast('已触发立即查询'); break;
      case 'toggle-pause':
        core.setPaused(!state.paused);
        toast(state.paused ? '已暂停自动查询' : '已恢复自动查询');
        break;
      case 'filter':
        state.filter = t.dataset.filter;
        renderFilters(); renderGrid();
        break;
      case 'test':
        runTest(id || (t.closest('.card') && t.closest('.card').dataset.id), false);
        break;
      case 'edit':
        var eid = id || (t.closest('.card') && t.closest('.card').dataset.id);
        openFormFor(eid);
        break;
      case 'add-form':
        formState.open = true; formState.editingId = null; formState.draft = null;
        bodyRerender();
        var f = $('#epForm'); if (f) f.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        break;
      case 'cancel-form':
        formState.open = false; formState.editingId = null; formState.draft = null;
        bodyRerender();
        break;
      case 'preset':
        var a = Adapters.get(t.dataset.adapter);
        if (a) {
          formState.draft = { name: a.label, url: a.sampleUrl || '', adapter: a.id, apiKey: '', lowThreshold: 0, interval: 0, headers: {}, extra: {}, mapping: {} };
          formState.editingId = null;
          bodyRerender();
        }
        break;
      case 'toggle-key':
        var input = $('#f_key');
        if (input) {
          input.type = input.type === 'password' ? 'text' : 'password';
          t.innerHTML = input.type === 'password' ? I.eye : I.eyeOff;
        }
        break;
      case 'toggle':
        core.toggleEndpoint(id, t.getAttribute('aria-checked') !== 'true');
        break;
      case 'delete':
        if (pendingDelete === id) {
          pendingDelete = null;
          var name = (findEp(id) || {}).name || '';
          core.removeEndpoint(id);
          bodyRerender();
          toast('已删除：' + name);
        } else {
          pendingDelete = id;
          t.classList.add('btn', 'danger', 'sm');
          t.innerHTML = '确认删除';
          t.style.width = 'auto';
          setTimeout(function () {
            if (pendingDelete === id) { pendingDelete = null; bodyRerender(); }
          }, 3200);
        }
        break;
      case 'set-interval':
        core.updateGlobal({ interval: Number(t.dataset.v) });
        toast('查询间隔已设为 ' + fmtInterval(t.dataset.v));
        bodyRerender();
        break;
      case 'set-timeout':
        core.updateGlobal({ timeout: Number(t.dataset.v) * 1000 });
        toast('超时已设为 ' + t.dataset.v + ' 秒');
        bodyRerender();
        break;
      case 'set-theme':
        core.updateGlobal({ theme: t.dataset.v });
        applyTheme();
        bodyRerender();
        break;
      case 'set-palette':
        var np = paletteById(t.dataset.v);
        if (np) {
          core.updateGlobal({ palette: np.id });
          applyTheme();
          bodyRerender();
          toast('已切换配色：' + np.name);
        }
        break;
      case 'export': exportConfig(); break;
      case 'import': var fi = $('#importFile'); if (fi) fi.click(); break;
      case 'reset':
        if (t.dataset.armed) {
          core.resetAll();
          formState.open = false; formState.editingId = null;
          bodyRerender();
          toast('已恢复默认配置');
        } else {
          t.dataset.armed = '1';
          t.textContent = '确认恢复';
          setTimeout(function () { if (t.isConnected) { delete t.dataset.armed; t.textContent = '恢复默认'; } }, 3200);
        }
        break;
    }
  }

  /* ---------------- 浮层手势：下滑关闭（移动端） ---------------- */
  function bindSheetGesture() {
    var sheet = $('#sheetPanel');
    var head = $('#sheetHead');
    if (!sheet || !head) return;
    var startY = 0, curY = 0, dragging = false;
    head.addEventListener('pointerdown', function (e) {
      if (window.innerWidth > 720) return;
      if (e.target.closest('button')) return;
      dragging = true; startY = e.clientY; curY = 0;
      sheet.classList.add('dragging');
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      curY = Math.max(0, e.clientY - startY);
      sheet.style.transform = 'translateY(' + curY + 'px)';
    });
    function end() {
      if (!dragging) return;
      dragging = false;
      sheet.classList.remove('dragging');
      sheet.style.transform = '';
      if (curY > 110) closeSheet();
    }
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
  }

  function applyTheme() {
    var el = document.documentElement;
    var p = paletteById(state.config.palette);
    if (!p) { p = PALETTES[0]; state.config.palette = p.id; }
    el.setAttribute('data-theme', state.config.theme || 'auto');
    el.setAttribute('data-palette', p.id);
  }

  /* ---------------- 顶栏状态 ---------------- */
  function renderTop() {
    var live = $('#live');
    var btn = $('#btnPause');
    var sub = $('#brandSub');
    if (!live) return;
    live.setAttribute('data-state', state.paused ? 'paused' : 'running');
    btn.innerHTML = state.paused ? I.play + '恢复' : I.pause + '暂停';
    btn.setAttribute('data-act', 'toggle-pause');
    sub.textContent = '实时监控 · 每 ' + fmtInterval(state.config.interval) + '自动查询' +
      (state.config.proxy ? ' · 经自定义代理' : (state.gateway ? ' · 经同源代理' : ''));
  }

  /* ---------------- 初始化 ---------------- */
  function init() {
    applyTheme();
    var logo = $('#logo'); if (logo) logo.innerHTML = I.logo;
    var setBtn = $('#btnSettings'); if (setBtn) setBtn.innerHTML = I.settings + '设置';
    var refBtn = $('#btnRefresh'); if (refBtn) refBtn.innerHTML = I.refresh + '立即刷新';
    var closeBtn = $('#btnCloseSheet'); if (closeBtn) closeBtn.innerHTML = I.close;

    document.addEventListener('click', onClick);
    $('#scrim').addEventListener('click', closeSheet);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && sheetOpen) closeSheet();
    });
    bindSheetGesture();

    core.on('endpoint', function () {
      renderGrid(); renderSummary(); renderFilters(); refreshSettingsStatus();
    });
    core.on('endpoint-loading', function (id) { if (refs[id]) refs[id].root.classList.add('is-loading'); });
    core.on('config', function () {
      applyTheme();
      renderTop(); renderGrid(); renderSummary(); renderFilters();
      if (sheetOpen) bodyRerender();
    });
    core.on('test', function (res) { renderTest(res.id); });
    core.on('pause', function () { renderTop(); });
    core.on('tick', function (p) {
      var meta = $('#tickMeta');
      if (meta) meta.textContent = '第 ' + p.seq + ' 轮查询 · ' + (p.count || 0) + ' 个接口 · ' + fmtClock(Date.now());
      var btn = $('#btnRefresh'); if (btn) btn.classList.add('spin');
    });
    core.on('tick-done', function () {
      var btn = $('#btnRefresh'); if (btn) btn.classList.remove('spin');
    });

    renderTop();
    renderFilters();
    renderGrid();
    renderSummary();

    // 相对时间每秒刷新一次
    setInterval(function () {
      state.config.endpoints.forEach(function (ep) {
        var r = refs[ep.id];
        var rt = state.runtime[ep.id];
        if (!r || !rt) return;
        r.updRel.textContent = rt.lastOk ? fmtRel(rt.lastOk) : (rt.lastAttempt ? '尝试于 ' + fmtRel(rt.lastAttempt) : '尚未查询');
        // 限流退避倒计时：每秒走一格，到点后重绘卡片撤掉退避提示
        var cd = r.alert.querySelector('.alert-backoff');
        if (cd) {
          var left = Math.ceil((Number(cd.dataset.until) - Date.now()) / 1000);
          if (left <= 0) updateCard(ep);
          else cd.querySelector('.cd').textContent = left;
        }
      });
    }, 1000);

    window.addEventListener('resize', function () { renderGrid(); });
  }

  TOKEY.ui = {
    init: init, toast: toast, openSheet: openSheet, closeSheet: closeSheet,
    renderGrid: renderGrid, renderSummary: renderSummary, renderTop: renderTop,
    applyTheme: applyTheme
  };
})(typeof window !== 'undefined' ? window : globalThis);
