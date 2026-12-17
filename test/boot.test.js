'use strict';

/* Boot smoke test: the suites drive the app through app.listen(),
   which never runs start() — so a start()-only crash (a missing
   import in the scheduler block, round 23) shipped once. This
   test runs the real entrypoint as a child process, the way the
   droplet does, and asks it for /healthz. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('the server entrypoint boots and answers /healthz', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycashdot-boot-'));
  const port = 18777;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), MOCK_MODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errOut = '';
  child.stderr.on('data', (d) => { errOut += d; });
  try {
    const deadline = Date.now() + 15000;
    let ok = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok) { ok = true; break; }
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(ok, `server did not answer /healthz in 15s. stderr: ${errOut.slice(0, 500)}`);
  } finally {
    child.kill('SIGTERM');
  }
});
