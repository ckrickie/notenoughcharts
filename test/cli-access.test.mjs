// Exercise the real CLI against a read-only, local fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

test('CLI passes the selected account credential on account reads', async (t) => {
  const token = randomUUID();
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end('{}');
      return;
    }
    const data = {
      '/api/accounts': { accounts: [] },
      '/api/leaderboard': { leaderboard: [] },
      '/api/accounts/example': { name: 'Example', positions: [], openOrders: [] },
    }[req.url];
    res.writeHead(data ? 200 : 404).end(JSON.stringify(data || {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = {
    NEC_URL: 'http://127.0.0.1:' + server.address().port,
    NEC_HOME: import.meta.dirname,
    NEC_ACCOUNT_ID: 'example',
    NEC_TOKEN: token,
  };
  for (const args of [['account', 'list'], ['board'], ['status']]) {
    const { stdout } = await promisify(execFile)(process.execPath, ['bin/nec.mjs', ...args, '--json'], { env });
    assert.ok(JSON.parse(stdout));
    assert.equal(stdout.includes(token), false);
  }
});
