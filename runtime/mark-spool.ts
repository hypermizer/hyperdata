/** Genuine observations only. Bounded disk buffering survives database/process downtime. */
export type MarkFrame = {
  time: number;
  samples: { asset: string; price: string }[];
};
export class MarkSpool {
  private lastBucket = -1;
  private writing = false;
  constructor(
    readonly directory: string,
    readonly maxFiles = 1440,
    readonly maxBytes = 64 * 1024 * 1024,
  ) {}
  get busy() {
    return this.writing;
  }
  private async usage() {
    let count = 0, bytes = 0;
    for await (const e of Deno.readDir(this.directory)) {
      if (e.isFile) {
        count++;
        bytes += (await Deno.stat(`${this.directory}/${e.name}`)).size;
      }
    }
    return { count, bytes };
  }
  private async names() {
    const out: { name: string; size: number }[] = [];
    for await (const e of Deno.readDir(this.directory)) {
      if (e.isFile && /^\d+\.json$/.test(e.name)) {
        const stat = await Deno.stat(`${this.directory}/${e.name}`);
        out.push({ name: e.name, size: stat.size });
      }
    }
    return out.sort((a, b) =>
      Number(a.name.slice(0, -5)) - Number(b.name.slice(0, -5))
    );
  }
  static valid(frame: MarkFrame) {
    return Number.isSafeInteger(frame.time) && frame.time > 0 &&
      Array.isArray(frame.samples) && frame.samples.length > 0 &&
      frame.samples.length <= 1000 &&
      frame.samples.every((p) =>
        typeof p.asset === "string" && p.asset.length > 0 &&
        p.asset.length <= 160 && typeof p.price === "string" &&
        Number.isFinite(Number(p.price)) && Number(p.price) > 0
      );
  }
  async capture(frame: MarkFrame) {
    if (!MarkSpool.valid(frame)) throw Error("Invalid buffered mark frame");
    const bucket = Math.floor(frame.time / 60000) * 60000;
    if (this.writing || bucket === this.lastBucket) return;
    this.writing = true;
    try {
      await Deno.mkdir(this.directory, { recursive: true, mode: 0o700 });
      const target = `${this.directory}/${bucket}.json`, tmp = target + ".tmp";
      try {
        await Deno.stat(target);
        // A process restart must not replace an observation being replayed.
        this.lastBucket = bucket;
        return;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      const usage = await this.usage();
      const body = JSON.stringify(frame);
      if (
        usage.count >= this.maxFiles ||
        usage.bytes + new TextEncoder().encode(body).length > this.maxBytes
      ) {
        throw Error(
          "Mark spool capacity reached; pending observations retained",
        );
      }
      const file = await Deno.open(tmp, {
        write: true,
        create: true,
        truncate: true,
        mode: 0o600,
      });
      try {
        const bytes = new TextEncoder().encode(body);
        let offset = 0;
        while (offset < bytes.length) {
          offset += await file.write(bytes.subarray(offset));
        }
        await file.sync();
      } finally {
        file.close();
      }
      await Deno.rename(tmp, target);
      this.lastBucket = bucket;
    } finally {
      this.writing = false;
    }
  }
  async replay(accept: (frames: MarkFrame[]) => Promise<unknown>, limit = 16) {
    await Deno.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const names = (await this.names()).slice(0, limit);
    if (!names.length) return 0;
    const frames: MarkFrame[] = [];
    for (const e of names) {
      const f = JSON.parse(
        await Deno.readTextFile(`${this.directory}/${e.name}`),
      );
      if (
        !MarkSpool.valid(f) ||
        Math.floor(f.time / 60000) * 60000 !== Number(e.name.slice(0, -5))
      ) throw Error("Invalid pending mark frame; file retained");
      frames.push(f);
    }
    await accept(frames); // Delete only after the database confirms its atomic commit.
    for (const e of names) await Deno.remove(`${this.directory}/${e.name}`);
    return names.length;
  }
}
