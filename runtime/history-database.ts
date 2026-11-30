type Result<T> = { data: T; error: { code?: string; message: string } | null };
const retryable = new Set(["40P01", "40001", "55P03"]);
export async function historyDatabaseOperation<T>(
  name: string,
  operation: () => PromiseLike<Result<T>>,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms)),
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await operation();
    if (!result.error) return result.data;
    if (!retryable.has(result.error.code ?? "") || attempt === 2) {
      throw Object.assign(Error(name + ": " + result.error.message), {
        code: result.error.code,
      });
    }
    await wait(100 * 2 ** attempt);
  }
  throw Error(name + ": retry limit reached");
}
