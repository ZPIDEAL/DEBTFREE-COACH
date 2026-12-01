/* ============================================================
   DebtFree Coach — first-party funnel measurement beacon.
   Sends tiny anonymous events to POST /api/events: a pageview on
   load, plus clicks on elements marked for tracking (trial CTAs).
   Page code can also fire events via window.DFCEvent(type).
   PRIVACY: the payload is only { type, path, utm_source,
   referrer_host } — the pathname (never the query string), the
   utm_source tag, and the host (not the full URL) of the site
   that sent the visitor. No names, emails, IPs, user agents, or
   anything typed into any form or calculator.
   FAILURE RULE: measurement must never break a page or a
   purchase — every call is wrapped so any error is swallowed.
   ============================================================ */
(function () {
  'use strict';

  var ENDPOINT = '/api/events';

  function utmSource() {
    try {
      return new URLSearchParams(window.location.search).get('utm_source') || '';
    } catch (e) { return ''; }
  }

  function referrerHost() {
    try {
      if (!document.referrer) return '';
      var host = new URL(document.referrer).hostname;
      /* Same-host referrers are internal navigation, not a source. */
      return host && host !== window.location.hostname ? host : '';
    } catch (e) { return ''; }
  }

  function send(type) {
    try {
      var body = JSON.stringify({
        type: type,
        path: window.location.pathname,
        utm_source: utmSource(),
        referrer_host: referrerHost(),
      });
      if (navigator.sendBeacon) {
        var blob = new Blob([body], { type: 'text/plain' });
        if (navigator.sendBeacon(ENDPOINT, blob)) return;
      }
      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        keepalive: true,
      }).catch(function () { /* measurement only — ignore failures */ });
    } catch (e) { /* measurement only — never break the page */ }
  }

  window.DFCEvent = send;

  /* Pageview on load. */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { send('pageview'); });
  } else {
    send('pageview');
  }

  /* CTA clicks, delegated in the capture phase so the beacon fires
     even when the click navigates away: the home page's trial
     buttons (.js-start-trial) and anything explicitly marked with
     data-dfc-event="<type>" (e.g. the widget trial link on
     /debt-free-date). */
  document.addEventListener('click', function (e) {
    try {
      var t = e.target;
      if (!t || !t.closest) return;
      var marked = t.closest('[data-dfc-event]');
      if (marked) { send(marked.getAttribute('data-dfc-event')); return; }
      if (t.closest('.js-start-trial')) send('cta_trial');
    } catch (err) { /* measurement only */ }
  }, true);
})();
