/* ==========================================================================
   混元ToKen监控平台 · 核心运行时
   存储 / HTTP / 错误归因 / 轮询调度 / 连通性测试
   ========================================================================== */
(function (global) {
  'use strict';
  var TOKEY = global.TOKEY;
  var Adapters = TOKEY.Adapters;

  var STORAGE_KEY = 'tokey.monitor.config.v1';
  var PLAN_DEMO_FLAG = 'tokey.monitor.planDemo.v1';   // 只自动注入一次演示套餐，删掉后不再加回
  var INTERVAL_MIGRATE_FLAG = 'tokey.monitor.interval5m.v1';   // 5 秒 → 5 分钟的一次性迁移标记
  var HISTORY_MAX = 3000;         // 采样条数上限（防止极端高频把内存撑爆）
  var HISTORY_KEEP_MS = 30 * 60 * 1000;   // 采样只保留最近 30 分钟
  var RATE_WINDOW = 12;           // 速率兜底：样本不足时至少取最近 12 个周期
  var RATE_SPAN_MS = 60 * 1000;   // 速率窗口：最近 60 秒内的全部采样（与轮询频率解耦）
  var RATE_MIN_SPAN_SEC = 10;     // 跨度不足 10 秒时噪声会被放大成天文数字，宁可不报
  var MIN_INTERVAL = 1;           // 轮询间隔下限（秒）
  var MAX_INTERVAL = 3600;        // 轮询间隔上限（秒）

  /* ---------------- 事件总线 ---------------- */
  var handlers = {};
  function on(evt, fn) { (handlers[evt] = handlers[evt] || []).push(fn); }
  function emit(evt, payload) {
    (handlers[evt] || []).forEach(function (fn) {
      try { fn(payload); } catch (e) { console.error('[tokey] handler error', e); }
    });
  }

  /* ---------------- 默认配置 ---------------- */
  function uid() {
    return 'ep_' + Math.random().toString(36).slice(2, 7) + Date.now().toString(36).slice(-4);
  }
  function defaultConfig() {
    return {
      interval: 300,
      timeout: 8000,
      proxy: '',
      theme: 'auto',
      palette: 'japanese',
      endpoints: [
        {
          id: 'ep_demo', name: '演示数据源', url: 'mock://demo', adapter: 'mock',
          apiKey: '', enabled: true, lowThreshold: 20, interval: 0, headers: {}, extra: { mockFault: 'none' }, mapping: {}
        },
        {
          id: 'ep_demo_err', name: '演示 · 限流异常', url: 'mock://rate-limit', adapter: 'mock',
          apiKey: '', enabled: true, lowThreshold: 0, interval: 0, headers: {}, extra: { mockFault: '429' }, mapping: {}
        },
        {
          id: 'ep_demo_plan', name: '演示 · Token Plan Plus 套餐', url: 'mock://plan', adapter: 'mock-plan',
          apiKey: '', enabled: true, lowThreshold: 85, interval: 0, headers: {}, extra: { mockFault: 'none' }, mapping: {}
        },
        {
          id: 'ep_deepseek', name: 'DeepSeek 官方', url: 'https://api.deepseek.com', adapter: 'deepseek',
          apiKey: '', enabled: false, lowThreshold: 10, interval: 0, headers: {}, extra: {}, mapping: {}
        }
      ]
    };
  }

  /** 规范化间隔（秒）：0 / 空 = 跟随全局；统一夹在 [1, 3600] */
  function normInterval(v, fallback) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) n = Number(fallback) || 5;
    if (!isFinite(n) || n <= 0) n = 5;
    return Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, n));
  }
  /** 某个接口实际生效的轮询间隔（秒）：接口自带优先，否则跟随全局 */
  function intervalOf(ep) {
    var own = Number(ep && ep.interval);
    if (own > 0) return normInterval(own, state.config.interval);
    return normInterval(state.config.interval, 5);
  }
  /** 调度心跳：取所有启用接口里最短的间隔，保证每个接口都能按时被轮到 */
  function baseIntervalMs() {
    var eps = activeEndpoints();
    if (!eps.length) return normInterval(state.config.interval, 5) * 1000;
    var min = Infinity;
    eps.forEach(function (ep) { min = Math.min(min, intervalOf(ep)); });
    return (isFinite(min) ? min : 5) * 1000;
  }

  /* ---------------- 状态 ---------------- */
  var state = {
    config: defaultConfig(),
    runtime: {},
    filter: 'all',
    paused: false,
    tickSeq: 0,
    lastTickAt: 0,
    nextTickAt: 0,
    inFlight: 0,
    tests: {},        // id -> 最近一次连通性测试结果
    gateway: null     // null=未探测；true=同源代理可用；false=纯静态环境
  };

  function load() {
    try {
      var raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      var saved = JSON.parse(raw);
      if (!saved || !Array.isArray(saved.endpoints)) return;
      var base = defaultConfig();
      state.config = {
        interval: normInterval(saved.interval, base.interval),
        timeout: Number(saved.timeout) || base.timeout,
        proxy: typeof saved.proxy === 'string' ? saved.proxy : '',
        theme: saved.theme || 'auto',
        palette: saved.palette || 'japanese',
        endpoints: saved.endpoints.map(function (e) {
          return {
            id: e.id || uid(),
            name: e.name || '未命名接口',
            url: e.url || '',
            adapter: Adapters.get(e.adapter) ? e.adapter : 'custom',
            apiKey: e.apiKey || '',
            enabled: e.enabled !== false,
            lowThreshold: Number(e.lowThreshold) || 0,
            interval: Number(e.interval) > 0 ? normInterval(e.interval, 0) : 0,
            headers: e.headers || {},
            extra: e.extra || {},
            mapping: e.mapping || {}
          };
        })
      };
      injectPlanDemo();
      migrateInterval();
    } catch (e) {
      console.warn('[tokey] 配置读取失败，使用默认配置', e);
    }
  }

  /** 一次性迁移：旧的默认 5 秒轮询太容易撞平台限流，统一改成 5 分钟（只做一次，之后尊重用户手选） */
  function migrateInterval() {
    try {
      if (global.localStorage.getItem(INTERVAL_MIGRATE_FLAG)) return;
      if (Number(state.config.interval) <= 5) state.config.interval = 300;
      global.localStorage.setItem(INTERVAL_MIGRATE_FLAG, '1');
      save();
    } catch (e) { /* ignore */ }
  }

  /** 老配置里没有套餐接口时补一个演示套餐，方便直接看到套餐视图（只补一次） */
  function injectPlanDemo() {
    try {
      if (global.localStorage.getItem(PLAN_DEMO_FLAG)) return;
      var hasPlan = state.config.endpoints.some(function (e) {
        var a = Adapters.get(e.adapter);
        return a && a.mode === 'plan';
      });
      if (!hasPlan) {
        var demo = defaultConfig().endpoints.filter(function (e) { return e.id === 'ep_demo_plan'; })[0];
        if (demo) state.config.endpoints.push(demo);
      }
      global.localStorage.setItem(PLAN_DEMO_FLAG, '1');
    } catch (e) { /* ignore */ }
  }
  function save() {
    try {
      global.localStorage.setItem(STORAGE_KEY, JSON.stringify(state.config));
      // 登录后把配置同步到服务端账号；auth.js 未加载或未登录时它是空操作
      if (TOKEY.auth && TOKEY.auth.saveRemote) TOKEY.auth.saveRemote(state.config);
      return true;
    } catch (e) {
      console.warn('[tokey] 配置保存失败', e);
      return false;
    }
  }

  function ensureRuntime(id) {
    if (!state.runtime[id]) {
      state.runtime[id] = {
        status: 'idle',        // idle | ok | warn | error | unconfigured
        loading: false,
        data: null,
        error: null,
        warn: null,
        lastOk: 0,
        lastAttempt: 0,
        latency: null,
        failures: 0,
        history: [],           // {t, balance, used, delta, tokenDelta}
        sessionUsed: 0,
        sessionTokens: 0,
        lastDelta: null,
        lastTokenDelta: null,
        ratePerMin: null,
        trendDir: 'flat',
        planRates: null,       // 套餐制：每个窗口的速率 / 耗尽预测 / 重置倒计时
        planHist: {},          // 套餐制：每个窗口的已用量历史
        backoffLevel: 0,       // 连续被限流（429）的次数，决定下次重试的等待时长
        backoffUntil: 0,       // 退避截止时间戳：到点之前自动轮询跳过该接口
        nextDueAt: 0,          // 该接口下一次自动查询的时间戳（按它自己的间隔算）
        intervalSec: 0         // 该接口当前生效的轮询间隔（秒），仅用于展示
      };
    }
    return state.runtime[id];
  }

  /* ---------------- 采样窗口工具 ----------------
     轮询频率现在可以低到 1 秒，若仍按「最近 N 条」取样，速率窗口会被压缩成几秒，
     噪声被放大成天文数字。所以统一改成按时间取样：只保留最近 30 分钟，速率只算最近 60 秒。 */
  function trimHistory(arr, now) {
    while (arr.length > HISTORY_MAX) arr.shift();
    var cut = now - HISTORY_KEEP_MS;
    // 至少留 48 个点：5 分钟轮询时 30 分钟只剩 6 个点，趋势图会变得很难看
    while (arr.length > 48 && arr[0].t < cut) arr.shift();
  }
  /** 取最近 RATE_SPAN_MS 内的有效采样；样本不够时退回「最近 RATE_WINDOW 条」 */
  function rateSamples(arr, now, ok) {
    var cut = now - RATE_SPAN_MS;
    var seg = arr.filter(function (h) { return h.t >= cut && (!ok || ok(h)); });
    if (seg.length >= 2) return seg;
    return arr.slice(-RATE_WINDOW).filter(function (h) { return !ok || ok(h); });
  }

  /* ---------------- HTTP ---------------- */
  function resolveUrl(url, cfg) {
    var proxy = ((cfg && cfg.proxy) || '').trim();
    if (!proxy) return url;
    if (proxy.indexOf('{url}') >= 0) return proxy.replace('{url}', encodeURIComponent(url));
    if (/[=?&]$/.test(proxy)) return proxy + encodeURIComponent(url);
    return proxy.replace(/\/+$/, '') + '/' + url;
  }

  /** 同源代理是否应当接管本次请求：用户显式配了代理前缀时以用户为准 */
  function useGateway(cfg) {
    if (state.gateway !== true) return false;
    if (((cfg && cfg.proxy) || '').trim()) return false;
    return true;
  }

  function gatewayRequest(req, ctrl, timer, t0) {
    var url = '/api/proxy?url=' + encodeURIComponent(req.url);
    return fetch(url, {
      method: 'GET',
      headers: { 'X-Tokey-Headers': JSON.stringify(req.headers || {}) },
      signal: ctrl.signal,
      cache: 'no-store',
      // 必须带上同源 Cookie：线上域名靠分享码 Cookie 放行，omit 会拿到「链接不完整」HTML
      credentials: 'same-origin'
    }).then(function (resp) {
      return resp.text().then(function (text) {
        clearTimeout(timer);
        var env = null;
        try { env = text ? JSON.parse(text) : null; } catch (e) { env = null; }
        var latency = Math.round(performance.now() - t0);
        if (!env || env.ok !== true) {
          // 网关返回了 HTML（多半是分享码校验页）而不是 JSON：这不是上游的问题，说清楚
          var looksHtml = /^\s*<(!doctype|html)/i.test(text || '');
          return {
            ok: false, networkError: true, viaGateway: true, aborted: false,
            gatewayBlocked: looksHtml || (resp.status === 401 || resp.status === 403),
            message: looksHtml
              ? '同源代理返回了网页而非数据（HTTP ' + resp.status + '），通常是分享链接不完整或登录态失效'
              : ((env && env.error) || '同源代理未返回有效结果'),
            url: req.url, latency: env && env.latency != null ? env.latency : latency
          };
        }
        var body = env.body || '';
        var json = null;
        try { json = body ? JSON.parse(body) : null; } catch (e2) { json = null; }
        return {
          ok: env.status >= 200 && env.status < 300,
          status: env.status, statusText: env.statusText || '',
          json: json, text: body, url: req.url, viaGateway: true,
          retryAfter: env.retryAfter || '',
          latency: env.latency != null ? env.latency : latency
        };
      });
    });
  }

  function request(req, cfg) {
    var timeout = state.config.timeout;
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeout);
    var t0 = performance.now();

    if (useGateway(cfg)) {
      return gatewayRequest(req, ctrl, timer, t0).catch(function (err) {
        clearTimeout(timer);
        return {
          ok: false, networkError: true, viaGateway: true,
          aborted: err && err.name === 'AbortError',
          message: (err && err.message) || '同源代理请求失败',
          url: req.url, latency: Math.round(performance.now() - t0)
        };
      });
    }

    var url = resolveUrl(req.url, cfg);
    return fetch(url, {
      method: req.method || 'GET',
      headers: req.headers || {},
      body: req.body,
      signal: ctrl.signal,
      cache: 'no-store',
      credentials: 'omit',
      mode: 'cors'
    }).then(function (resp) {
      return resp.text().then(function (text) {
        var json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
        clearTimeout(timer);
        return {
          ok: resp.ok, status: resp.status, statusText: resp.statusText,
          json: json, text: text, url: url,
          retryAfter: resp.headers ? (resp.headers.get('retry-after') || '') : '',
          latency: Math.round(performance.now() - t0)
        };
      });
    }).catch(function (err) {
      clearTimeout(timer);
      return {
        ok: false, networkError: true, aborted: err && err.name === 'AbortError',
        message: (err && err.message) || 'network error', url: url,
        latency: Math.round(performance.now() - t0)
      };
    });
  }

  /** no-cors 探测：能拿到 opaque 响应说明网络可达，问题在 CORS */
  function probeReachable(url) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, Math.min(4000, state.config.timeout));
    return fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal })
      .then(function () { clearTimeout(timer); return true; })
      .catch(function () { clearTimeout(timer); return false; });
  }

  /* ---------------- 错误归因 ---------------- */
  var HTTP_REASONS = {
    400: ['请求参数错误', '平台拒绝了请求参数，检查接口路径与查询参数'],
    401: ['密钥无效或未授权', 'API Key 缺失、过期或拼写有误'],
    402: ['账户余额不足或未开通', '平台返回需要付费/额度耗尽'],
    403: ['权限不足', '该密钥无权访问此接口，或被区域/风控限制'],
    404: ['接口路径不存在', '该平台可能已调整或下线此接口，检查地址与适配器是否匹配'],
    405: ['请求方法不被允许', '接口不支持当前 HTTP 方法'],
    408: ['平台侧超时', '服务器处理超时，稍后重试'],
    409: ['请求冲突', '检查是否存在并发或重复请求'],
    422: ['参数校验失败', '检查请求格式是否被平台接受'],
    429: ['触发限流', '查询过于频繁，建议在设置中调大轮询间隔'],
    500: ['平台服务端错误', '目标服务异常，稍后重试'],
    502: ['网关错误', '上游服务不可达，稍后重试'],
    503: ['服务不可用', '平台维护或过载，稍后重试'],
    504: ['网关超时', '上游响应超时，稍后重试']
  };

  function describeFailure(r) {
    if (r.networkError) {
      if (r.aborted) {
        return {
          code: 'TIMEOUT', title: '请求超时',
          detail: '超过 ' + state.config.timeout + 'ms 未收到响应',
          hint: '检查网络连通性，或在设置中调大超时时间'
        };
      }
      if (r.gatewayBlocked) {
        return {
          code: 'GATEWAY_BLOCKED', title: '同源代理未放行',
          detail: r.message || '代理返回了网页而非数据',
          hint: '请确认用完整的分享链接打开（末尾带 ?sharecode=…），必要时刷新页面重新进入'
        };
      }
      if (r.viaGateway) {
        // 已经过同源代理转发，不存在浏览器跨域问题，失败原因在服务端到上游这一段
        return {
          code: 'UPSTREAM', title: '上游接口不可达',
          detail: '代理已转发请求，但目标服务器无响应（' + (r.message || '连接失败') + '）',
          hint: '检查接口地址拼写、平台服务状态，或确认该域名可从公网访问'
        };
      }
      return {
        code: 'NETWORK', title: '网络不可达或跨域被拦截',
        detail: '浏览器未能完成请求（' + (r.message || 'Failed to fetch') + '）',
        hint: '目标服务器未返回 CORS 头时浏览器会直接拦截；可在设置中配置「代理前缀」或改用同源后端转发',
        needsProbe: true
      };
    }
    var reason = HTTP_REASONS[r.status] || ['HTTP ' + r.status, '平台返回了未预期状态码'];
    var msg = Adapters.errMessage(r.json) || (r.text || '').replace(/\s+/g, ' ').slice(0, 160);
    var out = {
      code: 'HTTP_' + r.status,
      title: reason[0],
      detail: 'HTTP ' + r.status + (r.statusText ? ' ' + r.statusText : '') + (msg ? '：' + msg : ''),
      hint: reason[1]
    };
    if (r.status === 429) {
      // 限流：交给 applyResult 做「按接口自动退避」，不再每 5 秒硬撞一次
      out.rateLimited = true;
      out.retryAfterSec = parseRetryAfter(r.retryAfter);
      out.hint = '已自动延长该接口的查询间隔；长期方案是在设置里把轮询间隔调大（建议 ≥30 秒）';
    }
    return out;
  }

  /** Retry-After：秒数或 HTTP 日期，统一换算成秒 */
  function parseRetryAfter(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = parseFloat(v);
    if (isFinite(n) && n >= 0) return Math.min(900, Math.round(n));
    var t = Date.parse(String(v));
    if (!isNaN(t)) return Math.max(0, Math.min(900, Math.round((t - Date.now()) / 1000)));
    return null;
  }

  /* ---------------- 单次查询 ---------------- */
  function pollEndpoint(ep, force) {
    var adapter = Adapters.get(ep.adapter);
    var rt = ensureRuntime(ep.id);
    rt.intervalSec = intervalOf(ep);
    // 上一轮还没回来就不再叠发请求：高频轮询下最容易把上游打成限流
    if (!force && rt.loading) return Promise.resolve();
    // 被限流后的退避期内不再自动请求（手动「立即刷新」/保存后首次查询仍会强制发一次）
    if (!force && rt.backoffUntil && rt.backoffUntil > Date.now()) {
      rt.loading = false;
      rt.nextDueAt = rt.backoffUntil;      // 退避期内不必每拍都判断一次
      return Promise.resolve();
    }
    rt.loading = true;
    rt.lastAttempt = Date.now();
    rt.nextDueAt = rt.lastAttempt + rt.intervalSec * 1000;
    emit('endpoint-loading', ep.id);

    if (!adapter) {
      rt.loading = false; rt.status = 'error'; rt.failures++;
      rt.error = { code: 'NO_ADAPTER', title: '未知适配器', detail: '适配器 ' + ep.adapter + ' 不存在', hint: '在设置中重新选择适配器类型' };
      emit('endpoint', ep.id);
      return Promise.resolve();
    }
    if (adapter.requiresKey && !ep.apiKey) {
      rt.loading = false; rt.status = 'unconfigured'; rt.failures = 0;
      rt.error = { code: 'NO_KEY', title: '未配置 API Key', detail: '该接口需要密钥才能查询余量', hint: '打开设置 → 编辑，填写 API Key 后保存' };
      emit('endpoint', ep.id);
      return Promise.resolve();
    }
    if (!adapter.offline && !/^https?:\/\//i.test(ep.url || '')) {
      rt.loading = false; rt.status = 'error'; rt.failures++;
      rt.error = { code: 'BAD_URL', title: '接口地址无效', detail: '地址需以 http:// 或 https:// 开头', hint: '在设置中修正接口地址' };
      emit('endpoint', ep.id);
      return Promise.resolve();
    }

    state.inFlight++;
    var p;
    if (adapter.offline) {
      var sim = adapter.simulate(ep, ep.id);
      p = Promise.resolve(sim);
    } else {
      var reqs;
      try { reqs = adapter.build(ep); }
      catch (e) {
        p = Promise.resolve({ ok: false, error: { code: 'BUILD', title: '请求构造失败', detail: e.message, hint: '检查接口地址与专属配置项' } });
      }
      if (!p) {
        p = Promise.all(reqs.map(function (r) {
          return request(r, ep).then(function (res) {
            // 把适配器在请求上挂的元信息（如候选站点标签）带给 parse，用于多候选择优与报错说明
            if (r && r._label) res._label = r._label;
            return res;
          });
        })).then(function (results) {
          // tolerantMulti：适配器会并行探测多个候选地址，允许部分失败，由 parse 自行挑可用的那份
          var fatal = adapter.tolerantMulti
            ? results.filter(function (r) { return !r.ok && r.networkError; })
            : results.filter(function (r) { return !r.ok; });
          if (adapter.tolerantMulti && fatal.length === results.length) fatal = results;
          var bad = fatal[0];
          if (bad) {
            var err = describeFailure(bad);
            if (err.needsProbe) {
              return probeReachable(bad.url).then(function (reachable) {
                if (reachable) {
                  err.code = 'CORS'; err.title = '跨域被拦截';
                  err.detail = '目标服务器可达，但未返回允许跨域的 CORS 响应头';
                  err.hint = '浏览器直连第三方 API 常被拦截：在设置中配置「代理前缀」，或由同源后端转发';
                } else {
                  err.code = 'UNREACHABLE'; err.title = '网络不可达';
                  err.detail = '无法连接到目标服务器（DNS、代理或网络问题）';
                  err.hint = '检查地址拼写、网络与代理设置';
                }
                return { ok: false, error: err, latency: bad.latency };
              });
            }
            return { ok: false, error: err, latency: bad.latency };
          }
          var latency = Math.max.apply(null, results.map(function (r) { return r.latency || 0; }));
          try {
            var data = adapter.parse(results, ep);
            // 多候选时原始响应应取实际采用的那份，而不是 results[0]
            var rawRes = (data && data.__rawResult) || results[0];
            if (data && data.__rawResult) delete data.__rawResult;
            return { ok: true, data: data, latency: latency, raw: rawRes.text };
          } catch (e) {
            return {
              ok: false, latency: latency,
              error: e && e.isAdapterError
                ? { code: e.code, title: e.title, detail: e.detail, hint: e.hint }
                : { code: 'PARSE', title: '响应解析异常', detail: e && e.message, hint: '检查接口返回是否为预期 JSON' }
            };
          }
        });
      }
    }

    return p.then(function (res) {
      applyResult(ep, rt, res);
    }).catch(function (e) {
      applyResult(ep, rt, { ok: false, error: { code: 'UNKNOWN', title: '未知异常', detail: e && e.message, hint: '' } });
    }).then(function () {
      state.inFlight--;
      rt.loading = false;
      emit('endpoint', ep.id);
    });
  }

  function applyResult(ep, rt, res) {
    if (res.ok && res.data) {
      var d = res.data;
      // 查询成功：解除限流退避
      rt.backoffLevel = 0; rt.backoffUntil = 0; rt.backoffSec = 0;
      var prev = rt.data;
      var delta = null, tokenDelta = null;
      if (d.mode === 'plan') {
        // 套餐制：消耗按「窗口内已用量的增量」算，窗口重置时已用量会回落，不能当成负消耗
        delta = planDelta(prev, d);
      } else if (prev) {
        if (d.used !== null && d.used !== undefined && prev.used !== null && prev.used !== undefined) {
          delta = d.used - prev.used;
        } else if (d.balance !== null && prev.balance !== null) {
          delta = prev.balance - d.balance;
        }
        if (d.tokensTotal != null && prev.tokensTotal != null) tokenDelta = d.tokensTotal - prev.tokensTotal;
      }
      rt.data = d;
      rt.error = null;
      rt.failures = 0;
      rt.lastOk = Date.now();
      rt.latency = res.latency != null ? res.latency : rt.latency;
      rt.lastDelta = delta;
      rt.lastTokenDelta = tokenDelta;
      if (delta !== null && delta > 0) rt.sessionUsed += delta;
      if (tokenDelta !== null && tokenDelta > 0) rt.sessionTokens += tokenDelta;

      if (d.mode === 'plan') {
        rt.planRates = computePlanRates(rt, d);
      } else {
        rt.planRates = null;
      }

      rt.history.push({
        t: rt.lastOk,
        balance: d.mode === 'plan' ? planHeadlineRemaining(d) : d.balance,
        used: d.mode === 'plan' ? planHeadlineUsed(d) : d.used,
        delta: delta, tokenDelta: tokenDelta
      });
      trimHistory(rt.history, rt.lastOk);

      // 速率与趋势：按「最近 60 秒」取样，与轮询频率解耦（1 秒轮询也不会把窗口缩成几秒）
      var recent = rateSamples(rt.history, rt.lastOk, function (h) { return h.delta !== null && h.delta >= 0; });
      if (recent.length >= 2) {
        var sum = recent.reduce(function (s, h) { return s + h.delta; }, 0);
        var span = (recent[recent.length - 1].t - recent[0].t) / 1000;
        rt.ratePerMin = span >= RATE_MIN_SPAN_SEC ? sum / span * 60 : null;
        var half = Math.floor(recent.length / 2);
        if (half >= 1) {
          var a = recent.slice(0, half).reduce(function (s, h) { return s + h.delta; }, 0) / half;
          var b = recent.slice(-half).reduce(function (s, h) { return s + h.delta; }, 0) / half;
          rt.trendDir = b > a * 1.25 + 1e-9 ? 'up' : (b < a * 0.8 - 1e-9 ? 'down' : 'flat');
        }
      } else {
        rt.ratePerMin = null; rt.trendDir = 'flat';
      }

      // 告警判定
      rt.warn = null;
      if (d.mode === 'plan') {
        rt.warn = planWarn(ep, d, rt);
      } else {
        var bal = d.balance;
        if (bal !== null && bal !== undefined) {
          if (bal <= 0) rt.warn = { title: '余量已耗尽', detail: '当前可用额度为 0，调用可能被拒绝' };
          else if (ep.lowThreshold > 0 && bal <= ep.lowThreshold) {
            rt.warn = { title: '余量偏低', detail: '低于设定阈值 ' + ep.lowThreshold + ' ' + (d.currency || '') };
          }
        }
      }
      rt.status = rt.warn ? 'warn' : 'ok';
    } else {
      rt.failures++;
      rt.error = res.error || { code: 'UNKNOWN', title: '查询失败', detail: '', hint: '' };
      rt.status = 'error';
      if (res.latency != null) rt.latency = res.latency;
      // 429：按接口退避，30s → 60s → 120s → 240s → 300s 封顶；平台给了 Retry-After 就以它为准
      if (rt.error.rateLimited) {
        rt.backoffLevel = Math.min((rt.backoffLevel || 0) + 1, 5);
        var waitSec = Math.min(300, 30 * Math.pow(2, rt.backoffLevel - 1));
        if (rt.error.retryAfterSec !== null && rt.error.retryAfterSec !== undefined) {
          waitSec = Math.max(waitSec, Math.min(900, rt.error.retryAfterSec));
        }
        rt.backoffSec = waitSec;
        rt.backoffUntil = Date.now() + waitSec * 1000;
      }
    }
  }

  /* ---------------- 订阅套餐（Token Plan）运行时计算 ----------------
     套餐制的关键不是「还剩多少钱」，而是：
       1. 每个窗口还剩多少、什么时候重置
       2. 按当前消耗速率，窗口会不会在重置前被用光（提前预判）
     因此这里为每个窗口单独算速率与耗尽预测。 */

  function planWindows(d) {
    return (d && d.plan && d.plan.windows) || [];
  }
  /** 卡片主数字：取剩余比例最低的窗口（最紧张的那个） */
  function planHeadlineWindow(d) {
    var ws = planWindows(d).filter(function (w) { return w.percentUsed !== null; });
    if (!ws.length) return planWindows(d)[0] || null;
    return ws.reduce(function (a, b) { return b.percentUsed > a.percentUsed ? b : a; }, ws[0]);
  }
  function planHeadlineRemaining(d) {
    var w = planHeadlineWindow(d);
    if (!w) return null;
    return w.remaining !== null ? w.remaining : (w.percentUsed !== null ? 100 - w.percentUsed : null);
  }
  function planHeadlineUsed(d) {
    var w = planHeadlineWindow(d);
    if (!w) return null;
    return w.used !== null ? w.used : w.percentUsed;
  }

  /** 套餐消耗增量：窗口重置（已用量回落）时视为 0，不产生负消耗 */
  function planDelta(prev, cur) {
    if (!prev || prev.mode !== 'plan') return null;
    var pw = planHeadlineWindow(prev), cw = planHeadlineWindow(cur);
    if (!pw || !cw || pw.id !== cw.id) return null;
    if (pw.used === null || cw.used === null) return null;
    var d = cw.used - pw.used;
    return d >= 0 ? d : 0;
  }

  /** 每个窗口的速率、耗尽预测与重置倒计时 */
  function computePlanRates(rt, d) {
    var ws = planWindows(d);
    var hist = rt.planHist || (rt.planHist = {});
    var now = rt.lastOk || Date.now();
    var out = {};
    ws.forEach(function (w) {
      var key = w.id;
      var arr = hist[key] || (hist[key] = []);
      var last = arr.length ? arr[arr.length - 1] : null;
      var delta = null;
      if (last && last.used !== null && w.used !== null) {
        var dv = w.used - last.used;
        delta = dv >= 0 ? dv : null;              // 回落 = 窗口已重置，重新起算
        if (dv < 0) arr.length = 0;
      }
      arr.push({ t: now, used: w.used, delta: delta });
      trimHistory(arr, now);

      // 近期速率：用采样窗口「首尾已用量之差 ÷ 实际经过时间」。
      // 不用「只挑有消耗的样本求和」——那样会把没消耗的间隔从分母里漏掉，速率被系统性高估。
      var seg = rateSamples(arr, now, function (h) { return h.used !== null; });
      var ratePerMin = null, spanSec = 0;
      if (seg.length >= 2) {
        var a = seg[0], b = seg[seg.length - 1];
        spanSec = (b.t - a.t) / 1000;
        var usedDiff = b.used - a.used;
        // 跨度太短（<10 秒）时噪声会被放大成天文数字，宁可不报
        if (usedDiff >= 0 && spanSec >= RATE_MIN_SPAN_SEC) ratePerMin = usedDiff / spanSec * 60;
      }
      // 窗口均值：已用量 ÷ 窗口已过去的时间。它不受短时突发影响，用来对照近期速率是否失真
      var avgPerMin = null;
      if (w.startAt && now > w.startAt && w.used !== null && w.used > 0) {
        avgPerMin = w.used / ((now - w.startAt) / 60000);
      }
      // 预测：按当前速率，剩余量还能撑多久；与重置时间比较得出「会不会提前用光」
      // 近期速率为 0（当前没在消耗）时不能拿它算，否则永远得不出结论 → 退回窗口均值
      var etaMin = null, exhaustBeforeReset = null;
      var rateForEta = ratePerMin > 0 ? ratePerMin : avgPerMin;
      if (rateForEta > 0 && w.remaining !== null && w.remaining > 0) {
        etaMin = w.remaining / rateForEta;
      }
      var resetInMin = w.resetAt ? (w.resetAt - now) / 60000 : null;
      if (etaMin !== null && resetInMin !== null && resetInMin > 0) {
        exhaustBeforeReset = etaMin < resetInMin;
      }
      out[key] = {
        ratePerMin: ratePerMin,
        avgPerMin: avgPerMin,
        samples: seg.length,
        spanSec: spanSec,
        etaMin: etaMin,
        resetInMin: resetInMin,
        exhaustBeforeReset: exhaustBeforeReset,
        resetAt: w.resetAt || null
      };
    });
    return out;
  }

  /** 套餐告警：已用尽 > 配额未下发 > 预计重置前用光 > 平台禁止调用 > 阈值 */
  function planWarn(ep, d, rt) {
    var ws = planWindows(d);
    var rates = rt.planRates || {};
    var plan = d.plan || {};
    if (!ws.length) {
      return { title: '未获取到额度窗口', detail: '接口返回成功，但没有任何窗口数据' };
    }
    var allZero = ws.length && ws.every(function (w) {
      return !w.unlimited && w.total === 0 && w.percentUsed === null;
    });
    if (allZero) {
      return { title: '套餐配额未下发', detail: plan.note || '接口返回的总额为 0，套餐可能未生效或刚升级未刷新' };
    }
    var exhausted = ws.filter(function (w) { return w.remaining !== null && w.remaining <= 0 && w.total > 0; })[0];
    if (exhausted) {
      return {
        title: exhausted.label + '额度已用尽',
        detail: exhausted.resetAt
          ? '需等待 ' + fmtAgo(exhausted.resetAt) + ' 重置，或购买加油包 / 升级套餐'
          : '需等待窗口重置，或购买加油包 / 升级套餐'
      };
    }
    var risky = ws.filter(function (w) {
      var r = rates[w.id];
      return r && r.exhaustBeforeReset === true;
    }).sort(function (a, b) {
      // 短窗口（5 小时）优先：它会立刻导致调用被拒，周 / 月窗口只是趋势提示
      return (a.spanMs || Infinity) - (b.spanMs || Infinity);
    })[0];
    if (risky) {
      var rr = rates[risky.id];
      return {
        title: risky.label + '预计在重置前用尽',
        detail: '按当前速率约 ' + fmtSpan(rr.etaMin) + '后用光，而窗口还有 ' + fmtSpan(rr.resetInMin) + '才重置'
      };
    }
    if (plan.allowed === false) {
      return { title: '平台当前不允许调用', detail: plan.reason || 'quota.allowed = false' };
    }
    var low = ws.filter(function (w) {
      if (w.percentUsed === null) return false;
      var th = ep.lowThreshold > 0 && ep.lowThreshold <= 100 ? ep.lowThreshold : 85;
      return w.percentUsed >= th;
    })[0];
    if (low) {
      return {
        title: low.label + '已用 ' + Math.round(low.percentUsed) + '%',
        detail: low.resetAt ? '将在 ' + fmtAgo(low.resetAt) + '重置' : '接近窗口上限'
      };
    }
    return null;
  }

  function fmtSpan(mins) {
    if (mins === null || mins === undefined || !isFinite(mins)) return '—';
    if (mins < 1) return '不到 1 分钟';
    if (mins < 60) return Math.round(mins) + ' 分钟';
    if (mins < 1440) return (mins / 60).toFixed(1) + ' 小时';
    return (mins / 1440).toFixed(1) + ' 天';
  }
  function fmtAgo(ts) {
    var mins = (ts - Date.now()) / 60000;
    return mins > 0 ? fmtSpan(mins) + '后' : '即将';
  }

  /* ---------------- 连通性测试 ---------------- */
  /** 测试结果里的一行摘要：余额型与套餐型分别描述 */
  function describeData(data) {
    if (data && data.mode === 'plan' && data.plan) {
      var ws = data.plan.windows || [];
      if (!ws.length) return '套餐（无窗口数据）';
      return data.plan.name + ' · ' + ws.map(function (w) {
        var left = w.percentUsed !== null ? Math.round(100 - w.percentUsed) + '%' : (w.remaining !== null ? w.remaining : '—');
        return w.label + ' 剩 ' + left;
      }).join('，');
    }
    return data && data.balance !== null && data.balance !== undefined
      ? '余量 ' + data.balance + ' ' + (data.currency || '')
      : '已用 ' + (data ? data.used : '—') + ' ' + ((data && data.currency) || '');
  }

  function testEndpoint(ep) {
    var adapter = Adapters.get(ep.adapter);
    var steps = [];
    var t0 = Date.now();
    var result = { id: ep.id, at: t0, ok: false, steps: steps, summary: '', error: null, raw: '' };
    state.tests[ep.id] = result;
    emit('test', result);

    function push(name, ok, detail, ms, skip) {
      steps.push({ name: name, ok: skip ? 'skip' : ok, detail: detail || '', ms: ms });
    }

    if (!adapter) {
      push('适配器校验', false, '未找到适配器「' + ep.adapter + '」');
      result.summary = '测试失败：未知适配器';
      emit('test', result);
      return Promise.resolve(result);
    }
    push('适配器校验', true, adapter.label + ' · ' + adapter.region);

    if (adapter.offline) {
      var sim = adapter.simulate(ep, ep.id);
      push('配置校验', true, '内置数据源，无需网络请求');
      if (sim.ok) {
        push('数据解析', true, describeData(sim.data), sim.latency);
        result.ok = true;
        result.summary = '测试通过（演示数据源）';
      } else {
        push('数据解析', false, sim.error.title + '：' + sim.error.detail, sim.latency);
        result.error = sim.error;
        result.summary = '测试失败：' + sim.error.title;
      }
      emit('test', result);
      return Promise.resolve(result);
    }

    if (!/^https?:\/\//i.test(ep.url || '')) {
      push('配置校验', false, '接口地址需以 http:// 或 https:// 开头');
      result.error = { code: 'BAD_URL', title: '接口地址无效', detail: ep.url || '(空)', hint: '修正地址后重试' };
      result.summary = '测试失败：接口地址无效';
      emit('test', result);
      return Promise.resolve(result);
    }
    if (adapter.requiresKey && !ep.apiKey) {
      push('配置校验', false, '该适配器需要 API Key，当前未填写');
      result.error = { code: 'NO_KEY', title: '未配置 API Key', detail: '无法发起鉴权请求', hint: '填写 API Key 后重试' };
      result.summary = '测试失败：缺少 API Key';
      emit('test', result);
      return Promise.resolve(result);
    }
    push('配置校验', true, '地址与鉴权配置完整' + (state.config.proxy ? '（经代理）' : ''));

    var reqs;
    try { reqs = adapter.build(ep); }
    catch (e) {
      push('请求构造', false, e.message);
      result.error = { code: 'BUILD', title: '请求构造失败', detail: e.message, hint: '' };
      result.summary = '测试失败：请求构造失败';
      emit('test', result);
      return Promise.resolve(result);
    }

    return Promise.all(reqs.map(function (r) {
      return request(r, ep).then(function (res) {
        if (r && r._label) res._label = r._label;
        return res;
      });
    })).then(function (results) {
      var first = results[0];
      result.raw = (first.text || first.message || '').slice(0, 1200);
      var lenient = !!adapter.tolerantMulti;

      // 网络层（多候选探测时，只要有一个候选连通就继续）
      var netFails = results.filter(function (r) { return r.networkError; });
      var netFail = lenient && netFails.length < results.length ? null : netFails[0];
      if (netFail) {
        var err = describeFailure(netFail);
        if (err.needsProbe) {
          return probeReachable(netFail.url).then(function (reachable) {
            if (reachable) {
              push('网络可达性', true, '目标服务器可达（no-cors 探测成功）', netFail.latency);
              push('跨域检查', false, '目标未返回允许跨域的 CORS 响应头，浏览器已拦截响应');
              result.error = {
                code: 'CORS', title: '跨域被拦截',
                detail: '目标服务器可达，但浏览器阻止了跨域读取响应',
                hint: '在设置中配置「代理前缀」，或由同源后端转发该接口'
              };
            } else {
              push('网络可达性', false, '无法连接到目标服务器（DNS / 网络 / 代理）', netFail.latency);
              result.error = {
                code: 'UNREACHABLE', title: '网络不可达',
                detail: '无法连接到 ' + netFail.url,
                hint: '检查地址拼写、网络与代理设置'
              };
            }
            result.summary = '测试失败：' + result.error.title;
            emit('test', result);
            return result;
          });
        }
        push('网络可达性', false, err.title + '：' + err.detail, netFail.latency);
        result.error = err;
        result.summary = '测试失败：' + err.title;
        emit('test', result);
        return result;
      }
      push('网络可达性', true, '已建立连接', first.latency);

      // 鉴权 / HTTP
      var httpFails = results.filter(function (r) { return !r.ok; });
      var httpFail = lenient && httpFails.length < results.length ? null : httpFails[0];
      if (httpFail) {
        var e2 = describeFailure(httpFail);
        push('鉴权与响应', false, e2.title + '（' + e2.detail + '）', httpFail.latency);
        result.error = e2;
        result.summary = '测试失败：' + e2.title;
        emit('test', result);
        return result;
      }
      push('鉴权与响应', true, 'HTTP ' + first.status + ' 正常', first.latency);
      if (lenient && results.length > 1) {
        var okN = results.filter(function (r) { return r.ok; }).length;
        push('多候选探测', true, '已探测 ' + results.length + ' 个站点/路径，其中 ' + okN + ' 个有响应');
      }

      // 解析
      try {
        var data = adapter.parse(results, ep);
        var desc = describeData(data);
        push('数据解析', true, '字段映射成功 · ' + desc, Math.max.apply(null, results.map(function (r) { return r.latency || 0; })));
        result.ok = true;
        result.data = data;
        // 多候选时展示真正采用的那份原始响应
        if (data && data.__rawResult) {
          result.raw = (data.__rawResult.text || '').slice(0, 1200);
          if (data.__rawResult._label) push('采用站点', true, data.__rawResult._label);
          delete data.__rawResult;
        }
        result.summary = '测试通过 · ' + desc + ' · 总耗时 ' + (Date.now() - t0) + 'ms';
      } catch (e3) {
        var pe = e3 && e3.isAdapterError
          ? { code: e3.code, title: e3.title, detail: e3.detail, hint: e3.hint }
          : { code: 'PARSE', title: '响应解析异常', detail: e3 && e3.message, hint: '' };
        push('数据解析', false, pe.title + '：' + pe.detail);
        result.error = pe;
        result.summary = '测试失败：' + pe.title;
      }
      emit('test', result);
      return result;
    }).catch(function (e) {
      push('未知异常', false, e && e.message);
      result.error = { code: 'UNKNOWN', title: '未知异常', detail: e && e.message, hint: '' };
      result.summary = '测试失败：未知异常';
      emit('test', result);
      return result;
    });
  }

  /* ---------------- 轮询调度 ----------------
     心跳按「所有启用接口里最短的间隔」走，每个接口再按自己的 nextDueAt 决定这一拍要不要查。
     这样 1 秒轮询的接口能实时刷新，60 秒的接口也不会被连带着每拍都打一次。 */
  var timer = null;
  function activeEndpoints() {
    return state.config.endpoints.filter(function (e) { return e.enabled; });
  }
  function dueEndpoints(now) {
    return activeEndpoints().filter(function (ep) {
      var rt = ensureRuntime(ep.id);
      return !rt.nextDueAt || rt.nextDueAt <= now;
    });
  }
  function tick(manual) {
    var now = Date.now();
    var eps = activeEndpoints();
    var due = manual ? eps : dueEndpoints(now);
    // 这一拍没有接口到点：不出事件，避免「第 N 轮 · 0 个接口」这种无意义的心跳刷屏
    if (!due.length) return Promise.resolve();
    state.tickSeq++;
    state.lastTickAt = now;
    emit('tick', { manual: !!manual, seq: state.tickSeq, count: due.length });
    return Promise.all(due.map(function (ep) { return pollEndpoint(ep, manual); })).then(function () {
      emit('tick-done', { manual: !!manual });
    });
  }
  function schedule() {
    clearTimeout(timer);
    if (state.paused) { state.nextTickAt = 0; return; }
    var ms = baseIntervalMs();
    state.nextTickAt = Date.now() + ms;
    timer = setTimeout(function () { tick(false).then(schedule); }, ms);
  }
  function start() { schedule(); }
  function stop() { clearTimeout(timer); timer = null; state.nextTickAt = 0; }
  function refreshNow() {
    clearTimeout(timer);
    return tick(true).then(schedule);
  }
  function setPaused(v) {
    state.paused = !!v;
    if (state.paused) stop(); else { tick(false).then(schedule); }
    emit('pause', state.paused);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      clearTimeout(timer);
    } else if (!state.paused) {
      tick(false).then(schedule);
    }
    emit('visibility', document.hidden);
  });

  /* ---------------- 配置变更 ---------------- */
  function upsertEndpoint(ep) {
    var list = state.config.endpoints;
    var i = list.findIndex(function (e) { return e.id === ep.id; });
    if (i >= 0) list[i] = ep; else list.push(ep);
    ensureRuntime(ep.id);
    save();
    emit('config', { reason: i >= 0 ? 'update' : 'add', id: ep.id });
    if (ep.enabled && !state.paused) pollEndpoint(ep, true).then(schedule);
    return ep;
  }
  function removeEndpoint(id) {
    state.config.endpoints = state.config.endpoints.filter(function (e) { return e.id !== id; });
    delete state.runtime[id];
    delete state.tests[id];
    save();
    emit('config', { reason: 'remove', id: id });
  }
  function toggleEndpoint(id, enabled) {
    var ep = state.config.endpoints.filter(function (e) { return e.id === id; })[0];
    if (!ep) return;
    ep.enabled = !!enabled;
    save();
    emit('config', { reason: 'toggle', id: id });
    if (ep.enabled && !state.paused) pollEndpoint(ep, true).then(schedule);
  }
  function updateGlobal(patch) {
    Object.keys(patch).forEach(function (k) { state.config[k] = patch[k]; });
    save();
    emit('config', { reason: 'global' });
    if (k_changed_interval(patch)) schedule();
  }
  function k_changed_interval(patch) { return 'interval' in patch || 'timeout' in patch; }
  function resetAll() {
    state.config = defaultConfig();
    state.runtime = {};
    state.tests = {};
    save();
    emit('config', { reason: 'reset' });
    tick(true).then(schedule);
  }

  /* ---------------- 同源代理探测 ---------------- */
  /** 探测当前是否由带 /api/proxy 的服务托管；纯静态（file:// 或静态托管）时返回 false */
  function detectGateway() {
    if (state.gateway !== null) return Promise.resolve(state.gateway);
    if (typeof location === 'undefined' || !/^https?:$/i.test(location.protocol)) {
      state.gateway = false;
      return Promise.resolve(false);
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 3000);
    return fetch('/api/health', { cache: 'no-store', signal: ctrl.signal, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        clearTimeout(timer);
        state.gateway = !!(j && j.proxy);
        return state.gateway;
      })
      .catch(function () {
        clearTimeout(timer);
        state.gateway = false;
        return false;
      });
  }

  /* ---------------- 导出 ---------------- */
  TOKEY.core = {
    state: state,
    on: on, emit: emit,
    load: load, save: save,
    uid: uid, ensureRuntime: ensureRuntime,
    detectGateway: detectGateway,
    pollEndpoint: pollEndpoint,
    testEndpoint: testEndpoint,
    start: start, stop: stop, refreshNow: refreshNow, setPaused: setPaused,
    upsertEndpoint: upsertEndpoint, removeEndpoint: removeEndpoint,
    toggleEndpoint: toggleEndpoint, updateGlobal: updateGlobal, resetAll: resetAll,
    defaultConfig: defaultConfig,
    intervalOf: intervalOf, baseIntervalMs: baseIntervalMs, normInterval: normInterval,
    HISTORY_MAX: HISTORY_MAX
  };
})(typeof window !== 'undefined' ? window : globalThis);
