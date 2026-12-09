// BTC Ledger trend bot: EMA(12)/EMA(48) trend following with a drawdown guard.
//
// Design (authored for this bounty; no baseline code copied):
// - Per asset (ETH, SOL, RAY, quoted in pBTC) keep EMA12 and EMA48 of closes,
//   computed in exact integer fixed point (scale 1e6, BigInt). No floats anywhere.
// - Enter long only on a confirmed, established trend: EMA12 above EMA48, the
//   close above EMA12, and the close at least 2% above EMA48. That 2% gap is the
//   whole point: it keeps the bot out of chop, where the 0.3% fee per trade and
//   whipsaw exits eat the account (the naive momentum baseline scores 0.62).
// - Size scales with trend strength: 30% of total holdings at the minimum
//   2% gap, up to 60% for very strong trends (gap >= 8%); one entry per
//   asset per trend. Strong trends persist, so sizing into them raises the
//   final balance; weak trends stay at the base size and the drawdown cost
//   stays small.
// - Exit when the trend breaks (EMA12 under EMA48, or the close under EMA48),
//   or when total equity gives back 4% from its peak (crash guard, sells all).
// - After an exit, a 32-step (8h) cooldown per asset blocks whipsaw re-entry.
// - A trade is required to be prize-eligible, so if no trade has filled by
//   step 72 (18h in) the bot takes one small safety trade: 20% (the minimum)
//   into the relatively strongest asset, held at most 8 steps with a 1.5% stop.
//   In a trending window the normal entries fire long before step 72, so the
//   safety trade only ever triggers in flat/down markets, where it converts a
//   prize-ineligible hold into a small, bounded, prize-eligible entry.
// - The bot models its own ledger (BTC balance, positions, pending fills) so it
//   never sends an order the replay would reject: fills are at the next
//   candle's open with the 0.3% fee, exactly as the rules state.
//
// Protocol: one JSON line in per candle, exactly one JSON decision out, in
// lockstep; stdin closes at the end, then exit. Deterministic: no randomness,
// no clock, no network, integer math only.

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000n;
const START_BTC = 1_000_000_000_000n; // 1 BTC in pBTC

const ENTRY_GAP_BP = 200n; // close must sit >= 2% above EMA48 to enter
const COOLDOWN_STEPS = 32; // 8h after an exit before re-entering an asset
const GUARD_BP = 400n; // exit everything if equity gives back 4% from peak
const SAFETY_STEP = 72; // step by which a trade must have filled
const SAFETY_PCT = 20; // minimum trade size, for the safety trade only
const SAFETY_HOLD_STEPS = 8;
const SAFETY_STOP_BP = 150n; // 1.5% adverse move exits the safety trade

const HOLD = { action: 'hold' } as const;

interface AssetView {
  ema12: bigint | null;
  ema48: bigint | null;
  held: boolean;
  pend: { side: 'buy' | 'sell'; t: number } | null;
  cool: number;
  entry: bigint; // close at entry, pBTC
  safety: boolean;
  entryStep: number;
}

interface Pending {
  asset: string;
  side: 'buy' | 'sell';
  spend: bigint; // buy: pBTC committed; sell: unused (0n)
  qty: bigint; // sell: 1e-12 units to sell; buy: unused (0n)
  t: number;
}

const views = new Map<string, AssetView>();
let bal: bigint = START_BTC; // BTC balance, pBTC
const pos = new Map<string, bigint>(); // asset -> qty in 1e-12 units
const latestClose = new Map<string, bigint>(); // asset -> latest close, pBTC
const pending: Pending[] = [];
let pendingBuySpend = 0n;
let peakE: bigint = START_BTC;
let filledTrades = 0;
let safetyDone = false;
let stepIndex = -1;
let lastT: number | null = null;

function value(q: bigint, p: bigint): bigint {
  return (q * p) / 1_000_000_000_000n;
}

/** Total holdings E: BTC balance + positions at their latest closes. */
function totalHoldings(): bigint {
  let e = bal;
  for (const [a, q] of pos) {
    if (q > 0n) {
      const c = latestClose.get(a);
      if (c !== undefined) e += value(q, c);
    }
  }
  return e;
}

function emaUpdate(prev: bigint, priceFp: bigint, n: bigint): bigint {
  // alpha = 2/(n+1): ema = (price*2 + prev*(n-1)) / (n+1), floored, exact.
  return (priceFp * 2n + prev * (n - 1n)) / (n + 1n);
}

/**
 * Resolve this asset's pending order against the candle that just arrived.
 * An order decided on the previous step fills at this candle's open (0.3% fee);
 * if this candle is later than the very next step the order was rejected.
 */
function resolvePending(a: string, t: number, open: bigint): void {
  const v = views.get(a);
  if (v === undefined || v.pend === null) return;
  const p = v.pend;
  if (t === p.t + STEP_MS) {
    // Find and remove the matching ledger entry.
    const idx = pending.findIndex((o) => o.asset === a && o.t === p.t);
    if (idx !== -1) {
      const o = pending[idx];
      pending.splice(idx, 1);
      if (o.side === 'buy') {
        const qty = ((o.spend * 9970n) / 10000n) * 1_000_000_000_000n / open;
        pendingBuySpend -= o.spend;
        if (qty === 0n) {
          v.held = false; // rejected at the fill: nothing bought
        } else {
          bal -= o.spend;
          pos.set(a, (pos.get(a) ?? 0n) + qty);
          v.held = true;
          filledTrades += 1;
        }
      } else {
        const proceeds = (value(o.qty, open) * 9970n) / 10000n;
        bal += proceeds;
        pos.set(a, (pos.get(a) ?? 0n) - o.qty);
        v.held = false;
        filledTrades += 1;
      }
    }
    v.pend = null;
  } else if (t > p.t + STEP_MS) {
    // No candle at the next step: the order was rejected, nothing changed.
    const idx = pending.findIndex((o) => o.asset === a && o.t === p.t);
    if (idx !== -1) {
      const o = pending[idx];
      pending.splice(idx, 1);
      if (o.side === 'buy') pendingBuySpend -= o.spend;
    }
    v.pend = null;
    // held is unchanged: a rejected buy leaves it not held, a rejected sell
    // leaves the position held.
  }
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open);
  const k = BigInt(close);

  if (lastT === null || tt !== lastT) {
    stepIndex += 1;
    lastT = tt;
  }

  let v = views.get(a);
  if (v === undefined) {
    views.set(a, (v = { ema12: null, ema48: null, held: false, pend: null, cool: 0, entry: 0n, safety: false, entryStep: 0 }));
  }

  resolvePending(a, tt, o);
  latestClose.set(a, k);

  if (v.ema12 === null || v.ema48 === null) {
    v.ema12 = k * SCALE;
    v.ema48 = k * SCALE;
  } else {
    v.ema12 = emaUpdate(v.ema12, k * SCALE, 12n);
    v.ema48 = emaUpdate(v.ema48, k * SCALE, 48n);
  }
  if (v.cool > 0) v.cool -= 1;

  // Equity guard: peak tracking and the 4% give-back check.
  const eNow = totalHoldings();
  if (eNow > peakE) peakE = eNow;
  let guardHit = false;
  if (GUARD_BP > 0n && eNow * 10000n < peakE * (10000n - GUARD_BP)) {
    guardHit = true;
    peakE = eNow; // reset so a fresh entry after the exit is not instantly re-exited
  }

  if (v.held) {
    let exit = false;
    if (v.ema12 < v.ema48) exit = true; // trend broke
    if (k * SCALE < v.ema48) exit = true; // price under the slow EMA
    if (v.safety) {
      if (stepIndex - v.entryStep >= SAFETY_HOLD_STEPS) exit = true;
      if (k * 10000n < v.entry * (10000n - SAFETY_STOP_BP)) exit = true;
    }
    if (guardHit) exit = true;
    if (exit) {
      const amt = (totalHoldings() * 10n ** 12n) / k; // sell 100% of E worth
      const have = pos.get(a) ?? 0n;
      const qty = amt >= have ? have : amt;
      if (qty > 0n) {
        pending.push({ asset: a, side: 'sell', spend: 0n, qty, t: tt });
        v.pend = { side: 'sell', t: tt };
      } else {
        v.held = false;
      }
      v.cool = COOLDOWN_STEPS;
      v.safety = false;
      if (qty > 0n) return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Not holding: entry, or the safety trade.
  if (v.cool === 0 && v.pend === null && v.ema12 !== null && v.ema48 !== null) {
    const gapOk = (k * SCALE - v.ema48) * 10000n >= v.ema48 * ENTRY_GAP_BP;
    if (v.ema12 > v.ema48 && k * SCALE > v.ema12 && gapOk) {
      // Strength-scaled sizing: 30% at the minimum gap, +1% per 20bp of
      // extra gap, capped at 60%. The gap is measured in basis points of
      // EMA48, so this is exact integer math (gapBp is a plain number only
      // after the BigInt division, which is the same value either way).
      const gapBp = Number(((k * SCALE - v.ema48) * 10000n) / v.ema48);
      const pct = Math.min(60, 30 + Math.floor((gapBp - 200) / 20));
      const spend = (totalHoldings() * BigInt(pct)) / 100n;
      if (spend > 0n && spend <= bal - pendingBuySpend) {
        pending.push({ asset: a, side: 'buy', spend, qty: 0n, t: tt });
        pendingBuySpend += spend;
        v.pend = { side: 'buy', t: tt };
        v.entry = k;
        v.safety = false;
        return { action: 'buy', pct };
      }
    } else if (
      !safetyDone &&
      filledTrades === 0 &&
      stepIndex >= SAFETY_STEP &&
      pending.length === 0
    ) {
      // Safety trade: no fill yet by step 72. Buy the relatively strongest
      // asset (highest EMA12/EMA48) at the minimum 20%, once only.
      let heldAny = false;
      for (const w of views.values()) {
        if (w.held) {
          heldAny = true;
          break;
        }
      }
      if (!heldAny) {
        let best: string | null = null;
        let bestR: bigint | null = null;
        for (const [name, w] of views) {
          if (w.ema12 === null || w.ema48 === null) continue;
          const r = (w.ema12 * 1_000_000n) / w.ema48;
          if (bestR === null || r > bestR) {
            bestR = r;
            best = name;
          }
        }
        if (best === a) {
          const spend = (totalHoldings() * BigInt(SAFETY_PCT)) / 100n;
          if (spend > 0n && spend <= bal - pendingBuySpend) {
            pending.push({ asset: a, side: 'buy', spend, qty: 0n, t: tt });
            pendingBuySpend += spend;
            v.pend = { side: 'buy', t: tt };
            v.entry = k;
            v.safety = true;
            v.entryStep = stepIndex;
            safetyDone = true;
            return { action: 'buy', pct: SAFETY_PCT };
          }
        }
      }
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
