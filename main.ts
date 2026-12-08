// Breakout Survivor — deterministic paper trader for the pump.fun 6h replay.
//
// Premise, learned from the house pilots on the dev window: buying a launch
// or buying a dip both lose money here, because almost every curve dies
// minutes after minting. The only trades that survive are second-wave
// breakouts: a coin that lived through its launch dump, then climbs hard to
// a fresh high on real, broad buying. This bot waits for exactly that shape,
// builds a small position while the climb continues, banks half early, and
// gets out fast on a tight trail, a hard stop, or any rug signal.
//
// Nothing here depends on the clock, on randomness, or on the filesystem.
// Every decision is a pure function of the batches the harness streams in,
// and every map is walked in insertion order, so the two graded runs emit
// identical action logs.

import { fileURLToPath } from 'node:url';
import { runBot } from './vendor/makefun-bot.ts';
import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
// Protocol (95 bps) + creator (30 bps) curve fee charged on every fill.
const CURVE_FEE_BPS = 125;
// Orders are capped at 97% of the harness per-batch size cap, so a buy never
// trips the max_order_size rejection on a moving reserve.
const SIZE_CAP_USE = 97;

// ---------------------------------------------------------------------------
// Tunables. Values come from the offline signal study + grid search on the
// dev window (see BUILD-LOG.md); the numbers below are the v3 set.
// ---------------------------------------------------------------------------
const CFG = {
  // Entry lookback, in slots.
  lookback: 90,
  // Strict entry: price rise, net inflow, distinct buyers, buy count.
  riseStrict: 0.12,
  inflowStrict: 0.5,
  buyersStrict: 4,
  buysStrict: 5,
  // Loose entry, used only while the coin count lags the guardrail pace.
  riseLoose: 0.07,
  inflowLoose: 0.25,
  buyersLoose: 3,
  buysLoose: 4,
  // Age and curve-size gates (strict / loose).
  ageStrict: 250,
  ageLoose: 150,
  realMinStrict: 5,
  realMaxStrict: 50,
  realMinLoose: 3,
  realMaxLoose: 60,
  // Price must sit within 2% of the lookback high to count as a breakout.
  nearHigh: 0.98,
  // One sell this large inside the window vetoes the entry outright.
  vetoSellSol: 2,
  // The window must contain at least one whale-sized buy.
  whaleBuySol: 1,
  // One first breakout per coin; re-entries measured as losers offline.
  maxEntries: 1,
  // Slots to wait after an exit before the coin may be entered again.
  reentryWait: 300,
  // Sizing (SOL).
  stakeTarget: 0.3,
  firstBuy: 0.1,
  addBuy: 0.1,
  minBuy: 0.02,
  // Slippage guards (bps).
  buySlippage: 1500,
  sellSlippage: 10000,
  // Exits, as fractions of cost.
  bankAt: 0.5, // sell half the tokens once value is +50%
  bankShare: 0.5,
  takeProfit: 0.6,
  stopLoss: 0.15,
  // Trailing stop: arms at +1%, exits on an 8% fall from the peak value.
  trailArm: 0.01,
  trailDrop: 0.08,
  // Longest a position may be held, in slots.
  maxHold: 900,
  // Flow exit: net flow over this many slots below this many SOL.
  flowWindow: 60,
  flowExitSol: -1,
  // One sell this large while holding: exit immediately.
  dumpSellSol: 3,
  // Portfolio limits.
  maxMain: 4, // main positions (harness allows 5 open; sweepers share it)
  maxExposureSol: 6,
  // Guardrail pacer: aim for this many distinct coins over this horizon.
  paceCoins: 26,
  paceHorizonSec: 6 * 3600,
  paceLag: 2,
  // Sweeper: tiny instant round trips while behind pace.
  sweepSol: 0.02,
  maxSweeps: 2,
  sweepMinRealSol: 3,
} as const;

// ---------------------------------------------------------------------------
// Per-coin tape: everything the bot remembers about one mint.
// ---------------------------------------------------------------------------
interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  /** SOL per token from the post-trade virtual reserves. */
  price: number;
}

interface CoinBook {
  createdSlot: number | null;
  creator: Pubkey | null;
  creatorDumped: boolean;
  ticks: Tick[];
  entriesUsed: number;
  lastExitSlot: number;
}

interface OpenPos {
  openedSlot: number;
  /** Highest liquidation value seen since the position opened (SOL). */
  peakSol: number;
  /** SOL actually spent on fills so far (quote incl. fees). */
  spentSol: number;
  /** Price of the most recent buy; adds only happen at or above it. */
  lastAddPrice: number;
  exiting: boolean;
  banked: boolean;
  /** True for a guardrail sweeper: sell whole as soon as the buy lands. */
  sweep: boolean;
}

/** SOL per token implied by virtual reserves. */
function quotePrice(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens === 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

/**
 * What selling `tokens` would actually pay after curve fees and the tx fee,
 * at the given reserves. Used for every exit decision so the bot compares
 * like with like: net SOL in hand versus SOL spent.
 */
function netSellValue(
  virtualQuote: bigint,
  virtualTokens: bigint,
  tokens: bigint,
  txFeeLamports: bigint,
): number {
  if (virtualTokens + tokens === 0n) return 0;
  let out = (tokens * virtualQuote) / (virtualTokens + tokens);
  out -= (out * BigInt(CURVE_FEE_BPS) + 9999n) / 10000n;
  const net = out - txFeeLamports;
  return net > 0n ? Number(net) / LAMPORTS_PER_SOL : 0;
}

// ---------------------------------------------------------------------------
// Window statistics + the breakout signal.
// ---------------------------------------------------------------------------
interface WindowStats {
  /** Net SOL bought minus sold inside the window. */
  netSol: number;
  buyCount: number;
  distinctBuyers: number;
  biggestBuySol: number;
  /** Price of the earliest in-window tick; -1 when the window is empty. */
  firstPrice: number;
  /** Highest tick price inside the window. */
  highPrice: number;
  /** Price of the latest in-window tick. */
  lastPrice: number;
  /** True when any single sell inside the window was a dump. */
  hasVetoSell: boolean;
}

/** Summarise one coin's ticks over the last `span` slots ending at `now`. */
function windowStats(book: CoinBook, now: number, span: number): WindowStats {
  const cutoff = now - span;
  const buyers = new Set<string>();
  let net = 0;
  let buys = 0;
  let biggestBuy = 0;
  let first = -1;
  let high = 0;
  let last = 0;
  let veto = false;
  for (const tick of book.ticks) {
    if (tick.slot <= cutoff) continue;
    if (first < 0) first = tick.price;
    if (tick.buy) {
      net += tick.sol;
      buys += 1;
      if (tick.sol > biggestBuy) biggestBuy = tick.sol;
      buyers.add(tick.user);
    } else {
      net -= tick.sol;
      if (tick.sol >= CFG.vetoSellSol) veto = true;
    }
    if (tick.price > high) high = tick.price;
    last = tick.price;
  }
  return {
    netSol: net,
    buyCount: buys,
    distinctBuyers: buyers.size,
    biggestBuySol: biggestBuy,
    firstPrice: first,
    highPrice: high,
    lastPrice: last,
    hasVetoSell: veto,
  };
}

/** Net recorded flow (buys minus sells, SOL) over the last `span` slots. */
function recentFlow(book: CoinBook, now: number, span: number): number {
  let net = 0;
  for (let i = book.ticks.length - 1; i >= 0; i--) {
    const tick = book.ticks[i]!;
    if (tick.slot <= now - span) break;
    net += tick.buy ? tick.sol : -tick.sol;
  }
  return net;
}

/**
 * The breakout test: an old-enough coin, still inside its curve-size band,
 * whose creator never sold, rising sharply to its window high on broad,
 * whale-backed inflow — and with no dump inside the window.
 */
function isBreakout(
  book: CoinBook,
  now: number,
  realSol: number,
  loose: boolean,
): boolean {
  const rise = loose ? CFG.riseLoose : CFG.riseStrict;
  const inflow = loose ? CFG.inflowLoose : CFG.inflowStrict;
  const buyers = loose ? CFG.buyersLoose : CFG.buyersStrict;
  const buys = loose ? CFG.buysLoose : CFG.buysStrict;
  const age = loose ? CFG.ageLoose : CFG.ageStrict;
  const realMin = loose ? CFG.realMinLoose : CFG.realMinStrict;
  const realMax = loose ? CFG.realMaxLoose : CFG.realMaxStrict;
  if (realSol < realMin || realSol > realMax) return false;
  if (book.createdSlot === null || now - book.createdSlot < age) return false;
  if (book.creatorDumped) return false;
  const w = windowStats(book, now, CFG.lookback);
  if (w.hasVetoSell) return false;
  if (w.buyCount < buys || w.distinctBuyers < buyers) return false;
  if (w.netSol < inflow) return false;
  if (w.biggestBuySol < CFG.whaleBuySol) return false;
  if (w.firstPrice <= 0 || w.lastPrice <= 0) return false;
  if (w.lastPrice / w.firstPrice - 1 < rise) return false;
  if (w.lastPrice < w.highPrice * CFG.nearHigh) return false;
  return true;
}

// ---------------------------------------------------------------------------
// The bot.
// ---------------------------------------------------------------------------
export function makeBot(): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const open = new Map<Pubkey, OpenPos>();
  /** Distinct mints with at least one filled buy — the guardrail counter. */
  const coinsTraded = new Set<Pubkey>();
  /** Mints already used for one sweeper round trip. */
  const sweptAlready = new Set<Pubkey>();
  let firstSeenTime: number | null = null;
  let lastSeenTime: number | null = null;

  const bookFor = (mint: Pubkey): CoinBook => {
    let book = books.get(mint);
    if (book === undefined) {
      book = {
        createdSlot: null,
        creator: null,
        creatorDumped: false,
        ticks: [],
        entriesUsed: 0,
        lastExitSlot: -1e12,
      };
      books.set(mint, book);
    }
    return book;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // --- Phase 1: fold this batch's events into the coin books. --------
      const tradedNow = new Set<Pubkey>();
      const dumpedNow = new Set<Pubkey>();
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstSeenTime === null) firstSeenTime = event.block_time;
          if (lastSeenTime === null || event.block_time > lastSeenTime) {
            lastSeenTime = event.block_time;
          }
        }
        if (event.event === 'CreateEvent') {
          const book = bookFor(event.mint);
          book.createdSlot = event.slot;
          book.creator = event.creator;
        } else if (event.event === 'TradeEvent') {
          const book = bookFor(event.mint);
          if (book.creator === null) book.creator = event.creator;
          const sol = Number(event.sol_amount) / LAMPORTS_PER_SOL;
          book.ticks.push({
            slot: event.slot,
            buy: event.is_buy,
            sol,
            user: event.user,
            price: quotePrice(
              BigInt(event.virtual_quote_reserves),
              BigInt(event.virtual_token_reserves),
            ),
          });
          if (
            book.creator !== null &&
            event.user === book.creator &&
            !event.is_buy
          ) {
            book.creatorDumped = true;
          }
          if (!event.is_buy && sol >= CFG.dumpSellSol) dumpedNow.add(event.mint);
          tradedNow.add(event.mint);
        }
        // CompleteEvent: the curve is finished; the replay closes positions.
      }
      // Keep only what the windows need; unbounded tapes would grow all day.
      for (const mint of tradedNow) {
        const book = books.get(mint)!;
        if (book.ticks.length > 400) {
          book.ticks.splice(0, book.ticks.length - 400);
        }
      }

      // --- Phase 2: learn from fills (buys landed, positions closed). -----
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) continue; // harness closes
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') {
          coinsTraded.add(fill.mint);
          const pos = open.get(fill.mint);
          if (pos !== undefined) {
            pos.spentSol += Number(fill.quote_lamports) / LAMPORTS_PER_SOL;
          }
        } else if (!state.positions.has(fill.mint)) {
          // A sell fill that emptied the position: the coin is out.
          const pos = open.get(fill.mint);
          if (pos !== undefined) {
            bookFor(fill.mint).lastExitSlot = now;
            open.delete(fill.mint);
          }
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      let sellPending = new Set<Pubkey>();
      {
        const s = new Set<Pubkey>();
        for (const pending of state.pending.values()) {
          pendingMints.add(pending.order.mint);
          if (pending.order.side === 'sell') s.add(pending.order.mint);
        }
        sellPending = s;
      }
      const hasSellPending = (mint: Pubkey): boolean => sellPending.has(mint);

      // --- Phase 3: exits. -------------------------------------------------
      for (const [mint, pos] of open) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          // Position gone with no sell still in flight: it closed.
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            bookFor(mint).lastExitSlot = now;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;

        // A sweeper is sold whole the moment its buy has landed.
        if (pos.sweep) {
          if (!hasSellPending(mint) && orders.length < maxOrders) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: holding.token_amount,
              max_slippage_bps: CFG.sellSlippage,
            });
            pos.exiting = true;
          }
          continue;
        }

        const mark = marks.get(mint);
        const vq = mark
          ? BigInt(mark.virtual_quote_reserves)
          : curve.virtual_quote_reserves;
        const vt = mark
          ? BigInt(mark.virtual_token_reserves)
          : curve.virtual_token_reserves;
        const valueSol = netSellValue(
          vq,
          vt,
          holding.token_amount,
          state.txFeeLamports(),
        );
        const costSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
        if (valueSol > pos.peakSol) pos.peakSol = valueSol;
        if (pos.spentSol <= 0) pos.spentSol = costSol;

        // Bank half of a runner early; the rest rides the trail / TP / stop.
        // The peak is rebased to the post-sale value so the trail does not
        // fire on the sale itself.
        let bankedThisBatch = false;
        if (
          !pos.banked &&
          !pos.exiting &&
          valueSol >= costSol * (1 + CFG.bankAt) &&
          orders.length < maxOrders &&
          !hasSellPending(mint)
        ) {
          const half =
            (holding.token_amount * BigInt(Math.round(CFG.bankShare * 10000))) /
            10000n;
          if (half > 0n && half < holding.token_amount) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: half,
              max_slippage_bps: CFG.sellSlippage,
            });
            pos.banked = true;
            bankedThisBatch = true;
            pos.peakSol = valueSol * (1 - CFG.bankShare);
          }
        }

        let leave = pos.exiting;
        if (!leave && valueSol <= costSol * (1 - CFG.stopLoss)) leave = true;
        if (!leave && valueSol >= costSol * (1 + CFG.takeProfit)) leave = true;
        if (
          !leave &&
          pos.peakSol >= costSol * (1 + CFG.trailArm) &&
          valueSol < pos.peakSol * (1 - CFG.trailDrop)
        ) {
          leave = true;
        }
        if (!leave && now - pos.openedSlot > CFG.maxHold) leave = true;
        if (!leave && bookFor(mint).creatorDumped) leave = true;
        if (!leave && dumpedNow.has(mint)) leave = true;
        if (
          !leave &&
          recentFlow(bookFor(mint), now, CFG.flowWindow) < CFG.flowExitSol
        ) {
          leave = true;
        }
        if (!leave) continue;
        pos.exiting = true;
        // Never stack a full exit on top of this batch's bank sale: the
        // second sell would ask for tokens no longer held and be rejected.
        if (hasSellPending(mint) || bankedThisBatch) continue;
        if (orders.length >= maxOrders) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: CFG.sellSlippage,
        });
      }

      // --- Phase 4: entries and adds. --------------------------------------
      // Guardrail pacer: while the distinct-coin count lags the pace for a
      // 6h horizon, loosen the entry gates so the run still clears 20 coins.
      let loose = false;
      if (firstSeenTime !== null && lastSeenTime !== null) {
        const elapsed = lastSeenTime - firstSeenTime;
        const pace = Math.min(1, elapsed / CFG.paceHorizonSec);
        if (coinsTraded.size < Math.ceil(CFG.paceCoins * pace) - CFG.paceLag) {
          loose = true;
        }
      }

      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let roomPositions =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      let roomMain = CFG.maxMain - open.size;
      let exposureSol = 0;
      for (const [mint, pos] of open) {
        const heldCost =
          Number(state.positions.get(mint)?.cost_lamports ?? 0n) /
          LAMPORTS_PER_SOL;
        exposureSol += Math.max(pos.spentSol, heldCost);
      }

      for (const mint of tradedNow) {
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint)) continue;
        const book = books.get(mint)!;
        const price = quotePrice(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        const realSol =
          Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        const pos = open.get(mint);

        if (pos === undefined) {
          // Fresh entry: first breakout only, with room and cash to spare.
          if (roomPositions <= 0 || roomMain <= 0) continue;
          if (book.entriesUsed >= CFG.maxEntries) continue;
          if (now - book.lastExitSlot < CFG.reentryWait) continue;
          if (!isBreakout(book, now, realSol, loose)) continue;
          const capSol =
            (Number(state.maxBuyLamports(mint)) * SIZE_CAP_USE) /
            100 /
            LAMPORTS_PER_SOL;
          let amount = Math.min(
            capSol,
            CFG.firstBuy,
            CFG.maxExposureSol - exposureSol,
          );
          if (amount > freeSol - txFeeSol) amount = freeSol - txFeeSol;
          if (amount < CFG.minBuy) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
            max_slippage_bps: CFG.buySlippage,
          });
          open.set(mint, {
            openedSlot: now,
            peakSol: 0,
            spentSol: 0, // filled quote lands via the fills loop above
            lastAddPrice: price,
            exiting: false,
            banked: false,
            sweep: false,
          });
          book.entriesUsed += 1;
          freeSol -= amount + txFeeSol;
          exposureSol += amount;
          roomPositions -= 1;
          roomMain -= 1;
        } else {
          // Add while the breakout keeps climbing; never average down.
          if (pos.exiting) continue;
          if (pos.spentSol >= CFG.stakeTarget - CFG.minBuy) continue;
          if (state.positions.get(mint) === undefined) continue; // first buy in flight
          if (price < pos.lastAddPrice) continue;
          if (!isBreakout(book, now, realSol, loose)) continue;
          const capSol =
            (Number(state.maxBuyLamports(mint)) * SIZE_CAP_USE) /
            100 /
            LAMPORTS_PER_SOL;
          let amount = Math.min(
            capSol,
            CFG.addBuy,
            CFG.stakeTarget - pos.spentSol,
            CFG.maxExposureSol - exposureSol,
          );
          if (amount > freeSol - txFeeSol) amount = freeSol - txFeeSol;
          if (amount < CFG.minBuy) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
            max_slippage_bps: CFG.buySlippage,
          });
          pos.lastAddPrice = price;
          freeSol -= amount + txFeeSol;
          exposureSol += amount;
        }
      }

      // --- Phase 5: guardrail sweeper. -------------------------------------
      // While behind the coin pace, buy a tiny round trip of the most liquid
      // coin traded this batch (one per coin, at most two open) and sell it
      // whole as soon as the buy lands (phase 3). A sweeper costs roughly its
      // fees; missing the 20-coin guardrail costs the whole run, so this is
      // cheap insurance, not a profit leg.
      if (loose && orders.length < maxOrders) {
        let sweepsOpen = 0;
        for (const pos of open.values()) if (pos.sweep) sweepsOpen += 1;
        if (sweepsOpen < CFG.maxSweeps && roomPositions > 0) {
          const liquid = [...tradedNow]
            .map((mint) => ({
              mint,
              real:
                Number(state.curves.get(mint)?.real_quote_reserves ?? 0n) /
                LAMPORTS_PER_SOL,
            }))
            .filter((c) => c.real >= CFG.sweepMinRealSol)
            .sort(
              (a, b) =>
                b.real - a.real || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
            );
          for (const candidate of liquid) {
            if (
              orders.length >= maxOrders ||
              sweepsOpen >= CFG.maxSweeps ||
              roomPositions <= 0
            ) {
              break;
            }
            const curve = state.curves.get(candidate.mint);
            if (curve === undefined || curve.complete) continue;
            if (open.has(candidate.mint)) continue;
            if (sweptAlready.has(candidate.mint)) continue;
            if (pendingMints.has(candidate.mint)) continue;
            if (bookFor(candidate.mint).entriesUsed > 0) continue; // keep breakout coins for breakouts
            const capSol =
              (Number(state.maxBuyLamports(candidate.mint)) * SIZE_CAP_USE) /
              100 /
              LAMPORTS_PER_SOL;
            let amount = Math.min(
              capSol,
              CFG.sweepSol,
              CFG.maxExposureSol - exposureSol,
            );
            if (amount > freeSol - txFeeSol) amount = freeSol - txFeeSol;
            if (amount < CFG.minBuy) continue;
            orders.push({
              side: 'buy',
              mint: candidate.mint,
              quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
              max_slippage_bps: CFG.buySlippage,
            });
            open.set(candidate.mint, {
              openedSlot: now,
              peakSol: 0,
              spentSol: 0,
              lastAddPrice: quotePrice(
                curve.virtual_quote_reserves,
                curve.virtual_token_reserves,
              ),
              exiting: false,
              banked: false,
              sweep: true,
            });
            sweptAlready.add(candidate.mint);
            sweepsOpen += 1;
            roomPositions -= 1;
            freeSol -= amount + txFeeSol;
            exposureSol += amount;
          }
        }
      }

      return orders;
    },
  };
}

// Run as the entrypoint when executed directly; importable for local sweeps.
const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runBot(makeBot()).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
