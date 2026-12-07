import type { OpenCodeClient } from "@opencode/client"

/** Keep an unavailable or older server distinct from a confirmed isolation policy. */
export function readIsolation(api: OpenCodeClient, signal?: AbortSignal) {
  return api.experimental.flag
    .get(undefined, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    })
    .then((response) => response.data.same_user_isolation)
    .catch(() => undefined)
}
