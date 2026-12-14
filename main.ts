// Paper-trading bot for pumpfun-replay/v2, built around buyer breadth.
// The harness opens with a hello line, then streams one batch per slot;
// each batch gets exactly one reply line carrying that slot's orders.
// Signal: a coin collecting many distinct buyers plus heavy net inflow
// over a short slot window, already moderately above its creation price,
// often continues upward for several minutes. The main leg trades only
// the strongest form of that pattern; a small probe leg trades weaker
// forms so the round-trip count stays healthy. Fully deterministic.

import { createInterface } from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000;
const CREATION_PRICE = 30_000_000_000 / 1_073_000_000_000_000;
const BREADTH_WINDOW = 800;
const POSITION_CAP = 5;
const ORDER_CAP = 16;
const RESERVE_SHARE = 0.0092;
const SLIPPAGE_CAP_BPS = 4000;

type LegRules = {
  label: string;
  multipleFloor: number;
  multipleCeiling: number;
  reserveFloorSol: number;
  reserveCeilingSol: number;
  peakDrawdownCap: number;
  minimumTrades: number;
  netInflowFloorSol: number;
  distinctBuyerFloor: number;
  momentumFloor: number;
  momentumCeiling: number;
  ageCapSlots: number;
  stakeSol: number;
  profitTarget: number;
  lossLimit: number;
  trailActivation: number;
  trailRetreat: number;
  holdCapSlots: number;
};

const MAIN_LEG: LegRules = {
  label: "main",
  multipleFloor: 1.3,
  multipleCeiling: 2.5,
  reserveFloorSol: 5.0,
  reserveCeilingSol: 60.0,
  peakDrawdownCap: 0.35,
  minimumTrades: 8,
  netInflowFloorSol: 1.6,
  distinctBuyerFloor: 16,
  momentumFloor: 0.25,
  momentumCeiling: 1.0,
  ageCapSlots: 8000,
  stakeSol: 0.2,
  profitTarget: 0.5,
  lossLimit: 0.4,
  trailActivation: 0.3,
  trailRetreat: 0.3,
  holdCapSlots: 1300,
};

const PROBE_LEG: LegRules = {
  label: "probe",
  multipleFloor: 1.05,
  multipleCeiling: 3.5,
  reserveFloorSol: 1.2,
  reserveCeilingSol: 1e9,
  peakDrawdownCap: 0.6,
  minimumTrades: 5,
  netInflowFloorSol: 0.2,
  distinctBuyerFloor: 3,
  momentumFloor: 0.05,
  momentumCeiling: 2.0,
  ageCapSlots: 16000,
  stakeSol: 0.011,
  profitTarget: 0.18,
  lossLimit: 0.18,
  trailActivation: 0.35,
  trailRetreat: 0.08,
  holdCapSlots: 250,
};
const PROBE_CONCURRENCY_CAP = 3;

type FlowRecord = { slot: number; signedLamports: number; buyer: string | null };
type MultipleRecord = { slot: number; multiple: number };

type CoinState = {
  firstSeenSlot: number;
  virtualSolReserves: number;
  virtualTokenReserves: number;
  realSolReserves: number;
  peakMultiple: number;
  tradeCount: number;
  flowRecords: FlowRecord[];
  flowCursor: number;
  netFlowLamports: number;
  buyerTallies: Map<string, number>;
  multipleRecords: MultipleRecord[];
  multipleCursor: number;
  windowStartMultiple: number | null;
  graduated: boolean;
  mainAttempted: boolean;
  probeAttempted: boolean;
};

type OpenPosition = {
  leg: LegRules;
  filledSlot: number;
  referencePrice: number;
  highestPrice: number;
  buyConfirmed: boolean;
  sellInFlight: boolean;
  awaitingBuyId: string | null;
};

const coinStates = new Map<string, CoinState>();
const openPositions = new Map<string, OpenPosition>();
let cashBalanceLamports = 10 * LAMPORTS_PER_SOL;
let nextOrderNumber = 0;

function freshCoinState(slot: number): CoinState {
  return {
    firstSeenSlot: slot,
    virtualSolReserves: 30_000_000_000,
    virtualTokenReserves: 1_073_000_000_000_000,
    realSolReserves: 0,
    peakMultiple: 1,
    tradeCount: 0,
    flowRecords: [],
    flowCursor: 0,
    netFlowLamports: 0,
    buyerTallies: new Map(),
    multipleRecords: [],
    multipleCursor: 0,
    windowStartMultiple: null,
    graduated: false,
    mainAttempted: false,
    probeAttempted: false,
  };
}

function stateForMint(mint: string, slot: number): CoinState {
  let state = coinStates.get(mint);
  if (!state) {
    state = freshCoinState(slot);
    coinStates.set(mint, state);
  }
  return state;
}

function curvePrice(state: CoinState): number {
  return state.virtualSolReserves / state.virtualTokenReserves;
}

function creationMultiple(state: CoinState): number {
  return curvePrice(state) / CREATION_PRICE;
}

function expireWindowRecords(state: CoinState, slot: number): void {
  const earliestKept = slot - BREADTH_WINDOW;
  while (state.flowCursor < state.flowRecords.length && state.flowRecords[state.flowCursor].slot < earliestKept) {
    const record = state.flowRecords[state.flowCursor];
    state.flowCursor += 1;
    state.netFlowLamports -= record.signedLamports;
    if (record.buyer !== null) {
      const remaining = (state.buyerTallies.get(record.buyer) ?? 1) - 1;
      if (remaining > 0) state.buyerTallies.set(record.buyer, remaining);
      else state.buyerTallies.delete(record.buyer);
    }
  }
  while (state.multipleCursor < state.multipleRecords.length && state.multipleRecords[state.multipleCursor].slot < earliestKept) {
    state.windowStartMultiple = state.multipleRecords[state.multipleCursor].multiple;
    state.multipleCursor += 1;
  }
  if (state.flowCursor > 1024) {
    state.flowRecords = state.flowRecords.slice(state.flowCursor);
    state.flowCursor = 0;
  }
  if (state.multipleCursor > 1024) {
    state.multipleRecords = state.multipleRecords.slice(state.multipleCursor);
    state.multipleCursor = 0;
  }
}

function absorbTrade(event: any, slot: number, touchedMints: Set<string>): void {
  const state = stateForMint(event.mint, slot);
  state.virtualSolReserves = Number(event.virtual_sol_reserves);
  state.virtualTokenReserves = Number(event.virtual_token_reserves);
  state.realSolReserves = Number(event.real_sol_reserves);
  state.tradeCount += 1;
  const multiple = creationMultiple(state);
  if (multiple > state.peakMultiple) state.peakMultiple = multiple;
  const tradedLamports = Number(event.sol_amount);
  const signedLamports = event.is_buy ? tradedLamports : -tradedLamports;
  const buyer = event.is_buy ? String(event.user) : null;
  state.flowRecords.push({ slot, signedLamports, buyer });
  state.netFlowLamports += signedLamports;
  if (buyer !== null) {
    state.buyerTallies.set(buyer, (state.buyerTallies.get(buyer) ?? 0) + 1);
  }
  state.multipleRecords.push({ slot, multiple });
  expireWindowRecords(state, slot);
  touchedMints.add(event.mint);
}

function absorbFill(fill: any, slot: number): void {
  const mint = String(fill.mint);
  const position = openPositions.get(mint);
  if (fill.side === "buy") {
    if (!position) return;
    if (fill.status === "filled") {
      const firstConfirmation = !position.buyConfirmed;
      position.buyConfirmed = true;
      position.awaitingBuyId = null;
      position.filledSlot = slot;
      const state = coinStates.get(mint);
      if (state && firstConfirmation) {
        position.referencePrice = curvePrice(state);
        position.highestPrice = position.referencePrice;
      }
    } else if (position.leg === MAIN_LEG) {
      const state = coinStates.get(mint);
      if (state) state.mainAttempted = false;
      if (!position.buyConfirmed) openPositions.delete(mint);
      else position.awaitingBuyId = null;
    } else {
      const state = coinStates.get(mint);
      if (state) state.probeAttempted = false;
      openPositions.delete(mint);
    }
  } else if (fill.side === "sell") {
    if (fill.status === "filled") openPositions.delete(mint);
    else if (position) position.sellInFlight = false;
  }
}

function passesLegRules(state: CoinState, leg: LegRules, slot: number): boolean {
  if (state.graduated) return false;
  if (slot - state.firstSeenSlot > leg.ageCapSlots) return false;
  const multiple = creationMultiple(state);
  if (multiple < leg.multipleFloor || multiple > leg.multipleCeiling) return false;
  const reservesSol = state.realSolReserves / LAMPORTS_PER_SOL;
  if (reservesSol < leg.reserveFloorSol || reservesSol > leg.reserveCeilingSol) return false;
  if (1 - multiple / state.peakMultiple > leg.peakDrawdownCap) return false;
  if (state.tradeCount < leg.minimumTrades) return false;
  if (state.netFlowLamports / LAMPORTS_PER_SOL < leg.netInflowFloorSol) return false;
  if (state.buyerTallies.size < leg.distinctBuyerFloor) return false;
  const windowMomentum = state.windowStartMultiple ? multiple / state.windowStartMultiple - 1 : 0;
  if (windowMomentum < leg.momentumFloor || windowMomentum > leg.momentumCeiling) return false;
  return true;
}

function candidateScore(state: CoinState): number {
  const inflowSol = state.netFlowLamports / LAMPORTS_PER_SOL;
  return inflowSol + state.buyerTallies.size * 0.05 + creationMultiple(state) * 0.1;
}

function rankedMints(touchedMints: Set<string>, leg: LegRules, slot: number): string[] {
  const scored: Array<{ mint: string; score: number }> = [];
  for (const mint of touchedMints) {
    const state = coinStates.get(mint);
    if (!state) continue;
    if (leg === MAIN_LEG && state.mainAttempted) continue;
    if (leg === PROBE_LEG && (state.probeAttempted || openPositions.has(mint))) continue;
    if (!passesLegRules(state, leg, slot)) continue;
    scored.push({ mint, score: candidateScore(state) });
  }
  scored.sort((left, right) => right.score - left.score || (left.mint < right.mint ? -1 : 1));
  return scored.map((entry) => entry.mint);
}

function orderStakeLamports(state: CoinState, leg: LegRules): number {
  const reserveCapped = Math.floor(state.realSolReserves * RESERVE_SHARE);
  const legCapped = Math.floor(leg.stakeSol * LAMPORTS_PER_SOL);
  const cashCapped = Math.floor(cashBalanceLamports / 2);
  return Math.min(reserveCapped, legCapped, cashCapped);
}

function ordersForBatch(batch: any): any[] {
  const slot = Number(batch.slot);
  const touchedMints = new Set<string>();
  for (const event of batch.events ?? []) {
    if (event.event === "CreateEvent") stateForMint(event.mint, slot);
    else if (event.event === "CompleteEvent") stateForMint(event.mint, slot).graduated = true;
    else if (event.event === "TradeEvent") absorbTrade(event, slot, touchedMints);
  }
  for (const mark of batch.marks ?? []) {
    const state = stateForMint(mark.mint, slot);
    state.virtualSolReserves = Number(mark.virtual_quote_reserves);
    state.virtualTokenReserves = Number(mark.virtual_token_reserves);
    state.realSolReserves = Number(mark.real_quote_reserves);
  }
  for (const fill of batch.fills ?? []) absorbFill(fill, slot);
  if (batch.account) cashBalanceLamports = Number(batch.account.cash_lamports);
  const heldTokens = new Map<string, string>();
  for (const item of batch.account?.positions ?? []) {
    heldTokens.set(String(item.mint), String(item.token_amount));
  }

  const orders: any[] = [];

  for (const [mint, position] of openPositions) {
    if (!position.buyConfirmed || position.sellInFlight || position.awaitingBuyId !== null) continue;
    const tokens = heldTokens.get(mint);
    if (!tokens || tokens === "0") continue;
    const state = coinStates.get(mint);
    if (!state) continue;
    const price = curvePrice(state);
    if (price > position.highestPrice) position.highestPrice = price;
    const gain = price / position.referencePrice - 1;
    const peakGain = position.highestPrice / position.referencePrice - 1;
    const leg = position.leg;
    const shouldExit =
      gain >= leg.profitTarget ||
      gain <= -leg.lossLimit ||
      (peakGain >= leg.trailActivation && price <= position.highestPrice * (1 - leg.trailRetreat)) ||
      slot - position.filledSlot >= leg.holdCapSlots ||
      state.graduated;
    if (shouldExit && orders.length < ORDER_CAP) {
      position.sellInFlight = true;
      nextOrderNumber += 1;
      orders.push({
        side: "sell",
        client_id: `s${nextOrderNumber}`,
        mint,
        token_amount: tokens,
        max_slippage_bps: SLIPPAGE_CAP_BPS,
      });
    }
  }

  let openCount = openPositions.size;
  for (const mint of rankedMints(touchedMints, MAIN_LEG, slot)) {
    if (orders.length >= ORDER_CAP) break;
    const existing = openPositions.get(mint);
    if (!existing && openCount >= POSITION_CAP) break;
    if (existing && (existing.awaitingBuyId !== null || existing.sellInFlight)) continue;
    const state = coinStates.get(mint);
    if (!state) continue;
    const stake = orderStakeLamports(state, MAIN_LEG);
    if (stake < 10_500_000) continue;
    state.mainAttempted = true;
    nextOrderNumber += 1;
    const clientId = `b${nextOrderNumber}`;
    orders.push({
      side: "buy",
      client_id: clientId,
      mint,
      quote_lamports: String(stake),
      max_slippage_bps: SLIPPAGE_CAP_BPS,
    });
    if (existing) {
      existing.leg = MAIN_LEG;
      existing.awaitingBuyId = clientId;
    } else {
      openPositions.set(mint, {
        leg: MAIN_LEG,
        filledSlot: slot,
        referencePrice: curvePrice(state),
        highestPrice: curvePrice(state),
        buyConfirmed: false,
        sellInFlight: false,
        awaitingBuyId: clientId,
      });
      openCount += 1;
    }
  }

  let probeCount = 0;
  for (const position of openPositions.values()) {
    if (position.leg === PROBE_LEG) probeCount += 1;
  }
  for (const mint of rankedMints(touchedMints, PROBE_LEG, slot)) {
    if (orders.length >= ORDER_CAP) break;
    if (openCount >= POSITION_CAP || probeCount >= PROBE_CONCURRENCY_CAP) break;
    const state = coinStates.get(mint);
    if (!state) continue;
    const stake = orderStakeLamports(state, PROBE_LEG);
    if (stake < 10_500_000) continue;
    state.probeAttempted = true;
    nextOrderNumber += 1;
    const clientId = `b${nextOrderNumber}`;
    orders.push({
      side: "buy",
      client_id: clientId,
      mint,
      quote_lamports: String(stake),
      max_slippage_bps: SLIPPAGE_CAP_BPS,
    });
    openPositions.set(mint, {
      leg: PROBE_LEG,
      filledSlot: slot,
      referencePrice: curvePrice(state),
      highestPrice: curvePrice(state),
      buyConfirmed: false,
      sellInFlight: false,
      awaitingBuyId: clientId,
    });
    openCount += 1;
    probeCount += 1;
  }

  return orders;
}

const inputLines = createInterface({ input: process.stdin, crlfDelay: Infinity });
inputLines.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: any;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message.type === "hello") {
    if (message.capital?.lamports) cashBalanceLamports = Number(message.capital.lamports);
    return;
  }
  if (message.type === "batch") {
    const orders = ordersForBatch(message);
    process.stdout.write(JSON.stringify({ type: "reply", seq: message.seq, orders }) + "\n");
  }
});
