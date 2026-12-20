// One-click updates against real git repositories: a bare "GitHub", a developer clone that
// publishes changes, and the app folder that updates itself. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createUpdater } from '../server/update.mjs';
import { createServer } from '../server/server.mjs';
import { FeedHub } from '../server/feeds.mjs';

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nec-update-'));
  const origin = path.join(dir, 'github.git'), dev = path.join(dir, 'dev'), app = path.join(dir, 'app');
  g(dir, 'init', '--quiet', '--bare', origin);
  g(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  g(dir, 'clone', '--quiet', origin, dev);
  fs.writeFileSync(path.join(dev, 'chart.js'), 'v1\n');
  g(dev, 'add', '.'); g(dev, 'commit', '--quiet', '-m', 'v1'); g(dev, 'push', '--quiet', 'origin', 'HEAD:main');
  g(dir, 'clone', '--quiet', origin, app);
  let n = 1;
  const publish = () => { n++; fs.writeFileSync(path.join(dev, 'chart.js'), `v${n}\n`); g(dev, 'commit', '--quiet', '-am', `v${n}`); g(dev, 'push', '--quiet', 'origin', 'HEAD:main'); return `v${n}\n`; };
  const head = (repo) => g(repo, 'rev-parse', 'HEAD');
  return { dir, origin, dev, app, publish, head, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('up to date, then one click installs what GitHub has', async () => {
  const f = fixture(), u = createUpdater({ root: f.app, remote: f.origin });
  try {
    assert.equal((await u.check()).available, false);
    assert.equal((await u.update()).updated, false);
    const want = f.publish(); f.publish();
    const c = await u.check();
    assert.equal(c.available, true); assert.equal(c.behind, 2); assert.equal(c.latest.commit, f.head(f.dev));
    assert.equal(read(f.app, 'chart.js'), 'v1\n', 'checking changes nothing');
    const r = await u.update();
    assert.equal(r.updated, true); assert.equal(r.latest.commit, f.head(f.dev)); assert.equal(r.stashed, undefined);
    assert.equal(read(f.app, 'chart.js'), 'v3\n'); assert.notEqual(want, 'v3\n');
    assert.equal((await u.current()).commit, f.head(f.dev));
  } finally { f.done(); }
});

test('edits to tracked files go into a stash instead of being lost; untracked files stay', async () => {
  const f = fixture(), u = createUpdater({ root: f.app, remote: f.origin });
  try {
    fs.writeFileSync(path.join(f.app, 'chart.js'), 'my experiment\n');
    fs.mkdirSync(path.join(f.app, 'data')); fs.writeFileSync(path.join(f.app, 'data', 'paper-state.json'), '{"accounts":{}}');
    f.publish();
    const r = await u.update();
    assert.equal(r.updated, true); assert.match(r.stashed, /git stash/);
    assert.equal(read(f.app, 'chart.js'), 'v2\n');
    assert.equal(read(f.app, 'data', 'paper-state.json'), '{"accounts":{}}');
    assert.match(g(f.app, 'stash', 'list'), /local changes before update/);
    assert.equal(g(f.app, 'stash', 'show', '-p').includes('+my experiment'), true);
  } finally { f.done(); }
});

test('local commits on main or another branch stop the update without rewriting anything', async () => {
  const f = fixture(), u = createUpdater({ root: f.app, remote: f.origin });
  try {
    fs.writeFileSync(path.join(f.app, 'mine.js'), 'x\n'); g(f.app, 'add', '.'); g(f.app, 'commit', '--quiet', '-m', 'local work');
    const before = f.head(f.app); f.publish();
    const r = await u.update();
    assert.equal(r.updated, false); assert.match(r.blocked, /1 local commit that GitHub does not have/);
    assert.equal(f.head(f.app), before);
    g(f.app, 'checkout', '--quiet', '-b', 'feature');
    const c = await u.check();
    assert.equal(c.available, false); assert.match(c.blocked, /Branch "feature" is checked out/);
  } finally { f.done(); }
});

test('a folder extracted from the source ZIP becomes a checkout on its first update', async () => {
  const f = fixture();
  try {
    f.publish();
    const zip = path.join(f.dir, 'zip'); fs.mkdirSync(path.join(zip, 'data'), { recursive: true });
    fs.writeFileSync(path.join(zip, 'chart.js'), 'v1\n'); fs.writeFileSync(path.join(zip, 'data', 'keep.json'), '1');
    const u = createUpdater({ root: zip, remote: f.origin });
    assert.equal(await u.current(), null);
    const c = await u.check();
    assert.equal(c.available, true); assert.equal(c.current, null); assert.match(c.note, /not a git checkout/);
    const r = await u.update();
    assert.equal(r.updated, true); assert.equal(read(zip, 'chart.js'), 'v2\n'); assert.equal(read(zip, 'data', 'keep.json'), '1');
    assert.equal(g(zip, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal((await u.check()).available, false, 'the next check sees an ordinary checkout');
  } finally { f.done(); }
});

test('a second click while updating and a missing Git are explained', async () => {
  const f = fixture(), u = createUpdater({ root: f.app, remote: f.origin });
  try {
    f.publish();
    const [a, b] = await Promise.allSettled([u.update(), u.update()]);
    assert.equal(a.value.updated, true); assert.match(b.reason.message, /already running/);
    await assert.rejects(createUpdater({ root: f.app, git: 'git-that-does-not-exist' }).check(), /Git is not installed/);
  } finally { f.done(); }
});

test('server: version is public, checking and updating need the owner key, then it restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nec-update-srv-'));
  let restarts = 0, latest = { commit: 'b'.repeat(40), short: 'bbbbbbb' };
  const updater = {
    current: async () => ({ commit: 'a'.repeat(40), short: 'aaaaaaa', date: '2026-12-20T15:00:00+01:00', subject: 'old' }),
    check: async () => ({ available: true, behind: 3, latest }),
    update: async () => ({ updated: true, behind: 3, latest }),
  };
  const srv = await createServer({ port: 0, dataDir: dir, quiet: true, ownerKey: 'owner-test', hub: new FeedHub({ fetch: async () => ({ ok: false, status: 404 }), WebSocket: null }), updater, restart: () => { restarts++; } });
  const base = `http://127.0.0.1:${srv.port}`;
  const call = (method, p, body, owner) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(owner ? { 'x-nec-owner': 'owner-test' } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const info = await call('GET', '/api/update');
    assert.equal(info.body.enabled, true); assert.equal(info.body.current.short, 'aaaaaaa'); assert.equal(info.body.restarts, true);
    assert.equal((await call('GET', '/api/health')).body.commit, 'aaaaaaa');
    assert.equal((await call('POST', '/api/update', {})).status, 403, 'agents cannot replace the code');
    assert.equal((await call('POST', '/api/update', { check: true }, true)).body.behind, 3);
    assert.equal(restarts, 0, 'a check never restarts');
    const r = await call('POST', '/api/update', {}, true);
    assert.equal(r.body.updated, true); assert.equal(r.body.restarting, true);
    await new Promise((ok) => setTimeout(ok, 400));
    assert.equal(restarts, 1);
  } finally { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
