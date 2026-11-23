import DecimalBase from "../vendor/decimal.js";
const Decimal = DecimalBase.clone({ precision: 40 });
const D = (x) => new Decimal(x);
const N = (x) => Number(x);

export const MARTINGALE_DEFAULTS = {
  asset: "xyz:NVDA",
  side: "long",
  margin: 100,
  leverage: 10,
  budget: 5000,
  trigger: "roe",
  interval: "1h",
  start: null,
  feeBps: 4.5,
  slippageBps: 2,
  fundingBps8h: 0,
  takeProfit: 0,
  stopLoss: 0,
  topUp: true,
  path: "adverse",
  multiplier: 2,
  spacing: 20,
  steps: [200, 400, 800, 1600].map((margin) => ({ drawdown: 20, margin })),
};

export function martingaleSettings(input = {}, now = Date.now()) {
  const s = { ...MARTINGALE_DEFAULTS, ...input };
  const positive = (key, max = 1e12) => {
    const value = Number(s[key]);
    if (!Number.isFinite(value) || value <= 0 || value > max) {
      throw Error(`Invalid ${key}.`);
    }
    return value;
  };
  const optional = (key, max = 1e12, min = 0) => {
    const value = Number(s[key] ?? 0);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw Error(`Invalid ${key}.`);
    }
    return value;
  };
  if (!/^[a-zA-Z0-9_.:-]{1,100}$/.test(s.asset)) {
    throw Error("Choose an asset.");
  }
  if (!["long", "short"].includes(s.side)) throw Error("Choose long or short.");
  if (!["roe", "price"].includes(s.trigger)) {
    throw Error("Invalid drawdown basis.");
  }
  if (!["adverse", "favorable", "close"].includes(s.path)) {
    throw Error("Invalid candle path.");
  }
  const start = s.start == null ? now - 7 * 86400000 : Number(s.start);
  if (!Number.isFinite(start) || start < Date.UTC(2020, 0, 1) || start >= now) {
    throw Error("Choose a start in the past, in UTC.");
  }
  const leverage = positive("leverage", 100);
  if (!Number.isInteger(leverage)) {
    throw Error("Leverage must be a whole number.");
  }
  if (!Array.isArray(s.steps) || s.steps.length > 20) {
    throw Error("Use at most 20 adds.");
  }
  const steps = s.steps.map((row, i) => {
    const drawdown = Number(row.drawdown), margin = Number(row.margin);
    if (
      !Number.isFinite(drawdown) || drawdown <= 0 ||
      drawdown >= (s.trigger === "price" ? 100 : 10000)
    ) throw Error(`Invalid drawdown for add ${i + 1}.`);
    if (!Number.isFinite(margin) || margin <= 0 || margin > 1e12) {
      throw Error(`Invalid USDC for add ${i + 1}.`);
    }
    return { drawdown, margin };
  });
  return {
    ...s,
    start,
    leverage,
    steps,
    margin: positive("margin"),
    budget: positive("budget"),
    feeBps: optional("feeBps", 1000),
    slippageBps: optional("slippageBps", 1000),
    fundingBps8h: optional("fundingBps8h", 1000, -1000),
    takeProfit: optional("takeProfit", 10000),
    stopLoss: optional("stopLoss"),
    topUp: s.topUp !== false,
  };
}

export function normalizeMartingaleMarket(market) {
  if (
    !market || !Number.isInteger(market.sizeDecimals) ||
    market.sizeDecimals < 0 || market.sizeDecimals > 8
  ) throw Error("Verified asset size precision is unavailable.");
  if (
    market.maxLeverage !== undefined &&
    (!Number.isInteger(market.maxLeverage) || market.maxLeverage < 1)
  ) throw Error("Verified asset leverage is unavailable.");
  const tiers = (market.marginTiers ?? []).map((tier) => ({
    lowerBound: Number(tier.lowerBound),
    maxLeverage: Number(tier.maxLeverage),
    maintenanceRate: Number(tier.maintenanceRate),
    maintenanceDeduction: Number(tier.maintenanceDeduction),
  })).sort((a, b) => a.lowerBound - b.lowerBound);
  if (
    !tiers.length || tiers[0].lowerBound !== 0 ||
    tiers.some((t, i) =>
      !Number.isFinite(t.lowerBound) || t.lowerBound < 0 ||
      !Number.isInteger(t.maxLeverage) || t.maxLeverage < 1 ||
      !Number.isFinite(t.maintenanceRate) || t.maintenanceRate <= 0 ||
      t.maintenanceRate >= 1 ||
      !Number.isFinite(t.maintenanceDeduction) || t.maintenanceDeduction < 0 ||
      (i && t.lowerBound <= tiers[i - 1].lowerBound)
    )
  ) throw Error("Verified margin tiers are unavailable.");
  return { ...market, marginTiers: tiers };
}

function createEngine(settings, market, entryPrice) {
  const s = martingaleSettings(settings), m = normalizeMartingaleMarket(market);
  const direction = s.side === "long" ? 1 : -1,
    feeRate = D(s.feeBps).div(10000),
    slip = D(s.slippageBps).div(10000);
  const state = {
    quantity: D(0),
    cost: D(0),
    margin: D(0),
    fees: D(0),
    funding: D(0),
    repair: D(0),
    spent: D(0),
    next: 0,
    closed: false,
    blocked: false,
    closeNet: null,
    returned: null,
    peak: 0,
    maxDrawdown: 0,
  };
  const events = [], stages = [];
  const tierFor = (notional) =>
    m.marginTiers.filter((t) => D(notional).gte(t.lowerBound)).at(-1);
  const unrealized = (price) =>
    state.quantity.times(direction).times(D(price).minus(average()));
  const average = () =>
    state.quantity.isZero() ? D(0) : state.cost.div(state.quantity);
  const equity = (price) =>
    state.margin.plus(unrealized(price)).minus(state.funding);
  const maintenance = (price) => {
    const notional = state.quantity.times(price), tier = tierFor(notional);
    return Decimal.max(
      0,
      notional.times(tier.maintenanceRate).minus(tier.maintenanceDeduction),
    );
  };
  const exitPrice = (price) =>
    D(price).times(D(1).minus(slip.times(direction)));
  const net = (price) =>
    state.closeNet ??
      unrealized(exitPrice(price)).minus(state.fees).minus(state.funding).minus(
        state.quantity.times(exitPrice(price)).times(feeRate),
      );
  function liquidation() {
    if (state.quantity.isZero() || state.closed) return null;
    const q = state.quantity.times(direction),
      constant = state.margin.minus(state.funding).minus(q.times(average()));
    for (let i = 0; i < m.marginTiers.length; i++) {
      const t = m.marginTiers[i],
        denominator = q.minus(state.quantity.times(t.maintenanceRate));
      const price = constant.neg().minus(t.maintenanceDeduction).div(
        denominator,
      );
      const notional = state.quantity.times(price),
        upper = m.marginTiers[i + 1]?.lowerBound ?? Infinity;
      if (
        price.gt(0) && notional.gte(t.lowerBound) &&
        (upper === Infinity || notional.lt(upper))
      ) return N(price);
    }
    return null; // A fully collateralized long may have no positive liquidation price.
  }
  function priceForNet(target) {
    const signed = state.quantity.times(direction),
      factor = D(1).minus(slip.times(direction));
    const denominator = signed.minus(state.quantity.times(feeRate)).times(
      factor,
    );
    return N(
      D(target).plus(signed.times(average())).plus(state.fees).plus(
        state.funding,
      ).div(denominator),
    );
  }
  function triggerPrice() {
    const step = s.steps[state.next];
    if (!step || state.blocked || state.closed) return null;
    return s.trigger === "price"
      ? N(
        average().times(D(1).minus(D(step.drawdown).div(100).times(direction))),
      )
      : N(
        average().minus(
          state.margin.times(step.drawdown).div(100).div(state.quantity).times(
            direction,
          ),
        ),
      );
  }
  function snapshot(price) {
    const p = D(price),
      liq = liquidation(),
      avg = average(),
      projectedNet = net(p);
    return {
      price: N(p),
      average: N(avg),
      quantity: state.closed ? 0 : N(state.quantity),
      margin: N(state.margin),
      spent: N(state.spent),
      fees: N(state.fees),
      funding: N(state.funding),
      repair: N(state.repair),
      unrealized: state.closed ? 0 : N(unrealized(p)),
      net: N(projectedNet),
      equity: state.closed ? N(state.returned) : N(equity(p)),
      breakEven: state.closed ? null : priceForNet(0),
      liquidation: liq,
      nextPrice: triggerPrice(),
      effectiveLeverage: !state.closed && equity(p).gt(0)
        ? N(state.quantity.times(p).div(equity(p)))
        : null,
      adds: state.next,
      closed: state.closed,
      blocked: state.blocked,
    };
  }
  function event(type, price, time, extra = {}) {
    const row = { type, time, ...snapshot(price), ...extra };
    events.push(row);
    observe(price);
    return row;
  }
  function observe(price) {
    const value = N(
      Decimal.max(net(price), state.margin.plus(state.fees).neg()),
    );
    state.peak = Math.max(state.peak, value);
    state.maxDrawdown = Math.max(state.maxDrawdown, state.peak - value);
  }
  function add(price, margin, time, initial = false) {
    const fillPrice = D(price).times(D(1).plus(slip.times(direction)));
    const quantity = D(margin).times(s.leverage).div(fillPrice).toDecimalPlaces(
      m.sizeDecimals,
      Decimal.ROUND_DOWN,
    );
    const notional = quantity.times(fillPrice),
      newQuantity = state.quantity.plus(quantity);
    const newCost = state.cost.plus(notional), fee = notional.times(feeRate);
    const newNotional = newQuantity.times(price), tier = tierFor(newNotional);
    let reason = "";
    if (!quantity.gt(0) || notional.lt(10)) {
      reason = "Order is below Hyperliquid's $10 minimum after size rounding.";
    }
    const maximum = Math.min(
      tier.maxLeverage,
      m.maxLeverage ?? tier.maxLeverage,
    );
    if (s.leverage > maximum) {
      reason = `This position size allows at most ${maximum}× leverage.`;
    }
    const newPnl = newQuantity.times(direction).times(
      D(price).minus(newCost.div(newQuantity.isZero() ? 1 : newQuantity)),
    );
    const required = newNotional.div(s.leverage),
      available = state.margin.plus(margin).plus(newPnl).minus(state.funding);
    const repair = Decimal.max(0, required.minus(available));
    if (!s.topUp && repair.gt("0.00000001")) {
      reason = `${initial ? "Entry" : "Add"} needs ${
        repair.toFixed(2)
      } extra USDC to meet initial margin.`;
    }
    const spend = D(margin).plus(fee).plus(repair);
    if (state.spent.plus(spend).gt(D(s.budget).plus("0.00000001"))) {
      reason = initial
        ? "Cash budget cannot fund the initial entry, its fees, and required margin repair."
        : "Cash budget cannot fund this add, its fees, and required margin repair.";
    }
    if (reason) {
      if (initial) throw Error(reason);
      state.blocked = true;
      event("blocked", price, time, { leg: state.next + 1, reason });
      return false;
    }
    state.quantity = newQuantity;
    state.cost = newCost;
    state.margin = state.margin.plus(margin).plus(repair);
    state.repair = state.repair.plus(repair);
    state.fees = state.fees.plus(fee);
    state.spent = state.spent.plus(spend);
    if (!initial) state.next++;
    const row = event(initial ? "entry" : "add", price, time, {
      leg: initial ? 0 : state.next,
      fillPrice: N(fillPrice),
      fillQuantity: N(quantity),
      addMargin: margin,
      addNotional: N(notional),
      addRepair: N(repair),
      addFee: N(fee),
    });
    stages.push(row);
    return true;
  }
  function close(type, price, time) {
    const fill = exitPrice(price),
      fee = state.quantity.times(fill).times(feeRate);
    const returned = Decimal.max(0, equity(fill).minus(fee));
    state.returned = returned;
    state.closeNet = returned.minus(state.margin).minus(state.fees);
    state.fees = state.fees.plus(fee);
    state.closed = true;
    event(type, price, time, { fillPrice: N(fill), exitFee: N(fee) });
  }
  function settle(price, time) {
    observe(price);
    for (let limit = 0; limit <= s.steps.length + 1 && !state.closed; limit++) {
      const tolerance = Decimal.max(
        "0.000000001",
        state.margin.abs().times("0.000000000001"),
      );
      if (equity(price).lte(maintenance(price).plus(tolerance))) {
        close("liquidation", price, time);
        break;
      }
      if (s.stopLoss > 0 && net(price).lte(D(-s.stopLoss).plus(tolerance))) {
        close("stop", price, time);
        break;
      }
      if (
        s.takeProfit > 0 &&
        net(price).gte(
          state.margin.times(s.takeProfit).div(100).minus(tolerance),
        )
      ) {
        close("profit", price, time);
        break;
      }
      const trigger = triggerPrice();
      if (
        trigger == null ||
        (direction === 1
          ? price > trigger + Math.abs(trigger) * 1e-12
          : price < trigger - Math.abs(trigger) * 1e-12)
      ) break;
      if (!add(price, s.steps[state.next].margin, time)) break;
    }
  }
  function segment(from, to, time) {
    let current = from;
    settle(current, time);
    for (
      let iteration = 0;
      iteration < s.steps.length + 8 && !state.closed;
      iteration++
    ) {
      const candidates = [
        liquidation(),
        triggerPrice(),
        s.stopLoss > 0 ? priceForNet(-s.stopLoss) : null,
        s.takeProfit > 0
          ? priceForNet(state.margin.times(s.takeProfit).div(100))
          : null,
      ]
        .filter((p) =>
          p != null && Number.isFinite(p) && p > 0 &&
          (to > current
            ? p > current + Math.abs(current) * 1e-12 && p <= to
            : p < current - Math.abs(current) * 1e-12 && p >= to)
        )
        .sort((a, b) => Math.abs(a - current) - Math.abs(b - current));
      if (!candidates.length) break;
      current = candidates[0];
      settle(current, time);
    }
    settle(to, time);
  }
  function accrue(seconds, price) {
    if (!state.closed && seconds > 0) {
      state.funding = state.funding.plus(
        state.quantity.times(price).times(direction).times(s.fundingBps8h).div(
          10000,
        ).times(seconds).div(28800),
      );
    }
  }
  if (!(entryPrice > 0) || !Number.isFinite(entryPrice)) {
    throw Error("Invalid entry price.");
  }
  return {
    state,
    events,
    stages,
    add,
    snapshot,
    segment,
    settle,
    liquidation,
    triggerPrice,
    priceForNet,
    accrue,
    direction,
    settings: s,
  };
}

function projectRemaining(e) {
  let blocked = e.state.blocked
    ? {
      leg: e.state.next + 1,
      reason: e.events.findLast((x) => x.type === "blocked")?.reason ??
        "Add is blocked.",
    }
    : null;
  if (e.state.closed) {
    return {
      stages: [...e.stages],
      blocked: e.state.next < e.settings.steps.length
        ? {
          leg: e.state.next + 1,
          reason:
            "The replayed trade has already exited; later adds cannot occur.",
        }
        : null,
      totalCash: e.stages.at(-1).spent,
    };
  }
  while (e.state.next < e.settings.steps.length && !e.state.blocked) {
    const trigger = e.triggerPrice(),
      liq = e.liquidation(),
      leg = e.state.next + 1;
    if (
      !(trigger > 0) ||
      (liq != null && (e.direction === 1 ? liq >= trigger : liq <= trigger))
    ) {
      blocked = {
        leg,
        reason: "Estimated liquidation occurs before this add can trigger.",
      };
      break;
    }
    const stop = e.settings.stopLoss > 0
      ? e.priceForNet(-e.settings.stopLoss)
      : null;
    if (stop > 0 && (e.direction === 1 ? stop >= trigger : stop <= trigger)) {
      blocked = {
        leg,
        reason: "The configured loss stop occurs before this add can trigger.",
      };
      break;
    }
    if (!e.add(trigger, e.settings.steps[e.state.next].margin, 0)) {
      blocked = { leg, reason: e.events.at(-1).reason };
    }
  }
  return { stages: e.stages, blocked, totalCash: e.stages.at(-1).spent };
}

export function projectMartingale(settings, market, entryPrice) {
  const e = createEngine(settings, market, entryPrice);
  e.add(entryPrice, e.settings.margin, 0, true);
  return projectRemaining(e);
}

export function simulateMartingale(settings, market, candles) {
  if (!Array.isArray(candles) || !candles.length) {
    throw Error("No completed candles are available for this start date.");
  }
  for (let i = 0; i < candles.length; i++) {
    const b = candles[i];
    if (
      ![b.time, b.open, b.high, b.low, b.close].every(Number.isFinite) ||
      Math.min(b.open, b.high, b.low, b.close) <= 0 ||
      b.high < Math.max(b.open, b.close, b.low) ||
      b.low > Math.min(b.open, b.close, b.high) ||
      (i && b.time <= candles[i - 1].time)
    ) throw Error("Invalid or unordered candle history.");
  }
  const e = createEngine(settings, market, candles[0].open), timeline = [];
  e.add(candles[0].open, e.settings.margin, candles[0].time, true);
  let previous = candles[0];
  for (let i = 0; i < candles.length; i++) {
    const bar = candles[i];
    if (i) e.accrue(bar.time - previous.time, previous.close);
    // A gap executes at its observed open, never at prices skipped overnight.
    e.settle(bar.open, bar.time);
    const adverse = e.direction === 1 ? bar.low : bar.high;
    const favorable = e.direction === 1 ? bar.high : bar.low;
    const path = e.settings.path === "close"
      ? [bar.open, bar.close]
      : e.settings.path === "adverse"
      ? [bar.open, adverse, favorable, bar.close]
      : [bar.open, favorable, adverse, bar.close];
    for (let j = 1; j < path.length; j++) {
      e.segment(path[j - 1], path[j], bar.time);
    }
    const point = { time: bar.time, ...e.snapshot(bar.close) };
    timeline.push(point);
    previous = bar;
  }
  const events = [...e.events],
    stages = [...e.stages],
    maxDrawdown = e.state.maxDrawdown;
  const projection = projectRemaining(e);
  return {
    events,
    stages,
    projection,
    timeline,
    ending: timeline.at(-1),
    maxDrawdown,
    entryTime: candles[0].time,
    lastTime: candles.at(-1).time,
    outcome:
      events.find((row) => ["liquidation", "stop", "profit"].includes(row.type))
        ?.type ?? "open",
  };
}
