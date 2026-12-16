/**
 * THE CODING EGRESS RULE TABLE JOLLI CODE JUDGES A CALL BY, KEPT IN STEP WITH THE GATEWAY'S.
 *
 * ⚠ THE GATEWAY NAMES ITS TABLE ON EVERY STEP, AND THIS PROCESS MUST RUN THAT ONE. Each step's
 * response names the revision the gateway judged it by; `ensure` returns that exact table before a
 * call of that step is refused or let through, fetching it when it is not held here. Only the schema-only
 * endpoint names the selected table for later steps (the pin). A revision-specific response belongs to the
 * requesting step.
 *
 * ⚠ A FETCHED TABLE IS NEVER TRUSTED UNTIL IT PASSES ITS OWN VECTORS. It must be the revision it says
 * it is, compile, and give every supported vector its expected answer. The store reports a failing
 * snapshot once per scope and revision and retries after a cooldown. The gateway can correct the
 * validation vectors while retaining the same content-addressed revision of the rules.
 *
 * ⚠ A FETCH CAN BE RETRIED AFTER A SHORT COOLDOWN when the gateway could not supply the requested revision.
 *
 * ⚠ AN INSTITUTION'S DATA RULE DEVICE SET IS HELD IN MEMORY FOR 5 MINUTES, NEVER ON DISK. A step names the revision it
 * was admitted with and carries a grant to download it; `deviceSet` returns that set once it hashes to its revision and
 * every rule compiles, and otherwise reports a `guard_error` and answers `unavailable` (no download) or `rejected` (not
 * the set it says it is), which refuses the step's outlet calls as unchecked.
 *
 * ⚠ NO RULE CONTENT IS EVER LOGGED, only revisions and the name and message of what failed.
 */
export * as JolliEgressRuleStore from "./egress-rule-store.js"

import { isDeepStrictEqual } from "node:util"
import { Clock, Context, Duration, Effect, Fiber, Layer, Option, Result, Schema, Scope, Semaphore } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import {
  type EgressRules,
  EgressVector,
  fetchEgressDeviceSet,
  fetchEgressMode,
  fetchEgressRules,
  fetchEgressSessionMode,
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
import rollback from "./egress-rules/schema-1-rollback.json"
import vectors from "./egress-rules/vectors.json"
import { vectorPasses } from "@opencode/jolli/egress-secrets"
import {
  parseEgressGrant,
  type EgressMode,
  type EgressOrgRules,
  type EgressSessionQuery,
} from "@opencode/jolli/egress-step"
import { compileDeviceSet, type CompiledDeviceSet } from "./egress-data-rules.js"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"

/** A table ready for the engine, named by its revision. */
export type CurrentRules = CompiledRules & { readonly revision: string }

/** The device set a step names, the session its grant is bound to, and the grant. */
export interface DeviceSetRequest {
  readonly session: EgressSessionQuery
  readonly revision: string
  readonly grant: string
}

/** A device set ready to match, or why there is none: it could not be downloaded, or it is not the set it says. */
export type DeviceSetOutcome = CompiledDeviceSet | "unavailable" | "rejected"

/** What the session form of the mode lookup says of a step that lost its policy header. */
export interface SessionMode {
  readonly mode: EgressMode
  readonly org: EgressOrgRules | "none" | "unknown"
}

/** Available even if compiling the bundled table fails. */
export const bundledRefusalBodies = schema1.refusalBodies

export interface EgressRuleStore {
  /** The last confirmed gateway pin for `org`, or the bundled table. Undefined when the engine is unavailable. */
  readonly current: (org: OrgScope | undefined) => Effect.Effect<CurrentRules | undefined>
  /** Bind this step to its login and org when rules are available. Check its authority only for a protected operation. */
  readonly prepare: (
    org: OrgScope | undefined,
  ) => Effect.Effect<{ readonly rules: CurrentRules; readonly readMode: Effect.Effect<EgressMode> } | undefined>
  /**
   * Return `revision`'s checked table for `org`, or `unavailable` when it is not ready in time. A lookup may need two
   * gateway requests, the pin and then the exact revision, so the caller waits up to twice `timeout`.
   * The returned snapshot remains valid if another call changes `current`. It never fails.
   */
  readonly ensure: (
    org: OrgScope | undefined,
    revision: string,
    timeout: Duration.Input,
  ) => Effect.Effect<CurrentRules | "unavailable">
  /**
   * The data rule device set of a step, downloaded with its grant and held for 5 minutes. A set that cannot be had or
   * used is reported once as a guard error and retried after a short cooldown. It never fails.
   */
  readonly deviceSet: (
    org: OrgScope | undefined,
    input: DeviceSetRequest,
    timeout: Duration.Input,
  ) => Effect.Effect<DeviceSetOutcome>
  /** The revision of the device set last held for this login and org within 5 minutes, or `none`. */
  readonly heldOrg: (org: OrgScope | undefined) => Effect.Effect<string>
  /** The mode and device set a session's step would be admitted with, for a step missing its policy header. */
  readonly readSession: (
    org: OrgScope | undefined,
    session: EgressSessionQuery,
  ) => Effect.Effect<SessionMode | undefined>
}

export interface Options {
  readonly cache: Pick<
    Interface,
    | "generation"
    | "egressRulesCachePath"
    | "readEgressRulesCache"
    | "touchEgressRulesCache"
    | "writeEgressRulesCache"
    | "dropEgressRulesCache"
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
const PIN_REFRESH_DELAY_NANOS = 5_000_000_000n
const SELF_CHECK_RETRY_DELAY_NANOS = 60_000_000_000n
const DEVICE_SET_HOLD_NANOS = 300_000_000_000n
/** Device sets held at once; the oldest goes first. */
const MAX_DEVICE_SETS = 32
/** Bounds each failed-download cooldown and diagnostic deduplication cache. */
const MAX_DEVICE_FAILURES = 256

/** The table this build ships, which every org starts from. */
const bundledRules = Result.getOrUndefined(Result.try(() => ({ ...compile(schema1), revision: revisionOf(schema1) })))

export function bundled() {
  return bundledRules
}

/** The bundled table must compile before the host can declare its engine to the gateway. */
export const ready = bundledRules !== undefined

/** `org` is the revision of the data rule device set the guard holds for the session's org, or `none`. */
export function declaration(rules: CurrentRules | undefined, org = "none") {
  if (!ready || !rules?.revision) return undefined
  return { engine: ENGINE_VERSION, schema: SCHEMA_VERSION, rules: rules.revision, org }
}

/** Legacy cache files lack their own vectors. If the bundled checks fail, fetch a fresh snapshot. */
const bundledVectors = Effect.runSync(
  Effect.cached(Effect.sync(() => Schema.decodeUnknownSync(Schema.Array(EgressVector))(vectors))),
)

const rollbackVectors =
  rollback.vectors === null
    ? bundledVectors
    : Effect.runSync(
        Effect.cached(Effect.sync(() => Schema.decodeUnknownSync(Schema.Array(EgressVector))(rollback.vectors))),
      )

/** Engine 8 lost `expectUnchecked` on disk, and some of its former cases have since acquired an upper engine bound. */
const upgradeVectors = Effect.fnUntraced(function* (revision: string, saved: ReadonlyArray<Vector>) {
  if (revision === revisionOf(rollback.rules)) return yield* rollbackVectors
  const trusted = yield* bundledVectors
  if (revision === bundled()?.revision) return trusted
  const named = new Map(trusted.map((test) => [test.name, test]))
  const additional = saved.filter((test) => {
    const known = named.get(test.name)
    if (!known) return true
    // Only replace a case if its complete old representation agrees, including tool inputs and expected outputs.
    return !isDeepStrictEqual(
      {
        ...test,
        // A bound from engine 8 on came after this file; an older one (7) it kept, so its absence still counts.
        maxEngine:
          test.maxEngine ?? (known.maxEngine !== undefined && known.maxEngine >= 8 ? known.maxEngine : undefined),
        expectUnchecked: test.expectUnchecked ?? known.expectUnchecked,
      },
      { ...known, maxEngine: known.maxEngine, expectUnchecked: known.expectUnchecked },
    )
  })
  // An unmatched protected value can be clear or unchecked. Only the gateway can restore an unfamiliar missing assertion.
  if (
    additional.some(
      (test) =>
        supportsVector(test) &&
        !test.expectMatched &&
        test.expectSecrets.length > 0 &&
        test.expectUnchecked === undefined,
    )
  )
    return undefined
  return [...trusted, ...additional]
})

/**
 * Cases written before this engine — saved by an earlier engine 9 or later, or served by a gateway older than it — lack
 * the upper engine bound a case this engine decides differently has since gained, which the bundled cases carry. A
 * case that is the bundled one but for a bound from `since` on takes it; any other case stays as it was, and so does
 * an older bound its writer already knew, which a case without it must have dropped on purpose.
 */
const boundVectors = Effect.fnUntraced(function* (saved: ReadonlyArray<Vector>, since: number) {
  const named = new Map((yield* bundledVectors).map((test) => [test.name, test]))
  return saved.map((test) => {
    const known = named.get(test.name)
    if (known?.maxEngine === undefined || known.maxEngine < since || test.maxEngine !== undefined) return test
    return isDeepStrictEqual({ ...test, maxEngine: known.maxEngine }, known) ? known : test
  })
})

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

  const localRequest = Effect.fnUntraced(function* (org: OrgScope | undefined) {
    const request = yield* Effect.suspend(options.localRequest ?? options.request).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    return request && scopedRequest(request, org)
  })

  const identity = (org: OrgScope | undefined) =>
    Effect.map(localRequest(org), (request) => request && options.cache.egressRulesCachePath(request))

  const stillScoped = (snapshot: GenerationState, scope: string, org: OrgScope | undefined) =>
    Effect.gen(function* () {
      if (!(yield* isCurrent(snapshot))) return false
      return (yield* identity(org)) === scope && (yield* isCurrent(snapshot))
    })

  function latest(snapshot: GenerationState, scope: string | undefined) {
    return (scope ? snapshot.tables.get(scope)?.recent[0] : undefined) ?? bundled()
  }

  /** The scope for `org`, with its cached table read first so a restart starts from the last confirmed pin. */
  const localState = Effect.fnUntraced(function* (snapshot: GenerationState, org: OrgScope | undefined) {
    if (!(yield* isCurrent(snapshot))) return undefined
    const request = yield* localRequest(org)
    if (!request) return undefined
    const scope = options.cache.egressRulesCachePath(request)
    yield* snapshot.snapshots.withLock(scope)(loadCached(snapshot, scope, org, request))
    return (yield* stillScoped(snapshot, scope, org)) ? scope : undefined
  })

  const current = Effect.fn("JolliEgressRuleStore.current")(function* (org: OrgScope | undefined) {
    if (!ready) return undefined
    const snapshot = yield* currentState
    const scope = yield* localState(snapshot, org)
    return (yield* isCurrent(snapshot)) ? latest(snapshot, scope) : bundled()
  })

  function accepted(snapshot: GenerationState, scope: string, revision: string) {
    return snapshot.tables.get(scope)?.recent.find((rules) => rules.revision === revision)
  }

  const ensure = Effect.fn("JolliEgressRuleStore.ensure")(
    function* (org: OrgScope | undefined, revision: string, _timeout: Duration.Input) {
      const rules = bundled()
      if (!rules) return "unavailable" as const
      const snapshot = yield* currentState
      if (revision === rules.revision) {
        if (snapshot.tables.size) yield* Effect.forkIn(refreshHeld(snapshot, org, revision), scopeOwner)
        return rules
      }
      const local = yield* localRequest(org)
      if (!local || !(yield* isCurrent(snapshot))) return "unavailable" as const
      const scope = options.cache.egressRulesCachePath(local)
      const table = snapshot.tables.get(scope)
      const held = accepted(snapshot, scope, revision)
      if (held && table) {
        yield* table.retain
        if (held !== table.recent[0]) yield* Effect.forkIn(refreshHeld(snapshot, org, revision), scopeOwner)
      }
      const shared =
        held ??
        (yield* snapshot.withRegistration(getOrRegister(snapshot, `${scope}|${revision}`, scope, org, local, revision)))
      // A caller may stop waiting without interrupting the fetch the others share.
      const result = Effect.isEffect(shared)
        ? yield* Effect.flatMap(Effect.forkIn(shared, scopeOwner), Fiber.join)
        : shared
      return (yield* stillScoped(snapshot, scope, org)) ? result : ("unavailable" as const)
    },
    (effect, _org, _revision, timeout) =>
      Effect.timeoutOrElse(effect, {
        // The pin read and the exact lookup that may follow it each get the caller's budget. The shared fetch itself
        // has no deadline, so a caller that stops waiting leaves it running for the next.
        duration: Duration.times(Duration.fromInputUnsafe(timeout), 2),
        orElse: () => Effect.succeed("unavailable" as const),
      }),
  )

  const getOrRegister = Effect.fn("JolliEgressRuleStore.getOrRegister")(function* (
    snapshot: GenerationState,
    key: string,
    scope: string,
    org: OrgScope | undefined,
    local: GatewayRequest,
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
      attempt(snapshot, key, scope, org, local, revision).pipe(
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
    local: GatewayRequest,
    revision: string,
  ): Effect.Effect<Outcome> {
    return Effect.gen(function* () {
      if (!(yield* isCurrent(snapshot))) return "unavailable" as const
      // A signed-in device can validate its own cache while its credential cannot be renewed.
      yield* snapshot.snapshots.withLock(scope)(loadCached(snapshot, scope, org, local))
      if (!(yield* stillScoped(snapshot, scope, org))) return "unavailable" as const
      const cached = accepted(snapshot, scope, revision)
      if (cached) return cached
      const request = yield* scopedRemote(snapshot, scope, local)
      if (!request) return "unavailable" as const
      // The pin usually names the step's revision, so the exact lookup follows only when it does not. A caller that
      // times out between the two leaves this fetch running, and its next call finds the table accepted.
      const pin = yield* readPin(snapshot, scope, org, request)
      if (!(yield* stillScoped(snapshot, scope, org))) return "unavailable" as const
      if (pin?.rules?.revision === revision) return pin.rules
      if (pin?.revision !== revision && !accepted(snapshot, scope, revision)) {
        const exact = yield* readTable(request, revision)
        if (!(yield* stillScoped(snapshot, scope, org))) return "unavailable" as const
        if (exact?.revision === revision) {
          // Order the in-memory promotion and the disk rename together, including concurrent requests for other revisions.
          const received = yield* snapshot.snapshots.withLock(scope)(accept(snapshot, scope, org, request, exact))
          if (received) return received
        }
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

  const scopedRemote = Effect.fnUntraced(function* (snapshot: GenerationState, scope: string, local: GatewayRequest) {
    const base = yield* options.request().pipe(Effect.orElseSucceed(() => undefined))
    if (!base || !(yield* isCurrent(snapshot))) return undefined
    const request = scopedRequest(base, local.scope)
    return options.cache.egressRulesCachePath(request) === scope ? request : undefined
  })

  const readPin = Effect.fnUntraced(function* (
    snapshot: GenerationState,
    scope: string,
    org: OrgScope | undefined,
    request: GatewayRequest,
  ) {
    const pinRead = ++snapshot.pinReads
    const pin = yield* readTable(request)
    if (!pin || !(yield* stillScoped(snapshot, scope, org))) return undefined
    const rules = yield* snapshot.snapshots.withLock(scope)(accept(snapshot, scope, org, request, pin, pinRead))
    if (snapshot.refreshAfter.get(scope) !== "pending")
      snapshot.refreshAfter.set(scope, (yield* Clock.currentTimeNanos) + PIN_REFRESH_DELAY_NANOS)
    return { revision: pin.revision, rules }
  })

  // A held revision may now be the official rollback. Verify that separately without delaying an offline step.
  const refreshHeld = Effect.fnUntraced(function* (
    snapshot: GenerationState,
    org: OrgScope | undefined,
    revision: string,
  ) {
    const local = yield* localRequest(org)
    if (!local || !(yield* isCurrent(snapshot))) return
    const scope = options.cache.egressRulesCachePath(local)
    if (latest(snapshot, scope)?.revision === revision) return
    const after = snapshot.refreshAfter.get(scope)
    if (after === "pending" || (after !== undefined && after > (yield* Clock.currentTimeNanos))) return
    snapshot.refreshAfter.set(scope, "pending")
    yield* Effect.gen(function* () {
      const request = yield* scopedRemote(snapshot, scope, local)
      if (request) yield* readPin(snapshot, scope, org, request)
    }).pipe(
      Effect.provide(http),
      Effect.ensuring(
        Effect.map(Clock.currentTimeNanos, (now) => snapshot.refreshAfter.set(scope, now + PIN_REFRESH_DELAY_NANOS)),
      ),
      Effect.ignoreCause,
    )
  })

  function readTable(request: GatewayRequest, revision?: string) {
    return fetchEgressRules(request, SCHEMA_VERSION, revision).pipe(
      Effect.tapError((error) =>
        Effect.logDebug("Jolli: could not fetch the egress rule table", { status: error.status }),
      ),
      Effect.option,
      Effect.map(Option.getOrUndefined),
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
    const migrate = table.engine === undefined || table.engine === 8
    // A newer engine wrote this before a downgrade: its cases carry engine bounds, so this engine checks the ones it
    // supports, and the table serves offline, though never as the pin, until the gateway names one again.
    const newer = table.engine !== undefined && table.engine > ENGINE_VERSION
    // Engines 9 and later read the same tables and keep their vectors with them, so a file an earlier one wrote is this
    // engine's once its own self-check passes, pin and all: an engine upgrade alone does not leave a student offline
    // with the bundled table.
    const earlier = table.engine !== undefined && table.engine >= 9 && table.engine < ENGINE_VERSION
    if (!migrate && !newer && !earlier && table.engine !== ENGINE_VERSION) return
    const cases = migrate
      ? yield* upgradeVectors(table.revision, table.vectors ?? [])
      : earlier && table.vectors
        ? yield* boundVectors(table.vectors, table.engine)
        : (table.vectors ?? (yield* bundledVectors))
    if (!cases) {
      // Only the gateway can restore the missing assertions. The file can never serve this engine, so it is dropped
      // rather than read and refused on every start.
      yield* Effect.logWarning("Jolli: dropped cached egress rules from an older engine that could not be upgraded", {
        revision: table.revision,
        engine: table.engine ?? "unknown",
      })
      yield* options.cache.dropEgressRulesCache(request)
      return
    }
    const rules = checked(table, cases)
    if (!rules) {
      yield* Effect.logWarning("Jolli: cached egress rules failed their self-check", { revision: table.revision })
      return
    }
    // Earlier writers never recorded an authoritative pin, and a newer engine's pin is not this engine's.
    const pinned = !migrate && !newer && table.pinned === true
    if (migrate)
      yield* options.cache.writeEgressRulesCache(request, { ...table, vectors: cases }, pinned, snapshot.generation)
    const base = bundled()
    yield* remember(snapshot, scope, org, request, pinned || !base ? [rules] : [base, rules], 0)
  })

  const remember = Effect.fnUntraced(function* (
    snapshot: GenerationState,
    scope: string,
    org: OrgScope | undefined,
    request: GatewayRequest,
    recent: CurrentRules[],
    pinRead: number,
  ) {
    if (!(yield* stillScoped(snapshot, scope, org))) return
    const retain = yield* Effect.cachedWithTTL(
      options.cache.touchEgressRulesCache(request, snapshot.generation),
      "1 day",
    )
    yield* retain
    if (yield* stillScoped(snapshot, scope, org)) snapshot.tables.set(scope, { recent, retain, pinRead })
  })

  /**
   * Take a served table once it passes, or reject it and say so to the gateway. Only a schema-only response (with a
   * `pinRead`) may change the pin, and an older concurrent lookup cannot overwrite a newer one.
   */
  const accept = Effect.fn("JolliEgressRuleStore.accept")(function* (
    snapshot: GenerationState,
    scope: string,
    org: OrgScope | undefined,
    request: GatewayRequest,
    table: EgressRules,
    pinRead?: number,
  ) {
    if (!(yield* stillScoped(snapshot, scope, org))) return
    if (!/^[0-9a-f]{16}$/.test(table.revision)) return
    const state = snapshot.tables.get(scope)
    const held = latest(snapshot, scope)
    if (!held) return
    const key = `${scope}|${table.revision}`
    // Bounds a case gained with this engine, which a gateway that predates it serves without; every gateway serving these
    // tables runs engine 9 or later, so knows the older ones. Kept with the table, so the file this engine writes passes
    // its own self-check on the next start too.
    const cases = yield* boundVectors(table.vectors, 9)
    const rules = checked(table, cases)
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
    const snapshotRules = accepted(snapshot, scope, table.revision) ?? rules
    if (pinRead !== undefined && pinRead > (state?.pinRead ?? 0)) {
      if (state?.pinRead && held.revision === table.revision) {
        snapshot.tables.set(scope, { ...state, pinRead })
        return held
      }
      yield* options.cache.writeEgressRulesCache(request, { ...table, vectors: cases }, true, snapshot.generation)
      const previous = held.revision === table.revision ? state?.recent[1] : held
      yield* remember(snapshot, scope, org, request, previous ? [snapshotRules, previous] : [snapshotRules], pinRead)
      return (yield* stillScoped(snapshot, scope, org)) ? snapshotRules : undefined
    }
    if (held.revision === table.revision) return held
    snapshot.tables.set(scope, {
      recent: [held, snapshotRules],
      retain: state?.retain ?? Effect.void,
      pinRead: state?.pinRead ?? 0,
    })
    return snapshotRules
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
    const scope = yield* localState(snapshot, org)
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

  const readSession = Effect.fn("JolliEgressRuleStore.readSession")(
    function* (org: OrgScope | undefined, session: EgressSessionQuery) {
      const snapshot = yield* currentState
      const scope = yield* identity(org)
      if (!scope) return undefined
      const base = yield* options.request()
      if (!base || !(yield* isCurrent(snapshot))) return undefined
      const request = scopedRequest(base, org)
      if (options.cache.egressRulesCachePath(request) !== scope) return undefined
      const answer = yield* fetchEgressSessionMode(request, session)
      // A delayed answer belongs only to the login that asked.
      if (!(yield* stillScoped(snapshot, scope, org))) return undefined
      const grant = parseEgressGrant(answer.org_grant)
      const orgRules: SessionMode["org"] =
        answer.org === undefined || answer.org === "none" ? "none" : grant ? { revision: answer.org, grant } : "unknown"
      return { mode: answer.mode, org: orgRules }
    },
    Effect.provide(http),
    Effect.timeout("5 seconds"),
    Effect.catchCause(() => Effect.succeed(undefined)),
  )

  const heldOrg = Effect.fn("JolliEgressRuleStore.heldOrg")(function* (org: OrgScope | undefined) {
    const snapshot = yield* currentState
    const scope = yield* identity(org)
    if (!scope || !(yield* isCurrent(snapshot))) return "none"
    const now = yield* Clock.currentTimeNanos
    const held = [...snapshot.deviceSets.values()].findLast((entry) => entry.scope === scope && entry.until > now)
    return held?.set.revision ?? "none"
  })

  const loadDeviceSet = Effect.fnUntraced(function* (
    snapshot: GenerationState,
    scope: string,
    local: GatewayRequest,
    input: DeviceSetRequest,
  ) {
    const request = yield* scopedRemote(snapshot, scope, local)
    if (!request) return "unavailable" as const
    const served = yield* fetchEgressDeviceSet(request, {
      ...input.session,
      revision: input.revision,
      grant: input.grant,
    }).pipe(Effect.provide(http), Effect.option)
    if (Option.isNone(served)) return "unavailable" as const
    if (served.value.revision !== input.revision) return "rejected" as const
    return Result.getOrElse(
      Result.try(() => compileDeviceSet(input.revision, served.value)),
      () => "rejected" as const,
    )
  })

  const deviceSet = Effect.fn("JolliEgressRuleStore.deviceSet")(
    function* (org: OrgScope | undefined, input: DeviceSetRequest, timeout: Duration.Input) {
      const snapshot = yield* currentState
      const local = yield* localRequest(org)
      if (!local || !(yield* isCurrent(snapshot))) return "unavailable" as const
      const scope = options.cache.egressRulesCachePath(local)
      const key = `${scope}|${input.revision}`
      const now = yield* Clock.currentTimeNanos
      const held = snapshot.deviceSets.get(key)
      if (held && held.until > now) return held.set
      // Downloads and failures belong to the session and grant. A validated set can be held by the machine.
      const access = JSON.stringify([key, input.session.session, input.session.space, input.session.agent, input.grant])
      const failed = snapshot.deviceRetryAfter.get(access)
      if (failed && failed.until > now) return failed.outcome
      snapshot.deviceRetryAfter.delete(access)
      const publish = Effect.fnUntraced(function* (loaded: DeviceSetOutcome) {
        if (!(yield* stillScoped(snapshot, scope, org))) return "unavailable" as const
        const finished = yield* Clock.currentTimeNanos
        if (typeof loaded === "string") {
          snapshot.deviceRetryAfter.set(access, { until: finished + FETCH_RETRY_DELAY_NANOS, outcome: loaded })
          const oldestFailure = snapshot.deviceRetryAfter.keys().next()
          if (snapshot.deviceRetryAfter.size > MAX_DEVICE_FAILURES && !oldestFailure.done)
            snapshot.deviceRetryAfter.delete(oldestFailure.value)
          // Every failure outcome for this revision counts once as a guard error of this machine.
          const reported = `${key}|${loaded}`
          if (!snapshot.reportedSets.has(reported)) {
            snapshot.reportedSets.add(reported)
            const oldest = snapshot.reportedSets.values().next()
            if (snapshot.reportedSets.size > MAX_DEVICE_FAILURES && !oldest.done)
              snapshot.reportedSets.delete(oldest.value)
            yield* Effect.forkIn(
              Effect.flatMap(scopedRemote(snapshot, scope, local), (request) =>
                request ? report(request, input.revision) : Effect.void,
              ),
              scopeOwner,
            )
          }
          return loaded
        }
        snapshot.deviceRetryAfter.delete(access)
        snapshot.deviceSets.delete(key)
        snapshot.deviceSets.set(key, { scope, set: loaded, until: finished + DEVICE_SET_HOLD_NANOS })
        const oldest = snapshot.deviceSets.keys().next()
        if (snapshot.deviceSets.size > MAX_DEVICE_SETS && !oldest.done) snapshot.deviceSets.delete(oldest.value)
        return loaded
      })
      // Parallel calls of a step share one download.
      const shared = yield* snapshot.withRegistration(
        Effect.gen(function* () {
          const known = snapshot.deviceLoads.get(access)
          if (known) return known
          const made: Effect.Effect<DeviceSetOutcome> = yield* Effect.cached(
            loadDeviceSet(snapshot, scope, local, input).pipe(
              Effect.timeoutOption(timeout),
              Effect.map((outcome) => Option.getOrElse(outcome, () => "unavailable" as const)),
              Effect.catchCause(() => Effect.succeed("unavailable" as const)),
              Effect.flatMap(publish),
              Effect.ensuring(
                Effect.sync(() => {
                  if (snapshot.deviceLoads.get(access) === made) snapshot.deviceLoads.delete(access)
                }),
              ),
            ),
          )
          snapshot.deviceLoads.set(access, made)
          return made
        }),
      )
      // The shared task owns publication even if every caller stops waiting.
      const loaded = yield* Effect.flatMap(Effect.forkIn(shared, scopeOwner), Fiber.join)
      return (yield* stillScoped(snapshot, scope, org)) ? loaded : ("unavailable" as const)
    },
    Effect.catchCause(() => Effect.succeed("unavailable" as const)),
  )

  return { current, ensure, prepare, deviceSet, heldOrg, readSession } satisfies EgressRuleStore
})

type GenerationState = ReturnType<typeof generationState>

function generationState(generation: string) {
  return {
    generation,
    // The selected table (the pin) first, and at most one other revision held for a bound step.
    tables: new Map<string, { recent: readonly CurrentRules[]; pinRead: number; retain: Effect.Effect<void> }>(),
    // Orders concurrent pin reads so an older answer cannot replace a newer one.
    pinReads: 0,
    // Limits background pin refreshes when a bound step keeps using a noncurrent snapshot.
    refreshAfter: new Map<string, bigint | "pending">(),
    reported: new Set<string>(),
    loaded: new Set<string>(),
    // Share a fetch or its retry deadline between callers for the same org and revision.
    pending: new Map<string, Effect.Effect<Outcome>>(),
    retryAfter: new Map<string, bigint>(),
    // Data rule device sets by scope and revision, least recently stored first. Memory only.
    deviceSets: new Map<string, { readonly scope: string; readonly set: CompiledDeviceSet; readonly until: bigint }>(),
    reportedSets: new Set<string>(),
    deviceLoads: new Map<string, Effect.Effect<DeviceSetOutcome>>(),
    deviceRetryAfter: new Map<string, { readonly until: bigint; readonly outcome: "unavailable" | "rejected" }>(),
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
