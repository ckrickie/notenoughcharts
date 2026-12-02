// pump.fun mechanics, modelled as closely as public information allows.
//
// Bonding curve (verified against live create events: vSol·vTokens = 30 · 1.073e9 for every coin):
//   virtual SOL starts at 30, virtual tokens at 1,073,000,000, 793,100,000 tokens are for sale on the curve,
//   so the curve sells out (graduates to PumpSwap) at ~115 virtual / ~85 real SOL.
// Fees on the curve: 1.25 % of the SOL amount (0.95 % protocol + 0.30 % creator) on every buy and sell.
// Instructions work like the on-chain program:
//   buy(amount_tokens, max_sol_cost)   → you get exactly `amount` tokens or the tx fails (TooMuchSolRequired)
//   sell(amount_tokens, min_sol_output) → you get at least `min` SOL or the tx fails
// The UI computes `amount`/`min` from the price it shows you plus your slippage tolerance — so does this module.

export const CURVE = { VS0: 30, VT0: 1_073_000_000, FOR_SALE: 793_100_000, SUPPLY: 1_000_000_000, FEE: 0.0125, FEE_PROTOCOL: 0.0095, FEE_CREATOR: 0.003 };
CURVE.K = CURVE.VS0 * CURVE.VT0;
CURVE.VT_END = CURVE.VT0 - CURVE.FOR_SALE; // 279.9 M tokens left in virtual reserves when the curve sells out
CURVE.VS_END = CURVE.K / CURVE.VT_END; // ≈ 115.005 SOL
export const LAMPORTS = 1e9, BASE_FEE_SOL = 0.000005;

/** curve state from a price in SOL per token (the product vS·vT is fixed on the curve) */
export function stateFromPrice(p) { const vS = Math.sqrt(CURVE.K * p), vT = Math.sqrt(CURVE.K / p); return clampCurve({ vS, vT }); }
export function clampCurve(s) { let { vS, vT } = s; if (vT < CURVE.VT_END) { vT = CURVE.VT_END; vS = CURVE.VS_END; } if (vT > CURVE.VT0) { vT = CURVE.VT0; vS = CURVE.VS0; } return { vS, vT }; }
export const priceOf = (s) => s.vS / s.vT;
export const progressOf = (s) => Math.max(0, Math.min(1, (CURVE.VT0 - s.vT) / CURVE.FOR_SALE));
export const realSolOf = (s) => Math.max(0, s.vS - CURVE.VS0);
export const mcapSolOf = (s) => priceOf(s) * CURVE.SUPPLY;
/** shift the curve by paper traders' net tokens (their buys stay in the curve until they sell) */
export function withNet(s, netTokens) { if (!netTokens) return s; const k = s.vS * s.vT, vT = s.vT - netTokens; return clampCurve({ vS: k / vT, vT }); }

/** tokens you get for spending `sol` (fee included), capped at what is left on the curve */
export function tokensForSol(s, sol, fee = CURVE.FEE) {
  const x = sol / (1 + fee), k = s.vS * s.vT; let t = s.vT - k / (s.vS + x);
  return Math.max(0, Math.min(t, s.vT - CURVE.VT_END));
}
/** SOL needed (fee included) to buy exactly `tokens` */
export function solForTokens(s, tokens, fee = CURVE.FEE) {
  if (tokens >= s.vT - CURVE.VT_END + 1e-6) return Infinity; const k = s.vS * s.vT, x = k / (s.vT - tokens) - s.vS; return x * (1 + fee);
}
/** SOL you receive (after fee) for selling `tokens` */
export function solForSell(s, tokens, fee = CURVE.FEE) { const k = s.vS * s.vT, y = s.vS - k / (s.vT + tokens); return y * (1 - fee); }

/** constant-product pool (PumpSwap after graduation): base = token reserve, quote = SOL reserve */
export const amm = {
  tokensForSol: (r, sol, fee) => { const x = sol / (1 + fee); return r.base - (r.base * r.quote) / (r.quote + x); },
  solForTokens: (r, tokens, fee) => (tokens >= r.base ? Infinity : ((r.base * r.quote) / (r.base - tokens) - r.quote) * (1 + fee)),
  solForSell: (r, tokens, fee) => (r.quote - (r.base * r.quote) / (r.base + tokens)) * (1 - fee),
};

/** Execution model knobs. Latency/landing/MEV numbers are assumptions (not measured), tune them in /api/pump/config. */
export const EXEC_DEFAULTS = {
  viewDelayMs: 1000, // how old the data your agent sees is (RPC/indexer lag)
  latencyMedianMs: 1500, latencySigma: 0.7, // order → landed: log-normal
  slippagePct: 10, priorityFeeSol: 0.0005, // per-order defaults (agents can override)
  landRate: { high: 0.97, mid: 0.88, low: 0.6 }, // P(tx lands) by priority fee ≥0.0003 / ≥0.0001 / below
  sandwichRate: 0.3, sandwichMinSol: 0.05, // P(sandwich) on public buys ≥ minSol at 10 % slippage (scales with slippage), half that on sells
  protectExtraMs: 1200, protectTipSol: 0.0001, protectSandwichRate: 0.02, // Jito bundle / MEV-protected send
  migrationPauseSec: 60, ammFeeBps: null, // pause after the curve sells out; PumpSwap fee (null = market-cap tier)
};

/** log-normal latency with deterministic rng */
export function sampleLatency(rng, cfg, protect) {
  const z = rng.normal ? rng.normal() : 0, ms = cfg.latencyMedianMs * Math.exp(cfg.latencySigma * z) + (protect ? cfg.protectExtraMs : 0);
  return Math.max(250, Math.min(20000, ms));
}
export function landProbability(cfg, prioSol) { return prioSol >= 0.0003 ? cfg.landRate.high : prioSol >= 0.0001 ? cfg.landRate.mid : cfg.landRate.low; }

/**
 * Plan an order from what the agent SAW (delayed view): returns the on-chain arguments pump.fun's UI would send.
 * side buy: {sol} budget → amount tokens + max_sol_cost.  side sell: {tokens} → min_sol_output.
 */
export function planOrder(view, { side, sol, tokens, slippagePct }, venue = 'curve', fee = CURVE.FEE) {
  const slip = slippagePct / 100;
  if (side === 'buy') {
    const amount = venue === 'curve' ? tokensForSol(view, sol, fee) : amm.tokensForSol(view, sol, fee);
    if (!(amount > 0)) return { error: 'curve is sold out — wait for PumpSwap' };
    return { side, amount, maxSolCost: sol * (1 + slip), expectedSol: sol };
  }
  const exp = venue === 'curve' ? solForSell(view, tokens, fee) : amm.solForSell(view, tokens, fee);
  return { side, amount: tokens, minSolOutput: exp * (1 - slip), expectedSol: exp };
}

/**
 * Execute a planned order against the TRUE state at landing time. Returns
 * {status:'filled'|'failed'|'dropped', sol, tokens, avgPrice (SOL/token, ex-fee), fee, netFee, sandwichSol, reason}
 */
export function executePlan(plan, truth, { rng, cfg = EXEC_DEFAULTS, prioSol = cfg.priorityFeeSol, protect = false, venue = 'curve', fee = CURVE.FEE }) {
  const tip = protect ? cfg.protectTipSol : 0, netFee = BASE_FEE_SOL + prioSol + tip;
  if (rng() > landProbability(cfg, prioSol)) return { status: 'dropped', reason: 'transaction expired before landing (raise the priority fee)', netFee: 0 };
  const f = venue === 'curve' ? { buy: (t) => solForTokens(truth, t, fee), sell: (t) => solForSell(truth, t, fee) } : { buy: (t) => amm.solForTokens(truth, t, fee), sell: (t) => amm.solForSell(truth, t, fee) };
  const slack = plan.side === 'buy' ? plan.maxSolCost - f.buy(plan.amount) : f.sell(plan.amount) - plan.minSolOutput;
  if (!(slack >= 0)) return { status: 'failed', reason: plan.side === 'buy' ? 'slippage: TooMuchSolRequired (price moved up before your tx landed)' : 'slippage: TooLittleSolReceived (price moved down before your tx landed)', netFee };
  // sandwich: a searcher front-runs you and pushes your price to somewhere inside your remaining slippage room
  const size = plan.side === 'buy' ? plan.maxSolCost : plan.minSolOutput, slipScale = Math.min(1.5, ((plan.side === 'buy' ? plan.maxSolCost / plan.expectedSol - 1 : 1 - plan.minSolOutput / plan.expectedSol) / 0.10));
  const pSand = (protect ? cfg.protectSandwichRate : cfg.sandwichRate * slipScale) * (plan.side === 'sell' ? 0.5 : 1);
  let sandwich = 0; if (size >= cfg.sandwichMinSol && slack > 0 && rng() < pSand) sandwich = slack * (0.4 + 0.5 * rng());
  if (plan.side === 'buy') {
    const sol = f.buy(plan.amount) + sandwich, x = sol / (1 + fee);
    return { status: 'filled', side: 'buy', tokens: plan.amount, sol, avgPrice: x / plan.amount, fee: x * fee, netFee, sandwichSol: sandwich };
  }
  const sol = f.sell(plan.amount) - sandwich, y = sol / (1 - fee);
  return { status: 'filled', side: 'sell', tokens: plan.amount, sol, avgPrice: y / plan.amount, fee: y * fee, netFee, sandwichSol: sandwich };
}

/** PumpSwap LP fee tiers after graduation (by market cap in SOL; approximation of the 25-tier schedule) */
export function pumpswapFeeBps(mcapSol) {
  const t = [[4000, 125], [8000, 105], [14000, 95], [28000, 80], [55000, 65], [110000, 50], [200000, 40], [400000, 35]].find(([m]) => mcapSol < m);
  return t ? t[1] : 30;
}
