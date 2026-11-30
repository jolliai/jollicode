/**
 * EACH STEP'S EGRESS MODE, RULE REVISION AND KEY, AS THE GATEWAY STATED THEM IN THAT STEP'S RESPONSE.
 *
 * Every successful step response from the gateway carries
 * `x-jolli-egress: mode=<off|shadow|enforce|unknown>; rules=<revision>; key=<base64url>`. The response's
 * headers are read before any tool call of that response runs, and the step is bound here under its
 * session and assistant message, so a call is judged by the step that produced it. A retry of the step
 * reuses the assistant message and overwrites the binding.
 *
 * ⚠ NO BINDING AND A BINDING WITH MODE `off` ARE DIFFERENT ANSWERS.
 * - Without the header, only a separate organization-mode lookup can confirm off or shadow.
 *   Every outlet is unchecked if that lookup fails or requires the missing step policy.
 * - A header that is present but does not parse binds `unknown`, never `off`.
 * - No binding at all (`of` gives undefined) is the anomaly: the headers of a Jolli step were never
 *   read, or the step failed. Its outlets cannot be checked.
 *
 * ⚠ THE KEY NEVER LEAVES THIS PROCESS'S MEMORY. It is not written to disk, not put in an error, and not
 * logged, and neither is the raw header that carries it. An agent can read session files, so nothing it
 * can read may hold the key. The store keeps the 512 most recently used steps.
 */
export * as JolliEgressStep from "./egress-step"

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
const CAPACITY = 512

/** Bindings by `${sessionID}:${assistantMessageID}`, least recently used first. */
const steps = new Map<string, EgressStepBinding>()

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

/** Bind a step; a later binding of the same step replaces the earlier one. */
function bind(sessionID: string, assistantMessageID: string, binding: EgressStepBinding) {
  const id = `${sessionID}:${assistantMessageID}`
  steps.delete(id)
  steps.set(id, binding)
  if (steps.size <= CAPACITY) return
  const oldest = steps.keys().next()
  if (!oldest.done) steps.delete(oldest.value)
}

/** The step's binding, or `undefined` when none was bound — the anomaly, read as `unknown`. */
function of(sessionID: string, assistantMessageID: string): EgressStepBinding | undefined {
  const id = `${sessionID}:${assistantMessageID}`
  const binding = steps.get(id)
  if (!binding) return undefined
  steps.delete(id)
  steps.set(id, binding)
  return binding
}

export const EgressSteps = {
  bind,
  of,
  mode: (binding: EgressStepBinding | undefined) => binding?.readMode ?? Effect.succeed(binding?.mode ?? "unknown"),
}

function isMode(value: string | undefined): value is EgressMode {
  return value !== undefined && MODES.has(value)
}

function decodeKey(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  const bytes = Buffer.from(value, "base64url")
  // Only the canonical spelling of some bytes is a key; anything else was damaged on the way.
  if (bytes.length === 0 || bytes.toString("base64url") !== value) return undefined
  return new Uint8Array(bytes)
}
