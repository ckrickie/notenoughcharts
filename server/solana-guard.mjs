// Transaction guard for a future real-money signer (not wired to any wallet yet — NotEnoughCharts holds no keys).
//
// The rule: an agent can only ever make the signer SWAP. It cannot send SOL or tokens anywhere.
// A signer process that holds the key must run every unsigned transaction through checkTransaction() and refuse
// to sign unless it returns ok. The checks fail closed: anything not explicitly understood is rejected.
//
//  • exactly one signer, and it is the wallet (fee payer)
//  • no address lookup tables (every account must be visible)
//  • top-level programs only from the allowlist; per program only these instructions:
//      ComputeBudget  set CU limit / CU price (total priority fee capped)
//      pump.fun       buy / sell, `user` = wallet, buy's max_sol_cost ≤ cap
//      PumpSwap       buy / sell, `user` = wallet, buy's max_quote_amount_in ≤ cap
//      AssociatedToken create / create-idempotent with payer = owner = wallet
//      Token(-2022)   SyncNative, CloseAccount back to the wallet — never Transfer/Approve/SetAuthority
//      System         Transfer ONLY to a Jito tip account and ≤ tip cap (everything else = sending SOL away)
// Inner instructions (CPI) are not inspected: what a program does internally is bounded by which programs and
// instructions are allowed, which is why the allowlist is short.
import crypto from 'node:crypto';

const ALPH = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58encode(buf) {
  let n = BigInt('0x' + (Buffer.from(buf).toString('hex') || '0')), s = '';
  while (n > 0n) { s = ALPH[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b === 0) s = '1' + s; else break; } return s;
}
export function b58decode(str) {
  let n = 0n; for (const ch of str) { const i = ALPH.indexOf(ch); if (i < 0) throw new Error('bad base58'); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex; const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let z = 0; for (const ch of str) { if (ch === '1') z++; else break; } return Buffer.concat([Buffer.alloc(z), body]);
}

export const PROGRAMS = {
  SYSTEM: '11111111111111111111111111111111',
  COMPUTE: 'ComputeBudget111111111111111111111111111111',
  TOKEN: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  TOKEN22: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  ATA: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  PUMP: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  PUMPSWAP: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
};
export const JITO_TIP_ACCOUNTS = ['96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5', 'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe', 'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY', 'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh', 'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt', 'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL', '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT'];
/** Anchor instruction discriminator: sha256("global:<name>")[0..8] */
export const disc = (name) => crypto.createHash('sha256').update('global:' + name).digest().subarray(0, 8);
const D = { buy: disc('buy'), sell: disc('sell') };

class Reader {
  constructor(b) { this.b = b; this.i = 0; }
  u8() { if (this.i >= this.b.length) throw new Error('truncated'); return this.b[this.i++]; }
  bytes(n) { if (this.i + n > this.b.length) throw new Error('truncated'); const x = this.b.subarray(this.i, this.i + n); this.i += n; return x; }
  shortvec() { let len = 0, size = 0; for (;;) { const e = this.u8(); len |= (e & 0x7f) << (size * 7); size++; if (!(e & 0x80)) break; if (size > 3) throw new Error('bad shortvec'); } return len; }
}
/** parse a wire transaction (signatures + legacy or v0 message) */
export function parseTransaction(input) {
  const buf = typeof input === 'string' ? Buffer.from(input, 'base64') : Buffer.from(input), r = new Reader(buf);
  const nsig = r.shortvec(); for (let i = 0; i < nsig; i++) r.bytes(64);
  let version = 'legacy'; const first = r.b[r.i]; if (first & 0x80) { version = first & 0x7f; r.u8(); if (version !== 0) throw new Error('unsupported message version ' + version); }
  const header = { required: r.u8(), roSigned: r.u8(), roUnsigned: r.u8() };
  const keys = []; for (let i = 0, n = r.shortvec(); i < n; i++) keys.push(b58encode(r.bytes(32)));
  r.bytes(32); // recent blockhash
  const ixs = []; for (let i = 0, n = r.shortvec(); i < n; i++) { const p = r.u8(); const acc = []; for (let j = 0, m = r.shortvec(); j < m; j++) acc.push(r.u8()); const data = Buffer.from(r.bytes(r.shortvec())); ixs.push({ programIndex: p, accounts: acc, data }); }
  let lookups = 0; if (version === 0) { lookups = r.shortvec(); }
  return { version, header, keys, instructions: ixs, lookups, signatures: nsig };
}

const u64 = (d, o) => d.length >= o + 8 ? d.readBigUInt64LE(o) : null;
/**
 * @param tx base64 / bytes of the unsigned transaction
 * @param opts {wallet, maxSolPerTx=0.5, maxTipSol=0.01, maxPrioritySol=0.01}
 * @returns {ok, reasons[], actions[]}
 */
export function checkTransaction(tx, { wallet, maxSolPerTx = 0.5, maxTipSol = 0.01, maxPrioritySol = 0.01 } = {}) {
  const reasons = [], actions = [];
  let m; try { m = parseTransaction(tx); } catch (e) { return { ok: false, reasons: ['unparseable transaction: ' + e.message], actions }; }
  if (!wallet) reasons.push('no wallet configured');
  if (m.header.required !== 1) reasons.push(`expects exactly 1 signer, tx wants ${m.header.required}`);
  if (m.keys[0] !== wallet) reasons.push('fee payer / signer is not the wallet');
  if (m.lookups) reasons.push('address lookup tables are not allowed (accounts must be visible)');
  if (m.instructions.length > 12) reasons.push('too many instructions');
  const lam = (sol) => BigInt(Math.round(sol * 1e9));
  let cuLimit = 200000n * BigInt(Math.max(1, m.instructions.length)), cuPrice = 0n;
  for (const [n, ix] of m.instructions.entries()) {
    const at = `#${n}`, prog = m.keys[ix.programIndex], acc = (i) => m.keys[ix.accounts[i]], d = ix.data;
    if (ix.programIndex >= m.keys.length || ix.accounts.some((a) => a >= m.keys.length)) { reasons.push(`${at}: references accounts outside the transaction`); continue; }
    if (prog === PROGRAMS.COMPUTE) {
      if (d[0] === 2 && d.length >= 5) { cuLimit = BigInt(d.readUInt32LE(1)); actions.push('compute limit ' + cuLimit); }
      else if (d[0] === 3 && d.length >= 9) { cuPrice = d.readBigUInt64LE(1); actions.push('compute price ' + cuPrice + ' µlamports'); }
      else reasons.push(`${at}: unexpected ComputeBudget instruction ${d[0]}`);
    } else if (prog === PROGRAMS.PUMP || prog === PROGRAMS.PUMPSWAP) {
      const kind = d.subarray(0, 8).equals(D.buy) ? 'buy' : d.subarray(0, 8).equals(D.sell) ? 'sell' : null, who = prog === PROGRAMS.PUMP ? 'pump.fun' : 'PumpSwap';
      if (!kind) { reasons.push(`${at}: ${who} instruction is not buy/sell`); continue; }
      const userIdx = prog === PROGRAMS.PUMP ? 6 : 1; if (acc(userIdx) !== wallet) reasons.push(`${at}: ${who} ${kind} for someone else's account`);
      if (kind === 'buy') { const max = u64(d, 16); if (max == null) reasons.push(`${at}: malformed buy`); else if (max > lam(maxSolPerTx)) reasons.push(`${at}: ${who} buy may spend ${Number(max) / 1e9} SOL > cap ${maxSolPerTx}`); else actions.push(`${who} buy, max ${Number(max) / 1e9} SOL`); }
      else actions.push(`${who} sell`);
    } else if (prog === PROGRAMS.ATA) {
      if (!(d.length === 0 || (d.length === 1 && (d[0] === 0 || d[0] === 1)))) reasons.push(`${at}: unexpected AssociatedToken instruction`);
      else if (acc(0) !== wallet || acc(2) !== wallet) reasons.push(`${at}: creates a token account for someone else`);
      else actions.push('create own token account');
    } else if (prog === PROGRAMS.TOKEN || prog === PROGRAMS.TOKEN22) {
      if (d[0] === 17) actions.push('sync native');
      else if (d[0] === 9) { if (acc(1) !== wallet || acc(2) !== wallet) reasons.push(`${at}: closes a token account into someone else's wallet`); else actions.push('close own token account'); }
      else reasons.push(`${at}: token instruction ${d[0]} not allowed (${{ 3: 'Transfer', 12: 'TransferChecked', 4: 'Approve', 13: 'ApproveChecked', 6: 'SetAuthority', 8: 'Burn' }[d[0]] || 'unknown'})`);
    } else if (prog === PROGRAMS.SYSTEM) {
      const type = d.length >= 4 ? d.readUInt32LE(0) : -1;
      if (type !== 2 || d.length < 12) { reasons.push(`${at}: system instruction ${type} not allowed`); continue; }
      const lamports = d.readBigUInt64LE(4), to = acc(1);
      if (acc(0) !== wallet) reasons.push(`${at}: transfer from another account`);
      else if (!JITO_TIP_ACCOUNTS.includes(to)) reasons.push(`${at}: SOL transfer to ${to} — sending funds is not allowed`);
      else if (lamports > lam(maxTipSol)) reasons.push(`${at}: Jito tip ${Number(lamports) / 1e9} SOL > cap ${maxTipSol}`);
      else actions.push(`Jito tip ${Number(lamports) / 1e9} SOL`);
    } else reasons.push(`${at}: program ${prog} is not on the allowlist`);
  }
  const prio = Number(cuPrice * cuLimit / 1000000n) / 1e9; if (prio > maxPrioritySol) reasons.push(`priority fee ${prio} SOL > cap ${maxPrioritySol}`);
  return { ok: reasons.length === 0, reasons, actions, prioritySol: prio };
}
