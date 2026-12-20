// One-click updates: fetch `main` from GitHub, fast-forward this folder, then the server restarts.
//
// Safe for a folder you also develop in. Uncommitted edits to tracked files are kept in a git
// stash, never discarded. Another branch checked out, or local commits on main that GitHub does not
// have, stop the update with a reason instead of rewriting anything. A folder extracted from the
// source ZIP has no .git: its first update turns it into a checkout of main. Untracked files
// (data/, node_modules/, .env) are never touched. The server and chart need no `npm install`.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const REPO = 'https://github.com/ckrickie/notenoughcharts.git';

export function createUpdater({ root, remote = REPO, branch = 'main', git = 'git', now = () => new Date() } = {}) {
  const run = (args) => new Promise((resolve) => execFile(git, args, {
    cwd: root, timeout: 180000, windowsHide: true, maxBuffer: 4 << 20,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || err?.message || '').trim(), missing: err?.code === 'ENOENT' })));
  const must = async (args, why) => { const r = await run(args); if (!r.ok) throw new UpdateError(`${why}: ${r.err.split('\n').pop() || 'git failed'}`); return r.out; };
  const info = async (ref) => {
    const r = await run(['log', '-1', '--format=%H%x1f%cI%x1f%s', ref]);
    if (!r.ok || !r.out) return null;
    const [commit, date, subject] = r.out.split('\x1f');
    return { commit, short: commit.slice(0, 7), date, subject };
  };
  const isCheckout = () => fs.existsSync(path.join(root, '.git'));
  let busy = false;

  /** The commit this folder runs, without touching the network. */
  async function current() { return isCheckout() ? info('HEAD') : null; }

  /** Ask GitHub for main and compare. Changes nothing in the working tree. */
  async function check() {
    if ((await run(['--version'])).missing) throw new UpdateError('Git is not installed. Install Git (on Windows: winget install Git.Git), then try again.');
    if (!isCheckout()) {
      const r = await run(['ls-remote', remote, `refs/heads/${branch}`]);
      if (!r.ok || !r.out) throw new UpdateError('Could not reach GitHub: ' + (r.err.split('\n').pop() || 'no answer'));
      return { available: true, current: null, latest: { commit: r.out.split(/\s/)[0], short: r.out.slice(0, 7) }, behind: null, note: 'This folder is not a git checkout yet. Updating turns it into one; your data stays.' };
    }
    const here = await must(['rev-parse', '--abbrev-ref', 'HEAD'], 'Could not read the current branch');
    const cur = await info('HEAD');
    if (here !== branch) return { available: false, current: cur, blocked: `Branch "${here}" is checked out. Switch to ${branch} to update.` };
    const remotes = (await run(['remote'])).out.split('\n');
    const from = remotes.includes('origin') ? 'origin' : remote;
    await must(['fetch', '--quiet', '--no-tags', from, `refs/heads/${branch}`], 'Could not reach GitHub');
    const latest = await info('FETCH_HEAD');
    const count = async (range) => +(await must(['rev-list', '--count', range], 'Could not compare versions')) || 0;
    const behind = await count('HEAD..FETCH_HEAD'), ahead = await count('FETCH_HEAD..HEAD');
    if (ahead) return { available: false, current: cur, latest, behind, blocked: `${branch} has ${ahead} local commit${ahead > 1 ? 's' : ''} that GitHub does not have. Push or move ${ahead > 1 ? 'them' : 'it'} first.` };
    return { available: behind > 0, current: cur, latest, behind };
  }

  /** Check, then install if there is something newer. */
  async function update() {
    if (busy) throw new UpdateError('An update is already running.');
    busy = true;
    try {
      const c = await check();
      if (!c.available) return { updated: false, ...c };
      if (!isCheckout()) {
        await must(['init', '--quiet'], 'Could not prepare this folder');
        await must(['remote', 'add', 'origin', remote], 'Could not prepare this folder');
        await must(['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${branch}`], 'Could not download the update');
        await must(['reset', '--quiet', '--hard', 'FETCH_HEAD'], 'Could not apply the update');
        await must(['branch', '-M', branch], 'Could not apply the update');
        return { updated: true, current: null, latest: await info('HEAD') };
      }
      let stashed = false;
      if ((await run(['status', '--porcelain', '--untracked-files=no'])).out) {
        await must(['-c', 'user.name=NotEnoughCharts', '-c', 'user.email=updates@localhost', 'stash', 'push', '--quiet', '-m', 'notenoughcharts: local changes before update ' + now().toISOString()], 'Could not set your local edits aside');
        stashed = true;
      }
      const m = await run(['merge', '--quiet', '--ff-only', 'FETCH_HEAD']);
      if (!m.ok) {
        if (stashed) await run(['stash', 'pop', '--quiet']);
        throw new UpdateError('Could not apply the update: ' + (m.err.split('\n').pop() || 'merge failed'));
      }
      return { updated: true, current: c.current, latest: await info('HEAD'), behind: c.behind, ...(stashed ? { stashed: 'Your local edits are kept in a git stash (git stash list).' } : {}) };
    } finally { busy = false; }
  }
  return { current, check, update };
}

export class UpdateError extends Error { constructor(m) { super(m); this.status = 409; } }
