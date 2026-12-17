'use strict';

/* Landing-page bootstrap — an external file on purpose: the site's
   Content Security Policy refuses inline scripts, so a bootstrap
   written into index.html would never execute (that is also why
   this file exists at all: the analytics snippet used to live
   inline and silently never loaded).

   Two jobs, both driven by /api/config:
   - GoatCounter pageviews, only when the server has a site code
     configured — with none, no analytics script loads at all.
     Counts this page view and nothing else: no cookies, no user
     data, ever.
   - The EDITION flag (see src/edition.js): on the free side the
     page must not pitch plans, trials, or bank sync, so the
     full-edition pieces are swapped for the free truth. The page
     as shipped IS the full edition; a config failure leaves it
     exactly as it is. */

fetch('/api/config')
  .then((r) => r.json())
  .then((cfg) => {
    if (cfg.edition === 'free') {
      for (const el of document.querySelectorAll('.ed-full')) el.hidden = true;
      const cta = document.getElementById('ctaBtn');
      if (cta) cta.textContent = 'Open the app — it\'s free';
      const note = document.getElementById('heroNote');
      if (note) note.textContent = 'It\'s free — no card, nothing to pay for, no bank connection. You run it by hand: a starting balance you type in, and your bills do the rest.';
      const privacy = document.getElementById('privacyBlurb');
      if (privacy) privacy.textContent = 'We store the minimum: your bills, your balances, and where your money is headed. Everything lives in your own account, and you can delete your account and all of its data at any time.';
    }
    if (!cfg.goatcounterCode) return;
    const s = document.createElement('script');
    s.async = true;
    s.src = 'https://gc.zgo.at/count.js';
    s.dataset.goatcounter = 'https://' + cfg.goatcounterCode + '.goatcounter.com/count';
    document.head.appendChild(s);
  })
  .catch(() => {});
