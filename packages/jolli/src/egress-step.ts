/** Parse a gateway's step policy. The host owns its binding and keeps the key in memory only. */
export * as JolliEgressStep from "./egress-step.js"

import { Effect } from "effect"

/** The response header a gateway states a step's egress mode, rule revision and key in. */
export const EGRESS_HEADER = "x-jolli-egress"

export type EgressMode = "off" | "shadow" | "enforce" | "unknown"

/** The data rule device set a step was admitted with, and the grant that downloads it. */
export interface EgressOrgRules {
  readonly revision: string
  readonly grant: string | undefined
}

/** The session a data rule lookup is for, as its course binding names it. */
export interface EgressSessionQuery {
  readonly session: string
  readonly space: number
  readonly agent: number
}

/** Where a step's data rule device set is downloaded from: the session its grant is bound to, and the lookup. */
export interface EgressOrgContext {
  /** The session the gateway bound the grant to (a subagent's parent), with its course binding. */
  readonly session: EgressSessionQuery | undefined
  /** Deferred lookup of the set for a response that lost its policy header. */
  readonly readOrg?: Effect.Effect<EgressOrgRules | "none" | "unknown">
}

export interface EgressStepBinding {
  readonly mode: EgressMode
  /** Deferred org check for a response that lost its policy header. */
  readonly readMode?: Effect.Effect<EgressMode>
  readonly rules: string
  readonly key: Uint8Array | undefined
  /** `${clientAttemptID}:${stepIndex}`, which names the step on the gateway too. */
  readonly requestId: string
  /**
   * The step's data rule device set: a revision with its grant, `none` when it has nothing to enforce (or the gateway
   * names none, as one before data rules on the machine does), `unknown` when a header named one this engine cannot read.
   * Left out, it is `none`.
   */
  readonly org?: EgressOrgRules | "none" | "unknown"
  readonly orgSession?: EgressSessionQuery
  readonly readOrg?: Effect.Effect<EgressOrgRules | "none" | "unknown">
}

const MODES: ReadonlySet<string> = new Set<EgressMode>(["off", "shadow", "enforce", "unknown"])
/**
 * The header's mode, rules and key. Absent and malformed headers both return `undefined`. A key that is missing or not
 * canonical base64url reads as none; the mode and rules still stand.
 */
export function parseEgressHeader(
  value: string | undefined,
): Pick<EgressStepBinding, "mode" | "rules" | "key" | "org"> | undefined {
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
  return {
    mode,
    rules: params.get("rules") ?? "",
    key: decodeKey(params.get("key")),
    org: orgOf(params.get("org"), params.get("org_grant")),
  }
}

/** A device set the header names; a revision that is no 16 lower-case hex is one this engine cannot download. */
function orgOf(revision: string | undefined, grant: string | undefined): EgressOrgRules | "none" | "unknown" {
  if (revision === undefined || revision === "none") return "none"
  if (!/^[0-9a-f]{16}$/.test(revision)) return "unknown"
  return { revision, grant: parseEgressGrant(grant) }
}

export function parseEgressGrant(grant: string | undefined) {
  return grant && /^[!-~]{1,256}$/.test(grant) ? grant : undefined
}

/** The binding a successful step response states, by the rules above. */
export function bindingOf(
  value: string | undefined,
  requestId: string,
  readMode?: Effect.Effect<EgressMode>,
  org?: EgressOrgContext,
): EgressStepBinding {
  return {
    // A header that does not parse names no set it could be checked against.
    ...(parseEgressHeader(value) ?? { mode: "unknown", rules: "", key: undefined, org: "unknown" }),
    ...(value === undefined && readMode ? { readMode } : {}),
    // Without the header only a session lookup can say which set the step was admitted with.
    ...(value === undefined ? { org: org?.readOrg ? "unknown" : "none", readOrg: org?.readOrg } : {}),
    ...(org?.session ? { orgSession: org.session } : {}),
    requestId,
  }
}

/** The step's device set; `unknown` with no binding, which no outlet may run on. */
export function egressOrg(binding: EgressStepBinding | undefined): Effect.Effect<EgressOrgRules | "none" | "unknown"> {
  return binding?.readOrg ?? Effect.succeed(binding === undefined ? "unknown" : (binding.org ?? "none"))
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
