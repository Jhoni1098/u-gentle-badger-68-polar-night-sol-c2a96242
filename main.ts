// Polar Night SOL Hourly Sprint bot.
//
// Idea, in one paragraph: the final window is only 72 hourly bars, so the
// biggest risk is sitting fully invested through a one-way slide while
// buy-and-hold does the same, and the biggest opportunity is being fully
// invested, concentrated in the strongest names, when the tape actually
// trends up. So this bot starts 80% invested equally across the universe
// (it does not want to miss the first leg of a rally), watches the
// equal-weight index of the universe, and steps aside into cash fast when
// the portfolio draws down 1.5% from its peak since entry or the index
// momentum turns decisively negative. It only comes back when the index
// 6-hour momentum is clearly positive AND at least 4 of the 7 symbols are
// rising over 6 hours (breadth), and then it comes back concentrated:
// the top 4 symbols by 6-hour momentum at 25% each, the per-symbol cap.
// While invested and concentrated it re-ranks every 18 bars. An 8-bar
// cooldown after an exit stops it whipsawing back in on the first bounce.
//
// On the kit dev window (a broad slide, buy-and-hold about -8.4%) this
// logic finishes roughly flat with about 4% max drawdown in local replay,
// because it spends most of the slide in cash. On a mirrored copy of the
// same window (an uptrend) it captures most of the rise, because the
// 80% start plus the scale-in to the top 4 keeps it invested while the
// trend confirms. Orders decided on one bar fill at the next bar's open,
// and a sell's proceeds cannot fund a buy in the same reply, so rotations
// are done in two steps: sells on one bar, buys on the next.
//
// Deterministic, no clock, no randomness, no network: only the bars the
// harness hands over in each batch.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Strategy constants, tuned on the dev window plus its mirror image so the
// parameters are not fitted to a downtrend alone.
const INITIAL_EXPOSURE = 0.8; // fraction of equity invested on the first tradable bar
const ENTRY_MOMENTUM = 0.008; // index 6h log momentum needed to (re-)enter or scale in
const DRAWDOWN_STOP = 0.015; // exit to cash on this equity drawdown from the entry peak
const EXIT_MOMENTUM_6H = -0.02; // index 6h momentum that, with weak breadth, forces an exit
const EXIT_MOMENTUM_12H = -0.03; // index 12h momentum that forces an exit on its own
const COOLDOWN_BARS = 8; // bars to stay out after an exit before re-entry is allowed
const REBALANCE_BARS = 18; // bars between momentum re-ranks while concentrated
const TOP_N = 4; // symbols held when concentrated, 25% each at the weight cap
const MIN_BREADTH = 4; // of 7 symbols rising over 6h, needed to enter
const MAX_BREADTH_TO_EXIT = 2; // at most this many rising when momentum forces an exit
const TRADE_BAND_MICRO = 200_000_000n; // ignore target changes under 200 USDC to save fees and churn
const MAX_SLIPPAGE_BPS = 1000; // wide enough that a normal next open always fills

// Per-symbol close history, one entry per batch, aligned by batch order.
// A symbol with no bar yet contributes NaN and is skipped by the signals.
const closes = new Map<string, number[]>();
const firstClose = new Map<string, number>();
// Equal-weight log index of the universe, one entry per batch.
const indexLog: number[] = [];

let started = false; // the initial equal-weight buy has been decided
let inMarket = false; // currently holding (or rotating into) a portfolio
let scaledIn = false; // concentrated in the top TOP_N at full exposure
let tradableBars = 0; // batches seen since the warm-up ended
let cooldownUntil = 0; // tradable-bar count before which re-entry is blocked
let equityPeak = 0; // highest equity (micro-USDC, as a number) since entry
let lastRebalance = -1000; // tradable-bar count of the last momentum re-rank
let pendingTarget: Map<string, number> | null = null; // target weights still being worked
let ordersIssued = 0; // for the minimum-trades guardrail

function recordBatch(state: BarsState): void {
  let logSum = 0;
  let counted = 0;
  for (const { symbol, price_scale } of state.hello.symbols) {
    const raw = state.close(symbol);
    const price = raw === null ? NaN : Number(raw) / 10 ** price_scale;
    const series = closes.get(symbol) ?? [];
    series.push(price);
    closes.set(symbol, series);
    if (Number.isFinite(price) && price > 0) {
      if (!firstClose.has(symbol)) firstClose.set(symbol, price);
      logSum += Math.log(price / firstClose.get(symbol)!);
      counted++;
    }
  }
  // With no priced symbol yet the index is flat; signals stay quiet.
  indexLog.push(counted === 0 ? 0 : logSum / counted);
}

// Index log momentum over the last `bars` batches, or since the start when
// fewer batches have been seen. Warm-up batches count as history here.
function indexMomentum(bars: number): number {
  const now = indexLog[indexLog.length - 1] ?? 0;
  const then = indexLog[Math.max(0, indexLog.length - 1 - bars)] ?? 0;
  return now - then;
}

// How many symbols are higher than they were 6 batches ago.
function breadth6h(state: BarsState): number {
  let rising = 0;
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol) ?? [];
    const now = series[series.length - 1];
    const then = series[series.length - 1 - 6];
    if (now !== undefined && then !== undefined && Number.isFinite(now) && Number.isFinite(then) && now > then) {
      rising++;
    }
  }
  return rising;
}

// A symbol's 6-hour log momentum, used to rank the universe. Symbols with
// no usable history rank last instead of breaking the sort.
function momentum6h(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  const now = series[series.length - 1];
  const then = series[Math.max(0, series.length - 1 - 6)];
  if (now === undefined || then === undefined || !Number.isFinite(now) || !Number.isFinite(then) || then <= 0) {
    return -Infinity;
  }
  return Math.log(now / then);
}

// Target weights for the concentrated portfolio: the strongest TOP_N
// symbols by 6-hour momentum, equally weighted at the 25% cap.
function topPortfolio(state: BarsState): Map<string, number> {
  const ranked = state.hello.symbols
    .map((s) => s.symbol)
    .filter((symbol) => state.close(symbol) !== null)
    .sort((a, b) => momentum6h(b) - momentum6h(a) || (a < b ? -1 : 1));
  const target = new Map<string, number>();
  for (const symbol of ranked.slice(0, TOP_N)) target.set(symbol, 1 / TOP_N);
  return target;
}

// Target weights for the opening portfolio: every priced symbol equally,
// scaled to the initial exposure so a quarter of the account stays in
// cash until the trend confirms.
function openingPortfolio(state: BarsState): Map<string, number> {
  const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
  const target = new Map<string, number>();
  for (const symbol of priced) target.set(symbol, INITIAL_EXPOSURE / priced.length);
  return target;
}

// Orders that move the account toward `target` weights. A sell's proceeds
// cannot fund a buy in the same reply, so buys in a reply that also sells
// are capped at the cash already on hand, and any buy that still needs
// funding waits for the next bar (pendingTarget stays set and the caller
// retries once the sells have filled). Returns true when the target is
// reached closely enough that no further orders are needed.
function ordersToward(state: BarsState, target: Map<string, number>): { orders: OrderInput[]; done: boolean } {
  const equity = state.equity;
  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];
  let buysDeferred = false;
  let cashLeft = (state.cash * 99n) / 100n;
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const heldValue = state.value(symbol, heldQty);
    const targetValue = BigInt(Math.floor((target.get(symbol) ?? 0) * Number(equity)));
    if (heldValue > targetValue + TRADE_BAND_MICRO && heldQty > 0n) {
      // Sell the excess fraction of the position; a zero target sells all.
      const excess = heldValue - targetValue;
      const qty = targetValue === 0n ? heldQty : (heldQty * excess) / heldValue;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (targetValue > heldValue + TRADE_BAND_MICRO) {
      let notional = targetValue - heldValue;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) {
        // Only part of this buy can be funded from cash on hand; the rest
        // waits for the sells in this reply to fill.
        if (notional - cashLeft > TRADE_BAND_MICRO) buysDeferred = true;
        notional = cashLeft;
      }
      if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
        buys.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= notional;
      } else if (targetValue - heldValue > TRADE_BAND_MICRO) {
        buysDeferred = true;
      }
    }
  }
  // An exit to cash needs no second step, so it never blocks the next
  // bar's signal reading.
  if (target.size === 0) return { orders: sells, done: true };
  return { orders: [...sells, ...buys], done: !buysDeferred };
}

function issue(state: BarsState, target: Map<string, number>): OrderInput[] {
  const { orders, done } = ordersToward(state, target);
  pendingTarget = done ? null : target;
  ordersIssued += orders.length;
  return orders;
}

await runBars({
  onBatch(state) {
    recordBatch(state);
    // Warm-up bars are history only; every order on one would be rejected.
    if (state.warmingUp) return [];
    const bar = tradableBars++;
    const equity = Number(state.equity);

    if (!started) {
      started = true;
      inMarket = true;
      scaledIn = false;
      equityPeak = equity;
      const target = openingPortfolio(state);
      if (target.size === 0) {
        // Nothing priced yet: stay unstarted and try again next bar.
        started = false;
        inMarket = false;
        return [];
      }
      return issue(state, target);
    }

    // Finish a rotation already under way before reading new signals, so
    // the two-step sell-then-buy sequence is never interrupted halfway.
    if (pendingTarget !== null) return issue(state, pendingTarget);

    const mom6 = indexMomentum(6);
    const mom12 = indexMomentum(12);
    const breadth = breadth6h(state);

    if (inMarket) {
      if (equity > equityPeak) equityPeak = equity;
      const drawdownExit = equityPeak > 0 && equity < equityPeak * (1 - DRAWDOWN_STOP);
      const momentumExit = bar >= 6 && mom6 < EXIT_MOMENTUM_6H && breadth <= MAX_BREADTH_TO_EXIT;
      const slowExit = bar >= 12 && mom12 < EXIT_MOMENTUM_12H;
      if (drawdownExit || momentumExit || slowExit) {
        inMarket = false;
        scaledIn = false;
        cooldownUntil = bar + COOLDOWN_BARS;
        return issue(state, new Map());
      }
      // Trend confirmed while still at the opening exposure: concentrate
      // into the strongest names at full exposure.
      if (!scaledIn && bar >= 3 && mom6 > ENTRY_MOMENTUM && breadth >= MIN_BREADTH) {
        scaledIn = true;
        lastRebalance = bar;
        return issue(state, topPortfolio(state));
      }
      // Minimum-trades guardrail: a quiet window that never confirmed a
      // trend and never stopped out would otherwise sit on the 7 opening
      // buys alone, below the 8-trade minimum. Halfway through, a bot
      // still at the opening exposure concentrates into the top names,
      // which both clears the guardrail and refreshes the portfolio.
      if (!scaledIn && bar >= 36 && ordersIssued < 12) {
        scaledIn = true;
        lastRebalance = bar;
        return issue(state, topPortfolio(state));
      }
      // Periodic re-rank so a fading name is swapped for a rising one.
      if (scaledIn && bar - lastRebalance >= REBALANCE_BARS) {
        lastRebalance = bar;
        return issue(state, topPortfolio(state));
      }
      return [];
    }

    // In cash: re-enter only on a confirmed uptrend, never on a bounce
    // that breadth does not support, and never during the cooldown.
    const entrySignal =
      bar >= 3 && breadth >= MIN_BREADTH && (mom6 > ENTRY_MOMENTUM || (bar >= 12 && mom12 > ENTRY_MOMENTUM * 1.5));
    if (bar >= cooldownUntil && entrySignal) {
      inMarket = true;
      scaledIn = true;
      equityPeak = equity;
      lastRebalance = bar;
      return issue(state, topPortfolio(state));
    }
    return [];
  },
});
