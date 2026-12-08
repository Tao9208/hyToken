/* ==========================================================================
   混元ToKen监控平台 · 登录门与账号配置
   有后端（同源 /api）时强制登录，未登录看不到监控内容、也不能改配置；
   纯静态 file:// 打开时跳过登录，保留本地演示能力。
   ========================================================================== */
(function (global) {
  'use strict';
  var TOKEY = global.TOKEY;
  var gate, form, errBox, submitBtn, logoutBtn, userInput, passInput;
  var mode = 'login';
  var signedIn = false;
  var resolveAuth = null;

  function api(path, opts) {
    return fetch(path, Object.assign({
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }
    }, opts || {})).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) {
        return { ok: r.ok, status: r.status, data: j };
      });
    });
  }

  function hasBackend() {
    return /^https?:$/.test((global.location && global.location.protocol) || '');
  }

  function showError(msg) {
    if (!errBox) return;
    errBox.textContent = msg || '';
    errBox.hidden = !msg;
  }

  function setMode(m) {
    mode = m;
    Array.prototype.forEach.call(document.querySelectorAll('[data-auth-mode]'), function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-auth-mode') === m);
    });
    if (submitBtn) submitBtn.textContent = m === 'login' ? '登录' : '注册并登录';
    if (passInput) passInput.autocomplete = m === 'login' ? 'current-password' : 'new-password';
    showError('');
  }

  function finish(username) {
    signedIn = !!username;
    if (gate) gate.hidden = true;
    if (logoutBtn) logoutBtn.hidden = !signedIn;
    if (!resolveAuth) return;
    if (!signedIn) { resolveAuth(true); return; }
    // 从服务端读取该账号的配置写回本地缓存；main.js 随后的 core.load() 会拿到它
    api('/api/config').then(function (r) {
      if (r.ok && r.data && r.data.config && Array.isArray(r.data.config.endpoints)) {
        try { global.localStorage.setItem('tokey.monitor.config.v1', JSON.stringify(r.data.config)); }
        catch (e) { console.warn('[tokey] 服务端配置写入本地失败', e); }
      }
      resolveAuth(true);
    }).catch(function () { resolveAuth(true); });
  }

  function submit(e) {
    e.preventDefault();
    var username = (userInput && userInput.value || '').trim();
    var password = (passInput && passInput.value) || '';
    if (username.length < 3) return showError('用户名至少 3 位');
    if (password.length < 8) return showError('密码至少 8 位');
    var label = mode === 'login' ? '登录' : '注册并登录';
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '请稍候…'; }
    showError('');
    api('/api/auth/' + (mode === 'login' ? 'login' : 'register'), {
      method: 'POST',
      body: JSON.stringify({ username: username, password: password })
    }).then(function (r) {
      if (!r.ok || !r.data || !r.data.ok) {
        showError((r.data && r.data.error) || '操作失败，请重试');
        return;
      }
      finish(r.data.username);
    }).catch(function () {
      showError('无法连接服务，请检查网络后重试');
    }).then(function () {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = label; }
    });
  }

  function init() {
    gate = document.getElementById('authGate');
    form = document.getElementById('authForm');
    errBox = document.getElementById('authError');
    submitBtn = document.getElementById('authSubmit');
    logoutBtn = document.getElementById('btnLogout');
    userInput = document.getElementById('authUserInput');
    passInput = document.getElementById('authPassInput');
    if (form) form.addEventListener('submit', submit);
    Array.prototype.forEach.call(document.querySelectorAll('[data-auth-mode]'), function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-auth-mode')); });
    });
    if (logoutBtn) logoutBtn.addEventListener('click', function () {
      api('/api/auth/logout', { method: 'POST' }).catch(function () {}).then(function () {
        global.location.reload();
      });
    });
    return new Promise(function (resolve) {
      resolveAuth = resolve;
      if (!gate || !hasBackend()) { finish(null); return; }
      api('/api/auth/me').then(function (r) {
        if (r.ok && r.data && typeof r.data.authenticated === 'boolean') {
          if (r.data.authenticated) finish(r.data.username);
          else { gate.hidden = false; setMode('login'); }
        } else {
          // 静态托管没有后端 API：不强制登录，照常用本地配置
          finish(null);
        }
      }).catch(function () { finish(null); });
    });
  }

  /** core.save() 每次写本地配置后调用，把配置同步到服务端当前账号 */
  function saveRemote(cfg) {
    if (!signedIn || !hasBackend()) return;
    fetch('/api/config', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: cfg })
    }).catch(function (e) { console.warn('[tokey] 配置保存到服务端失败', e); });
  }

  TOKEY.auth = {
    init: init,
    saveRemote: saveRemote,
    isSignedIn: function () { return signedIn; }
  };
})(window);
