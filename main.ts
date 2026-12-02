import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

type PositionKind = 'core' | 'scalp';

interface HoldingPlan {
  kind: PositionKind;
  enteredAt: number;
  peak: bigint;
  rung: number;
}

interface SymbolMemory {
  closes: bigint[];
  fast: number;
  slow: number;
  return60: number | null;
  return240: number | null;
  range60: number;
  armed: boolean;
  nextEntryAt: number;
  holding: HoldingPlan | null;
}

interface Intent {
  symbol: string;
  kind?: PositionKind;
  rung?: number;
}

const MINUTE = 60_000;
const BASIS = 10_000n;
const CORE_ENTRY_BPS = 45;
const GIVEBACK_BPS = 80n;
const LADDER = [75, 125, 175, 250];
const DIVISORS = [4n, 3n, 2n, 2n];
const memories = new Map<string, SymbolMemory>();
const pending = new Map<string, Intent>();

function changeBps(current: bigint, previous: bigint): number {
  return previous > 0n ? Number(current - previous) * 10_000 / Number(previous) : 0;
}

function updateCloses(memory: SymbolMemory, close: bigint): void {
  const price = Number(close);
  if (memory.closes.length === 0) {
    memory.fast = price;
    memory.slow = price;
  } else {
    memory.fast += (price - memory.fast) * (2 / 16);
    memory.slow += (price - memory.slow) * (2 / 91);
  }
  memory.closes.push(close);
  if (memory.closes.length > 241) memory.closes.shift();
  const count = memory.closes.length;
  memory.return60 = count > 60 ? changeBps(close, memory.closes[count - 61]) : null;
  memory.return240 = count > 240 ? changeBps(close, memory.closes[count - 241]) : null;
  memory.range60 = 0;
  if (count >= 60) {
    const recent = memory.closes.slice(-60);
    let low = recent[0];
    let high = recent[0];
    for (const value of recent) {
      if (value < low) low = value;
      if (value > high) high = value;
    }
    memory.range60 = changeBps(high, low);
  }
  if (memory.return60 !== null && memory.return60 < 25) memory.armed = true;
}

function coreSignal(memory: SymbolMemory): boolean {
  return memory.return60 !== null && memory.return60 > CORE_ENTRY_BPS
    && memory.return240 !== null && memory.return240 > 0;
}

function gainAbove(value: bigint, cost: bigint, bps: number): boolean {
  return cost > 0n && (value - cost) * BASIS > cost * BigInt(bps);
}

function gainBelow(value: bigint, cost: bigint, bps: number): boolean {
  return cost > 0n && (value - cost) * BASIS < cost * BigInt(bps);
}

function reconcileFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    const intent = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    if (intent === undefined || fill.status !== 'filled') continue;
    const memory = memories.get(intent.symbol)!;
    if (fill.side === 'buy' && intent.kind !== undefined) {
      memory.holding = {
        kind: intent.kind,
        enteredAt: batch.t - MINUTE,
        peak: state.close(intent.symbol) ?? BigInt(fill.price),
        rung: 0,
      };
      if (intent.kind === 'core') memory.armed = false;
    } else if (fill.side === 'sell') {
      if (!state.positions.has(intent.symbol)) {
        memory.holding = null;
        memory.nextEntryAt = batch.t - MINUTE + 15 * MINUTE;
      } else if (intent.rung !== undefined && memory.holding !== null) {
        memory.holding.rung = intent.rung + 1;
      }
    }
  }
}

function exitOrder(state: BarsState, symbol: string, memory: SymbolMemory): OrderInput | null {
  const holding = memory.holding;
  const position = state.positions.get(symbol);
  const close = state.close(symbol);
  if (holding === null || position === undefined || close === null) return null;
  if (close > holding.peak) holding.peak = close;
  // The harness supplies the remaining cost after every partial sale, reduced pro rata.
  const marked = state.value(symbol, position.qty, close);
  const age = state.t - holding.enteredAt;
  let quantity = 0n;
  let rung: number | undefined;
  if (holding.kind === 'scalp') {
    if (gainAbove(marked, position.cost, 50) || gainBelow(marked, position.cost, -80)
      || age >= 90 * MINUTE) quantity = position.qty;
  } else if (close * BASIS < holding.peak * (BASIS - GIVEBACK_BPS)
    || (age > 480 * MINUTE && gainBelow(marked, position.cost, 50))) {
    quantity = position.qty;
  } else if (holding.rung < LADDER.length
    && gainAbove(marked, position.cost, LADDER[holding.rung])) {
    quantity = position.qty / DIVISORS[holding.rung];
    rung = holding.rung;
  }
  if (quantity <= 0n) return null;
  if (quantity < position.qty
    && state.value(symbol, quantity, close) < BigInt(state.hello.fees.min_notional_quote_units)) {
    return null;
  }
  const client_id = state.clientId();
  pending.set(client_id, { symbol, rung });
  return { side: 'sell', client_id, symbol, qty: quantity, max_slippage_bps: 100 };
}

await runBars({
  onHello(state) {
    for (const symbol of state.symbols.keys()) {
      memories.set(symbol, {
        closes: [], fast: 0, slow: 0, return60: null, return240: null,
        range60: 0, armed: true, nextEntryAt: 0, holding: null,
      });
    }
  },
  onBatch(state, batch) {
    reconcileFills(state, batch);
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const memory = memories.get(bar.symbol);
      if (memory !== undefined) {
        updateCloses(memory, BigInt(bar.c));
        fresh.add(bar.symbol);
      }
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const limit = Math.min(16, state.hello.caps.max_orders_per_bar);
    for (const [symbol, memory] of memories) {
      if (!fresh.has(symbol) || orders.length >= limit) continue;
      const order = exitOrder(state, symbol, memory);
      if (order !== null) orders.push(order);
    }

    // Reserve only current cash: no sale in this reply can pay for a purchase.
    let budget = state.cash;
    let slots = state.hello.caps.max_open_positions - state.positions.size;
    const bought = new Set<string>();
    const minimum = BigInt(state.hello.fees.min_notional_quote_units);
    const buy = (symbol: string, kind: PositionKind, amount: bigint): void => {
      const client_id = state.clientId();
      pending.set(client_id, { symbol, kind });
      orders.push({ side: 'buy', client_id, symbol, notional_quote_units: amount, max_slippage_bps: 100 });
      budget -= amount;
      slots--;
      bought.add(symbol);
    };

    for (const [symbol, memory] of memories) {
      if (orders.length >= limit || slots <= 0) break;
      if (!fresh.has(symbol) || state.positions.has(symbol) || state.t < memory.nextEntryAt
        || !memory.armed || !coreSignal(memory)) continue;
      let amount = state.equity / 2n;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount >= minimum && budget >= amount) buy(symbol, 'core', amount);
    }
    for (const [symbol, memory] of memories) {
      if (orders.length >= limit || slots <= 0) break;
      if (symbol !== 'NVDAX' && symbol !== 'TSLAX') continue;
      if (!fresh.has(symbol) || state.positions.has(symbol) || bought.has(symbol)
        || state.t < memory.nextEntryAt || coreSignal(memory) || memory.closes.length < 60) continue;
      const close = Number(state.close(symbol));
      const amount = 60n * 10n ** BigInt(state.hello.capital.quote_scale);
      if (close < memory.fast * 0.996 && memory.range60 > 50
        && amount >= minimum && amount <= budget && amount <= state.weightRoom(symbol)) {
        buy(symbol, 'scalp', amount);
      }
    }
    return orders;
  },
});
