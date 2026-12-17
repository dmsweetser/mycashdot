'use strict';

/**
 * GoatCounter pageview counting — privacy-friendly and cookieless,
 * which fits this product: it counts page views and nothing else.
 *
 * Driven entirely by the GOATCOUNTER_CODE env var (the site code
 * Daniel registered, e.g. "mycashdot"). When it is unset — local dev,
 * the test suite, any deployment that hasn't opted in — the code is
 * empty, /api/config reports null, and NO analytics script loads
 * anywhere. The code becomes part of a URL on the client, so anything
 * that isn't a plain slug is treated as unset.
 */

function goatcounterCode() {
  const raw = String(process.env.GOATCOUNTER_CODE || '').trim();
  return /^[a-z0-9][a-z0-9-]*$/i.test(raw) ? raw : '';
}

module.exports = { goatcounterCode };
