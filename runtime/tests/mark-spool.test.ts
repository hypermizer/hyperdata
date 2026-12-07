import { assertEquals, assertRejects } from "@std/assert";
import { type MarkFrame, MarkSpool } from "../mark-spool.ts";
const makeDir = () => Deno.makeTempDir({ dir: Deno.env.get("TEST_PGHOST") });
const frame = (time: number): MarkFrame => ({
  time,
  samples: [{ asset: "xyz:NVDA", price: "140.25" }],
});
Deno.test("genuine marks remain on disk through a database failure and process restart", async () => {
  const dir = await makeDir();
  try {
    const at = Date.now() - 120000, spool = new MarkSpool(dir);
    await spool.capture(frame(at));
    await assertRejects(() =>
      spool.replay(() => Promise.reject(Error("database unavailable")))
    );
    const reopened = new MarkSpool(dir);
    const accepted: MarkFrame[] = [];
    assertEquals(
      await reopened.replay((fs) => {
        accepted.push(...fs);
        return Promise.resolve();
      }),
      1,
    );
    assertEquals(accepted, [frame(at)]);
    assertEquals(await reopened.replay(() => Promise.resolve()), 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("uncertain database commit replays original timestamps idempotently", async () => {
  const dir = await makeDir();
  try {
    const at = Date.now() - 60000, s = new MarkSpool(dir), seen: number[] = [];
    await s.capture(frame(at));
    await assertRejects(() =>
      s.replay((fs) => {
        seen.push(fs[0].time);
        return Promise.reject(Error("response lost after commit"));
      })
    );
    await s.replay((fs) => {
      seen.push(fs[0].time);
      return Promise.resolve();
    });
    assertEquals(seen, [at, at]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("one observation bucket per minute and bounded pending capacity", async () => {
  const dir = await makeDir();
  try {
    const at = Math.floor(Date.now() / 60000) * 60000,
      s = new MarkSpool(dir, 2);
    await s.capture(frame(at));
    await s.capture(frame(at + 1));
    await s.capture(frame(at - 60000));
    await assertRejects(() => s.capture(frame(at - 120000)), Error, "capacity");
    const seen: MarkFrame[] = [];
    await s.replay((fs) => {
      seen.push(...fs);
      return Promise.resolve();
    });
    assertEquals(seen.length, 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("byte cap counts orphan temporary files too", async () => {
  const dir = await makeDir();
  try {
    await Deno.writeTextFile(dir + "/123.json.tmp", "x".repeat(200));
    await assertRejects(
      () => new MarkSpool(dir, 100, 100).capture(frame(Date.now())),
      Error,
      "capacity",
    );
    assertEquals((await Deno.stat(dir + "/123.json.tmp")).size, 200);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("invalid prices cannot be stored or replayed", async () => {
  const dir = await makeDir();
  try {
    const at = Date.now(), s = new MarkSpool(dir);
    await assertRejects(() =>
      s.capture({ time: at, samples: [{ asset: "xyz:NVDA", price: "NaN" }] })
    );
    const bucket = Math.floor(at / 60000) * 60000;
    await Deno.writeTextFile(dir + "/" + bucket + ".json", "{}");
    await assertRejects(() => s.replay(() => Promise.resolve()));
    assertEquals((await Deno.stat(dir + "/" + bucket + ".json")).isFile, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a restarted collector cannot replace a bucket awaiting commit", async () => {
  const dir = await makeDir();
  try {
    const at = Math.floor(Date.now() / 60000) * 60000;
    await new MarkSpool(dir).capture(frame(at));
    const restarted = new MarkSpool(dir);
    await restarted.replay(async (frames) => {
      await restarted.capture({
        time: at + 1,
        samples: [{ asset: "xyz:NVDA", price: "999" }],
      });
      assertEquals(frames, [frame(at)]);
      assertEquals(
        JSON.parse(await Deno.readTextFile(dir + "/" + at + ".json")),
        frame(at),
      );
    });
    assertEquals(await restarted.replay(() => Promise.resolve()), 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
