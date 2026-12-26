(function () {
  var script = document.currentScript;
  var targetId = script && script.getAttribute("data-bootstrap-target");
  var node = targetId ? document.getElementById(targetId) : null;
  if (!node || !node.textContent) return;
  var config;
  try {
    config = JSON.parse(node.textContent);
  } catch {
    return;
  }
  if (!config || typeof config !== "object" || config.version !== 1 || !Array.isArray(config.requests) || !config.policy) return;
  var host = window.location.hostname;
  if (window.__pharosDataBootstrap || window.location.pathname !== config.route || config.policy.disabled) return;
  if (
    !config.policy.anyHostname
    && (!Array.isArray(config.policy.hostnames) || config.policy.hostnames.indexOf(host) === -1)
    && (!config.policy.hostnameSuffix || !host.endsWith(config.policy.hostnameSuffix))
  ) {
    return;
  }

  // Without an unexpired browser session every speculative read below is a certain 401.
  if (document.querySelector('meta[name="pharos-site-session"][content="required"]')) {
    var sessionCfg = config.session;
    if (!sessionCfg || typeof sessionCfg.storageKey !== "string" || typeof sessionCfg.maxLifetimeSec !== "number") return;
    try {
      var expiry = Number(window.localStorage.getItem(sessionCfg.storageKey));
      var nowSec = Date.now() / 1000;
      if (!Number.isSafeInteger(expiry) || expiry <= nowSec || expiry > nowSec + sessionCfg.maxLifetimeSec) return;
    } catch {
      return;
    }
  }

  var entries = new Map();
  var handoffTimer = 0;
  var registry = {
    version: 1,
    route: config.route,
    expiresAt: Date.now() + config.handoffMs,
    entries: entries,
    discard: function () {
      entries.forEach(function (entry) {
        entry.controller.abort(new DOMException("Document bootstrap discarded", "AbortError"));
      });
      entries.clear();
      clearTimeout(handoffTimer);
      window.removeEventListener("pagehide", registry.discard);
      window.removeEventListener("popstate", registry.discard);
    },
  };
  window.__pharosDataBootstrap = registry;
  handoffTimer = setTimeout(registry.discard, config.handoffMs);
  window.addEventListener("pagehide", registry.discard);
  window.addEventListener("popstate", registry.discard);

  for (var i = 0; i < config.requests.length; i++) {
    var req = config.requests[i];
    if (!req || entries.has(req.key) || typeof req.url !== "string" || !req.url.startsWith("/_site-data/")) continue;
    (function (request) {
      var controller = new AbortController();
      var timeout = setTimeout(function () {
        controller.abort(new DOMException("API request timed out after " + config.timeoutMs + "ms", "TimeoutError"));
      }, config.timeoutMs);
      var outcome = fetch(request.url, {
        headers: { Accept: config.accept },
        signal: controller.signal,
      }).then(function (response) {
        return response.text().then(
          function (bodyText) {
            controller.signal.throwIfAborted();
            return { ok: true, body: { status: response.status, headers: Array.from(response.headers.entries()), bodyText: bodyText } };
          },
          function (error) {
            if (response.status >= 200 && response.status < 300) throw error;
            controller.signal.throwIfAborted();
            return { ok: true, body: { status: response.status, headers: Array.from(response.headers.entries()), bodyText: null } };
          },
        );
      }).catch(function (error) {
        return { ok: false, error: controller.signal.aborted ? controller.signal.reason : error };
      }).finally(function () {
        clearTimeout(timeout);
      });
      entries.set(request.key, { url: request.url, accept: config.accept, controller: controller, outcome: outcome });
    })(req);
  }
})();
