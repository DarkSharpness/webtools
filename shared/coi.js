// Opt a page into cross-origin isolation (see coi-sw.js at the site root).
// Classic script, loaded in <head> before anything else:
//   <script src="../shared/coi.js"></script>
// On the first visit it registers the worker and reloads once so the page is
// served through it; afterwards `crossOriginIsolated` is true.
(() => {
  if (window.crossOriginIsolated || !window.isSecureContext || !('serviceWorker' in navigator)) return;
  // This file is at <root>/shared/coi.js; the worker sits at <root>/coi-sw.js.
  const sw = new URL('../coi-sw.js', document.currentScript.src);
  const KEY = 'webtools.coi-reloaded';
  navigator.serviceWorker.register(sw).then(reg => {
    // Reload at most once per session, in case isolation fails anyway
    // (e.g. a browser that does not honor the headers): no reload loops.
    if (sessionStorage.getItem(KEY)) return;
    const reload = () => {
      sessionStorage.setItem(KEY, '1');
      location.reload();
    };
    if (reg.active && !navigator.serviceWorker.controller) reload();
    else navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true });
  }).catch(err => console.warn('coi: service worker registration failed', err));
})();
