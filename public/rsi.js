import { isTradFiMarket } from "./lib/asset-universe.js?v=20261123-tradfi1";
import {
  ASSET_CATEGORY_TABS,
  assetCategoryFor,
  formatMaxLeverage,
} from "./lib/assets.js?v=20261123-tradfi1";
import { RSI_FRAMES } from "./lib/rsi.js?v=20261123-tradfi1";
const escape = (x) =>
  String(x).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const stamp = (x) =>
  x
    ? new Date(x).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC")
    : "—";
export function sortRsiRows(rows, sort) {
  const [field, direction] = sort.split(":");
  return [...rows].sort((a, b) => {
    if (field !== "asset") {
      const left = a.readings.find((r) => r.frame === field)?.value,
        right = b.readings.find((r) => r.frame === field)?.value;
      const l = Number.isFinite(left), r = Number.isFinite(right);
      if (l !== r) return l ? -1 : 1;
      if (l && left !== right) {
        return (left - right) * (direction === "asc" ? 1 : -1);
      }
    }
    return a.asset.localeCompare(b.asset) *
      (field === "asset" && direction === "desc" ? -1 : 1);
  });
}
export function createRsiView(
  {
    client,
    getCatalog,
    getWatched,
    toggleWatch,
    getWatchPending = () => new Set(),
  },
) {
  const root = document.getElementById("rsi-view");
  root.innerHTML =
    `<div class="section-header"><div class="section-title"><h2>RSI</h2><span class="hint">WILDER · 14 PERIODS · COMPLETED CANDLES</span></div><button id="rsi-refresh" type="button">REFRESH</button></div>
  <div class="rsi-controls"><input id="rsi-search" type="search" placeholder="SEARCH ALL ASSETS" aria-label="Search RSI assets"/><label>ASSETS<select id="rsi-scope"><option value="all">ALL TRADFI</option><option value="watched">WATCHED</option>${
      ASSET_CATEGORY_TABS.filter((c) => !["all", "new"].includes(c.value)).map(
        (c) => `<option value="${c.value}">${c.label}</option>`,
      ).join("")
    }</select></label><label>READINGS<select id="rsi-filter"><option value="all">ALL READINGS</option><option value="oversold">ANY RSI ≤ 30</option><option value="overbought">ANY RSI ≥ 70</option></select></label></div>
  <p id="rsi-status" class="hint" role="status">Loading all-asset RSI coverage…</p><p id="rsi-summary" class="hint"></p>
  <div class="rsi-table-scroll"><table class="market-table rsi-table"><thead><tr><th class="asset-cell"><button class="sort-header" type="button" data-rsi-sort="asset">ASSET <span></span></button></th>${
      RSI_FRAMES.map((f) =>
        `<th><button class="sort-header" type="button" data-rsi-sort="${f.key}" aria-label="Sort ${f.label} RSI">${f.label} <span></span></button></th>`
      ).join("")
    }</tr></thead><tbody id="rsi-rows"></tbody></table></div>
  <p class="rsi-legend"><span class="rsi-low">≤30 OVERSOLD</span><span class="rsi-high">≥70 OVERBOUGHT</span><span>Y = YAHOO UNDERLYING PROXY</span><span>* = LIMITED HISTORY</span><span>CLICK A VALUE FOR SOURCE & TIMING</span></p>
  <details class="rsi-method"><summary>HOW THESE VALUES ARE CALCULATED</summary><p>Each column is Wilder RSI(14) on that candle interval, not a price return over that window. 10-minute and 6-hour candles are aggregated from smaller Hyperliquid candles. Calendar weeks start Monday; months and years use calendar boundaries. Forming candles are excluded. Verified intervals with no trades retain the last close; unknown history gaps stay withheld. Flat series return 50. Up to 250 completed closes seed each calculation; fewer than 100 closes are labeled limited history.</p><p>Hyperliquid is preferred. If it cannot supply the 15 completed closes needed for RSI(14), a verified Yahoo symbol is used for the entire calculation. Yahoo is an underlying-market proxy with different trading hours and potentially delayed prices; it is never blended into a Hyperliquid series. Long-term Yahoo values use adjusted closes where supplied. Yahoo session dates are grouped into calendar days/weeks/months/years; intraday aggregation uses UTC.</p><p>1MO means monthly candles. 1Y means yearly candles and needs at least 15 completed years. Young assets, unavailable symbols, and pre-IPO or synthetic markets without a verified counterpart can remain unavailable. Select a missing cell to see why. The collector runs for all assets even when this view is closed.</p><p><a href="https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint" target="_blank" rel="noopener">Hyperliquid candles</a> · <a href="https://ta-lib.github.io/ta-doc/indicator/RSI.htm" target="_blank" rel="noopener">Wilder RSI</a></p></details>
  <dialog id="rsi-detail"><form method="dialog"><div class="section-header"><h3 id="rsi-detail-title"></h3><button type="submit" aria-label="Close RSI details">×</button></div><div id="rsi-detail-body"></div></form></dialog>`;
  const $ = (id) => document.getElementById("rsi-" + id);
  let prefs = { search: "", scope: "all", filter: "all", sort: "asset:asc" };
  try {
    prefs = {
      ...prefs,
      ...JSON.parse(localStorage.getItem("hyperdata.rsi.view.v1") ?? "{}"),
    };
  } catch {}
  if (
    ![
      "all",
      "watched",
      ...ASSET_CATEGORY_TABS.filter((c) => c.value !== "new").map((c) =>
        c.value
      ),
    ].includes(
      prefs.scope,
    )
  ) prefs.scope = "all";
  for (const key of ["search", "scope", "filter"]) $(key).value = prefs[key];
  let active = false,
    busy = false,
    snapshot = null,
    rows = new Map(),
    lastLoad = 0,
    error = null,
    selected = null,
    renderedCatalog = null;
  const save = () => {
    try {
      localStorage.setItem("hyperdata.rsi.view.v1", JSON.stringify(prefs));
    } catch {}
  };
  function status() {
    const worker = snapshot?.collector,
      age = worker?.heartbeat_at
        ? Date.now() - Date.parse(worker.heartbeat_at)
        : Infinity;
    const live = worker?.connected && age < 60000;
    $("status").textContent = error
      ? "REFRESH FAILED · LAST SNAPSHOT RETAINED · " + error
      : !worker
      ? "COLLECTOR INITIALIZING · VALUES WILL APPEAR AS HISTORY IS VERIFIED"
      : age >= 60000
      ? "COLLECTOR STALE · CHECK THE AS-OF TIMES BEFORE USING THESE VALUES"
      : `${
        live ? "CANDLE STREAM CONNECTED" : "CANDLE STREAM RECONNECTING"
      } · ${worker.seeded}/${worker.assets} ASSETS INITIALIZED · SNAPSHOT ${
        stamp(Date.parse(snapshot.asOf))
      }`;
    $("status").classList.toggle(
      "warning",
      Boolean(error) || (!live && Boolean(worker)),
    );
  }
  function render() {
    const fullCatalog = getCatalog(),
      catalog = fullCatalog.filter(isTradFiMarket),
      watched = new Set(getWatched()),
      query = prefs.search.trim().toLowerCase();
    renderedCatalog = fullCatalog;
    let ready = 0, unavailable = 0, warming = 0, yahoo = 0;
    const all = catalog.map((m) => {
      const entry = rows.get(m.id);
      const readings = RSI_FRAMES.map((f) =>
        entry?.readings.find((r) => r.frame === f.key) ??
          {
            frame: f.key,
            value: null,
            status: "warming",
            reason:
              "This asset is waiting for its first verified history pass.",
          }
      );
      for (const r of readings) {
        if (r.value !== null) {
          ready++;
          if (r.source === "yahoo") yahoo++;
        } else if (r.status === "warming") warming++;
        else unavailable++;
      }
      return { asset: m.id, market: m, readings };
    });
    const filtered = all.filter((row) => {
      const m = row.market;
      if (
        prefs.scope === "watched" && !watched.has(m.id) ||
        !["all", "watched"].includes(prefs.scope) &&
          assetCategoryFor(m) !== prefs.scope
      ) return false;
      if (
        query &&
        ![m.id, m.symbol, m.displayName, ...(m.keywords ?? [])].join(" ")
          .toLowerCase().includes(query)
      ) return false;
      if (
        prefs.filter === "oversold" &&
        !row.readings.some((r) => r.value !== null && r.value <= 30)
      ) return false;
      if (
        prefs.filter === "overbought" &&
        !row.readings.some((r) => r.value !== null && r.value >= 70)
      ) return false;
      return true;
    });
    const sorted = sortRsiRows(filtered, prefs.sort);
    $("rows").innerHTML = sorted.map((row) =>
      `<tr class="${
        watched.has(row.asset) ? "is-watched" : ""
      }"><td class="asset-cell"><span class="asset-name"><button class="watch-button" type="button" data-rsi-watch="${
        escape(row.asset)
      }" aria-label="${watched.has(row.asset) ? "Remove" : "Add"} ${
        escape(row.market.symbol)
      } ${
        watched.has(row.asset) ? "from" : "to"
      } watched assets" aria-pressed="${watched.has(row.asset)}" ${
        getWatchPending().has(row.asset) ? "disabled" : ""
      }>${
        watched.has(row.asset) ? "★" : "☆"
      }</button><a class="asset-link" href="#/assets/${
        encodeURIComponent(row.asset)
      }/overview/1h">${
        escape(row.market.symbol ?? row.asset.split(":").at(-1))
      }</a><span class="asset-venue-tag" title="Hyperliquid venue">${
        escape(row.market.dexId)
      }</span><span class="asset-leverage-tag" title="Maximum leverage">${
        formatMaxLeverage(row.market.maxLeverage)
      }</span></span></td>${
        row.readings.map((r) => {
          const value = r.value,
            cls = value === null
              ? "rsi-missing"
              : value >= 70
              ? "rsi-high"
              : value <= 30
              ? "rsi-low"
              : "rsi-middle";
          const text = value === null
            ? (r.status === "warming" ? "…" : "—")
            : value.toFixed(1);
          return `<td class="metric"><button type="button" class="rsi-value ${cls}" data-rsi-asset="${
            escape(row.asset)
          }" data-rsi-frame="${r.frame}" aria-label="${
            escape(
              row.asset + " " + r.frame + " RSI " + (value === null
                ? r.reason
                : value.toFixed(2) + " from " + r.source),
            )
          }" title="${
            escape(
              value === null
                ? r.reason
                : r.source + " · " + r.samples + " closes · period ended " +
                  stamp(r.closedAt),
            )
          }"><strong>${text}</strong>${
            value !== null && r.source === "yahoo"
              ? '<sup class="rsi-source" aria-label="Yahoo Finance">Y</sup>'
              : ""
          }${
            value !== null && r.samples < 100
              ? '<sup class="rsi-limited" aria-label="Limited history">*</sup>'
              : ""
          }</button></td>`;
        }).join("")
      }</tr>`
    ).join("");
    $("summary").textContent =
      `${sorted.length}/${all.length} ASSETS · ${ready}/${
        all.length * 9
      } READINGS READY · ${yahoo} YAHOO · ${unavailable} INSUFFICIENT / UNAVAILABLE · ${warming} WARMING`;
    root.querySelectorAll("[data-rsi-sort]").forEach((button) => {
      const [field, dir] = prefs.sort.split(":");
      button.querySelector("span").textContent =
        field === button.dataset.rsiSort ? (dir === "asc" ? "↑" : "↓") : "";
      button.parentElement.setAttribute(
        "aria-sort",
        field === button.dataset.rsiSort
          ? (dir === "asc" ? "ascending" : "descending")
          : "none",
      );
    });
    status();
    if (selected) detail(selected.asset, selected.frame, false);
  }
  function detail(asset, frame, open = true) {
    const cell = rows.get(asset)?.readings.find((r) => r.frame === frame),
      label = RSI_FRAMES.find((f) => f.key === frame)?.label ?? frame;
    selected = { asset, frame };
    $("detail-title").textContent = asset + " · " + label + " RSI(14)";
    $("detail-body").innerHTML = !cell
      ? "<p>History is warming for this asset.</p>"
      : cell.value === null
      ? `<p>${
        escape(cell.reason ?? "History is warming.")
      }</p><p>${cell.samples} completed closes available; at least 15 are required.</p>`
      : `<strong class="rsi-detail-number ${
        cell.value >= 70 ? "rsi-high" : cell.value <= 30 ? "rsi-low" : ""
      }">${cell.value.toFixed(4)}</strong><dl><dt>SOURCE</dt><dd>${
        cell.source === "yahoo"
          ? "Yahoo Finance · underlying proxy"
          : "Hyperliquid perpetual"
      }</dd><dt>SYMBOL</dt><dd>${
        escape(cell.symbol)
      }</dd><dt>PRICE BASIS</dt><dd>${
        escape(cell.priceBasis)
      }</dd><dt>PERIOD ENDED</dt><dd>${
        stamp(cell.closedAt)
      }</dd><dt>HISTORY VERIFIED</dt><dd>${
        stamp(cell.fetchedAt || cell.checkedAt)
      }</dd><dt>COMPLETED CLOSES</dt><dd>${cell.samples}${
        cell.samples < 100 ? " · LIMITED WARM-UP HISTORY" : ""
      }</dd></dl>${
        cell.source === "yahoo"
          ? "<p>Underlying prices and trading sessions can differ from the Hyperliquid perpetual. Yahoo data can be delayed.</p>"
          : ""
      }`;
    if (open) $("detail").showModal();
  }
  async function load() {
    if (busy || !active) return;
    busy = true;
    $("refresh").disabled = true;
    try {
      const { data, error: failure } = await client.rpc(
        "asset_rsi_snapshot",
        {},
      );
      if (failure) throw failure;
      if (
        !data || !Array.isArray(data.rows) ||
        !Number.isFinite(Date.parse(data.asOf))
      ) throw Error("Invalid RSI snapshot");
      const staged = new Map();
      for (const row of data.rows) {
        if (
          typeof row.asset !== "string" || !Array.isArray(row.readings) ||
          row.readings.some((r) =>
            !RSI_FRAMES.some((f) => f.key === r.frame) ||
            (r.value !== null &&
              (!Number.isFinite(r.value) || r.value < 0 || r.value > 100 ||
                r.samples < 15 || !["hyperliquid", "yahoo"].includes(r.source)))
          )
        ) throw Error("Unverified RSI reading");
        staged.set(row.asset, row);
      }
      snapshot = data;
      rows = staged;
      lastLoad = Date.now();
      error = null;
      render();
    } catch (e) {
      error = e.message;
      lastLoad = Date.now();
      status();
    } finally {
      busy = false;
      $("refresh").disabled = false;
    }
  }
  for (const key of ["search", "scope", "filter"]) {
    $(key).addEventListener(key === "search" ? "input" : "change", () => {
      prefs[key] = $(key).value;
      save();
      render();
    });
  }
  root.addEventListener("click", (event) => {
    const header = event.target.closest("[data-rsi-sort]");
    if (header) {
      const field = header.dataset.rsiSort, [old, dir] = prefs.sort.split(":");
      prefs.sort = field + ":" +
        (field === old && dir === "desc" ? "asc" : "desc");
      save();
      render();
      return;
    }
    const watch = event.target.closest("[data-rsi-watch]");
    if (watch) {
      Promise.resolve(toggleWatch?.(watch.dataset.rsiWatch)).finally(render);
      render();
      return;
    }
    const cell = event.target.closest("[data-rsi-asset]");
    if (cell) detail(cell.dataset.rsiAsset, cell.dataset.rsiFrame);
  });
  window.addEventListener("hyperdata:watchlist", () => {
    if (active) render();
  });
  $("detail").addEventListener("close", () => selected = null);
  $("refresh").addEventListener("click", () => void load());
  setInterval(() => {
    if (active) {
      if (getCatalog() !== renderedCatalog || !rows.size) render();
      if (Date.now() - lastLoad > 15000) void load();
      else status();
    }
  }, 3000);
  return {
    setActive(next) {
      document.querySelector("main").classList.toggle("rsi-open", next);
      if (active === next) return;
      active = next;
      if (active) {
        render();
        void load();
      }
    },
  };
}
