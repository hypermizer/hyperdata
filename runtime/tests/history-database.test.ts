import { assertEquals, assertRejects } from "@std/assert";
import { historyDatabaseOperation } from "../history-database.ts";
Deno.test("history transaction retries only definite transient database failures with a bounded backoff", async () => {
  let calls = 0;
  const delays: number[] = [];
  const value = await historyDatabaseOperation(
    "samples",
    () =>
      Promise.resolve(
        ++calls < 3
          ? { data: null, error: { code: "40P01", message: "deadlock" } }
          : { data: 7, error: null },
      ),
    (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
  );
  assertEquals(value, 7);
  assertEquals(calls, 3);
  assertEquals(delays, [100, 200]);
  calls = 0;
  await assertRejects(() =>
    historyDatabaseOperation("samples", () => {
      calls++;
      return Promise.resolve({
        data: null,
        error: { code: "23514", message: "invalid observation" },
      });
    }, () => Promise.resolve())
  );
  assertEquals(calls, 1);
  calls = 0;
  await assertRejects(() =>
    historyDatabaseOperation("samples", () => {
      calls++;
      return Promise.resolve({
        data: null,
        error: { code: "40001", message: "busy" },
      });
    }, () => Promise.resolve())
  );
  assertEquals(calls, 3);
});
