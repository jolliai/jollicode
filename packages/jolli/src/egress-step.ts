/** Parse a gateway's step policy. The host owns its binding and keeps the key in memory only. */
export * as JolliEgressStep from "./egress-step.js"

import { Effect } from "effect"

/** The response header a gateway states a step's egress mode, rule revision and key in. */
export const EGRESS_HEADER = "x-jolli-egress"

export type EgressMode = "off" | "shadow" | "enforce" | "unknown"

export interface EgressStepBinding {
  readonly mode: EgressMode
  /** Deferred org check for a response that lost its policy header. */
  readonly readMode?: Effect.Effect<EgressMode>
  readonly rules: string
  readonly key: Uint8Array | undefined
  /** `${clientAttemptID}:${stepIndex}`, which names the step on the gateway too. */
  readonly requestId: string
}

const MODES: ReadonlySet<string> = new Set<EgressMode>(["off", "shadow", "enforce", "unknown"])
/**
 * The header's mode, rules and key. Absent and malformed headers both return `undefined`. A key that is missing or not
 * canonical base64url reads as none; the mode and rules still stand.
 */
export function parseEgressHeader(
  value: string | undefined,
): Pick<EgressStepBinding, "mode" | "rules" | "key"> | undefined {
  if (value === undefined) return undefined
  // The first of a repeated parameter wins: the list is reversed so it is the last one the map keeps.
  const params = new Map(
    value
      .split(";")
      .filter((param) => param.includes("="))
      .map((param): [string, string] => [
        param.slice(0, param.indexOf("=")).trim(),
        param.slice(param.indexOf("=") + 1).trim(),
      ])
      .toReversed(),
  )
  const mode = params.get("mode")
  if (!isMode(mode)) return undefined
  return { mode, rules: params.get("rules") ?? "", key: decodeKey(params.get("key")) }
}

/** The binding a successful step response states, by the rules above. */
export function bindingOf(
  value: string | undefined,
  requestId: string,
  readMode?: Effect.Effect<EgressMode>,
): EgressStepBinding {
  return {
    ...(parseEgressHeader(value) ?? { mode: "unknown", rules: "", key: undefined }),
    ...(value === undefined && readMode ? { readMode } : {}),
    requestId,
  }
}

function isMode(value: string | undefined): value is EgressMode {
  return value !== undefined && MODES.has(value)
}

function decodeKey(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  if (value.length % 4 === 1) return undefined
  const encoded = value.replaceAll("-", "+").replaceAll("_", "/")
  const binary = atob(encoded)
  // A spelling with nonzero unused bits can decode, but it does not identify a key.
  if (btoa(binary).replace(/=+$/, "") !== encoded) return undefined
  return Uint8Array.from(binary, (byte) => byte.charCodeAt(0))
}
