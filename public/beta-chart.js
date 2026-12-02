import { indexedBetaPrices } from "./lib/beta.js?v=20261202-beta1";
const escape = (x) =>
  String(x).replace(
    /[&<>"']/g,
    (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]),
  );
const pct = (x) => (x * 100).toFixed(2) + "%";
export function createBetaCharts({ container, scatter, readout, onRange }) {
  let chart = null,
    seriesA,
    seriesB,
    prices = [],
    request = null,
    applying = false,
    gestureUntil = 0;
  for (const name of ["pointerdown", "wheel", "touchstart"]) {
    container.addEventListener(name, () => {
      gestureUntil = Date.now() + 2000;
    }, { passive: true });
  }
  container.addEventListener("pointermove", (e) => {
    if (e.buttons) gestureUntil = Date.now() + 2000;
  }, { passive: true });
  function make() {
    if (chart) return;
    const lib = window.LightweightCharts;
    if (!lib?.LineSeries) {
      throw Error("Chart library unavailable. Reload to retry.");
    }
    chart = lib.createChart(container, {
      autoSize: true,
      height: 440,
      layout: {
        background: { type: "solid", color: "#101214" },
        textColor: "#a8afb7",
      },
      grid: {
        vertLines: { color: "#ffffff0a" },
        horzLines: { color: "#ffffff0a" },
      },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        minBarSpacing: 0.02,
        lockVisibleTimeRangeOnResize: true,
        shiftVisibleRangeOnNewBar: false,
      },
      crosshair: { mode: lib.CrosshairMode.Normal },
    });
    const options = {
      lineWidth: 2,
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 },
    };
    seriesA = chart.addSeries(lib.LineSeries, { ...options, color: "#20d6a5" });
    seriesB = chart.addSeries(lib.LineSeries, { ...options, color: "#ae91ff" });
    seriesA.createPriceLine({
      price: 100,
      color: "#ffffff35",
      lineWidth: 1,
      lineStyle: 2,
      axisLabelVisible: false,
    });
    chart.subscribeCrosshairMove(({ time }) => {
      const p = typeof time === "number"
        ? prices.find((x) => x.time / 1000 === time)
        : prices.at(-1);
      if (!p || !prices.length) return;
      readout.textContent =
        new Date(p.time).toISOString().replace("T", " ").replace(
          ".000Z",
          " UTC",
        ) + " · A " +
        p.a.toLocaleString("en-US", { maximumSignificantDigits: 8 }) + " (" +
        pct(p.a / prices[0].a - 1) + ") · B " +
        p.b.toLocaleString("en-US", { maximumSignificantDigits: 8 }) + " (" +
        pct(p.b / prices[0].b - 1) + ")";
    });
    chart.timeScale().subscribeVisibleTimeRangeChange((range) => {
      if (
        !applying && Date.now() < gestureUntil && range &&
        typeof range.from === "number" && typeof range.to === "number"
      ) onRange({ from: range.from, to: range.to });
    });
  }
  function fit() {
    if (chart && prices.length) {
      applying = true;
      try {
        chart.timeScale().fitContent();
      } finally {
        applying = false;
      }
    }
  }
  function showPrices(data, interval, range) {
    make();
    prices = data;
    request = interval;
    const indexed = indexedBetaPrices(data, interval);
    applying = true;
    try {
      seriesA.setData(indexed.a);
      seriesB.setData(indexed.b);
      if (
        range && range.to > data[0].time / 1000 &&
        range.from < data.at(-1).time / 1000
      ) {
        chart.timeScale().setVisibleRange({
          from: Math.max(range.from, data[0].time / 1000),
          to: Math.min(range.to, data.at(-1).time / 1000),
        });
      } else chart.timeScale().fitContent();
    } finally {
      applying = false;
    }
  }
  function showScatter(rows, analysis, names) {
    const w = 900, h = 430, left = 76, right = 28, top = 28, bottom = 58;
    let xmin = Math.min(0, ...rows.map((r) => r.b)),
      xmax = Math.max(0, ...rows.map((r) => r.b)),
      ymin = Math.min(0, ...rows.map((r) => r.a)),
      ymax = Math.max(0, ...rows.map((r) => r.a));
    const padX = Math.max((xmax - xmin) * 0.08, 0.0001),
      padY = Math.max((ymax - ymin) * 0.08, 0.0001);
    xmin -= padX;
    xmax += padX;
    ymin -= padY;
    ymax += padY;
    const x = (v) => left + (v - xmin) / (xmax - xmin) * (w - left - right),
      y = (v) => h - bottom - (v - ymin) / (ymax - ymin) * (h - top - bottom);
    let svg = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${
      escape(names.a)
    } returns versus ${
      escape(names.b)
    } returns. Green points: B rises; orange points: B falls. Fitted lines include an intercept."><defs><clipPath id="beta-scatter-clip"><rect x="${left}" y="${top}" width="${
      w - left - right
    }" height="${h - top - bottom}"/></clipPath></defs>`;
    for (let i = 0; i <= 4; i++) {
      const vx = xmin + (xmax - xmin) * i / 4,
        vy = ymin + (ymax - ymin) * i / 4;
      svg += `<path d="M${x(vx)},${top}V${h - bottom} M${left},${y(vy)}H${
        w - right
      }" stroke="#ffffff12"/><text x="${x(vx)}" y="${
        h - bottom + 22
      }" text-anchor="middle">${pct(vx)}</text><text x="${left - 10}" y="${
        y(vy) + 4
      }" text-anchor="end">${pct(vy)}</text>`;
    }
    svg += `<path d="M${x(0)},${top}V${h - bottom} M${left},${y(0)}H${
      w - right
    }" stroke="#ffffff55" stroke-dasharray="4 4"/><g clip-path="url(#beta-scatter-clip)">`;
    for (const r of rows) {
      svg += `<circle cx="${x(r.b)}" cy="${y(r.a)}" r="3" fill="${
        r.b > 0 ? "#20d6a5" : r.b < 0 ? "#ffa657" : "#a8afb7"
      }" fill-opacity="0.55"><title>${new Date(r.time).toISOString()} · A ${
        pct(r.a)
      } · B ${pct(r.b)}</title></circle>`;
    }
    for (
      const [fit, subset, color] of [[
        analysis.upside,
        rows.filter((r) => r.b > 0),
        "#20d6a5",
      ], [analysis.downside, rows.filter((r) => r.b < 0), "#ffa657"]]
    ) {
      if (fit.beta === null || !subset.length) continue;
      const lo = Math.min(...subset.map((r) => r.b)),
        hi = Math.max(...subset.map((r) => r.b));
      svg += `<path d="M${x(lo)},${y(fit.intercept + fit.beta * lo)}L${x(hi)},${
        y(fit.intercept + fit.beta * hi)
      }" stroke="${color}" stroke-width="3"/>`;
    }
    svg += `</g><text x="${(left + w - right) / 2}" y="${
      h - 9
    }" text-anchor="middle">B · ${
      escape(names.b)
    } RETURN</text><text transform="translate(16,${
      (top + h - bottom) / 2
    }) rotate(-90)" text-anchor="middle">A · ${
      escape(names.a)
    } RETURN</text></svg>`;
    scatter.innerHTML = svg;
  }
  return {
    showPrices,
    showScatter,
    fit,
    visibleRange: () => chart?.timeScale().getVisibleRange(),
    clear() {
      prices = [];
      seriesA?.setData([]);
      seriesB?.setData([]);
      scatter.replaceChildren();
      readout.textContent = "";
    },
    resize() {
      if (chart && container.clientWidth > 0) {
        chart.resize(container.clientWidth, 440);
      }
    },
    destroy() {
      chart?.remove();
      chart = null;
    },
  };
}
