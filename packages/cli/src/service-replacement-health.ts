import { Worker } from "node:worker_threads"
import { Effect } from "effect"
import type { Health } from "./service-replacement-worker"

export const replacementHealth = Effect.fnUntraced(function* (health: Health) {
  const worker = yield* Effect.acquireRelease(
    Effect.sync(() => new Worker(new URL("./service-replacement-worker.js", import.meta.url), { workerData: health })),
    (worker) => Effect.promise(() => worker.terminate()),
  )
  const url = yield* Effect.tryPromise(
    () =>
      new Promise<string>((resolve, reject) => {
        worker.once("message", resolve)
        worker.on("error", reject)
        worker.once("exit", () => reject(new Error("Service replacement health worker exited before listening")))
      }),
  )
  return { url, close: Effect.promise(() => worker.terminate()).pipe(Effect.asVoid) }
})
