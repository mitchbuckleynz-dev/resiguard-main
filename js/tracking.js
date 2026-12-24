// js/tracking.js
// Ad tags (GA4, Google Ads, Meta Pixel) and lead-source capture for the enquiry form.
//
// Paste the IDs below once the accounts exist. A blank ID means that tag is not loaded,
// so this file is safe to deploy before the ad accounts are set up.
//
//   ga4                 GA4 Measurement ID              e.g. 'G-ABC123XYZ9'
//   googleAds           Google Ads tag ID               e.g. 'AW-123456789'
//   googleAdsLeadLabel  Conversion label of the "Lead"  e.g. 'AbC-D_efG-h12_34-567'
//                       conversion action (Goals > Conversions > the action > Tag setup)
//   metaPixel           Meta Pixel / dataset ID         e.g. '123456789012345'
(function () {
  var CONFIG = {
    ga4: '',
    googleAds: 'AW-18643687351',
    googleAdsLeadLabel: '_x3nCJ2D0M8dELevgLpF',
    googleAdsGuideLabel: 'TALWCPHZ9dAdELevgLpF', // "Guide download" (secondary, not used for bidding)
    metaPixel: '1045487261181838',
  };

  // Local copies of the site (testing) must not send events to the ad platforms.
  if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) {
    CONFIG.ga4 = CONFIG.googleAds = CONFIG.metaPixel = '';
  }

  // ------------------------------------------------------------ Tags ----

  if (CONFIG.ga4 || CONFIG.googleAds) {
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + (CONFIG.ga4 || CONFIG.googleAds);
    document.head.appendChild(s);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    if (CONFIG.ga4) window.gtag('config', CONFIG.ga4);
    if (CONFIG.googleAds) window.gtag('config', CONFIG.googleAds);
  }

  if (CONFIG.metaPixel) {
    /* Meta Pixel base code */
    !function (f, b, e, v, n, t, s) {
      if (f.fbq) return; n = f.fbq = function () {
        n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
      };
      if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0';
      n.queue = []; t = b.createElement(e); t.async = !0; t.src = v;
      s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
    }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('init', CONFIG.metaPixel);
    window.fbq('track', 'PageView');
  }

  // ------------------------------------------------- Lead attribution ----
  // The latest ad click (UTM tags or click ID) is kept for 90 days, so a visitor who
  // clicks an ad today and comes back to enquire next week is still credited to it.

  var KEY = 'rg_attribution';
  var MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
  var PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
                'gclid', 'gbraid', 'wbraid', 'fbclid'];

  function load() {
    try {
      var saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (saved && Date.now() - saved.ts < MAX_AGE_MS) return saved;
    } catch (e) { /* storage blocked or corrupt: start fresh */ }
    return null;
  }

  var query = new URLSearchParams(location.search);
  var fromUrl = {};
  PARAMS.forEach(function (p) {
    var v = query.get(p);
    if (v) fromUrl[p] = v.slice(0, 200);
  });

  // Click IDs with no UTM tags (e.g. Google auto-tagging) still say where the visit came from.
  if (!fromUrl.utm_source) {
    if (fromUrl.gclid || fromUrl.gbraid || fromUrl.wbraid) { fromUrl.utm_source = 'google'; fromUrl.utm_medium = fromUrl.utm_medium || 'cpc'; }
    else if (fromUrl.fbclid) { fromUrl.utm_source = 'facebook'; fromUrl.utm_medium = fromUrl.utm_medium || 'paid_social'; }
  }

  var attribution = load();
  if (Object.keys(fromUrl).length) {
    fromUrl.landing_page = location.pathname + location.search;
    fromUrl.referrer = document.referrer.slice(0, 200);
    fromUrl.ts = Date.now();
    attribution = fromUrl;
    try { localStorage.setItem(KEY, JSON.stringify(attribution)); } catch (e) { /* ignore */ }
  } else if (!attribution) {
    // Untagged visit: record the referrer for this page view only.
    attribution = { referrer: document.referrer.slice(0, 200), landing_page: location.pathname };
  }

  window.rgTracking = {
    // Lead-source fields to send with the enquiry form.
    attribution: function () {
      var out = {};
      Object.keys(attribution).forEach(function (k) { if (k !== 'ts') out[k] = attribution[k]; });
      return out;
    },

    // Call after the enquiry is saved. Tells each loaded ad platform a lead happened.
    lead: function () {
      if (window.gtag) {
        if (CONFIG.ga4) window.gtag('event', 'generate_lead', { currency: 'NZD' });
        if (CONFIG.googleAds && CONFIG.googleAdsLeadLabel) {
          window.gtag('event', 'conversion', { send_to: CONFIG.googleAds + '/' + CONFIG.googleAdsLeadLabel });
        }
      }
      if (window.fbq) window.fbq('track', 'Lead');
    },

    // Call after a guide download request is saved. Deliberately NOT a "Lead":
    // Meta ad sets promoting the guide optimise for CompleteRegistration instead.
    // In Google Ads, "Guide download" is a SECONDARY conversion action: it shows in
    // "All conv." for reporting but bidding still optimises for enquiries only.
    guideDownload: function (guide) {
      var isSprinkler = guide === 'sprinklers';
      if (window.gtag && CONFIG.ga4) window.gtag('event', 'sign_up', { method: isSprinkler ? 'home_sprinkler_guide' : 'firefighting_water_guide' });
      if (window.gtag && CONFIG.googleAds && CONFIG.googleAdsGuideLabel) {
        window.gtag('event', 'conversion', { send_to: CONFIG.googleAds + '/' + CONFIG.googleAdsGuideLabel });
      }
      if (window.fbq) window.fbq('track', 'CompleteRegistration', { content_name: isSprinkler ? 'Home sprinkler guide' : 'Firefighting water guide' });
    },
  };
})();
