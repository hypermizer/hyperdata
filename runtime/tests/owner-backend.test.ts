import { assertEquals } from "@std/assert";
import { allowedOwnerPath } from "../owner-backend.ts";
Deno.test("owner backend exposes only app data and commands, excluding auth/admin and former alert paths", () => {
  for (
    const path of [
      "/rest/v1/watchlist_items",
      "/rest/v1/comparison_preferences",
      "/rest/v1/pair_view_preferences",
      "/rest/v1/beta_view_preferences",
      "/rest/v1/pair_scan_runs",
      "/rest/v1/pair_scan_results",
      "/rest/v1/rpc/start_pair_scan",
      "/rest/v1/rpc/cancel_pair_scan",
      "/rest/v1/rpc/asset_rsi_snapshot",
      "/rest/v1/martingale_view_preferences",
      "/rest/v1/rpc/pair_mark_history",
      "/rest/v1/paper_positions",
      "/rest/v1/rpc/create_paper_account",
      "/functions/v1/paper-command",
    ]
  ) assertEquals(allowedOwnerPath(path), true);
  for (
    const path of [
      "/auth/v1/admin/users",
      "/rest/v1/alert_rules",
      "/rest/v1/pair_scan_inputs",
      "/rest/v1/pair_scan_evidence",
      "/rest/v1/pair_scan_candles",
      "/rest/v1/comparison_history_cache",
      "/rest/v1/rpc/request_comparison_history",
      "/rest/v1/rpc/claim_pair_alerts",
      "/rest/v1/rpc/configure_listener_cron",
      "/functions/v1/send-login-link",
      "/rest/v1/users/../watchlist_items",
    ]
  ) assertEquals(allowedOwnerPath(path), false);
});
