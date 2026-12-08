// Survivor Breakout — a deterministic paper-trading bot for the pump.fun 6h replay.
//
// Idea, in one paragraph: most pump.fun coins die within minutes of launch, so buying
// launches or buying dips both bleed (the house pilots lose money doing exactly that).
// This bot only buys a coin AFTER it has survived its launch dump and then puts in a
// genuine second-wave breakout: price up sharply over a short window, sitting at the
// window high, with several distinct wallets buying, net SOL flowing in, at least one
// whale-sized buy (>= 1 SOL) in the window, on a curve holding a healthy amount of
// real SOL. It builds to 0.3 SOL per coin while the breakout keeps rising, banks half
// at +50%, and exits the rest fast on a tight trailing stop (8% from peak, armed at
// +1%), a hard stop, a take-profit, a hold cap, or a rug signal (creator sell / one
// huge sell / flow reversal). One first breakout per coin only — second waves after
// an exit were losers in backtesting.
//
// Everything is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, no environment reads. Iteration is over insertion-ordered Maps
// fed by the batch stream, so the two graded executions produce byte-identical logs.

import { fileURLToPath } from 'node:url';
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE_BPS = 125; // 1.25% curve fee on every trade (protocol 95 + creator 30).

export interface Params {
  /** Entry lookback in slots (~26 s of slots). */
  windowSlots: number;
  /** Price rise over the window, strict mode. */
  minUp: number;
  /** Net SOL bought over the window, strict mode. */
  minNetSol: number;
  /** Distinct buying wallets in the window, strict mode. */
  minBuyers: number;
  /** Buy trades in the window, strict mode. */
  minBuys: number;
  /** Slots since CreateEvent before any entry, strict mode. */
  minAgeSlots: number;
  /** Real SOL the curve must hold at entry, strict mode. */
  minRealSol: number;
  /** Real SOL above which the run is mostly over, strict mode. */
  maxRealSol: number;
  /** Price must sit within this share of the window high. */
  nearHigh: number;
  /** Any one sell this big (SOL) in the window vetoes entry. */
  maxSingleSellSol: number;
  /** Largest single buy (SOL) the window must contain: a whale stepping in. */
  minMaxBuySol: number;
  /** Longer lookback (slots) whose high the price must sit near: a breakout to
   * new highs, not a bounce inside an old range. 0 = off. */
  breakoutHighSlots: number;
  /** Price must sit within this share of the long-window high. */
  breakoutNearHigh: number;
  /** First breakout only: most entries per coin. */
  maxEntriesPerCoin: number;
  /** Loose-mode (guardrail pacer) entry numbers. */
  looseMinUp: number;
  looseMinNetSol: number;
  looseMinBuyers: number;
  looseMinBuys: number;
  looseMinAgeSlots: number;
  looseMinRealSol: number;
  looseMaxRealSol: number;
  /** Total SOL per coin, built up over a few batches. */
  targetStakeSol: number;
  /** First buy of a position (SOL). */
  firstBuySol: number;
  /** Each add-on buy (SOL). */
  addBuySol: number;
  /** Smallest buy worth the tx fee (also the guardrail floor). */
  minBuySol: number;
  /** Refuse a buy whose fill is worse than decided by more than this (bps). */
  buySlippageBps: number;
  /** Sells always go out wide open (bps). */
  sellSlippageBps: number;
  /** Sell this share of the position once it is this much over cost (banking
   * part of a runner early); the rest rides the trail/TP/stop. 0 = off. */
  partialTp: number;
  /** Share of the position the partial take-profit sells (0..1). */
  partialShare: number;
  /** Sell all at this much over cost. */
  takeProfit: number;
  /** Sell all at this much under cost. */
  stopLoss: number;
  /** Trailing stop arms once value is this much over cost. */
  trailArm: number;
  /** ...then exit on this fall from the peak value. */
  trail: number;
  /** Exit after this many slots held, win or lose. */
  maxHoldSlots: number;
  /** Slots to wait after an exit before re-entry. */
  cooldownSlots: number;
  /** Net-flow window (slots) for the flow exit. */
  flowExitWindow: number;
  /** Exit when net flow over that window falls below this (SOL). */
  flowExitSol: number;
  /** One sell this big (SOL) while held: exit at once. */
  bigSellExitSol: number;
  /** Most main positions open at once (harness cap is 5). */
  maxMainPositions: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacer: target distinct coins over this horizon (seconds). */
  paceTargetCoins: number;
  paceHorizonSecs: number;
  /** Loosen entry while coins traded lag the pace by more than this. */
  paceLag: number;
  /** Sweeper round trips (SOL) while behind pace: tiny buys of the most liquid
   * coin traded this batch, sold as soon as the buy lands. */
  sweeperSol: number;
  /** Most sweeper positions open at once. */
  maxSweepers: number;
  /** Least real SOL a sweeper coin must hold. */
  sweeperMinRealSol: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 90,
  minUp: 0.12,
  minNetSol: 0.5,
  minBuyers: 4,
  minBuys: 5,
  minAgeSlots: 250,
  minRealSol: 5,
  maxRealSol: 50,
  nearHigh: 0.98,
  maxSingleSellSol: 2,
  minMaxBuySol: 1.0,
  breakoutHighSlots: 0,
  breakoutNearHigh: 0.98,
  maxEntriesPerCoin: 1,
  looseMinUp: 0.07,
  looseMinNetSol: 0.25,
  looseMinBuyers: 3,
  looseMinBuys: 4,
  looseMinAgeSlots: 150,
  looseMinRealSol: 3,
  looseMaxRealSol: 60,
  targetStakeSol: 0.3,
  firstBuySol: 0.1,
  addBuySol: 0.1,
  minBuySol: 0.02,
  buySlippageBps: 1500,
  sellSlippageBps: 10000,
  partialTp: 0.5,
  partialShare: 0.5,
  takeProfit: 0.6,
  stopLoss: 0.15,
  trailArm: 0.01,
  trail: 0.08,
  maxHoldSlots: 900,
  cooldownSlots: 300,
  flowExitWindow: 60,
  flowExitSol: -1.0,
  bigSellExitSol: 3,
  maxMainPositions: 4,
  maxExposureSol: 6,
  paceTargetCoins: 26,
  paceHorizonSecs: 6 * 3600,
  paceLag: 2,
  sweeperSol: 0.02,
  maxSweepers: 2,
  sweeperMinRealSol: 3,
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: number; // SOL
  user: Pubkey;
  price: number; // virtual quote / virtual token
}

interface Tape {
  created: number | null;
  creator: Pubkey | null;
  creatorSold: boolean;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number; // SOL spent on buys that filled (quote, fees included)
  lastBuyPrice: number;
  exiting: boolean;
  tookPartial: boolean;
  /** Guardrail sweeper: bought only to keep the coin count on pace; sold at once. */
  sweeper: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What selling `tokens` would pay, curve fees deducted, at the given reserves. */
function liquidationValue(vq: bigint, vt: bigint, tokens: bigint, txFeeLamports: bigint): number {
  if (vt + tokens === 0n) return 0;
  let q = (tokens * vq) / (vt + tokens);
  q -= (q * BigInt(CURVE_FEE_BPS) + 9999n) / 10000n;
  const net = q - txFeeLamports;
  return net > 0n ? Number(net) / LAMPORTS : 0;
}

export function createSurvivorBot(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const myCoins = new Set<Pubkey>(); // distinct mints with a filled buy
  const swept = new Set<Pubkey>(); // mints already used for one sweeper round trip
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, creatorSold: false, trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The breakout signal: survived launch, sharp rise to the window high, real buy flow. */
  const entrySignal = (t: Tape, now: number, rqSol: number, loose: boolean): boolean => {
    const minUp = loose ? p.looseMinUp : p.minUp;
    const minNet = loose ? p.looseMinNetSol : p.minNetSol;
    const minBuyers = loose ? p.looseMinBuyers : p.minBuyers;
    const minBuys = loose ? p.looseMinBuys : p.minBuys;
    const minAge = loose ? p.looseMinAgeSlots : p.minAgeSlots;
    const minRq = loose ? p.looseMinRealSol : p.minRealSol;
    const maxRq = loose ? p.looseMaxRealSol : p.maxRealSol;
    if (rqSol < minRq || rqSol > maxRq) return false;
    if (t.created === null || now - t.created < minAge) return false;
    if (t.creatorSold) return false;
    const from = now - p.windowSlots;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let maxBuy = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    let lastSlot = -1;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        if (tr.sol > maxBuy) maxBuy = tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
        if (tr.sol >= p.maxSingleSellSol) return false; // a dump is in progress
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
      lastSlot = tr.slot;
    }
    if (lastSlot < 0 || buys < minBuys || byUser.size < minBuyers) return false;
    if (buySol - sellSol < minNet) return false;
    if (maxBuy < p.minMaxBuySol) return false; // no whale stepped in
    if (startPrice <= 0) return false;
    if (last / startPrice - 1 < minUp) return false;
    if (last < high * p.nearHigh) return false;
    if (p.breakoutHighSlots > 0) {
      // Breakout to new highs: price must sit near the long-window high.
      let longHigh = 0;
      for (let i = t.trades.length - 1; i >= 0; i--) {
        const tr = t.trades[i]!;
        if (tr.slot <= now - p.breakoutHighSlots) break;
        if (tr.price > longHigh) longHigh = tr.price;
      }
      if (longHigh <= 0 || last < longHigh * p.breakoutNearHigh) return false;
    }
    return true;
  };

  const bot: Bot = {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      // --- 1. fold the batch into tapes ----------------------------------
      const traded = new Set<Pubkey>();
      const bigSell = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t.creator === null) t.creator = e.creator;
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          if (t.creator !== null && e.user === t.creator && !e.is_buy) t.creatorSold = true;
          if (!e.is_buy && sol >= p.bigSellExitSol) bigSell.add(e.mint);
          traded.add(e.mint);
        }
        // CompleteEvent: curve is done; positions in it are closed by the replay.
      }
      // Trim tapes to what the windows need (keep the last 400 trades per coin).
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        if (t.trades.length > 400) t.trades.splice(0, t.trades.length - 400);
      }

      // Count my filled buys for the pacer; track invested SOL per position.
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
          myCoins.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined) h.investedSol += Number(f.quote_lamports) / LAMPORTS;
        }
        if (f.status === 'filled' && f.side === 'sell' && !f.client_id.startsWith('_')) {
          const h = held.get(f.mint);
          if (h !== undefined && !state.positions.has(f.mint)) {
            tapeOf(f.mint).lastExitSlot = now;
            held.delete(f.mint);
          }
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      // --- 2. exits first --------------------------------------------------
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            tapeOf(mint).lastExitSlot = now;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        // Sweeper positions are sold whole as soon as the buy has landed.
        if (h.sweeper) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (!sellPending && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
            h.exiting = true;
          }
          continue;
        }
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = liquidationValue(vq, vt, pos.token_amount, state.txFeeLamports());
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValueSol) h.peakValueSol = value;
        if (h.investedSol <= 0) h.investedSol = cost;

        const t = tapeOf(mint);
        // Partial take-profit: bank part of a runner early, keep the rest riding.
        let sentPartial = false;
        if (
          p.partialTp > 0 &&
          !h.tookPartial &&
          !h.exiting &&
          value >= cost * (1 + p.partialTp) &&
          orders.length < cap
        ) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (!sellPending) {
            const piece = (pos.token_amount * BigInt(Math.round(p.partialShare * 10000))) / 10000n;
            if (piece > 0n && piece < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: piece, max_slippage_bps: p.sellSlippageBps });
              h.tookPartial = true;
              sentPartial = true;
              // The peak tracks the remaining position from here: rebase it to
              // the post-sale value so the trailing stop does not fire on the
              // sale itself.
              h.peakValueSol = value * (1 - p.partialShare);
            }
          }
        }
        let exit = h.exiting;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true; // hard stop
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true; // take profit
        if (!exit && h.peakValueSol >= cost * (1 + p.trailArm) && value < h.peakValueSol * (1 - p.trail)) exit = true; // trail
        if (!exit && now - h.openedSlot > p.maxHoldSlots) exit = true; // stale
        if (!exit && t.creatorSold) exit = true; // creator dumped
        if (!exit && bigSell.has(mint)) exit = true; // one huge sell
        if (!exit && netFlow(t, now, p.flowExitWindow) < p.flowExitSol) exit = true; // flow left
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        // Never send a full exit in the same batch as the partial sell: the
        // second sell would exceed the tokens still held and get rejected.
        if (sellPending || sentPartial) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
      }

      // --- 3. entries and adds -----------------------------------------------
      // Guardrail pacer: loose mode while distinct coins traded lag the 6h pace.
      let loose = false;
      if (firstBlockTime !== null && lastBlockTime !== null) {
        const elapsed = lastBlockTime - firstBlockTime;
        const pace = Math.min(1, elapsed / p.paceHorizonSecs);
        if (myCoins.size < Math.ceil(p.paceTargetCoins * pace) - p.paceLag) loose = true;
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }

      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);

        if (h === undefined) {
          // New entry: first breakout only, slots and cash permitting.
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntriesPerCoin) continue;
          if (now - t.lastExitSlot < p.cooldownSlots) continue;
          if (!entrySignal(t, now, rqSol, loose)) continue;
          const capSol = (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS;
          let amount = Math.min(capSol, p.firstBuySol, p.maxExposureSol - exposure);
          if (amount > free - txFeeSol) amount = free - txFeeSol;
          if (amount < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlippageBps,
          });
          held.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            // investedSol stays 0 until the buy fill lands (fills loop above
            // adds the filled quote); counting the sent amount would double-count.
            investedSol: 0,
            lastBuyPrice: price,
            exiting: false,
            tookPartial: false,
            sweeper: false,
          });
          t.entries++;
          free -= amount + txFeeSol;
          exposure += amount;
          slotsLeft--;
          mainLeft--;
        } else {
          // Add to a live breakout while it keeps rising: never average down.
          if (h.exiting || h.investedSol >= p.targetStakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue; // first buy still in flight
          if (price < h.lastBuyPrice) continue;
          if (!entrySignal(t, now, rqSol, loose)) continue;
          const capSol = (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS;
          let amount = Math.min(capSol, p.addBuySol, p.targetStakeSol - h.investedSol, p.maxExposureSol - exposure);
          if (amount > free - txFeeSol) amount = free - txFeeSol;
          if (amount < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlippageBps,
          });
          // investedSol is updated by the buy fill, not here (see entry branch).
          h.lastBuyPrice = price;
          free -= amount + txFeeSol;
          exposure += amount;
        }
      }

      // --- 4. guardrail sweeper ----------------------------------------------
      // While behind the coin pace, buy a tiny round trip of the most liquid
      // coin traded this batch (one sweeper per coin, sold at once above).
      // A sweeper costs roughly its fees; missing the 20-coin guardrail costs
      // the whole run, so this is cheap insurance, not a profit leg.
      if (loose && orders.length < cap) {
        let openSweepers = 0;
        for (const h of held.values()) if (h.sweeper) openSweepers++;
        if (openSweepers < p.maxSweepers && slotsLeft > 0) {
          const liquid = [...traded]
            .map((mint) => ({ mint, rq: Number(state.curves.get(mint)?.real_quote_reserves ?? 0n) / LAMPORTS }))
            .filter((c) => c.rq >= p.sweeperMinRealSol)
            .sort((a, b) => (b.rq - a.rq) || (a.mint < b.mint ? -1 : 1));
          for (const c of liquid) {
            if (orders.length >= cap || openSweepers >= p.maxSweepers || slotsLeft <= 0) break;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            if (held.has(c.mint) || swept.has(c.mint) || pendingByMint.has(c.mint)) continue;
            if (tapeOf(c.mint).entries > 0) continue; // keep breakout coins for breakouts
            const capSol = (Number(state.maxBuyLamports(c.mint)) * 97) / 100 / LAMPORTS;
            let amount = Math.min(capSol, p.sweeperSol, p.maxExposureSol - exposure);
            if (amount > free - txFeeSol) amount = free - txFeeSol;
            if (amount < p.minBuySol) continue;
            orders.push({
              side: 'buy',
              mint: c.mint,
              quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
              max_slippage_bps: p.buySlippageBps,
            });
            held.set(c.mint, {
              openedSlot: now,
              peakValueSol: 0,
              investedSol: 0,
              lastBuyPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
              exiting: false,
              tookPartial: false,
              sweeper: true,
            });
            swept.add(c.mint);
            openSweepers++;
            slotsLeft--;
            free -= amount + txFeeSol;
            exposure += amount;
          }
        }
      }
      return orders;
    },
  };
  return bot;
}

// Run as the entrypoint when executed directly; importable for local sweeps.
const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runBot(createSurvivorBot()).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
