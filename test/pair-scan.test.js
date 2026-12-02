import test from "node:test";
import assert from "node:assert/strict";
import {
  csvCell,
  resultCsv,
  scanConfig,
  scanEscape,
} from "../public/lib/pair-scan.js";
import { parseRoute, routeFor } from "../public/lib/routes.js";
test("private scanner route and bounded configuration", () => {
  assert.equal(parseRoute("#/pair-scan").view, "pair-scan");
  assert.equal(routeFor("pair-scan"), "#/pair-scan");
  assert.equal(scanConfig().days, 180);
  assert.throws(() => scanConfig({ days: 1 }));
  assert.throws(() => scanConfig({ research_limit: 201 }));
  assert.throws(() => scanConfig({ fee_bps: Infinity }));
  assert.deepEqual(scanConfig({ assets: ["xyz:B", "xyz:A", "xyz:A"] }).assets, [
    "xyz:A",
    "xyz:B",
  ]);
});
test("reports escape untrusted labels and preserve numeric negative returns", () => {
  assert.equal(scanEscape("<script>"), "&lt;script&gt;");
  assert.equal(csvCell("=1+1"), '"\'=1+1"');
  assert.equal(csvCell(-2), '"-2"');
  const csv = resultCsv([{
    asset_a: "xyz:A",
    asset_b: "xyz:B",
    metrics: {
      formation: {
        a_on_b: { overall: { beta: 2 }, up: { beta: 3 }, down: { beta: 1 } },
      },
    },
  }]);
  assert.match(csv, /formation_up_beta/);
  assert.match(csv, /'?xyz:A/);
});
