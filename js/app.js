/* Live Quiz — boot + tiny hash router (#/join, #/play, #/host) */
(function () {
  'use strict';

  var LQ = window.LQ;
  var currentCleanup = null;
  var rerenderQueued = false;

  function parseRoute() {
    var raw = String(window.location.hash || '');
    if (raw.charAt(0) === '#') raw = raw.slice(1);
    var qIndex = raw.indexOf('?');
    var path = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
    var query = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
    var name = path.replace(/^\/+|\/+$/g, '').toLowerCase();
    if (name !== 'play' && name !== 'host') name = 'join';
    var params;
    try {
      params = new URLSearchParams(query);
    } catch (err) {
      params = new URLSearchParams('');
    }
    return { name: name, params: params };
  }

  function queueRender() {
    if (rerenderQueued) return;
    rerenderQueued = true;
    setTimeout(function () {
      rerenderQueued = false;
      render();
    }, 0);
  }

  /*
   * Navigate to a hash route. If we are already on that exact hash the router
   * does not fire `hashchange`, so re-render explicitly (deferred, so calling
   * go() from inside a mount function never re-enters a half-finished mount).
   */
  LQ.go = function (hash) {
    var target = String(hash || '#/join');
    if (target.charAt(0) !== '#') target = '#' + target;
    if (window.location.hash === target) {
      queueRender();
    } else {
      window.location.hash = target;
    }
  };

  function render() {
    var app = document.getElementById('app');
    if (!app) return;

    if (currentCleanup) {
      var cleanup = currentCleanup;
      currentCleanup = null;
      try { cleanup(); } catch (err) { /* keep routing even if a screen fails to clean up */ }
    }
    try { LQ.closeAllDialogs(); } catch (err) { /* ignore */ }
    document.body.classList.remove('modal-open');

    var route = parseRoute();
    try { window.scrollTo(0, 0); } catch (err) { /* ignore */ }

    var result = null;
    try {
      if (route.name === 'host') result = LQ.mountHost(app, route);
      else if (route.name === 'play') result = LQ.mountPlay(app, route);
      else result = LQ.mountJoin(app, route);
    } catch (err) {
      if (window.console && console.error) console.error(err);
      LQ.renderFatal(app, 'Could not open this screen', LQ.friendlyError(err));
      result = null;
    }
    currentCleanup = typeof result === 'function' ? result : null;
  }

  function boot() {
    var app = document.getElementById('app');
    if (!app) return;

    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      LQ.renderFatal(app, 'Could not load the quiz library', 'The file js/vendor/supabase.min.js did not load. Check your connection and reload the page.');
      return;
    }

    var configError = LQ.initConfig();
    if (configError) {
      LQ.renderSetup(app, configError);
      return;
    }

    try {
      LQ.sb = window.supabase.createClient(LQ.cfg.url, LQ.cfg.key, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
          storageKey: 'lq.host.auth.v1'
        }
      });
    } catch (err) {
      LQ.renderFatal(app, 'Could not connect to Supabase', 'Check the SUPABASE_URL and SUPABASE_ANON_KEY in js/config.js, then reload the page.');
      return;
    }

    // Give the first visit a real route so Back/Forward behave predictably.
    if (!window.location.hash) {
      try { window.history.replaceState(null, '', '#/join'); } catch (err) { /* ignore */ }
    }

    window.addEventListener('hashchange', render);
    render();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
