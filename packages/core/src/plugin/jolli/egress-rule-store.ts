/**
 * THE CODING EGRESS RULE TABLE JOLLI CODE JUDGES A CALL BY, KEPT IN STEP WITH THE GATEWAY'S.
 *
 * ⚠ THE GATEWAY NAMES ITS TABLE ON EVERY STEP, AND THIS PROCESS MUST RUN THAT ONE. Each step's
 * response names the revision the gateway judged it by; `ensure` returns that exact table before a
 * call of that step is refused or let through, fetching it when it is not held here.
 *
 * ⚠ A FETCHED TABLE IS NEVER TRUSTED UNTIL IT PASSES ITS OWN VECTORS. It must be the revision it says
 * it is, compile, and give every supported vector its expected answer. The store reports a failing
 * snapshot once per scope and revision and retries after a cooldown. The gateway can correct the
 * validation vectors while retaining the same content-addressed revision of the rules.
 *
 * ⚠ A FETCH CAN BE RETRIED AFTER A SHORT COOLDOWN when the gateway could not supply the requested revision.
 *
 * ⚠ NO RULE CONTENT IS EVER LOGGED, only revisions and the name and message of what failed.
 */
export * as JolliEgressRuleStore from "./egress-rule-store.js"

import { Clock, Context, Duration, Effect, Fiber, Layer, Option, Result, Schema, Scope, Semaphore } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import {
  type EgressRules,
  EgressVector,
  fetchEgressMode,
  fetchEgressRules,
  scopedRequest,
  sendEgressReport,
  type GatewayRequest,
} from "./api.js"
import type { Interface } from "./cache.js"
import {
  compile,
  ENGINE_VERSION,
  SCHEMA_VERSION,
  supportsVector,
  type CompiledRules,
  type Vector,
} from "@opencode/jolli/egress-rules"
import { revisionOf } from "./egress-rules.js"
import schema1 from "./egress-rules/schema-1.json"
import vectors from "./egress-rules/vectors.json"
import { vectorPasses } from "@opencode/jolli/egress-secrets"
import type { EgressMode } from "@opencode/jolli/egress-step"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"

/** A table ready for the engine, named by its revision. */
export type CurrentRules = CompiledRules & { readonly revision: string }

/** Available even if compiling the bundled table fails. */
export const bundledRefusalBodies = schema1.refusalBodies

export interface EgressRuleStore {
  /** Use the newest table this process accepted for `org`, or the bundled one. Undefined when the engine is unavailable. */
  readonly current: (org: OrgScope | undefined) => Effect.Effect<CurrentRules | undefined>
  /** Bind this step to its login and org when rules are available. Check its authority only for a protected operation. */
  readonly prepare: (
    org: OrgScope | undefined,
  ) => Effect.Effect<{ readonly rules: CurrentRules; readonly readMode: Effect.Effect<EgressMode> } | undefined>
  /**
   * Return `revision`'s checked table for `org`, or `unavailable` when it is not ready by `timeout`.
   * The returned snapshot remains valid if another call changes `current`. It never fails.
   */
  readonly ensure: (
    org: OrgScope | undefined,
    revision: string,
    timeout: Duration.Input,
  ) => Effect.Effect<CurrentRules | "unavailable">
}

export interface Options {
  readonly cache: Pick<
    Interface,
    "generation" | "egressRulesCachePath" | "readEgressRulesCache" | "touchEgressRulesCache" | "writeEgressRulesCache"
  >
  /** The gateway request to fetch and report with, or undefined when there is no usable credential. */
  readonly request: () => Effect.Effect<GatewayRequest | undefined, unknown>
  /** Read the local signed-in identity without renewing a credential or contacting the gateway. */
  readonly localRequest?: () => Effect.Effect<GatewayRequest | undefined, unknown>
  /** The HTTP client to reach the gateway with; `fetch` unless a test gives its own. */
  readonly http?: Layer.Layer<HttpClient.HttpClient>
}

type Outcome = CurrentRules | "unavailable"

const FETCH_RETRY_DELAY_NANOS = 1_000_000_000n
const SELF_CHECK_RETRY_DELAY_NANOS = 60_000_000_000n

/** The table this build ships, which every org starts from. */
const bundledRules = Result.getOrUndefined(Result.try(() => ({ ...compile(schema1), revision: revisionOf(schema1) })))

export function bundled() {
  return bundledRules
}

/** The bundled table must compile before the host can declare its engine to the gateway. */
export const ready = bundledRules !== undefined

export function declaration(rules: CurrentRules | undefined) {
  if (!ready || !rules?.revision) return undefined
  return { engine: ENGINE_VERSION, schema: SCHEMA_VERSION, rules: rules.revision }
}

/** Legacy cache files lack their own vectors. If the bundled checks fail, fetch a fresh snapshot. */
const bundledVectors = Effect.runSync(
  Effect.cached(Effect.sync(() => Schema.decodeUnknownSync(Schema.Array(EgressVector))(vectors))),
)

/** Check the shipped rule table against the gateway vectors this engine supports. */
export function verifyBundledVectors() {
  const rules = bundled()
  if (!rules) return Effect.succeed(false)
  return Effect.map(bundledVectors, (cases) =>
    cases.filter(supportsVector).every((vector) => vectorPasses(vector, rules)),
  )
}

export const make = Effect.fn("JolliEgressRuleStore.make")(function* (options: Options) {
  const scopeOwner = yield* Scope.Scope
  const http = options.http ?? FetchHttpClient.layer
  let state: GenerationState | undefined

  // A later login can have the same cache key. Its reads and fetches start with separate state.
  const currentState = Effect.gen(function* () {
    const generation = yield* options.cache.generation
    if (state?.generation !== generation) state = generationState(generation)
    return state
  })

  const isCurrent = (snapshot: GenerationState) =>
    Effect.map(options.cache.generation, (generation) => snapshot.generation === generation)

  const identity = Effect.fnUntraced(function* (org: OrgScope | undefined) {
    const request = yield* Effect.suspend(options.localRequest ?? options.request).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    return request ? options.cache.egressRulesCachePath(scopedRequest(request, org)) : undefined
  })

  const stillScoped = (snapshot: GenerationState, scope: string, org: OrgScope | undefined) =>
    Effect.gen(function* () {
      if (!(yield* isCurrent(snapshot))) return false
      return (yield* identity(org)) === scope && (yield* isCurrent(snapshot))
    })

  function latest(snapshot: GenerationState, scope: string | undefined) {
    return (scope ? snapshot.tables.get(scope)?.recent[0] : undefined) ?? bundled()
  }

  const current = Effect.fn("JolliEgressRuleStore.current")(function* (org: OrgScope | undefined) {
    if (!ready) return undefined
    const snapshot = yield* currentState
    const scope = yield* identity(org)
    return (yield* isCurrent(snapshot)) ? latest(snapshot, scope) : bundled()
  })

  function accepted(snapshot: GenerationState, scope: string, revision: string) {
    return snapshot.tables.get(scope)?.recent.find((rules) => rules.revision === revision)
  }

  const ensure = Effect.fn("JolliEgressRuleStore.ensure")(
    function* (org: OrgScope | undefined, revision: string, _timeout: Duration.Input) {
      const rules = bundled()
      if (!rules) return "unavailable" as const
      if (revision === rules.revision) return rules
      const snapshot = yield* currentState
      const scope = yield* identity(org)
      if (!scope || !(yield* isCurrent(snapshot))) return "unavailable" as const
      const table = snapshot.tables.get(scope)
      const held = accepted(snapshot, scope, revision)
      if (held && table?.recent[0] === held) yield* table.retain
      const shared =
        held ??
        (yield* snapshot.withRegistration(getOrRegister(snapshot, `${scope}|${revision}`, scope, org, revision)))
      // A caller may stop waiting without interrupting the fetch the others share.
      const result = Effect.isEffect(shared)
        ? yield* Effect.flatMap(Effect.forkIn(shared, scopeOwner), Fiber.join)
        : shared
      return (yield* stillScoped(snapshot, scope, org)) ? result : ("unavailable" as const)
    },
    (effect, _org, _revision, timeout) =>
      Effect.timeoutOrElse(effect, {
        duration: timeout,
        orElse: () => Effect.succeed("unavailable" as const),
      }),
  )

  const getOrRegister = Effect.fn("JolliEgressRuleStore.getOrRegister")(function* (
    snapshot: GenerationState,
    key: string,
    scope: string,
    org: OrgScope | undefined,
    revision: string,
  ) {
    if (!(yield* isCurrent(snapshot))) return "unavailable" as const
    // Another caller can finish while this one waits for registration.
    const held = accepted(snapshot, scope, revision)
    if (held) return held
    const running = snapshot.pending.get(key)
    if (running) return running
    const retryAt = snapshot.retryAfter.get(key)
    if (retryAt !== undefined) {
      if ((yield* Clock.currentTimeNanos) < retryAt) return "unavailable" as const
      snapshot.retryAfter.delete(key)
    }
    const shared: Effect.Effect<Outcome> = yield* Effect.cached(
      attempt(snapshot, key, scope, org, revision).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (snapshot.pending.get(key) === shared) snapshot.pending.delete(key)
          }),
        ),
      ),
    )
    snapshot.pending.set(key, shared)
    return shared
  })

  function attempt(
    snapshot: GenerationState,
    key: string,
    scope: string,
    org: OrgScope | undefined,
    revision: string,
  ): Effect.Effect<Outcome> {
    return Effect.gen(function* () {
      if (!(yield* isCurrent(snapshot))) return "unavailable" as const
      const base = yield* options.request().pipe(Effect.orElseSucceed(() => undefined))
      if (!base || !(yield* isCurrent(snapshot))) return "unavailable" as const
      const request = scopedRequest(base, org)
      if (options.cache.egressRulesCachePath(request) !== scope) return "unavailable" as const
      yield* snapshot.snapshots.withLock(scope)(loadCached(snapshot, scope, org, request))
      if (!(yield* stillScoped(snapshot, scope, org))) return "unavailable" as const
      const cached = accepted(snapshot, scope, revision)
      if (cached) return cached
      const answer = yield* fetchEgressRules(request, SCHEMA_VERSION).pipe(
        Effect.tapError((error) =>
          Effect.logDebug("Jolli: could not fetch the egress rule table", { status: error.status }),
        ),
        Effect.option,
      )
      if (!(yield* stillScoped(snapshot, scope, org))) return "unavailable" as const
      if (Option.isSome(answer)) {
        // Order the in-memory promotion and the disk rename together, including concurrent requests for other revisions.
        const received = yield* snapshot.snapshots.withLock(scope)(accept(snapshot, scope, org, request, answer.value))
        if (received?.revision === revision) return received
      }
      const available = accepted(snapshot, scope, revision)
      if (available) return available
      const now = yield* Clock.currentTimeNanos
      for (const [retryKey, retryAt] of snapshot.retryAfter) {
        if (retryAt <= now) snapshot.retryAfter.delete(retryKey)
      }
      if (!snapshot.retryAfter.has(key)) snapshot.retryAfter.set(key, now + FETCH_RETRY_DELAY_NANOS)
      return "unavailable" as const
    }).pipe(
      Effect.provide(http),
      Effect.catchCause(() =>
        Effect.logWarning("Jolli: could not make an egress rule table current").pipe(Effect.as("unavailable" as const)),
      ),
    )
  }

  /** The table kept on disk for this credential and org, read once, and used when it still passes. */
  const loadCached = Effect.fn("JolliEgressRuleStore.loadCached")(function* (
    snapshot: GenerationState,
    scope: string,
    org: OrgScope | undefined,
    request: GatewayRequest,
  ) {
    if (!(yield* isCurrent(snapshot)) || snapshot.loaded.has(scope)) return
    snapshot.loaded.add(scope)
    const table = yield* options.cache.readEgressRulesCache(request)
    if (!table || snapshot.tables.has(scope) || !(yield* stillScoped(snapshot, scope, org))) return
    const rules = checked(table, table.vectors ?? (yield* bundledVectors))
    if (rules) yield* remember(snapshot, scope, org, request, [rules])
  })

  const remember = Effect.fnUntraced(function* (
    snapshot: GenerationState,
    scope: string,
    org: OrgScope | undefined,
    request: GatewayRequest,
    recent: CurrentRules[],
  ) {
    if (!(yield* stillScoped(snapshot, scope, org))) return
    const retain = yield* Effect.cachedWithTTL(
      options.cache.touchEgressRulesCache(request, snapshot.generation),
      "1 day",
    )
    yield* retain
    if (yield* stillScoped(snapshot, scope, org)) snapshot.tables.set(scope, { recent, retain })
  })

  /** Take a served table as current once it passes, or reject it and say so to the gateway. */
  const accept = Effect.fn("JolliEgressRuleStore.accept")(function* (
    snapshot: GenerationState,
    scope: string,
    org: OrgScope | undefined,
    request: GatewayRequest,
    table: EgressRules,
  ) {
    if (!(yield* stillScoped(snapshot, scope, org))) return
    if (!/^[0-9a-f]{16}$/.test(table.revision)) return
    const held = latest(snapshot, scope)
    if (!held || held.revision === table.revision) return held
    const key = `${scope}|${table.revision}`
    const rules = checked(table, table.vectors)
    if (!rules) {
      snapshot.retryAfter.set(key, (yield* Clock.currentTimeNanos) + SELF_CHECK_RETRY_DELAY_NANOS)
      if (snapshot.reported.has(key)) return
      snapshot.reported.add(key)
      yield* Effect.logWarning("Jolli: rejected an egress rule table that failed its self-check", {
        revision: table.revision,
      })
      if (yield* isCurrent(snapshot)) yield* Effect.forkIn(report(request, table.revision), scopeOwner)
      return
    }
    snapshot.retryAfter.delete(key)
    yield* options.cache.writeEgressRulesCache(request, table, snapshot.generation)
    yield* remember(snapshot, scope, org, request, [rules, held])
    return (yield* stillScoped(snapshot, scope, org)) ? rules : undefined
  })

  /** Tell the gateway this engine could not use `revision`. Fire and forget: a failure is only logged. */
  function report(request: GatewayRequest, revision: string) {
    return sendEgressReport(request, { kind: "guard_error", engine: ENGINE_VERSION, rules: revision }).pipe(
      Effect.catchCause(() => Effect.logWarning("Jolli: could not report a rejected egress rule table")),
      Effect.provide(http),
    )
  }

  const fetchMode = Effect.fn("JolliEgressRuleStore.fetchMode")(
    function* (snapshot: GenerationState, org: OrgScope | undefined, scope: string | undefined) {
      if (!scope || !(yield* isCurrent(snapshot))) return "unknown" as const
      const base = yield* options.request()
      if (!base || !(yield* isCurrent(snapshot))) return "unknown" as const
      const request = scopedRequest(base, org)
      if (options.cache.egressRulesCachePath(request) !== scope) return "unknown" as const
      return (yield* fetchEgressMode(request)).mode
    },
    Effect.provide(http),
    Effect.timeout("5 seconds"),
    Effect.catchCause(() => Effect.succeed("unknown" as const)),
  )

  const prepare = Effect.fn("JolliEgressRuleStore.prepare")(function* (org: OrgScope | undefined) {
    if (!ready) return undefined
    const snapshot = yield* currentState
    const scope = yield* identity(org)
    const lookup = yield* Effect.cached(fetchMode(snapshot, org, scope))
    // A delayed or previously cached permissive answer belongs only to the login that started the step.
    const readMode = Effect.gen(function* () {
      if (!(yield* isCurrent(snapshot))) return "unknown" as const
      const mode = yield* lookup
      return (yield* identity(org)) === scope && (yield* isCurrent(snapshot)) ? mode : ("unknown" as const)
    })
    const rules = (yield* isCurrent(snapshot)) ? latest(snapshot, scope) : bundled()
    return rules ? { rules, readMode } : undefined
  })

  return { current, ensure, prepare } satisfies EgressRuleStore
})

type GenerationState = ReturnType<typeof generationState>

function generationState(generation: string) {
  return {
    generation,
    // The last two accepted snapshots per org, newest first, mirror the gateway's rollback window.
    tables: new Map<string, { recent: readonly CurrentRules[]; retain: Effect.Effect<void> }>(),
    reported: new Set<string>(),
    loaded: new Set<string>(),
    // Share a fetch or its retry deadline between callers for the same org and revision.
    pending: new Map<string, Effect.Effect<Outcome>>(),
    retryAfter: new Map<string, bigint>(),
    withRegistration: Semaphore.makeUnsafe(1).withPermit,
    snapshots: KeyedMutex.makeUnsafe<string>(),
  }
}

export class Service extends Context.Service<Service, EgressRuleStore>()("@opencode/JolliEgressRuleStore") {}

/** The host supplies its credential reader and cache when assembling the service. */
export function node(options: Options) {
  return makeGlobalNode({ service: Service, layer: Layer.effect(Service, make(options)), deps: [] })
}

/**
 * The table's compiled rules once it names its own content in this schema, compiles, and gives every
 * vector this engine can run the vector's answer; undefined otherwise.
 */
function checked(table: Pick<EgressRules, "schemaVersion" | "revision" | "rules">, cases: ReadonlyArray<Vector>) {
  if (table.schemaVersion !== SCHEMA_VERSION || revisionOf(table.rules) !== table.revision) return undefined
  return Result.getOrUndefined(
    Result.try(() => {
      const rules = { ...compile(table.rules), revision: table.revision }
      return cases.filter(supportsVector).every((vector) => vectorPasses(vector, rules)) ? rules : undefined
    }),
  )
}
