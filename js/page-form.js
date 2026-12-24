// Sends the form on a guide page (home-fire-sprinkler-cost, home-fire-sprinklers)
// to /api/submit-lead. data-guide="<key>" makes it a guide download; without it
// the form is an enquiry for the chosen design package.
(function () {
  var openedAt = Date.now();
  document.querySelectorAll('[data-page-form]').forEach(function (form) {
    var btn = form.querySelector('[type=submit]');
    var ok = form.querySelector('[data-form-ok]');
    var err = form.querySelector('[data-form-err]');
    var label = btn.textContent;
    var guide = form.dataset.guide;

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var f = new FormData(form);
      var val = function (k) { return String(f.get(k) || '').trim(); };
      var track = window.rgTracking;
      var body = {
        name: val('name'), email: val('email'), website: val('website'),
        elapsedMs: Date.now() - openedAt,
        attribution: track ? track.attribution() : {},
      };
      if (guide) {
        body.type = 'guide';
        body.guide = guide;
      } else {
        body.package = val('package');
        body.phone = val('phone');
        body.location = val('location');
        body.contactMethod = body.phone ? 'Phone' : 'Email';
      }

      err.classList.add('hidden');
      btn.disabled = true;
      btn.textContent = 'Sending...';
      try {
        var res = await fetch('/api/submit-lead', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        var data = await res.json();
        if (!data.success) throw new Error('failed');
      } catch (x) {
        err.classList.remove('hidden');
        btn.disabled = false;
        btn.textContent = label;
        return;
      }
      btn.classList.add('hidden');
      ok.classList.remove('hidden');
      form.reset();
      if (track) { if (guide) track.guideDownload(guide); else track.lead(); }
    });
  });
})();
