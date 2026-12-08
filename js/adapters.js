/* ==========================================================================
   混元ToKen监控平台 · 查询接口适配器注册表
   --------------------------------------------------------------------------
   设计目标：把「各家 AI 平台的余量/用量接口」抽象成统一契约，
   页面只认归一化结果，新增一家平台 = 新增一个 adapter 对象，UI 零改动。

   适配器契约：
     id / label / region / requiresKey / docs / sampleUrl
     extraFields[]   —— 该适配器专属配置项（设置面板自动渲染表单）
     mappingFields[] —— 仅 custom 适配器使用，声明 JSON 路径映射项
     build(cfg)      —— 返回请求数组 [{url, method, headers, body}]
     parse(results)  —— results 与 build 一一对应，元素为
                        {ok, status, json, text, latency}
                        返回归一化数据；失败抛 TOKEY.AdapterError
     offline + simulate(cfg, id) —— 内置演示数据源，无网络请求

   归一化数据（Normalized）：
     { balance, total, used, currency, tokensTotal, tokensPrompt, tokensCompletion, meta[] }
     数值缺失用 null 表示，UI 会自适应降级展示。
   ========================================================================== */
(function (global) {
  'use strict';
  var TOKEY = (global.TOKEY = global.TOKEY || {});

  /* ---------------- 工具函数 ---------------- */
  function AdapterError(code, title, detail, hint) {
    var e = new Error(title + (detail ? '：' + detail : ''));
    e.name = 'AdapterError';
    e.code = code; e.title = title; e.detail = detail || ''; e.hint = hint || '';
    e.isAdapterError = true;
    return e;
  }
  TOKEY.AdapterError = AdapterError;

  /** 支持 a.b[0].c 形式的路径取值 */
  function pick(obj, path) {
    if (!path || obj === null || obj === undefined) return undefined;
    var parts = String(path).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }
  function toNum(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }
  function pickNum(obj, paths) {
    for (var i = 0; i < paths.length; i++) {
      var n = toNum(pick(obj, paths[i]));
      if (n !== null) return n;
    }
    return null;
  }
  function pickAny(obj, paths) {
    for (var i = 0; i < paths.length; i++) {
      var v = pick(obj, paths[i]);
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  }
  /** 把任意字段安全转成「可显示的文本」：对象 / 数组不再被 String() 成 [object Object] */
  var TEXT_KEYS = ['name', 'label', 'title', 'text', 'zh', 'cn', 'en', 'value',
    'display_name', 'displayName', 'desc', 'description', 'code', 'key', 'id'];
  function toText(v, depth) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number') return isFinite(v) ? String(v) : '';
    if (typeof v === 'boolean') return String(v);
    if (typeof v === 'object' && (depth || 0) < 2) {
      if (Array.isArray(v)) {
        for (var a = 0; a < v.length; a++) {
          var as = toText(v[a], (depth || 0) + 1);
          if (as) return as;
        }
        return '';
      }
      for (var i = 0; i < TEXT_KEYS.length; i++) {
        var s = toText(v[TEXT_KEYS[i]], (depth || 0) + 1);
        if (s) return s;
      }
    }
    return '';
  }
  /** 只取「文本型」字段：对象字段会被跳过，避免把结构体当标签用 */
  function pickText(obj, paths) {
    for (var i = 0; i < paths.length; i++) {
      var s = toText(pick(obj, paths[i]));
      if (s) return s;
    }
    return '';
  }
  function joinUrl(base, path) {
    if (!path) return base;
    if (/^https?:\/\//i.test(path)) return path;
    return String(base || '').replace(/\/+$/, '') + '/' + String(path).replace(/^\/+/, '');
  }
  function ymd(offsetDays) {
    var d = new Date(Date.now() - (offsetDays || 0) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  function bearer(cfg) {
    return cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {};
  }
  function userHeaders(cfg) {
    var h = {};
    try {
      var extra = cfg.headers || {};
      Object.keys(extra).forEach(function (k) { if (extra[k] !== '') h[k] = String(extra[k]); });
    } catch (e) { /* ignore */ }
    return h;
  }
  function merge() {
    var out = {};
    for (var i = 0; i < arguments.length; i++) {
      var src = arguments[i] || {};
      Object.keys(src).forEach(function (k) { out[k] = src[k]; });
    }
    return out;
  }
  function schemaError(what, sample) {
    return AdapterError(
      'SCHEMA',
      '返回格式不匹配',
      '未在响应中找到「' + what + '」字段',
      '请核对该平台的接口版本，或改用「自定义 JSON 映射」适配器手动指定字段路径' +
        (sample ? '；响应片段：' + sample : '')
    );
  }
  function snippet(json) {
    try { return JSON.stringify(json).slice(0, 180); } catch (e) { return ''; }
  }
  /** 提取各家通用的错误消息字段 */
  function errMessage(json) {
    if (!json) return '';
    return String(
      pickAny(json, ['error.message', 'error', 'message', 'msg', 'detail', 'err.msg', 'data.message']) || ''
    ).slice(0, 200);
  }

  /* ---------------- 订阅套餐（Token Plan）通用工具 ----------------
     套餐制与按量余额是两套口径：套餐看的是「窗口内配额 + 重置时间」，
     而不是「账户里还剩多少钱」。归一化成 windows[]，UI 只认这个结构。 */

  /** 时间戳归一化：秒 / 毫秒 / ISO 字符串 / "YYYY-MM-DD HH:mm:ss" 都接受 */
  function toMs(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' || /^\d+$/.test(String(v).trim())) {
      var n = Number(v);
      if (!isFinite(n) || n <= 0) return null;
      return n < 1e11 ? n * 1000 : n;          // 10 位是秒，13 位是毫秒
    }
    var s = String(v).trim();
    var t = Date.parse(s);
    if (isFinite(t)) return t;
    // 兼容 "2026-12-12 23:59:59"（Safari / 部分引擎不认带空格的写法）与 "2026/12/12 23:59:59"
    var m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
    if (m) {
      var ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
      // 无时区信息时按东八区解释（国内平台普遍用本地时间）
      return ms - 8 * 3600000;
    }
    return null;
  }

  /** 由窗口跨度推导可读名称 */
  function spanLabel(ms) {
    if (!ms || ms <= 0) return '';
    var h = ms / 3600000;
    if (h < 1) return Math.max(1, Math.round(ms / 60000)) + ' 分钟窗口';
    if (h < 36) return (Math.round(h * 10) / 10) + ' 小时窗口';
    return Math.round(ms / 86400000) + ' 天窗口';
  }

  /** 统一窗口结构：缺的字段互相补全，补不出来就留 null 让 UI 降级 */
  function mkWindow(o) {
    var total = o.total === undefined ? null : o.total;
    var used = o.used === undefined ? null : o.used;
    var remaining = o.remaining === undefined ? null : o.remaining;
    if (remaining === null && total !== null && used !== null) remaining = +(total - used).toFixed(6);
    if (used === null && total !== null && remaining !== null) used = +(total - remaining).toFixed(6);
    if (total === null && used !== null && remaining !== null) total = +(used + remaining).toFixed(6);
    var pct = o.percentUsed === undefined ? null : o.percentUsed;
    if (pct === null && total > 0 && used !== null) pct = used / total * 100;
    return {
      id: o.id || 'w',
      label: toText(o.label) || '额度窗口',
      spanMs: o.spanMs || null,
      total: total, used: used, remaining: remaining,
      percentUsed: pct === null ? null : Math.max(0, Math.min(100, pct)),
      unit: toText(o.unit),
      startAt: o.startAt || null,
      resetAt: o.resetAt || null,
      resetText: toText(o.resetText),
      note: toText(o.note),
      unlimited: !!o.unlimited,     // MiniMax status=3：该窗口无限制
      exhausted: !!o.exhausted      // MiniMax status=2：该窗口已用尽
    };
  }

  /** 通用窗口读取：各家字段名不同，按候选列表依次尝试 */
  function readGenericWindow(w, id, unit) {
    var total = pickNum(w, ['total', 'limit', 'quota', 'usage', 'total_count', 'max', 'allowance',
      'total_credits', 'totalCredits', 'total_quota', 'totalQuota', 'total_amount', 'totalAmount',
      'total_tokens', 'totalTokens', 'credits_total', 'quota_total', 'hard_limit', 'hardLimit',
      'daily_cost_limit_usd']);   // AMD Token Factory：字段名带 _usd，但单位是 pts 而非美元
    var used = pickNum(w, ['used', 'currentValue', 'current_value', 'usage_count', 'consumed', 'used_count',
      'used_credits', 'usedCredits', 'used_quota', 'usedQuota', 'used_amount', 'usedAmount',
      'used_tokens', 'usedTokens', 'credits_used', 'quota_used', 'consumed_credits',
      'daily_cost_used_usd']);
    var remaining = pickNum(w, ['remaining', 'remain', 'left', 'available', 'remaining_count', 'rest',
      'remaining_credits', 'remainingCredits', 'remain_credits', 'remaining_quota', 'remainingQuota',
      'remaining_tokens', 'remainingTokens', 'credits_remaining', 'quota_remaining', 'balance_credits',
      'daily_cost_remaining_usd']);
    var pct = pickNum(w, ['percent', 'percentage', 'used_percent', 'usedPercent', 'percent_used',
      'used_percentage', 'usage_percent', 'usagePercent']);
    var remPct = pickNum(w, ['remaining_percent', 'remain_percent', 'remainingPercent', 'remainPercent']);
    if (pct === null && remPct !== null) pct = 100 - remPct;
    var resetAt = toMs(pickAny(w, ['resetAt', 'resetsAt', 'resets_at', 'reset_at', 'reset_at_ms',
      'nextResetTime', 'next_reset_time', 'end_time', 'endTime', 'end_at', 'endAt',
      'expires_at_ms', 'expiresAt', 'expires_at', 'period_end', 'periodEnd', 'valid_until',
      'daily_reset_at', 'daily_reset_epoch']));
    var startAt = toMs(pickAny(w, ['startAt', 'start_time', 'startTime', 'window_start',
      'start_at', 'period_start', 'periodStart', 'begin_time', 'beginAt']));
    var spanMs = (startAt && resetAt && resetAt > startAt) ? resetAt - startAt : null;
    return mkWindow({
      id: id, label: spanLabel(spanMs) || '额度窗口', spanMs: spanMs,
      total: total, used: used, remaining: remaining, percentUsed: pct,
      unit: unit || '', startAt: startAt, resetAt: resetAt
    });
  }

  function fmtDate(ms) {
    if (!ms) return '';
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function titleCase(s) { return s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : ''; }

  var TYPE_UNIT = { CREDIT_LIMIT: '积分', TOKENS_LIMIT: 'Token', TIME_LIMIT: '次', REQUEST_LIMIT: '次' };

  /* ---------------- 适配器定义 ---------------- */
  var registry = {};
  function define(a) { registry[a.id] = a; return a; }

  /* 1. 内置演示数据源：无网络依赖，用于验证页面能力与异常态 */
  var mockState = {};
  define({
    id: 'mock',
    label: '内置演示',
    region: '本地',
    requiresKey: false,
    offline: true,
    docs: '不发起任何网络请求，由本地模拟消耗曲线、充值与故障，用于演示页面能力。',
    sampleUrl: 'mock://demo',
    extraFields: [{
      key: 'mockFault', label: '故障模拟', type: 'select',
      options: [['none', '无（正常）'], ['429', '429 触发限流'], ['401', '401 鉴权失败'],
                ['timeout', '请求超时'], ['cors', '跨域被拦截'], ['schema', '返回格式不匹配']]
    }],
    build: function () { return []; },
    simulate: function (cfg, id) {
      var fault = (cfg.extra && cfg.extra.mockFault) || 'none';
      var st = mockState[id] || (mockState[id] = { used: 18.6, total: 100, tokens: 1284000, last: 0 });
      var now = Date.now();
      var dt = st.last ? Math.min(60, (now - st.last) / 1000) : 5;
      st.last = now;

      if (fault === '429') return { ok: false, error: { code: 'HTTP_429', title: '触发限流', detail: 'HTTP 429 Too Many Requests：平台限流，建议降低查询频率', hint: '可在设置中把轮询间隔调大，或稍后重试' } };
      if (fault === '401') return { ok: false, error: { code: 'HTTP_401', title: '密钥无效或未授权', detail: 'HTTP 401 Unauthorized：API Key 缺失、过期或无权限', hint: '在设置中检查 API Key 是否正确' } };
      if (fault === 'timeout') return { ok: false, error: { code: 'TIMEOUT', title: '请求超时', detail: '超过设定超时时间未收到响应', hint: '检查网络连通性，或在设置中调大超时时间' } };
      if (fault === 'cors') return { ok: false, error: { code: 'CORS', title: '跨域被拦截', detail: '浏览器阻止了跨域请求，且目标服务器未返回 CORS 头', hint: '在设置中配置「代理前缀」，或改用同源后端转发' } };
      if (fault === 'schema') return { ok: false, error: { code: 'SCHEMA', title: '返回格式不匹配', detail: '未在响应中找到「可用余量」字段', hint: '请核对该平台的接口版本，或改用「自定义 JSON 映射」适配器' } };

      var rate = 0.0015 + Math.random() * 0.011;            // 每秒消耗
      st.used = Math.min(st.total, st.used + rate * dt);
      st.tokens += Math.round((900 + Math.random() * 2600) * dt);
      var recharged = false;
      if (st.used > st.total * 0.93) { st.total += 50; st.used = 12; recharged = true; }
      return {
        ok: true,
        latency: 60 + Math.round(Math.random() * 90),
        data: {
          balance: +(st.total - st.used).toFixed(4),
          total: st.total,
          used: +st.used.toFixed(4),
          currency: '混元ToKen',
          tokensTotal: st.tokens,
          meta: [{ k: '模拟状态', v: recharged ? '刚刚充值 +50' : '运行中' }]
        }
      };
    }
  });

  /* 2. DeepSeek（国内） */
  define({
    id: 'deepseek',
    label: 'DeepSeek',
    region: '国内',
    requiresKey: true,
    docs: 'GET {base}/user/balance，Authorization: Bearer <key>。返回 balance_infos[].total_balance。',
    sampleUrl: 'https://api.deepseek.com',
    build: function (cfg) {
      return [{ url: joinUrl(cfg.url, '/user/balance'), method: 'GET', headers: merge(userHeaders(cfg), bearer(cfg)) }];
    },
    parse: function (rs) {
      var j = rs[0].json;
      var info = (j && j.balance_infos && j.balance_infos[0]) || null;
      if (!info) throw schemaError('可用余量 balance_infos[0].total_balance', snippet(j));
      var bal = toNum(info.total_balance);
      if (bal === null) throw schemaError('可用余量 balance_infos[0].total_balance', snippet(j));
      var granted = toNum(info.granted_balance), topped = toNum(info.topped_up_balance);
      var total = (granted !== null || topped !== null) ? (granted || 0) + (topped || 0) : null;
      return {
        balance: bal,
        total: total && total >= bal ? total : null,
        used: total && total >= bal ? +(total - bal).toFixed(6) : null,
        currency: info.currency || 'CNY',
        meta: [
          { k: '赠送额度', v: granted },
          { k: '充值额度', v: topped },
          { k: '可用状态', v: j.is_available === false ? '不可用' : '正常' }
        ]
      };
    }
  });

  /* 3. Moonshot / Kimi（国内） */
  define({
    id: 'moonshot',
    label: 'Moonshot（Kimi）',
    region: '国内',
    requiresKey: true,
    docs: 'GET {base}/v1/users/me/balance，返回 data.available_balance / voucher_balance / cash_balance。',
    sampleUrl: 'https://api.moonshot.cn',
    build: function (cfg) {
      return [{ url: joinUrl(cfg.url, '/v1/users/me/balance'), method: 'GET', headers: merge(userHeaders(cfg), bearer(cfg)) }];
    },
    parse: function (rs) {
      var j = rs[0].json, d = (j && j.data) || null;
      if (!d) throw schemaError('data.available_balance', snippet(j));
      var bal = toNum(d.available_balance);
      if (bal === null) throw schemaError('data.available_balance', snippet(j));
      var voucher = toNum(d.voucher_balance), cash = toNum(d.cash_balance);
      return {
        balance: bal, total: null, used: null, currency: 'CNY',
        meta: [{ k: '赠金', v: voucher }, { k: '现金', v: cash }]
      };
    }
  });

  /* 4. SiliconFlow 硅基流动（国内） */
  define({
    id: 'siliconflow',
    label: 'SiliconFlow（硅基流动）',
    region: '国内',
    requiresKey: true,
    docs: 'GET {base}/v1/user/info，返回 data.balance（可用）/ totalBalance（总额）/ chargeBalance（充值）。',
    sampleUrl: 'https://api.siliconflow.cn',
    build: function (cfg) {
      return [{ url: joinUrl(cfg.url, '/v1/user/info'), method: 'GET', headers: merge(userHeaders(cfg), bearer(cfg)) }];
    },
    parse: function (rs) {
      var j = rs[0].json, d = (j && j.data) || null;
      if (!d) throw schemaError('data.balance', snippet(j));
      var bal = pickNum(d, ['balance']);
      if (bal === null) throw schemaError('data.balance', snippet(j));
      var total = pickNum(d, ['totalBalance', 'total_balance']);
      return {
        balance: bal, total: total,
        used: total !== null ? +(total - bal).toFixed(6) : null,
        currency: 'CNY',
        meta: [{ k: '充值余额', v: toNum(d.chargeBalance) }]
      };
    }
  });

  /* 5. OpenRouter（海外） */
  define({
    id: 'openrouter',
    label: 'OpenRouter',
    region: '海外',
    requiresKey: true,
    docs: 'GET {base}/api/v1/credits，返回 data.total_credits 与 data.total_usage（USD）。',
    sampleUrl: 'https://openrouter.ai',
    build: function (cfg) {
      return [{ url: joinUrl(cfg.url, '/api/v1/credits'), method: 'GET', headers: merge(userHeaders(cfg), bearer(cfg)) }];
    },
    parse: function (rs) {
      var j = rs[0].json, d = (j && j.data) || null;
      if (!d) throw schemaError('data.total_credits', snippet(j));
      var total = toNum(d.total_credits), used = toNum(d.total_usage);
      if (total === null || used === null) throw schemaError('data.total_credits / data.total_usage', snippet(j));
      return {
        balance: +(total - used).toFixed(6), total: total, used: used, currency: 'USD',
        meta: []
      };
    }
  });

  /* 6. OpenAI 及其兼容中转（billing 旧接口） */
  define({
    id: 'openai-billing',
    label: 'OpenAI / 兼容中转（billing）',
    region: '海外',
    requiresKey: true,
    docs: 'GET {base}/v1/dashboard/billing/subscription + /v1/dashboard/billing/usage。' +
          '注：OpenAI 官方已逐步下线该接口，多数中转站仍可用；官方账号建议改用自定义映射或 Usage API。',
    sampleUrl: 'https://api.openai.com',
    extraFields: [{ key: 'windowDays', label: '用量统计窗口（天）', type: 'number', placeholder: '30' }],
    build: function (cfg) {
      var days = toNum(cfg.extra && cfg.extra.windowDays) || 30;
      var h = merge(userHeaders(cfg), bearer(cfg));
      return [
        { url: joinUrl(cfg.url, '/v1/dashboard/billing/subscription'), method: 'GET', headers: h },
        { url: joinUrl(cfg.url, '/v1/dashboard/billing/usage?start_date=' + ymd(days) + '&end_date=' + ymd(0)), method: 'GET', headers: h }
      ];
    },
    parse: function (rs) {
      var sub = rs[0].json, use = rs[1].json;
      if (!sub) throw schemaError('订阅额度 hard_limit_usd', '');
      var limit = pickNum(sub, ['hard_limit_usd', 'system_hard_limit_usd', 'soft_limit_usd']);
      if (limit === null) throw schemaError('订阅额度 hard_limit_usd', snippet(sub));
      var usageCents = use ? pickNum(use, ['total_usage']) : null;
      var used = usageCents !== null ? +(usageCents / 100).toFixed(6) : null;
      return {
        balance: used !== null ? +(limit - used).toFixed(6) : limit,
        total: limit, used: used, currency: 'USD',
        meta: [{ k: '到期时间', v: sub.access_until ? new Date(sub.access_until * 1000).toLocaleDateString('zh-CN') : null }]
      };
    }
  });

  /* 7. One API / New API 中转站（国内外自建网关通用） */
  define({
    id: 'oneapi',
    label: 'One API / New API 中转',
    region: '通用',
    requiresKey: true,
    docs: 'GET {base}/api/user/self。返回 data.quota / used_quota（单位 500000 = 1 USD）。New API 需额外传 New-Api-User。',
    sampleUrl: 'https://your-relay.example.com',
    extraFields: [{ key: 'userId', label: 'New-Api-User（用户 ID，部分站点必填）', placeholder: '例如 1' }],
    build: function (cfg) {
      var h = merge(userHeaders(cfg), bearer(cfg));
      var uid = cfg.extra && cfg.extra.userId;
      if (uid) h['New-Api-User'] = String(uid);
      return [{ url: joinUrl(cfg.url, '/api/user/self'), method: 'GET', headers: h }];
    },
    parse: function (rs) {
      var j = rs[0].json;
      if (!j) throw schemaError('data.quota', '');
      if (j.success === false) throw AdapterError('SCHEMA', '接口返回业务失败', errMessage(j) || 'success=false', '检查令牌权限与 New-Api-User 是否正确');
      var d = j.data || j;
      var quota = pickNum(d, ['quota', 'remain_quota', 'balance']);
      var used = pickNum(d, ['used_quota', 'used']);
      if (quota === null && used === null) throw schemaError('data.quota / data.used_quota', snippet(j));
      var UNIT = 500000;
      var bal = quota !== null ? +(quota / UNIT).toFixed(6) : null;
      var usedUsd = used !== null ? +(used / UNIT).toFixed(6) : null;
      return {
        balance: bal,
        total: bal !== null && usedUsd !== null ? +(bal + usedUsd).toFixed(6) : null,
        used: usedUsd,
        currency: 'USD',
        meta: [
          { k: '账号', v: d.username || d.display_name || null },
          { k: '分组', v: d.group || null },
          { k: '额度', v: d.unlimited_quota ? '不限额' : null }
        ]
      };
    }
  });

  /* 7b. AMD Token Factory（国内 Radeon Cloud · 每日额度池）
      注意：字段名带 _usd，但官方说明是 Token Factory 积分（pts），不是美元、不扣钱。
      国际站 Token Lab 没有对应的余额接口，只能从推理响应头读取，本适配器不支持。 */
  define({
    id: 'amd-token-factory',
    label: 'AMD Token Factory（每日额度）',
    region: '国内',
    requiresKey: true,
    docs: 'GET https://developer.amd.com.cn/radeon/api/v1/usage，Authorization: Bearer rc-你的Key。' +
          '返回每日额度（daily_cost_*，字段名带 _usd 但单位是 pts）、今日 Token 用量与下次重置时间。' +
          '该接口只读、免费、不消耗额度；字段名虽叫 _usd，实际不是美元。' +
          '国际站 Token Lab 无公开余额接口，本适配器仅适用于国内站。',
    sampleUrl: 'https://developer.amd.com.cn',
    extraFields: [
      { key: 'path', label: '请求路径', placeholder: '/radeon/api/v1/usage' }
    ],
    build: function (cfg) {
      var base = String(cfg.url || '').trim().replace(/\/+$/, '');
      var path = String((cfg.extra || {}).path || '/radeon/api/v1/usage').trim();
      if (path.charAt(0) !== '/') path = '/' + path;
      // 用户直接填了完整接口地址就原样使用，避免拼出 /usage/usage
      var url = /\/v\d+\/usage$/i.test(base) ? base : joinUrl(base, path);
      return [{ url: url, method: 'GET', headers: merge(userHeaders(cfg), bearer(cfg)) }];
    },
    parse: function (rs) {
      var j = rs[0].json;
      if (!j) throw schemaError('JSON 响应体', (rs[0].text || '').slice(0, 180));
      var d = amdDaily(j);
      if (!d) throw schemaError('daily_cost_limit_usd / daily_cost_remaining_usd', snippet(j));
      return d;
    }
  });

  /* 8. Runcrate 免费推理额度（近似监控）
     官方没有公开的免费额度余量接口——只在网页 API Keys 页显示本周已用百分比。
     这里用 REST 调用日志 /api/v1/requests 采样本周一（UTC）以来的免费请求，
     统计次数与 Token 数，配上重置倒计时；拿不到平台内部消耗权重与总额度，
     所以不显示、也不假装显示「剩余百分比」。 */
  function rcInfraBase(cfg) {
    var s = String((cfg && cfg.url) || '').trim().replace(/\/+$/, '');
    // 用户常填推理域名，基础设施 API 在 www 域名下
    s = s.replace(/^https?:\/\/api\.runcrate\.ai/i, 'https://www.runcrate.ai');
    if (/\/api\/v\d+$/i.test(s)) return s;
    if (/\/v\d+$/i.test(s)) return s.replace(/\/v\d+$/i, '/api/v1');
    return s + '/api/v1';
  }
  function rcWeekStart(now) {
    var d = new Date(now || Date.now());
    var day = d.getUTCDay();              // 0=周日
    var diff = day === 0 ? 6 : day - 1;   // 距本周一的天数
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diff);
  }
  function rcFmt(n) { return (n || 0).toLocaleString('en-US'); }
  define({
    id: 'runcrate-free',
    label: 'Runcrate 免费额度（近似监控）',
    region: '国际',
    requiresKey: true,
    mode: 'plan',
    docs: 'Runcrate 没有公开的免费额度余额 API。本适配器读取 GET https://www.runcrate.ai/api/v1/requests' +
          '（需完整权限的 rc_live_ Key，inference-only Key 会 403），统计本周一 00:00 UTC 以来 free=true 的调用' +
          '次数与 Token 数，并给出下次重置倒计时。因平台不公开每周总额度与消耗权重，无法计算剩余百分比；' +
          '准确剩余请以 Runcrate → API Keys 页的「Free on 5 open models / This week」为准。' +
          '只采样最近 100 条调用记录，超出会在备注里说明。',
    sampleUrl: 'https://www.runcrate.ai',
    extraFields: [],
    build: function (cfg) {
      var from = new Date(rcWeekStart(Date.now())).toISOString().slice(0, 19) + 'Z';
      var url = rcInfraBase(cfg) + '/requests?from=' + encodeURIComponent(from) + '&limit=100';
      return [{ url: url, method: 'GET', headers: merge(userHeaders(cfg), bearer(cfg)) }];
    },
    parse: function (rs) {
      var r = rs[0] || {};
      var err = (r.json && r.json.error) || {};
      if (r.status === 429 && err.code === 'free_allowance_used') {
        throw AdapterError('EXHAUSTED', '本周免费额度已用尽',
          '接口返回 429 free_allowance_used', '免费额度每周一 00:00 UTC（北京时间周一 08:00）重置，无需修改配置。');
      }
      if (r.status === 403) {
        throw AdapterError('AUTH', '该 Key 无权限读取调用日志',
          'Runcrate 的 inference-only Key（给 Claude Code / Codex 等编程 Agent 用的）访问 /api/v1/requests 会返回 403',
          '请在 Dashboard → API Keys 创建具备完整权限的 Key；免费额度本身仍可正常调用推理接口。');
      }
      if (!r.ok || !r.json || !Array.isArray(r.json.data)) {
        throw schemaError('GET /api/v1/requests 的 data 数组', (r.text || '').slice(0, 200));
      }
      var rows = r.json.data;
      var freeRows = rows.filter(function (x) { return x && x.free === true; });
      var tk = freeRows.reduce(function (a, x) {
        var t = x.tokens || {};
        a.input += toNum(t.input) || 0;
        a.cached += toNum(t.cached) || 0;
        a.output += toNum(t.output) || 0;
        a.reasoning += toNum(t.reasoning) || 0;
        return a;
      }, { input: 0, cached: 0, output: 0, reasoning: 0 });
      var now = Date.now(), start = rcWeekStart(now), reset = start + 7 * 86400000;
      var more = !!(r.json.meta && r.json.meta.hasMore);
      var totalTokens = tk.input + tk.cached + tk.output + tk.reasoning;
      var notes = [
        '免费额度没有公开总额/剩余，这里只统计本周已用；准确剩余请在 Runcrate → API Keys 页查看',
        '本周一 00:00 UTC（北京时间周一 08:00）重置'
      ];
      if (more) notes.push('本周调用超过 100 条，这里只统计最近 100 条样本');
      var w = mkWindow({
        id: 'weekly-free', label: '本周免费请求', used: freeRows.length, unit: '次',
        startAt: start, resetAt: reset, spanMs: 7 * 86400000,
        note: 'Token 入 ' + rcFmt(tk.input + tk.cached) + ' · 出 ' + rcFmt(tk.output + tk.reasoning)
      });
      var out = planResult({
        name: 'Runcrate 免费推理', level: 'Free tier',
        windows: [w], note: notes.join('；')
      });
      out.tokensTotal = totalTokens;
      out.tokensPrompt = tk.input + tk.cached;
      out.tokensCompletion = tk.output + tk.reasoning;
      out.meta = [
        { k: '本周免费请求', v: rcFmt(freeRows.length) + ' 次' },
        { k: '本周免费 Token', v: rcFmt(totalTokens) },
        { k: '下次重置', v: new Date(reset).toLocaleString('zh-CN', { hour12: false }) },
        { k: '统计样本', v: rcFmt(rows.length) + ' 条调用记录' + (more ? '（已截断）' : '') }
      ];
      return out;
    }
  });

  /* ---------------- 订阅套餐适配器（Token Plan） ----------------
     套餐制的共性：额度按「窗口」发放（5 小时滚动 / 周 / 月），用完即止、
     不结转、到期重置；因此关键指标是「窗口内还剩多少」和「什么时候重置」，
     而不是账户余额。各家字段口径差异极大，这里逐家适配 + 自动识别兜底。 */

  /** 解决 MiniMax 的语义陷阱：current_*_usage_count 实际是「剩余」而非「已用」 */
  function resolveCount(total, count, remainingPercent, semantics) {
    if (total === null || count === null) return { used: null, remaining: null, how: 'none' };
    var asRemaining = { remaining: count, used: +(total - count).toFixed(6), how: 'remaining' };
    var asUsed = { used: count, remaining: +(total - count).toFixed(6), how: 'used' };
    if (semantics === 'remaining') return asRemaining;
    if (semantics === 'used') return asUsed;
    if (count > total) return asUsed;                       // 剩余不可能超过总额
    if (remainingPercent !== null && total > 0) {           // 有百分比佐证时以它为准
      var p = remainingPercent / 100;
      var dRem = Math.abs(count / total - p);
      var dUsed = Math.abs((total - count) / total - p);
      return dRem <= dUsed ? asRemaining : asUsed;
    }
    return asRemaining;                                     // 官方 issue #99：默认按「剩余」理解
  }

  /** MiniMax 窗口读取：兼容顶层扁平字段与 model_remains[] 两种形态
      字段名新旧两套并存（current_interval_* / interval_* / 不带前缀），且新接口的
      model_remains[] 常常**只有百分比 + interval_status，没有绝对次数**。 */
  function minimaxWindows(src, cfg) {
    var ex = (cfg && cfg.extra) || {};
    var sem = ex.countSemantics || 'auto';
    var unit = ex.unit || '次';
    var out = [];
    function add(prefix, label, total, count, remPct, resetAt, startAt, status) {
      var st = (status === null || status === undefined) ? null : Number(status);
      // 官方 status 语义：1=正常有限额，2=已用尽，3=无限制（∞）。
      // 周限额在不少套餐里就是 status=3；此时 total/usage_count 往往是 0，绝不能当成「配额为 0」。
      if (total === null && count === null && remPct === null && st === null) return;
      var spanMs = (startAt && resetAt && resetAt > startAt) ? resetAt - startAt : null;
      var statusNote = '';
      if (st === 3) statusNote = '接口标记该窗口为「无限制」（status=3）';
      else if (st === 2) statusNote = '接口标记该窗口已用尽（status=2）';

      if (st === 3) {
        out.push(mkWindow({
          id: prefix, label: label, spanMs: spanMs,
          total: null, used: null, remaining: null, percentUsed: null,
          unit: unit, resetAt: resetAt, startAt: startAt,
          unlimited: true,
          note: statusNote || '该窗口无限制'
        }));
        return;
      }
      // 关键：次数为 0 但给了剩余百分比 -> 这是「百分比制」窗口（如 TokenPlanPlus 月度会员），
      //      按百分比显示已用/剩余，不能当 0 额度。只有次数与百分比都没有才 black。
      if ((total === 0 || total === null) && (count === 0 || count === null) && remPct !== null) {
        out.push(mkWindow({
          id: prefix, label: label, spanMs: spanMs,
          total: null, used: null, remaining: null,
          percentUsed: 100 - remPct,
          unit: '%', resetAt: resetAt, startAt: startAt,
          exhausted: st === 2,
          note: [statusNote, '套餐按百分比计量：已用 ' + Math.round(100 - remPct) + '%'].filter(Boolean).join('；')
        }));
        return;
      }
      var r = resolveCount(total, count, remPct, sem);
      out.push(mkWindow({
        id: prefix, label: label, spanMs: spanMs,
        total: total, used: r.used, remaining: r.remaining,
        // 总额为 0 时百分比没有意义（0% 剩余会被读成「已用 100%」），直接不给百分比
        percentUsed: (total === 0 || remPct === null) ? undefined : 100 - remPct,
        unit: unit, resetAt: resetAt, startAt: startAt,
        exhausted: st === 2,
        note: [statusNote, r.how === 'remaining' ? '接口字段名为 usage_count，实际为剩余量（已自动校正）' : '']
          .filter(Boolean).join('；')
      }));
    }
    add('interval', '5 小时窗口',
      pickNum(src, ['current_interval_total_count', 'interval_total_count', 'current_interval_total', 'total_count']),
      pickNum(src, ['current_interval_usage_count', 'interval_usage_count', 'current_interval_count', 'usage_count']),
      pickNum(src, ['current_interval_remaining_percent', 'interval_remaining_percent',
        'current_interval_remain_percent', 'remaining_percent']),
      toMs(pickAny(src, ['current_interval_reset_time', 'current_interval_end_time', 'end_time', 'interval_end_time'])),
      toMs(pickAny(src, ['start_time', 'interval_start_time', 'current_interval_start_time'])),
      pickNum(src, ['current_interval_status', 'interval_status']));
    add('weekly', '本周窗口',
      pickNum(src, ['current_weekly_total_count', 'weekly_total_count', 'current_weekly_total']),
      pickNum(src, ['current_weekly_usage_count', 'weekly_usage_count', 'current_weekly_count']),
      pickNum(src, ['current_weekly_remaining_percent', 'weekly_remaining_percent']),
      toMs(pickAny(src, ['current_weekly_reset_time', 'current_weekly_end_time', 'weekly_end_time'])),
      toMs(pickAny(src, ['weekly_start_time', 'current_weekly_start_time'])),
      pickNum(src, ['current_weekly_status', 'weekly_status']));
    return out;
  }

  /** MiniMax 业务状态码 → 人话诊断。全部来自官方错误码表。
      重点：MiniMax 的鉴权/配额失败一律是 HTTP 200 + base_resp.status_code，
      只看 HTTP 状态码会把失败误当成成功。 */
  var MINIMAX_BIZ = {
    1000: ['平台未知错误', '稍后重试；若持续出现说明上游异常'],
    1001: ['平台请求超时', '稍后重试'],
    1002: ['平台限流（频率超限）', '调大该接口的查询间隔（建议 ≥60 秒）'],
    1004: ['鉴权失败：Key 无效、不匹配该站点，或缺少 Authorization 头',
      '确认 Key 是「M Plan 订阅 Key」且与站点地区一致（国内 api.minimax.cn / 海外 api.minimax.io），按量 Key 不能查套餐'],
    1008: ['账户余额不足', '检查账户余额或套餐额度'],
    1024: ['平台内部错误', '稍后重试'],
    1033: ['平台系统错误', '稍后重试'],
    1039: ['触发 Token 限制', '稍后重试'],
    1041: ['连接数超限', '稍后重试'],
    2013: ['请求参数错误', '检查接口路径是否正确'],
    2022: ['模型不存在或无权使用', '确认套餐包含该模型'],
    2045: ['请求频率增长超限', '避免短时密集查询，调大轮询间隔'],
    2049: ['API Key 无效', '重新生成 Key 后填入设置'],
    2053: ['积分不足', '购买积分或升级套餐'],
    2056: ['超出 M Plan 资源限制', '等待窗口重置或升级订阅'],
    2057: ['不是 M Plan 订阅 Key', '该接口只能用「M Plan 订阅 Key」；按量计费 Key 无法查询套餐额度，请到控制台套餐详情页复制订阅 Key'],
    2061: ['当前套餐不支持该模型', '更换模型或升级套餐'],
    2062: ['超出 M Plan 速率限制', '稍后重试，并调大轮询间隔']
  };

  /** MiniMax 已知可用的「站点 + 路径」组合。不同 Key 归属不同站点，
      填错站点会拿到 1004 或全 0 额度，所以并行探测后挑真正有数据的那个。
      注意：只探测用户所填站点所属的「地区族」，避免把 Key 发到无关地区的主机。 */
  var MINIMAX_HOSTS = [
    { host: 'https://api.minimax.cn', label: '国内 api.minimax.cn', region: 'cn' },
    { host: 'https://www.minimax.cn', label: '国内 www.minimax.cn', region: 'cn' },
    { host: 'https://api.minimax.io', label: '海外 api.minimax.io', region: 'intl' },
    { host: 'https://api.minimaxi.com', label: '旧站 api.minimaxi.com', region: 'intl' },
    { host: 'https://www.minimaxi.com', label: '旧站 www.minimaxi.com', region: 'intl' }
  ];
  var MINIMAX_PATHS = [
    { path: '/v1/token_plan/remains', label: '新接口' },
    { path: '/v1/api/openplatform/coding_plan/remains', label: '旧接口' }
  ];

  /** 该站点是否值得探测：用户填的站点优先，其余只在域名属于 minimax 家族时才试，避免把 Key 发到无关主机 */
  function minimaxCandidates(cfg) {
    var ex = (cfg && cfg.extra) || {};
    var base = String((cfg && cfg.url) || '').trim().replace(/\/+$/, '');
    var out = [];
    function push(host, path, label) {
      var u = joinUrl(host, path);
      if (out.some(function (o) { return o.url === u; })) return;
      out.push({ url: u, label: label });
    }
    var paths = ex.path ? [{ path: ex.path, label: '指定路径' }] : MINIMAX_PATHS;
    if (base) {
      // 用户填了完整地址（含路径）就原样尊重
      if (/\/v1\//.test(base)) out.push({ url: base, label: '填写的完整地址' });
      else paths.forEach(function (p) { push(base, p.path, '填写站点 · ' + p.label); });
    }
    if (!ex.path && /minimax/i.test(base)) {
      // 地区族：国内 Key 试国内站点，海外 Key 试海外站点。
      // 用户填的若是 .cn 就只试国内族；填 .io / minimaxi.com 就只试海外族；识别不出则不扩散。
      var wantCn = /\.cn(\/|$)/i.test(base);
      var wantIntl = /\.io(\/|$)|minimaxi\.com/i.test(base);
      MINIMAX_HOSTS.forEach(function (h) {
        if (wantCn && h.region !== 'cn') return;
        if (wantIntl && h.region !== 'intl') return;
        if (!wantCn && !wantIntl) return;                 // 认不出地区：只请求用户填的那个站点
        MINIMAX_PATHS.forEach(function (p) { push(h.host, p.path, h.label + ' · ' + p.label); });
      });
    }
    return out;
  }

  /** 判断一份响应是否「真的拿到了额度」，用于多候选择优 */
  function minimaxScore(j) {
    if (!j) return -1;
    var br = j.base_resp || (j.data && j.data.base_resp);
    var code = br ? toNum(br.status_code) : null;
    if (code !== null && code !== 0) return -1;               // 业务失败
    var d = j.data || j;
    var models = d.model_remains || j.model_remains || [];
    var best = 0;
    (models || []).forEach(function (m) {
      ['current_interval_total_count', 'interval_total_count', 'current_weekly_total_count', 'weekly_total_count']
        .forEach(function (k) { var n = toNum(m && m[k]); if (n !== null && n > best) best = n; });
    });
    if (!best) {
      var t = pickNum(d, ['current_interval_total_count', 'interval_total_count']);
      if (t !== null && t > best) best = t;
    }
    if (best > 0) return 1000 + best;                          // 有真实额度：最优
    return (models && models.length) ? 1 : 0;                  // 结构对但额度为 0：次优
  }

  function parseMinimax(j, cfg) {
    var br = j.base_resp || (j.data && j.data.base_resp);
    if (br && toNum(br.status_code) !== null && toNum(br.status_code) !== 0) {
      var code = toNum(br.status_code);
      var known = MINIMAX_BIZ[code];
      throw AdapterError('BIZ_' + code,
        known ? known[0] : '平台返回业务错误',
        (br.status_msg || '未知错误') + '（status_code ' + code + '）',
        known ? known[1] : 'Token Plan 接口必须使用「订阅 Key」，按量计费 Key 会返回鉴权失败');
    }
    var d = j.data || j;
    var models = d.model_remains || j.model_remains || null;
    var plan = { name: 'MiniMax Token Plan', level: '', windows: [], models: [] };

    if (models && models.length) {
      models.forEach(function (m, i) {
        var ws = minimaxWindows(m, cfg);
        if (!ws.length) return;
        plan.models.push({ name: m.model_name || m.model || ('模型 ' + (i + 1)), windows: ws });
      });
      // 主窗口取「有额度」的模型；都没有绝对额度时取有百分比的那个；各模型共享同一份额度池时以它为代表
      var primary = plan.models.filter(function (m) {
        return m.windows.some(function (w) { return w.total > 0; });
      })[0] || plan.models.filter(function (m) {
        return m.windows.some(function (w) { return w.percentUsed !== null; });
      })[0] || plan.models[0];
      if (primary) {
        plan.windows = primary.windows;
        plan.level = primary.name;
        plan.note = plan.models.length > 1 ? '共 ' + plan.models.length + ' 个模型，共享同一额度池' : '';
      }
    }
    if (!plan.windows.length) plan.windows = minimaxWindows(d, cfg);
    if (!plan.windows.length) {
      throw schemaError('current_interval_total_count / model_remains[]', snippet(j));
    }
    // 只有「所有窗口都是硬性 0 额度」才算没套餐：无限制窗口（status=3）和百分比窗口都有有效数据，不能算 0
    var allZero = plan.windows.length && plan.windows.every(function (w) {
      return !w.unlimited && w.total === 0 && w.percentUsed === null;
    });
    if (allZero) {
      plan.note = [plan.note, '接口返回的额度全为 0：多为该 Key 没有生效中的 Token Plan（套餐未开通 / 已过期），' +
        '或用的是按量 Key（能通过鉴权但查不到套餐额度）'].filter(Boolean).join('；');
    }
    return plan;
  }

  /** 智谱 GLM Coding Plan：limits[] 多窗口，unit+number 决定窗口类型 */
  var ZHIPU_UNIT = { 1: '分钟', 2: '小时', 3: '小时', 4: '天', 5: '天', 6: '周', 7: '月' };
  function parseZhipu(j, cfg) {
    if (j.success === false || (toNum(j.code) !== null && toNum(j.code) !== 200 && toNum(j.code) !== 0)) {
      throw AdapterError('BIZ', '平台返回业务错误',
        String(j.msg || j.message || 'code ' + j.code),
        'Coding Plan 需使用「个人编程套餐」创建的 Key，与平台普通 API Key 不通用');
    }
    var d = j.data || {};
    var limits = d.limits || [];
    if (!limits.length) throw schemaError('data.limits[]', snippet(j));
    var ex = (cfg && cfg.extra) || {};
    var windows = limits.map(function (l, i) {
      var type = String(l.type || '');
      var unit = TYPE_UNIT[type] || ex.unit || '额度';
      var n = toNum(l.number), u = toNum(l.unit);
      var label;
      if (type === 'TIME_LIMIT') label = 'MCP 工具调用';
      else if (u !== null && n !== null && ZHIPU_UNIT[u]) label = n + ' ' + ZHIPU_UNIT[u] + '窗口';
      else label = '额度窗口 ' + (i + 1);
      var total = toNum(l.usage), used = toNum(l.currentValue), remaining = toNum(l.remaining);
      var pct = toNum(l.percentage);
      return mkWindow({
        id: (type || 'limit') + '_' + u + '_' + n + '_' + i,
        label: label,
        total: total, used: used, remaining: remaining,
        percentUsed: pct === null ? undefined : pct,
        unit: unit,
        resetAt: toMs(l.nextResetTime)
      });
    }).sort(function (a, b) { return (a.resetAt || Infinity) - (b.resetAt || Infinity); });
    return {
      name: 'GLM Coding Plan',
      level: titleCase(d.level || ''),
      windows: windows,
      models: []
    };
  }

  /** 阶跃 Step Plan：credit_buckets[] + 可选 windows[]，金额是字符串 */
  function parseStepfun(j, cfg) {
    var p = j.plan || {}, q = j.quota || {};
    var buckets = q.credit_buckets || [];
    var rawWins = q.windows || [];
    if (!buckets.length && !rawWins.length) {
      throw schemaError('quota.credit_buckets[] 或 quota.windows[]', snippet(j));
    }
    var ex = (cfg && cfg.extra) || {};
    var unit = ex.unit || 'Credit';
    var windows = [];
    rawWins.forEach(function (w, i) {
      var gw = readGenericWindow(w, 'win_' + i, unit);
      gw.label = pickText(w, ['label', 'name', 'title']) || gw.label;
      windows.push(gw);
    });
    buckets.forEach(function (b, i) {
      var total = toNum(b.total), remaining = toNum(b.remaining);
      var pct = toNum(b.used_percent);
      var label = b.type === 'subscription' ? '套餐 Credit' : (b.type === 'topup' ? '加油包 Credit' : 'Credit 额度');
      windows.push(mkWindow({
        id: 'bucket_' + (b.type || i),
        label: label,
        total: total, remaining: remaining,
        percentUsed: pct === null ? undefined : pct,
        unit: unit,
        resetAt: toMs(b.resets_at_ms),
        note: b.expires_at_ms ? '到期 ' + fmtDate(toMs(b.expires_at_ms)) : ''
      }));
    });
    return {
      name: p.name || 'Step Plan',
      level: titleCase(p.family || ''),
      state: q.state || p.state || '',
      allowed: q.allowed === undefined ? null : !!q.allowed,
      reason: q.reason || '',
      expiresAt: toMs(p.subscription && p.subscription.expires_at_ms),
      windows: windows,
      models: []
    };
  }

  /** 只给百分比的套餐（如 OpenCode Go）：没有绝对额度，只有已用比例与重置时间 */
  function parsePercentOnly(j, cfg) {
    var u = j.usage || j.data || j;
    var keys = Object.keys(u).filter(function (k) {
      return u[k] && typeof u[k] === 'object' && (u[k].percent !== undefined || u[k].resetsAt !== undefined);
    });
    if (!keys.length) throw schemaError('usage.{rolling,weekly,monthly}.percent', snippet(j));
    var ex = (cfg && cfg.extra) || {};
    var NAME = { rolling: '5 小时窗口', weekly: '本周窗口', monthly: '本月窗口' };
    var windows = keys.map(function (k) {
      var w = u[k];
      var pct = toNum(w.percent);
      return mkWindow({
        id: k,
        label: NAME[k] || (ex.windowLabels && ex.windowLabels[k]) || k,
        total: null, used: null, remaining: null,
        percentUsed: pct === null ? undefined : pct,
        unit: ex.unit || '%',
        resetAt: toMs(w.resetsAt || w.reset_at || w.resetsAtMs),
        note: w.status && w.status !== 'ok' ? '状态：' + w.status : ''
      });
    });
    return { name: ex.planName || '订阅套餐', level: '', windows: windows, models: [] };
  }

  /** 自动识别适配器会并行探测的常见套餐路径（用户没指定路径时） */
  var AUTO_PATHS = [
    { path: '/radeon/api/v1/usage', label: '/radeon/api/v1/usage（AMD Token Factory）' },
    { path: '/api/cli/free-tier', label: '/api/cli/free-tier（Token Harbor）' },
    { path: '/v1/token_plan/remains', label: '/v1/token_plan/remains（MiniMax）' },
    { path: '/v1/api/openplatform/coding_plan/remains', label: 'coding_plan/remains（MiniMax 旧）' },
    { path: '/api/monitor/usage/quota/limit', label: 'usage/quota/limit（智谱）' },
    { path: '/step_plan/v1/usage', label: '/step_plan/v1/usage（阶跃）' },
    { path: '/zen/go/v1/usage', label: '/zen/go/v1/usage（OpenCode Go）' },
    { path: '/v1/usage', label: '/v1/usage' },
    { path: '/api/usage', label: '/api/usage' }
  ];

  /* ---------------- AMD Token Factory（每日额度 + Token 用量） ----------------
     国内站 GET /radeon/api/v1/usage 是正经的只读用量接口（不消耗额度）：
       daily_cost_limit_usd / daily_cost_used_usd / daily_cost_remaining_usd
       daily_reset_at / daily_reset_epoch / period_started_at
       today.{requests,errors,total_tokens,prompt_tokens,completion_tokens,cost}
       by_model[] / rpm_limit
     字段名带 _usd，但官方明确说单位是 Token Factory 积分（pts），不是美元。
     这个口径是「每日额度池」而不是订阅窗口，所以归一化为 balance 模式，
     这样余量 / 已用 / 累计 Token / 预计可用都能直接落到原有指标砖上。 */
  function amdDaily(j) {
    var d = (j && j.data) || j || {};
    if (pick(d, 'daily_cost_limit_usd') === undefined &&
        pick(d, 'daily_cost_remaining_usd') === undefined &&
        pick(d, 'daily_cost_used_usd') === undefined) return null;
    var limit = toNum(d.daily_cost_limit_usd);
    var used = toNum(d.daily_cost_used_usd);
    var remaining = toNum(d.daily_cost_remaining_usd);
    // 个别账号只回 limit/used 或只回 remaining，互相补一口
    if (remaining === null && limit !== null && used !== null) remaining = +(limit - used).toFixed(6);
    if (used === null && limit !== null && remaining !== null) used = +(limit - remaining).toFixed(6);
    if (limit === null && used !== null && remaining !== null) limit = +(used + remaining).toFixed(6);
    if (limit === null && used === null && remaining === null) return null;

    var today = d.today || {};
    var resetAt = toMs(pickAny(d, ['daily_reset_at', 'daily_reset_epoch', 'reset_at']));
    var meta = [];
    function add(k, v) { if (v !== null && v !== undefined && v !== '') meta.push({ k: k, v: v }); }
    add('今日请求', toNum(today.requests));
    add('请求频率上限', toNum(d.rpm_limit) !== null ? toNum(d.rpm_limit) + ' 次/分钟' : null);
    if (resetAt) {
      var dt = new Date(resetAt);
      add('额度重置', dt.toLocaleString('zh-CN', { hour12: false }));
    }
    add('组织', pickText(d, ['organization_id', 'organizationId']));
    add('项目', pickText(d, ['project_id', 'projectId']));
    if (Array.isArray(d.by_model) && d.by_model.length) {
      add('模型数', d.by_model.length + ' 个');
    }
    return {
      mode: 'balance',
      balance: remaining, total: limit, used: used,
      currency: 'pts',   // 字段虽叫 _usd，官方文档说明是 Token Factory 积分，不扣钱
      tokensTotal: toNum(today.total_tokens),
      tokensPrompt: toNum(today.prompt_tokens),
      tokensCompletion: toNum(today.completion_tokens),
      meta: meta,
      quotaResetAt: resetAt
    };
  }

  /** 给识别出的套餐打分：优先采用「有真实额度数据」的响应 */
  function planScore(plan) {
    var s = 0;
    ((plan && plan.windows) || []).forEach(function (w) {
      if (w.total > 0) s += 1000 + w.total;
      else if (w.percentUsed !== null && w.percentUsed !== undefined) s += 10;
      else if (w.remaining !== null && w.remaining !== undefined) s += 5;
    });
    return s;
  }

  /** Token Harbor / 顶层百分比形态：
      响应把「已用百分比」直接放在顶层（plan_used_pct / used_pct），
      并带一个共享的时间窗口（period_started_at → reset_at / period_ends_at）。
      例：{"plan_name":"Office Pass","on_plan":true,"plan_used_pct":37,"plan_exhausted":false,
           "used_pct":12,"exhausted":false,"activated":true,
           "period_started_at":"...","period_ends_at":"...","reset_at":"...","models":[...]}
      注意：Pass 额度与免费额度是两条独立的进度条，共用同一个窗口。 */
  function parseTopLevelPercent(j, cfg) {
    var ex = (cfg && cfg.extra) || {};
    var startAt = toMs(pickAny(j, ['period_started_at', 'periodStartedAt', 'start_at', 'window_started_at']));
    var resetAt = toMs(pickAny(j, ['reset_at', 'period_ends_at', 'periodEndsAt', 'resets_at', 'window_ends_at']));
    var spanMs = (startAt && resetAt && resetAt > startAt) ? resetAt - startAt : null;
    var windows = [];

    function add(id, label, pct, exhausted, enabled, note) {
      if (pct === null) return;
      var p = Math.max(0, Math.min(100, pct));
      var notes = [note || ''];
      if (exhausted === true) notes.push('接口标记该额度已用尽');
      if (enabled === false) notes.push('接口标记该额度当前未启用');
      windows.push(mkWindow({
        id: id, label: label, spanMs: spanMs,
        total: null, used: null, remaining: null,
        percentUsed: p, unit: ex.unit || '%',
        startAt: startAt, resetAt: resetAt,
        note: notes.filter(Boolean).join('；')
      }));
    }

    // Pass 额度（有订阅时才存在；on_plan=false 时接口给的 0% 只是「没有 Pass」，不该当成一条进度）
    var onPlan = j.on_plan === undefined ? true : !!j.on_plan;
    var planPct = pickNum(j, ['plan_used_pct', 'planUsedPct', 'pass_used_pct']);
    if (planPct !== null && onPlan) {
      add('pass', (pickText(j, ['plan_name', 'planName']) || '订阅') + ' 额度',
        planPct, j.plan_exhausted, null, '');
    }
    // 免费额度
    var freePct = pickNum(j, ['used_pct', 'free_used_pct', 'freeUsedPct']);
    if (freePct !== null) {
      var models = Array.isArray(j.models) ? j.models.filter(function (m) { return toText(m); }) : [];
      add('free', '免费额度', freePct, j.exhausted, j.models_enabled,
        models.length ? '可用免费模型：' + models.slice(0, 4).join('、') + (models.length > 4 ? ' 等' : '') : '');
    }
    if (!windows.length) throw schemaError('plan_used_pct / used_pct', snippet(j));

    var notes = [];
    if (j.activated === false) notes.push('窗口尚未开始：首次发起请求后才会开启 7 天窗口');
    if (!onPlan && windows.length) notes.push('当前没有生效中的订阅，仅显示免费额度');
    return {
      name: pickText(j, ['plan_name', 'planName']) || ex.planName || '订阅套餐',
      level: onPlan ? '订阅中' : '无订阅',
      windows: windows, models: [],
      note: notes.join('；')
    };
  }

  /** 自动识别：按各家已知形态依次试探，返回 {plan, shape} */
  function sniffPlan(j, cfg) {
    var d = (j && j.data) || j || {};
    // -1. AMD Token Factory：每日额度池（字段带 _usd 但单位是 pts），按余额口径展示
    var amd = amdDaily(j);
    if (amd) return { plan: null, data: amd, shape: 'amd-daily' };
    // 0. Token Harbor：顶层百分比 + 共享窗口（plan_used_pct / used_pct）
    if (pickNum(j, ['plan_used_pct', 'planUsedPct', 'pass_used_pct']) !== null ||
        (pickNum(j, ['used_pct', 'free_used_pct']) !== null && j.on_plan !== undefined)) {
      return { plan: parseTopLevelPercent(j, cfg), shape: 'top-level-percent' };
    }
    // 1. MiniMax：model_remains[] 或 current_interval_* 扁平字段
    if ((d.model_remains && d.model_remains.length) || j.model_remains ||
        d.current_interval_total_count !== undefined || d.current_interval_remaining_percent !== undefined) {
      return { plan: parseMinimax(j, cfg), shape: 'minimax' };
    }
    // 2. 智谱：data.limits[] 带 usage/currentValue/remaining
    if (d.limits && d.limits.length && d.limits[0] &&
        (d.limits[0].usage !== undefined || d.limits[0].currentValue !== undefined)) {
      return { plan: parseZhipu(j, cfg), shape: 'zhipu' };
    }
    // 3. 阶跃：quota.credit_buckets[] / quota.windows[]
    if (j.quota && ((j.quota.credit_buckets && j.quota.credit_buckets.length) ||
        (j.quota.windows && j.quota.windows.length))) {
      return { plan: parseStepfun(j, cfg), shape: 'stepfun' };
    }
    // 3.5 扁平额度对象：quota / token_plan / subscription / plan / data 里直接放
    //     total_credits + used_credits 这类扁平字段（无窗口数组），整体当作一个窗口
    var FLAT_HOSTS = ['quota', 'token_plan', 'tokenPlan', 'subscription', 'plan', 'usage_quota', 'credit'];
    for (var hi = 0; hi < FLAT_HOSTS.length; hi++) {
      var host = j[FLAT_HOSTS[hi]] || d[FLAT_HOSTS[hi]];
      if (host && typeof host === 'object' && !Array.isArray(host)) {
        var probe = readGenericWindow(host, 'probe', '');
        if (probe.total !== null || probe.remaining !== null || probe.percentUsed !== null) {
          var exF = (cfg && cfg.extra) || {};
          var win = readGenericWindow(host, 'flat_0', exF.unit || 'Credit');
          // 时间字段常在宿主对象之外（顶层 start_at / end_at），宿主里没有就回退到整包
          if (win.resetAt === null || win.spanMs === null) {
            var outer = readGenericWindow(j, 'outer', '');
            if (win.resetAt === null) win.resetAt = outer.resetAt;
            if (win.spanMs === null) { win.spanMs = outer.spanMs; }
            if (win.startAt === null) win.startAt = outer.startAt;
          }
          if (!win.spanMs && win.startAt && win.resetAt && win.resetAt > win.startAt) {
            win.spanMs = win.resetAt - win.startAt;
          }
          if (win.label === '额度窗口' && win.spanMs) win.label = spanLabel(win.spanMs);
          // 窗口名优先用平台给的 period / 套餐名，其次按 start→end 跨度推导
          // 只认文本型字段：period / label / name 可能是对象（如 {zh:'本月'}），直接 String() 会变成 [object Object]
          var nm = pickText(host, ['period', 'label', 'name', 'window', 'cycle']) ||
                   pickText(j, ['period', 'plan_name', 'planName']) || '';
          var PERIOD_NAME = {
            monthly: '本月窗口', weekly: '本周窗口', daily: '今日窗口', hourly: '小时窗口',
            rolling: '滚动窗口', '5h': '5 小时窗口', month: '本月窗口', week: '本周窗口', day: '今日窗口'
          };
          if (nm) {
            var key = String(nm).toLowerCase();
            win.label = PERIOD_NAME[key] || (/^\d+$/.test(String(nm)) ? String(nm) + ' 周期' : String(nm));
          }
          return {
            plan: {
              name: pickText(j, ['plan_name', 'planName', 'name']) ||
                    toText(j.plan && j.plan.name) || exF.planName || '订阅套餐',
              level: titleCase(pickText(j, ['plan_code', 'planCode', 'level', 'tier']) ||
                     toText(j.plan && (j.plan.code || j.plan.level)) || ''),
              models: [],
              windows: [win]
            },
            shape: 'flat-quota'
          };
        }
      }
    }
    // 4. 只有百分比：usage.{rolling,weekly,monthly}
    var u = j.usage || d.usage;
    if (u && typeof u === 'object' && Object.keys(u).some(function (k) {
      return u[k] && typeof u[k] === 'object' && u[k].percent !== undefined;
    })) {
      return { plan: parsePercentOnly(j, cfg), shape: 'percent-only' };
    }
    // 5. 通用：windows[] / 任意对象数组里带 total/remaining/reset
    var arr = d.windows || j.windows || (Array.isArray(d) ? d : null);
    if (arr && arr.length && arr[0] && typeof arr[0] === 'object') {
      var ex = (cfg && cfg.extra) || {};
      return {
        plan: {
          name: pickText(j, ['plan_name', 'planName', 'name']) ||
                toText(j.plan && j.plan.name) || ex.planName || '订阅套餐',
          level: titleCase(pickText(j, ['plan_code', 'planCode', 'level', 'tier']) ||
                 toText(j.plan && (j.plan.code || j.plan.level)) || ''),
          models: [],
          windows: arr.map(function (w, i) {
            var gw = readGenericWindow(w, 'win_' + i, ex.unit || '');
            gw.label = pickText(w, ['label', 'name', 'title', 'type']) || gw.label;
            return gw;
          })
        },
        shape: 'generic-windows'
      };
    }
    return null;
  }

  /** 套餐归一化结果：balance/total/used 留空，UI 见到 plan 就切到套餐视图 */
  function planResult(plan, extra) {
    // 统一收口：名称 / 档位 / 模型名 / 窗口名都必须是纯文本，
    // 否则接口里的对象型字段（如 name:{zh:'本月'}）会被渲染成 [object Object]
    plan = plan || {};
    plan.name = toText(plan.name) || '订阅套餐';
    plan.level = toText(plan.level);
    plan.note = toText(plan.note);
    if (Array.isArray(plan.models)) {
      plan.models = plan.models.map(function (m, i) {
        return {
          name: toText(m && m.name) || ('模型 ' + (i + 1)),
          windows: (m && m.windows || []).map(function (w) {
            return Object.assign({}, w, { unlimited: !!(w && w.unlimited), exhausted: !!(w && w.exhausted) });
          })
        };
      });
    } else {
      plan.models = [];
    }
    plan.windows = (plan.windows || []).map(function (w, i) {
      var o = w || {};
      return {
        id: toText(o.id) || ('w_' + i),
        label: toText(o.label) || '额度窗口',
        spanMs: o.spanMs || null,
        total: o.total === undefined ? null : o.total,
        used: o.used === undefined ? null : o.used,
        remaining: o.remaining === undefined ? null : o.remaining,
        percentUsed: o.percentUsed === undefined ? null : o.percentUsed,
        unit: toText(o.unit),
        startAt: o.startAt || null,
        resetAt: o.resetAt || null,
        resetText: toText(o.resetText),
        note: toText(o.note),
        unlimited: !!o.unlimited,     // status=3 无限制，必须透传，否则被重建成普通 0 额度窗口
        exhausted: !!o.exhausted      // status=2 已用尽
      };
    });
    var out = {
      mode: 'plan',
      balance: null, total: null, used: null, currency: '',
      tokensTotal: null, tokensPrompt: null, tokensCompletion: null,
      plan: plan,
      meta: []
    };
    if (extra) Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  /* 9. MiniMax Token Plan（订阅套餐） */
  define({
    id: 'minimax-plan',
    label: 'MiniMax Token Plan（套餐）',
    region: '国内/海外',
    mode: 'plan',
    requiresKey: true,
    tolerantMulti: true,      // 并行探测多站点，允许部分候选失败
    docs: 'GET {base}/v1/token_plan/remains（国内站也可用 /v1/api/openplatform/coding_plan/remains）。' +
          '必须用「M Plan 订阅 Key」，按量 Key 会返回 1004/2057。' +
          'MiniMax 的失败一律是 HTTP 200 + base_resp.status_code，本适配器会并行探测多个站点并挑出真正有额度的响应。' +
          '注意 current_*_usage_count 字段实为「剩余量」，会自动校正。',
    sampleUrl: 'https://api.minimax.cn',
    extraFields: [
      { key: 'path', label: '请求路径', type: 'select', options: [
        ['', '自动探测（推荐）'],
        ['/v1/token_plan/remains', '/v1/token_plan/remains（新）'],
        ['/v1/api/openplatform/coding_plan/remains', '/v1/api/openplatform/coding_plan/remains（旧）']
      ] },
      { key: 'countSemantics', label: 'usage_count 字段含义', type: 'select', options: [
        ['auto', '自动判定（推荐）'], ['remaining', '表示剩余量'], ['used', '表示已用量']
      ] },
      { key: 'unit', label: '额度单位', placeholder: '次' }
    ],
    build: function (cfg) {
      var cands = minimaxCandidates(cfg);
      var h = merge(userHeaders(cfg), bearer(cfg), { 'Content-Type': 'application/json' });
      return cands.map(function (c) {
        return { url: c.url, method: 'GET', headers: h, _label: c.label };
      });
    },
    parse: function (rs, cfg) {
      // 多候选里挑「真正拿到额度」的那份；全都拿不到时，用业务码最明确的那份来报错
      var usable = rs.filter(function (r) { return r && r.json; });
      if (!usable.length) throw schemaError('JSON 响应体', (rs[0] && rs[0].text || '').slice(0, 180));

      var ranked = usable.map(function (r) {
        return { r: r, score: minimaxScore(r.json), label: r._label || r.url };
      }).sort(function (a, b) { return b.score - a.score; });

      var best = ranked[0];
      if (best.score < 0) {
        // 全部业务失败：优先报「有明确业务码」的那份，便于定位是 Key 还是站点问题
        var withCode = ranked.filter(function (x) {
          var br = x.r.json.base_resp || (x.r.json.data && x.r.json.data.base_resp);
          return br && toNum(br.status_code) !== null && toNum(br.status_code) !== 0;
        });
        var pickErr = withCode[0] || best;
        var tried = ranked.map(function (x) { return x.label; }).join('、');
        try {
          var plan = parseMinimax(pickErr.r.json, cfg);
          return planResult(plan);
        } catch (e) {
          // 把「试过哪些站点」补进提示，避免用户只看到一句鉴权失败却不知道换了站点也一样
          if (e && e.isAdapterError && ranked.length > 1) {
            e.hint = (e.hint ? e.hint + '。' : '') + '已自动尝试 ' + ranked.length + ' 个站点/路径（' + tried + '），均未返回额度';
          }
          throw e;
        }
      }

      var plan = parseMinimax(best.r.json, cfg);
      if (ranked.length > 1) {
        plan.note = [plan.note,
          '已自动探测 ' + ranked.length + ' 个站点/路径，采用「' + best.label + '」' +
          (best.score > 0 ? '' : '（其余站点未返回额度）')].filter(Boolean).join('；');
      }
      var out = planResult(plan);
      out.__rawResult = best.r;      // 让「查看原始响应」显示真正采用的那份
      return out;
    }
  });

  /* 10. 智谱 GLM Coding Plan（订阅套餐） */
  define({
    id: 'zhipu-plan',
    label: '智谱 GLM Coding Plan（套餐）',
    region: '国内',
    mode: 'plan',
    requiresKey: true,
    docs: 'GET {base}/api/monitor/usage/quota/limit。鉴权头为 Authorization: <key>（不加 Bearer）。' +
          '返回 data.limits[]，按 unit/number 区分 5 小时与每周窗口。国际站把地址换成 https://api.z.ai。',
    sampleUrl: 'https://open.bigmodel.cn',
    extraFields: [
      { key: 'authStyle', label: '鉴权头写法', type: 'select', options: [
        ['raw', 'Authorization: <key>（官方写法）'], ['bearer', 'Authorization: Bearer <key>']
      ] },
      { key: 'unit', label: '额度单位（无法识别类型时使用）', placeholder: '积分' }
    ],
    build: function (cfg) {
      var ex = cfg.extra || {};
      var h = merge(userHeaders(cfg), {});
      if (cfg.apiKey) h.Authorization = (ex.authStyle === 'bearer' ? 'Bearer ' : '') + cfg.apiKey;
      return [{ url: joinUrl(cfg.url, '/api/monitor/usage/quota/limit'), method: 'GET', headers: h }];
    },
    parse: function (rs, cfg) {
      var j = rs[0].json;
      if (!j) throw schemaError('JSON 响应体', '');
      return planResult(parseZhipu(j, cfg));
    }
  });

  /* 11. 阶跃星辰 Step Plan（订阅套餐） */
  define({
    id: 'stepfun-plan',
    label: '阶跃星辰 Step Plan（套餐）',
    region: '国内',
    mode: 'plan',
    requiresKey: true,
    docs: 'GET {base}/step_plan/v1/usage。返回 quota.credit_buckets[]（套餐 / 加油包）与可选 quota.windows[]，' +
          '金额为字符串；plan.name 形如「Token-Plus-月付」。',
    sampleUrl: 'https://api.stepfun.com',
    extraFields: [{ key: 'unit', label: '额度单位', placeholder: 'Credit' }],
    build: function (cfg) {
      return [{
        url: joinUrl(cfg.url, '/step_plan/v1/usage'),
        method: 'GET',
        headers: merge(userHeaders(cfg), bearer(cfg))
      }];
    },
    parse: function (rs, cfg) {
      var j = rs[0].json;
      if (!j) throw schemaError('JSON 响应体', '');
      return planResult(parseStepfun(j, cfg));
    }
  });

  /* 12. 订阅套餐 · 格式自动识别（应对各家口径不一的兜底方案） */
  define({
    id: 'plan-auto',
    label: '订阅套餐 · 自动识别',
    region: '通用',
    mode: 'plan',
    requiresKey: false,
    tolerantMulti: true,      // 会并行探测多个候选路径，允许部分失败
    docs: '先按已知形态试探：AMD Token Factory(daily_cost_*) → Token Harbor(顶层百分比) → ' +
          'MiniMax(model_remains) → 智谱(limits[]) → 阶跃(credit_buckets[]) → 扁平额度 → ' +
          '仅百分比(usage.rolling/weekly) → 通用 windows[]。' +
          '都不匹配时再退回「订阅套餐 · 自定义映射」。' +
          '「请求路径」留空时会自动探测常见路径（含 /radeon/api/v1/usage、/api/cli/free-tier、/v1/token_plan/remains 等）。' +
          'AMD 每日额度按余额口径展示（余量/已用/累计 Token/预计可用），不会强制切成套餐视图。',
    sampleUrl: 'https://api.example.com',
    extraFields: [
      { key: 'path', label: '请求路径（留空=自动探测）', placeholder: '/api/cli/free-tier' },
      { key: 'method', label: '请求方法', type: 'select', options: [['GET', 'GET'], ['POST', 'POST']] },
      { key: 'unit', label: '额度单位（通用形态使用）', placeholder: '次 / 积分 / Credit' },
      { key: 'planName', label: '套餐显示名（可选）', placeholder: '留空则用平台返回值' },
      { key: 'countSemantics', label: 'usage_count 字段含义（MiniMax 形态）', type: 'select', options: [
        ['auto', '自动判定（推荐）'], ['remaining', '表示剩余量'], ['used', '表示已用量']
      ] }
    ],
    build: function (cfg) {
      var ex = cfg.extra || {};
      var method = (ex.method || 'GET').toUpperCase();
      var headers = merge(userHeaders(cfg), bearer(cfg));
      var base = String(cfg.url || '').trim().replace(/\/+$/, '');
      var out = [];
      function push(url, label) {
        if (!url || out.some(function (o) { return o.url === url; })) return;
        out.push({ url: url, method: method, headers: headers, _label: label });
      }
      if (ex.path) {
        push(joinUrl(base, ex.path), '指定路径');
      } else {
        // 用户填了完整地址（含路径）就原样尊重
        if (/\/(api|v1|v2)\//.test(base)) push(base, '填写的完整地址');
        else {
          push(joinUrl(base, '/'), '站点根路径');
          AUTO_PATHS.forEach(function (p) { push(joinUrl(base, p.path), p.label); });
        }
      }
      return out;
    },
    parse: function (rs, cfg) {
      // 多候选里挑「能识别出套餐形态」的那份；全都识别不出时用最像数据的那份报错
      var usable = rs.filter(function (r) { return r && r.json; });
      if (!usable.length) throw schemaError('JSON 响应体', (rs[0] && rs[0].text || '').slice(0, 180));

      var hits = [];
      var lastErr = null;
      usable.forEach(function (r) {
        try {
          var hit = sniffPlan(r.json, cfg);
          if (hit && (hit.plan || hit.data)) hits.push({ r: r, hit: hit });
        } catch (e) { if (!lastErr) lastErr = e; }
      });
      if (!hits.length) {
        var tried = usable.map(function (r) { return r._label || r.url; }).join('、');
        throw AdapterError('SHAPE', '无法识别为订阅套餐格式',
          '响应里既没有 daily_cost_*（AMD）、model_remains / limits[] / credit_buckets[]，也没有 windows[] 或百分比窗口',
          '改用「订阅套餐 · 自定义映射」手动指定字段路径；已自动尝试 ' + usable.length +
          ' 个路径（' + tried + '）；响应片段：' + snippet(usable[0].json));
      }
      // 优先采用「有真实额度」的响应；AMD 的余额型数据给固定高分，同等时取靠前的候选
      function score(hit) { return hit.data ? 500 : planScore(hit.plan); }
      hits.sort(function (a, b) { return score(b.hit) - score(a.hit); });
      var best = hits[0];
      var out;
      if (best.hit.data) {
        out = Object.assign({}, best.hit.data);
        out.meta = (out.meta || []).concat([{ k: '识别形态', v: best.hit.shape }]);
        if (usable.length > 1) {
          out.meta.push({ k: '采用路径', v: best.r._label || best.r.url });
        }
      } else {
        out = planResult(best.hit.plan);
        out.meta.push({ k: '识别形态', v: best.hit.shape });
        if (usable.length > 1) {
          out.plan.note = [out.plan.note,
            '已自动探测 ' + usable.length + ' 个路径，采用「' + (best.r._label || best.r.url) + '」'].filter(Boolean).join('；');
        }
      }
      out.__rawResult = best.r;      // 让「查看原始响应」显示真正采用的那份
      return out;
    }
  });

  /* 13. 订阅套餐 · 自定义映射（任意平台的最终兜底） */
  define({
    id: 'plan-custom',
    label: '订阅套餐 · 自定义映射',
    region: '通用',
    mode: 'plan',
    requiresKey: false,
    docs: '用点路径指定「窗口数组」与各字段。窗口数组可以是数组，也可以是 {rolling:{},weekly:{}} 这种对象表' +
          '（此时键名当作窗口名）。窗口数组留空则把整个响应当作单个窗口。',
    sampleUrl: 'https://api.example.com',
    extraFields: [
      { key: 'path', label: '请求路径', placeholder: '/v1/usage' },
      { key: 'method', label: '请求方法', type: 'select', options: [['GET', 'GET'], ['POST', 'POST']] },
      { key: 'unit', label: '额度单位', placeholder: '次 / 积分 / Credit' },
      { key: 'planName', label: '套餐显示名', placeholder: 'Token Plan Plus' }
    ],
    mappingFields: [
      { key: 'windows', label: '窗口数组路径（留空=整个响应）', placeholder: 'data.limits' },
      { key: 'total', label: '总额字段', placeholder: 'usage' },
      { key: 'used', label: '已用字段', placeholder: 'currentValue' },
      { key: 'remaining', label: '剩余字段', placeholder: 'remaining' },
      { key: 'percentUsed', label: '已用百分比字段', placeholder: 'percentage' },
      { key: 'remainingPercent', label: '剩余百分比字段（与上一项二选一）', placeholder: 'remaining_percent' },
      { key: 'resetAt', label: '重置时间字段', placeholder: 'nextResetTime' },
      { key: 'startAt', label: '窗口开始时间字段（可选，用于推算窗口长度）', placeholder: 'start_time' },
      { key: 'label', label: '窗口名称字段', placeholder: 'type' },
      { key: 'planName', label: '套餐名字段', placeholder: 'plan.name' },
      { key: 'level', label: '档位字段', placeholder: 'data.level' },
      { key: 'expiresAt', label: '订阅到期字段', placeholder: 'plan.subscription.expires_at_ms' }
    ],
    build: function (cfg) {
      var ex = cfg.extra || {};
      return [{
        url: joinUrl(cfg.url, ex.path || '/'),
        method: (ex.method || 'GET').toUpperCase(),
        headers: merge(userHeaders(cfg), bearer(cfg))
      }];
    },
    parse: function (rs, cfg) {
      var j = rs[0].json;
      if (!j) throw schemaError('JSON 响应体', '');
      var m = cfg.mapping || {}, ex = cfg.extra || {};
      var src = m.windows ? pick(j, m.windows) : j;
      if (src === undefined || src === null) throw schemaError('窗口数组（' + m.windows + '）', snippet(j));

      function readOne(w, id, fallbackLabel) {
        var total = m.total ? toNum(pick(w, m.total)) : null;
        var used = m.used ? toNum(pick(w, m.used)) : null;
        var remaining = m.remaining ? toNum(pick(w, m.remaining)) : null;
        var pct = m.percentUsed ? toNum(pick(w, m.percentUsed)) : null;
        var remPct = m.remainingPercent ? toNum(pick(w, m.remainingPercent)) : null;
        if (pct === null && remPct !== null) pct = 100 - remPct;
        var resetAt = m.resetAt ? toMs(pick(w, m.resetAt)) : null;
        var startAt = m.startAt ? toMs(pick(w, m.startAt)) : null;
        var spanMs = (startAt && resetAt && resetAt > startAt) ? resetAt - startAt : null;
        return mkWindow({
          id: id,
          label: (m.label && pick(w, m.label)) || spanLabel(spanMs) || fallbackLabel,
          spanMs: spanMs,
          total: total, used: used, remaining: remaining,
          percentUsed: pct === null ? undefined : pct,
          unit: ex.unit || '',
          resetAt: resetAt
        });
      }

      var windows = [];
      if (Array.isArray(src)) {
        windows = src.map(function (w, i) { return readOne(w, 'w_' + i, '窗口 ' + (i + 1)); });
      } else if (typeof src === 'object') {
        var keys = Object.keys(src);
        var looksLikeMap = keys.length && keys.every(function (k) {
          return src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]);
        });
        if (looksLikeMap) {
          var NAME = { rolling: '5 小时窗口', weekly: '本周窗口', monthly: '本月窗口', daily: '今日窗口' };
          windows = keys.map(function (k) { return readOne(src[k], 'w_' + k, NAME[k] || k); });
        } else {
          windows = [readOne(src, 'w_0', '额度窗口')];
        }
      }
      if (!windows.length) throw schemaError('窗口数组（' + (m.windows || '根对象') + '）内没有可用窗口', snippet(j));
      var hasValue = windows.some(function (w) {
        return w.total !== null || w.remaining !== null || w.percentUsed !== null;
      });
      if (!hasValue) {
        throw schemaError('总额 / 剩余 / 百分比（任一）', snippet(j));
      }
      return planResult({
        name: (m.planName && pick(j, m.planName)) || ex.planName || '订阅套餐',
        level: (m.level && titleCase(pick(j, m.level))) || '',
        expiresAt: m.expiresAt ? toMs(pick(j, m.expiresAt)) : null,
        windows: windows,
        models: []
      });
    }
  });

  /* 14. 内置演示 · 订阅套餐（无网络依赖，用于验证套餐视图） */
  var planMock = {};
  define({
    id: 'mock-plan',
    label: '内置演示 · 套餐',
    region: '本地',
    mode: 'plan',
    requiresKey: false,
    offline: true,
    docs: '不发起网络请求，模拟「5 小时滚动窗口 + 周窗口」的 Token Plan，用于演示套餐视图与重置倒计时。',
    sampleUrl: 'mock://plan',
    extraFields: [{ key: 'mockFault', label: '故障模拟', type: 'select', options: [
      ['none', '无（正常）'], ['exhausted', '窗口额度已用尽'], ['zero', '配额未下发（total=0）'],
      ['401', '401 密钥类型错误']
    ] }],
    build: function () { return []; },
    simulate: function (cfg, id) {
      var fault = (cfg.extra && cfg.extra.mockFault) || 'none';
      var now = Date.now();
      var st = planMock[id] || (planMock[id] = {
        iStart: now - 2 * 3600000, iEnd: now + 3 * 3600000,
        wStart: now - 3 * 86400000, wEnd: now + 4 * 86400000,
        iUsed: 1103, iTotal: 4500, wUsed: 8420, wTotal: 35000, last: 0
      });
      var dt = st.last ? Math.min(60, (now - st.last) / 1000) : 5;
      st.last = now;
      if (fault === '401') {
        return { ok: false, error: { code: 'HTTP_401', title: '密钥无效或未授权',
          detail: 'HTTP 401：按量计费 Key 不能查询 Token Plan 额度', hint: '换成订阅 Key（Token Plan 页面创建）' } };
      }
      if (now >= st.iEnd) { st.iStart = now; st.iEnd = now + 5 * 3600000; st.iUsed = 0; }
      if (now >= st.wEnd) { st.wStart = now; st.wEnd = now + 7 * 86400000; st.wUsed = 0; }
      st.iUsed = Math.min(st.iTotal, st.iUsed + (0.4 + Math.random() * 2.2) * dt);
      st.wUsed = Math.min(st.wTotal, st.wUsed + (0.4 + Math.random() * 2.2) * dt);
      var zero = fault === 'zero';
      var exhausted = fault === 'exhausted';
      var iUsed = exhausted ? st.iTotal : Math.round(st.iUsed);
      var wUsed = exhausted ? st.wTotal : Math.round(st.wUsed);
      return {
        ok: true,
        latency: 50 + Math.round(Math.random() * 80),
        data: planResult({
          name: 'Token Plan Plus（演示）',
          level: 'Plus',
          expiresAt: now + 23 * 86400000,
          windows: [
            mkWindow({ id: 'interval', label: '5 小时窗口', spanMs: st.iEnd - st.iStart,
              total: zero ? 0 : st.iTotal, used: zero ? 0 : iUsed, unit: '次', resetAt: st.iEnd }),
            mkWindow({ id: 'weekly', label: '本周窗口', spanMs: st.wEnd - st.wStart,
              total: zero ? 0 : st.wTotal, used: zero ? 0 : wUsed, unit: '次', resetAt: st.wEnd })
          ],
          models: [
            { name: 'MiniMax-M3', windows: [
              mkWindow({ id: 'interval', label: '5 小时窗口', total: zero ? 0 : st.iTotal, used: zero ? 0 : iUsed, unit: '次', resetAt: st.iEnd })
            ] },
            { name: 'MiniMax-M2.7', windows: [
              mkWindow({ id: 'interval', label: '5 小时窗口', total: zero ? 0 : st.iTotal, used: zero ? 0 : Math.round(iUsed * 0.4), unit: '次', resetAt: st.iEnd })
            ] }
          ],
          note: zero ? '接口返回总额为 0：套餐配额可能未正确下发（已知问题）' : ''
        })
      };
    }
  });

  /* 8. 通用自定义 JSON 映射 —— 扩展任意平台的兜底方案 */
  define({
    id: 'custom',
    label: '自定义 JSON 映射',
    region: '通用',
    requiresKey: false,
    docs: '任意返回 JSON 的 GET/POST 接口。用点路径（如 data.balance、data.list[0].quota）指定字段，' +
          '并可用「数值缩放」把平台内部单位换算成货币单位。',
    sampleUrl: 'https://api.example.com',
    extraFields: [
      { key: 'path', label: '请求路径', placeholder: '/v1/user/balance' },
      { key: 'method', label: '请求方法', type: 'select', options: [['GET', 'GET'], ['POST', 'POST']] },
      { key: 'scale', label: '数值缩放（原始值 × 该系数）', type: 'number', placeholder: '1' },
      { key: 'currencyDefault', label: '默认币种', placeholder: 'USD' }
    ],
    mappingFields: [
      { key: 'balance', label: '余量字段路径', placeholder: 'data.balance' },
      { key: 'total', label: '总额字段路径', placeholder: 'data.total' },
      { key: 'used', label: '已用字段路径', placeholder: 'data.used' },
      { key: 'currency', label: '币种字段路径', placeholder: 'data.currency' },
      { key: 'tokensTotal', label: '累计 Token 字段', placeholder: 'data.usage.total_tokens' },
      { key: 'tokensPrompt', label: '输入 Token 字段', placeholder: 'data.usage.prompt_tokens' },
      { key: 'tokensCompletion', label: '输出 Token 字段', placeholder: 'data.usage.completion_tokens' }
    ],
    build: function (cfg) {
      var ex = cfg.extra || {};
      return [{
        url: joinUrl(cfg.url, ex.path || '/'),
        method: (ex.method || 'GET').toUpperCase(),
        headers: merge(userHeaders(cfg), bearer(cfg))
      }];
    },
    parse: function (rs, cfg) {
      var j = rs[0].json;
      if (!j) throw schemaError('JSON 响应体', '');
      var m = cfg.mapping || {};
      var ex = cfg.extra || {};
      var scale = toNum(ex.scale); if (scale === null || scale === 0) scale = 1;
      function g(key) { var v = toNum(pick(j, m[key])); return v === null ? null : +(v * scale).toFixed(6); }
      function gRaw(key) { return m[key] ? toNum(pick(j, m[key])) : null; }  // Token 字段不做货币缩放
      var bal = g('balance'), total = g('total'), used = g('used');
      if (bal === null && used === null) {
        throw schemaError('余量（' + (m.balance || '未配置') + '）或已用（' + (m.used || '未配置') + '）', snippet(j));
      }
      if (bal === null && total !== null && used !== null) bal = +(total - used).toFixed(6);
      if (used === null && total !== null && bal !== null) used = +(total - bal).toFixed(6);
      return {
        balance: bal, total: total, used: used,
        currency: String(pick(j, m.currency) || ex.currencyDefault || 'USD'),
        tokensTotal: gRaw('tokensTotal'),
        tokensPrompt: gRaw('tokensPrompt'),
        tokensCompletion: gRaw('tokensCompletion'),
        meta: []
      };
    }
  });

  /* ---------------- 对外 API ---------------- */
  TOKEY.Adapters = {
    get: function (id) { return registry[id] || null; },
    list: function () {
      return Object.keys(registry).map(function (k) { return registry[k]; });
    },
    pick: pick,
    toNum: toNum,
    toMs: toMs,
    joinUrl: joinUrl,
    errMessage: errMessage,
    mkWindow: mkWindow,
    spanLabel: spanLabel
  };
})(typeof window !== 'undefined' ? window : globalThis);
