/**
 * THE CODING EGRESS RULE TABLE JOLLI CODE JUDGES A CALL BY, KEPT IN STEP WITH THE GATEWAY'S.
 *
 * ⚠ THE GATEWAY NAMES ITS TABLE ON EVERY STEP, AND THIS PROCESS MUST RUN THAT ONE. Each step's
 * response names the revision the gateway judged it by; `ensure` returns that exact table before a
 * call of that step is refused or let through, fetching it when it is not held here. Only the schema-only
 * endpoint names the selected table for later steps. A revision-specific response belongs to the requesting step.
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
export * as JolliEgressRuleStore from "./egress-rule-store"

import { isDeepStrictEqual } from "node:util"
import { Cause, Clock, Context, Duration, Effect, Fiber, Layer, Option, Result, Schema, Semaphore } from "effect"
import { FetchHttpClient, HttpClient } from "effect/unstable/http"
import { makeGlobalNode } from "../effect/app-node"
import { KeyedMutex } from "../effect/keyed-mutex"
import {
  type EgressRules,
  EgressVector,
  fetchEgressMode,
  fetchEgressRules,
  gatewayRequest,
  scopedRequest,
  sendEgressReport,
  type GatewayRequest,
} from "./api"
import {
  dropEgressRulesCache,
  egressRulesCachePath,
  readEgressRulesCache,
  touchEgressRulesCache,
  writeEgressRulesCache,
} from "./cache"
import {
  compile,
  ENGINE_VERSION,
  revisionOf,
  SCHEMA_VERSION,
  supportsVector,
  type CompiledRules,
  type Vector,
} from "./egress-rules"
import schema1 from "./egress-rules/schema-1.json"
import rollback from "./egress-rules/schema-1-rollback.json"
import vectors from "./egress-rules/vectors.json"
import { vectorPasses } from "./egress-secrets"
import type { EgressMode } from "./egress-step"
import type { OrgScope } from "./org-scoped-id"
import { JolliSession } from "./session"

/** A table ready for the engine, named by its revision. */
export type CurrentRules = CompiledRules & { readonly revision: string }

/** Available even if compiling the bundled table fails. */
export const bundledRefusalBodies = schema1.refusalBodies

export interface EgressRuleStore {
  /** The last confirmed gateway pin for `org`, or the bundled table. */
  readonly current: (org: OrgScope | undefined) => Effect.Effect<CurrentRules>
  /** Bind this step to its login and organization. Its authority check runs only for a protected operation. */
  readonly prepare: (org: OrgScope | undefined) => Effect.Effect<{
    readonly rules: CurrentRules
    readonly readMode: Effect.Effect<EgressMode>
  }>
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
}

export interface Options {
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

/** The table this build ships, which every org starts from. */
let bundledRules: CurrentRules | undefined
export function bundled() {
  return (bundledRules ??= { ...compile(schema1), revision: revisionOf(schema1) })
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

/** Engine 8 lost expectUnchecked on disk, and some of its former cases have since acquired an upper engine bound. */
const upgradeVectors = Effect.fnUntraced(function* (revision: string, saved: ReadonlyArray<Vector>) {
  if (revision === revisionOf(rollback.rules)) return yield* rollbackVectors
  const trusted = yield* bundledVectors
  if (revision === bundled().revision) return trusted
  const named = new Map(trusted.map((test) => [test.name, test]))
  const additional = saved.filter((test) => {
    const known = named.get(test.name)
    if (!known) return true
    // Only replace a case if its complete old representation agrees, including tool inputs and expected outputs.
    return !isDeepStrictEqual(
      {
        ...test,
        maxEngine: test.maxEngine ?? (known.maxEngine === 8 ? 8 : undefined),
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

export function make(options: Options): EgressRuleStore {
  const http = options.http ?? FetchHttpClient.layer
  /** The selected table and at most one other revision held for a bound step. */
  const tables = new Map<string, { recent: readonly CurrentRules[]; pinRead: number; retain: Effect.Effect<void> }>()
  let nextPinRead = 0
  /** Limit background pin refreshes when a bound step keeps using the noncurrent snapshot. */
  const refreshAfter = new Map<string, bigint | "pending">()
  /** Invalid revisions already reported to their organization. */
  const reported = new Set<string>()
  /** The cache files already read, so each is read once. */
  const loaded = new Set<string>()
  /** The fetch in flight for an org and revision, which every caller arriving meanwhile waits on. */
  const pending = new Map<string, Effect.Effect<Outcome>>()
  /** Retry deadlines after a fetch leaves a revision unavailable, keyed like `pending`. */
  const retryAfter = new Map<string, bigint>()
  const withRegistration = Semaphore.makeUnsafe(1).withPermit
  const snapshots = KeyedMutex.makeUnsafe<string>()

  const localRequest = Effect.fnUntraced(function* (org: OrgScope | undefined) {
    const request = yield* Effect.suspend(options.localRequest ?? options.request).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    return request && scopedRequest(request, org)
  })

  const identity = (org: OrgScope | undefined) =>
    Effect.map(localRequest(org), (request) => request && egressRulesCachePath(request))

  function latest(scope: string | undefined) {
    return (scope ? tables.get(scope)?.recent[0] : undefined) ?? bundled()
  }

  const localState = Effect.fnUntraced(function* (org: OrgScope | undefined) {
    const request = yield* localRequest(org)
    if (!request) return undefined
    const scope = egressRulesCachePath(request)
    yield* snapshots.withLock(scope)(loadCached(scope, request))
    return (yield* identity(org)) === scope ? scope : undefined
  })

  const current = (org: OrgScope | undefined) => Effect.map(localState(org), latest)

  function accepted(scope: string, revision: string) {
    return tables.get(scope)?.recent.find((rules) => rules.revision === revision)
  }

  const ensure = Effect.fn("JolliEgressRuleStore.ensure")(
    function* (org: OrgScope | undefined, revision: string, _timeout: Duration.Input) {
      if (revision === bundled().revision) {
        if (tables.size) yield* Effect.forkDetach(refreshHeld(org, revision))
        return bundled()
      }
      const local = yield* localRequest(org)
      if (!local) return "unavailable" as const
      const scope = egressRulesCachePath(local)
      const table = tables.get(scope)
      const held = accepted(scope, revision)
      if (held && table) {
        yield* table.retain
        if (held !== table.recent[0]) yield* Effect.forkDetach(refreshHeld(org, revision))
      }
      const shared = held ?? (yield* withRegistration(getOrRegister(`${scope}|${revision}`, scope, local, revision)))
      // A caller may stop waiting without interrupting the fetch the others share.
      const result = Effect.isEffect(shared) ? yield* Effect.flatMap(Effect.forkDetach(shared), Fiber.join) : shared
      return (yield* identity(org)) === scope ? result : ("unavailable" as const)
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
    key: string,
    scope: string,
    local: GatewayRequest,
    revision: string,
  ) {
    // Another caller can finish while this one waits for registration.
    const held = accepted(scope, revision)
    if (held) return held
    const running = pending.get(key)
    if (running) return running
    const retryAt = retryAfter.get(key)
    if (retryAt !== undefined) {
      if ((yield* Clock.currentTimeNanos) < retryAt) return "unavailable" as const
      retryAfter.delete(key)
    }
    const shared: Effect.Effect<Outcome> = yield* Effect.cached(
      attempt(key, scope, local, revision).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (pending.get(key) === shared) pending.delete(key)
          }),
        ),
      ),
    )
    pending.set(key, shared)
    return shared
  })

  function attempt(key: string, scope: string, local: GatewayRequest, revision: string): Effect.Effect<Outcome> {
    return Effect.gen(function* () {
      // A signed-in device can validate its own cache while its credential cannot be renewed.
      yield* snapshots.withLock(scope)(loadCached(scope, local))
      const cached = accepted(scope, revision)
      if (cached) return cached
      const request = yield* scopedRemote(scope, local)
      if (!request) return "unavailable" as const
      // The pin usually names the step's revision, so the exact lookup follows only when it does not. A caller that
      // times out between the two leaves this fetch running, and its next call finds the table accepted.
      const pin = yield* readPin(scope, request)
      if (pin?.rules?.revision === revision) return pin.rules
      if (pin?.revision !== revision && !accepted(scope, revision)) {
        const exact = yield* readTable(request, revision)
        if (exact?.revision === revision) {
          const received = yield* snapshots.withLock(scope)(accept(scope, request, exact))
          if (received) return received
        }
      }
      const available = accepted(scope, revision)
      if (available) return available
      const now = yield* Clock.currentTimeNanos
      for (const [retryKey, retryAt] of retryAfter) {
        if (retryAt <= now) retryAfter.delete(retryKey)
      }
      if (!retryAfter.has(key)) retryAfter.set(key, now + FETCH_RETRY_DELAY_NANOS)
      return "unavailable" as const
    }).pipe(
      Effect.provide(http),
      Effect.catchCause((cause) =>
        Effect.logWarning("Jolli: could not make an egress rule table current", {
          error: describe(Cause.squash(cause)),
        }).pipe(Effect.as("unavailable" as const)),
      ),
    )
  }

  const scopedRemote = Effect.fnUntraced(function* (scope: string, local: GatewayRequest) {
    const base = yield* options.request().pipe(Effect.orElseSucceed(() => undefined))
    if (!base) return undefined
    const request = scopedRequest(base, local.scope)
    return egressRulesCachePath(request) === scope ? request : undefined
  })

  const readPin = Effect.fnUntraced(function* (scope: string, request: GatewayRequest) {
    const pinRead = ++nextPinRead
    const pin = yield* readTable(request)
    if (!pin) return undefined
    const rules = yield* snapshots.withLock(scope)(accept(scope, request, pin, pinRead))
    if (refreshAfter.get(scope) !== "pending")
      refreshAfter.set(scope, (yield* Clock.currentTimeNanos) + PIN_REFRESH_DELAY_NANOS)
    return { revision: pin.revision, rules }
  })

  // A held revision may now be the official rollback. Verify that separately without delaying an offline step.
  const refreshHeld = Effect.fnUntraced(function* (org: OrgScope | undefined, revision: string) {
    const local = yield* localRequest(org)
    if (!local) return
    const scope = egressRulesCachePath(local)
    if (latest(scope).revision === revision) return
    const after = refreshAfter.get(scope)
    if (after === "pending" || (after !== undefined && after > (yield* Clock.currentTimeNanos))) return
    refreshAfter.set(scope, "pending")
    yield* Effect.gen(function* () {
      const request = yield* scopedRemote(scope, local)
      if (request) yield* readPin(scope, request)
    }).pipe(
      Effect.provide(http),
      Effect.ensuring(
        Effect.map(Clock.currentTimeNanos, (now) => refreshAfter.set(scope, now + PIN_REFRESH_DELAY_NANOS)),
      ),
      Effect.ignoreCause,
    )
  })

  function readTable(request: GatewayRequest, revision?: string) {
    return fetchEgressRules(request, SCHEMA_VERSION, revision).pipe(
      Effect.tapError((error) =>
        Effect.logDebug("Jolli: could not fetch the egress rule table", { error: describe(error) }),
      ),
      Effect.option,
      Effect.map(Option.getOrUndefined),
    )
  }

  /** The table kept on disk for this credential and org, read once, and used when it still passes. */
  const loadCached = Effect.fn("JolliEgressRuleStore.loadCached")(function* (scope: string, request: GatewayRequest) {
    if (loaded.has(scope)) return
    loaded.add(scope)
    const table = yield* readEgressRulesCache(request)
    if (!table || tables.has(scope)) return
    const migrate = table.engine === undefined || table.engine === 8
    // A newer engine wrote this before a downgrade: its cases carry engine bounds, so this engine checks the ones it
    // supports, and the table serves offline, though never as the pin, until the gateway names one again.
    const newer = table.engine !== undefined && table.engine > ENGINE_VERSION
    if (!migrate && !newer && table.engine !== ENGINE_VERSION) return
    const cases = migrate
      ? yield* upgradeVectors(table.revision, table.vectors ?? [])
      : (table.vectors ?? (yield* bundledVectors))
    if (!cases) {
      // Only the gateway can restore the missing assertions. The file can never serve this engine, so it is dropped
      // rather than read and refused on every start.
      yield* Effect.logWarning("Jolli: dropped cached egress rules from an older engine that could not be upgraded", {
        revision: table.revision,
        engine: table.engine ?? "unknown",
      })
      yield* dropEgressRulesCache(request)
      return
    }
    const rules = checked(table, cases)
    if (!rules) {
      yield* Effect.logWarning("Jolli: cached egress rules failed their self-check", { revision: table.revision })
      return
    }
    // Earlier writers never recorded an authoritative pin, and a newer engine's pin is not this engine's.
    const pinned = !migrate && !newer && table.pinned === true
    if (migrate) yield* writeEgressRulesCache(request, { ...table, vectors: cases }, pinned)
    yield* remember(scope, request, pinned ? [rules] : [bundled(), rules], 0)
  })

  const remember = Effect.fnUntraced(function* (
    scope: string,
    request: GatewayRequest,
    recent: CurrentRules[],
    pinRead: number,
  ) {
    const retain = yield* Effect.cachedWithTTL(touchEgressRulesCache(request), "1 day")
    yield* retain
    tables.set(scope, { recent, retain, pinRead })
  })

  /** Only a schema-only response may change the pin, and an older concurrent lookup cannot overwrite a newer one. */
  const accept = Effect.fn("JolliEgressRuleStore.accept")(function* (
    scope: string,
    request: GatewayRequest,
    table: EgressRules,
    pinRead?: number,
  ) {
    const state = tables.get(scope)
    const held = latest(scope)
    const key = `${scope}|${table.revision}`
    const rules = checked(table, table.vectors)
    if (!rules) {
      retryAfter.set(key, (yield* Clock.currentTimeNanos) + SELF_CHECK_RETRY_DELAY_NANOS)
      if (reported.has(key)) return
      reported.add(key)
      yield* Effect.logWarning("Jolli: rejected an egress rule table that failed its self-check", {
        revision: table.revision,
      })
      yield* Effect.forkDetach(report(request, table.revision))
      return
    }
    retryAfter.delete(key)
    const snapshot = accepted(scope, table.revision) ?? rules
    if (pinRead !== undefined && pinRead > (state?.pinRead ?? 0)) {
      if (state?.pinRead && held.revision === table.revision) {
        tables.set(scope, { ...state, pinRead })
        return held
      }
      yield* writeEgressRulesCache(request, table, true)
      const previous = held.revision === table.revision ? state?.recent[1] : held
      yield* remember(scope, request, previous ? [snapshot, previous] : [snapshot], pinRead)
      return snapshot
    }
    if (held.revision === table.revision) return held
    tables.set(scope, { recent: [held, snapshot], retain: state?.retain ?? Effect.void, pinRead: state?.pinRead ?? 0 })
    return snapshot
  })

  /** Tell the gateway this engine could not use `revision`. Fire and forget: a failure is only logged. */
  function report(request: GatewayRequest, revision: string) {
    return sendEgressReport(request, { kind: "guard_error", engine: ENGINE_VERSION, rules: revision }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Jolli: could not report a rejected egress rule table", {
          error: describe(Cause.squash(cause)),
        }),
      ),
      Effect.provide(http),
    )
  }

  const fetchMode = Effect.fn("JolliEgressRuleStore.fetchMode")(
    function* (org: OrgScope | undefined, scope: string | undefined) {
      if (!scope) return "unknown" as const
      const base = yield* options.request()
      if (!base) return "unknown" as const
      const request = scopedRequest(base, org)
      if (egressRulesCachePath(request) !== scope) return "unknown" as const
      return (yield* fetchEgressMode(request)).mode
    },
    Effect.provide(http),
    Effect.timeout("5 seconds"),
    Effect.catchCause(() => Effect.succeed("unknown" as const)),
  )

  const prepare = Effect.fn("JolliEgressRuleStore.prepare")(function* (org: OrgScope | undefined) {
    const scope = yield* localState(org)
    const lookup = yield* Effect.cached(fetchMode(org, scope))
    // A delayed or previously cached permissive answer belongs only to the login that started the step.
    const readMode = Effect.gen(function* () {
      const mode = yield* lookup
      return (yield* identity(org)) === scope ? mode : ("unknown" as const)
    })
    return { rules: latest(scope), readMode }
  })

  return { current, ensure, prepare }
}

/** The store this process judges calls by, fetching and reporting with the signed-in credential. */
export class Service extends Context.Service<Service, EgressRuleStore>()("@opencode/JolliEgressRuleStore") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const session = yield* JolliSession.Service
    return make({
      request: session.request,
      localRequest: () =>
        session
          .current()
          .pipe(
            Effect.map((row) =>
              row?.base_url
                ? gatewayRequest(row.base_url, { token: row.access_token, identity: row.cache_key })
                : undefined,
            ),
          ),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [JolliSession.node] })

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

/** What failed, by name and message alone: a cause can carry a request, and a request a credential. */
function describe(error: unknown) {
  return error instanceof Error ? `${error.name}: ${error.message}` : "unknown"
}
