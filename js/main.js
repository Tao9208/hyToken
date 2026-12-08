/* ==========================================================================
   混元ToKen监控平台 · 启动与轮询倒计时
   ========================================================================== */
(function (global) {
  'use strict';
  var TOKEY = global.TOKEY;
  var core = TOKEY.core;

  function applyDeepLinks() {
    // 深链：index.html#settings 直接打开设置面板
    if (global.location && global.location.hash === '#settings') TOKEY.ui.openSheet();
    // 深链参数：?palette=morandi&theme=dark 仅本次会话生效，不写入本地配置
    try {
      var q = new URLSearchParams(global.location.search || '');
      var pal = q.get('palette'), th = q.get('theme');
      if (pal || th) {
        if (pal) core.state.config.palette = pal;
        if (th) core.state.config.theme = th;
        TOKEY.ui.applyTheme();
        TOKEY.ui.renderTop();
      }
    } catch (e) { /* 老浏览器不支持 URLSearchParams 时忽略 */ }
  }

  // 登录门通过后才能加载配置、启动查询；未登录时页面被遮罩挡住。
  // 线上走 /api/proxy 转发，真实 API Key 才能避开浏览器跨域限制。
  (TOKEY.auth ? TOKEY.auth.init() : Promise.resolve(true)).then(function () {
    core.load();
    TOKEY.ui.init();
    return core.detectGateway();
  }).then(function () {
    TOKEY.ui.renderTop();
    core.refreshNow();   // 首轮立即查询，随后按间隔自动轮询
    applyDeepLinks();
  });

  var ring = document.getElementById('liveRing');
  var bar = document.getElementById('pulseBar');
  var text = document.getElementById('liveText');

  function frame() {
    var st = core.state;
    if (st.paused) {
      if (text) text.textContent = '已暂停';
      if (ring) ring.style.background = 'var(--divider)';
      if (bar) bar.style.transform = 'scaleX(0)';
    } else {
      var ms = core.baseIntervalMs ? core.baseIntervalMs() : Math.max(1000, (Number(st.config.interval) || 5) * 1000);
      var remain = st.nextTickAt ? Math.max(0, st.nextTickAt - Date.now()) : ms;
      var p = Math.min(1, Math.max(0, 1 - remain / ms));
      if (ring) ring.style.background = 'conic-gradient(var(--primary) ' + (p * 360).toFixed(1) + 'deg, var(--divider) 0)';
      if (bar) bar.style.transform = 'scaleX(' + p.toFixed(3) + ')';
      if (text) text.textContent = st.inFlight > 0 ? '查询中…'
        : (remain >= 60000 ? '下次 ' + Math.round(remain / 60000) + ' 分钟' : '下次 ' + (remain / 1000).toFixed(1) + 's');
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})(window);
