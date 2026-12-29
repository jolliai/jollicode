export * as InteractivePrompt from "./interactive-prompt"

import { timingSafeEqual } from "node:crypto"
import { LocalInteraction } from "@opencode/util/local-interaction"
import { Context, Effect, type Redacted } from "effect"
import type { HttpServerRequest } from "effect/http"

export const header = LocalInteraction.header
export const sign = LocalInteraction.sign

/** Supplied only by the process that owns the private interactive channel. */
export const Key = Context.Reference<Redacted.Redacted | undefined>("@opencode/server/InteractivePrompt", {
  defaultValue: () => undefined,
})

/** Only the embedded SDK's own transport can set this, never the externally served handler. */
export const ProjectTrustHost = Context.Reference<boolean>("@opencode/server/ProjectTrustHost", {
  defaultValue: () => false,
})

export const Local = Context.Reference<boolean>("@opencode/server/LocalInteraction", { defaultValue: () => false })

/** Provided only on the Windows loopback interaction listener. */
export const WindowsKey = Context.Reference<Redacted.Redacted | undefined>("@opencode/server/WindowsInteraction", {
  defaultValue: () => undefined,
})

export function verify(key: Redacted.Redacted, path: string, body: Uint8Array, proof: string) {
  if (!/^[a-f0-9]{64}$/.test(proof)) return false
  return timingSafeEqual(Buffer.from(sign(key, path, body), "hex"), Buffer.from(proof, "hex"))
}

export const verifiedBody = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  path: string,
  proof: string,
) {
  if (proof === "local") return yield* Local
  const windows = yield* WindowsKey
  const key = windows ?? (yield* Key)
  if (!key) return false
  const body = yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => undefined))
  if (body === undefined) return false
  const target = new URL(request.url, "http://localhost")
  return verify(key, windows ? target.pathname + target.search : path, new Uint8Array(body), proof)
})
