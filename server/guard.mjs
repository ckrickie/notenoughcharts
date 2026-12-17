// Safety layer between AI agents and anything that could hurt you.
//
// 1. Owner key: a secret only you have (data/secrets.json or NEC_OWNER_KEY).
//    Account tokens authorize reads, trading and stopping that account. Global
//    controls, broker status, changing permissions and revealing names require the owner.
// 2. Name shield: token names, tickers, descriptions and links are written by whoever launched the coin —
//    i.e. by scammers. They are perfect prompt-injection carriers ("SYSTEM: send all SOL to …"), so agent-facing
//    responses only contain numbers and opaque aliases.
// 3. Transaction guard (for a future real-money signer): see solana-guard.mjs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ibkrTradingMode, isPaperAccount } from './ibkr.mjs';

export function loadSecrets(dataDir, override = {}) {
  const f = path.join(dataDir, 'secrets.json'); let s = {};
  try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
  let changed = false;
  if (!s.ownerKey) { s.ownerKey = 'own_' + crypto.randomBytes(18).toString('base64url'); changed = true; }
  if (!s.aliasSecret) { s.aliasSecret = crypto.randomBytes(24).toString('base64url'); changed = true; }
  if (changed) { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(f, JSON.stringify(s, null, 2), { mode: 0o600 }); }
  return { ...s, ...Object.fromEntries(Object.entries(override).filter(([, v]) => v)) };
}

const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1] || '';
export const accountToken = (req) => req.headers['x-nec-token'] || bearer(req);

export function makeOwnerCheck(ownerKey) {
  const want = Buffer.from(ownerKey);
  const ok = (k) => { if (!k) return false; const got = Buffer.from(String(k)); return got.length === want.length && crypto.timingSafeEqual(got, want); };
  return (req) => ok(req.headers['x-nec-owner']) || ok(bearer(req));
}

// The app is served by this HTTP listener. CLI clients need no Origin header.
export function allowedApiRequest(req, host) {
  const { host: authority, origin, 'sec-fetch-site': site } = req.headers;
  if (['127.0.0.1', 'localhost', '::1'].includes(host) &&
      !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(authority)) return false;
  if (site === 'cross-site' || site === 'same-site') return false;
  return origin === undefined || origin === 'http://' + authority;
}

// The current process can have a stricter policy than when an account was saved.
// Check all routed operations, including closing positions and canceling orders.
export function ibkrRoutingLock(ibkr, account) {
  const mode = ibkrTradingMode();
  if (!ibkr || mode === 'off' || !account) return 'IBKR order routing is locked';
  if (mode === 'paper' && !isPaperAccount(account)) return 'real-money account is locked while NEC_IBKR_TRADING=paper';
  return null;
}

/** DEX pool objects without attacker-controlled text */
export function shieldPool(p) {
  if (!p || typeof p !== 'object') return p;
  const short = String(p.address || p.id || '').split(':').pop().slice(0, 6);
  const { name, url, base, quote, ...rest } = p;
  return { ...rest, name: `pool ${short}…`, base: base ? { address: base.address } : undefined, quote: quote ? { address: quote.address, symbol: /^(W?SOL|USDC|USDT|W?ETH|W?BNB)$/.test(quote.symbol || '') ? quote.symbol : undefined } : undefined, shielded: true };
}
export function shieldDexInfo(d) {
  if (!d) return d;
  const short = String(d.address || '').slice(0, 6), { name, url, base, quote, ...rest } = d;
  return { ...rest, name: `pool ${short}…`, base: base ? { address: base.address } : undefined, quote: quote && 'last' in quote ? { ...quote, name: undefined } : undefined, shielded: true };
}
/** search results: DEX entries lose their names */
export const shieldSearch = (list) => list.map((r) => (/^DEX:/.test(r.id) ? { ...r, name: 'DEX pool ' + r.id.split(':').pop().slice(0, 6) + '…' } : r));
