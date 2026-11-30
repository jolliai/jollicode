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
export * as JolliEgressRuleStore from "./egress-rule-store"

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
import { egressRulesCachePath, readEgressRulesCache, touchEgressRulesCache, writeEgressRulesCache } from "./cache"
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
  /** The newest table this process accepted for `org`, or the bundled one. */
  readonly current: (org: OrgScope | undefined) => Effect.Effect<CurrentRules>
  /** Bind this step to its login and organization. Its authority check runs only for a protected operation. */
  readonly prepare: (org: OrgScope | undefined) => Effect.Effect<{
    readonly rules: CurrentRules
    readonly readMode: Effect.Effect<EgressMode>
  }>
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
let bundledRules: CurrentRules | undefined
export function bundled() {
  return (bundledRules ??= { ...compile(schema1), revision: revisionOf(schema1) })
}

/** Legacy cache files lack their own vectors. If the bundled checks fail, fetch a fresh snapshot. */
const bundledVectors = Effect.runSync(
  Effect.cached(Effect.sync(() => Schema.decodeUnknownSync(Schema.Array(EgressVector))(vectors))),
)

export function make(options: Options): EgressRuleStore {
  const http = options.http ?? FetchHttpClient.layer
  /** The last two snapshots accepted for each org, newest first, mirroring the gateway's rollback window. */
  const tables = new Map<string, { recent: readonly CurrentRules[]; retain: Effect.Effect<void> }>()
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

  const identity = Effect.fnUntraced(function* (org: OrgScope | undefined) {
    const request = yield* Effect.suspend(options.localRequest ?? options.request).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    return request ? egressRulesCachePath(scopedRequest(request, org)) : undefined
  })

  function latest(scope: string | undefined) {
    return (scope ? tables.get(scope)?.recent[0] : undefined) ?? bundled()
  }

  const current = (org: OrgScope | undefined) => Effect.map(identity(org), latest)

  function accepted(scope: string, revision: string) {
    return tables.get(scope)?.recent.find((rules) => rules.revision === revision)
  }

  const ensure = Effect.fn("JolliEgressRuleStore.ensure")(
    function* (org: OrgScope | undefined, revision: string, _timeout: Duration.Input) {
      if (revision === bundled().revision) return bundled()
      const scope = yield* identity(org)
      if (!scope) return "unavailable" as const
      const table = tables.get(scope)
      const held = accepted(scope, revision)
      if (held && table?.recent[0] === held) yield* table.retain
      const shared = held ?? (yield* withRegistration(getOrRegister(`${scope}|${revision}`, scope, org, revision)))
      // A caller may stop waiting without interrupting the fetch the others share.
      const result = Effect.isEffect(shared) ? yield* Effect.flatMap(Effect.forkDetach(shared), Fiber.join) : shared
      return (yield* identity(org)) === scope ? result : ("unavailable" as const)
    },
    (effect, _org, _revision, timeout) =>
      Effect.timeoutOrElse(effect, {
        duration: timeout,
        orElse: () => Effect.succeed("unavailable" as const),
      }),
  )

  const getOrRegister = Effect.fn("JolliEgressRuleStore.getOrRegister")(function* (
    key: string,
    scope: string,
    org: OrgScope | undefined,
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
      attempt(key, scope, org, revision).pipe(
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

  function attempt(key: string, scope: string, org: OrgScope | undefined, revision: string): Effect.Effect<Outcome> {
    return Effect.gen(function* () {
      const base = yield* options.request().pipe(Effect.orElseSucceed(() => undefined))
      if (!base) return "unavailable" as const
      const request = scopedRequest(base, org)
      if (egressRulesCachePath(request) !== scope) return "unavailable" as const
      yield* snapshots.withLock(scope)(loadCached(scope, request))
      const cached = accepted(scope, revision)
      if (cached) return cached
      const answer = yield* fetchEgressRules(request, SCHEMA_VERSION).pipe(
        Effect.tapError((error) =>
          Effect.logDebug("Jolli: could not fetch the egress rule table", { error: describe(error) }),
        ),
        Effect.option,
      )
      if (Option.isSome(answer)) {
        // Order the in-memory promotion and the disk rename together, including concurrent requests for other revisions.
        const received = yield* snapshots.withLock(scope)(accept(scope, request, answer.value))
        if (received?.revision === revision) return received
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

  /** The table kept on disk for this credential and org, read once, and used when it still passes. */
  const loadCached = Effect.fn("JolliEgressRuleStore.loadCached")(function* (scope: string, request: GatewayRequest) {
    if (loaded.has(scope)) return
    loaded.add(scope)
    const table = yield* readEgressRulesCache(request)
    if (!table || tables.has(scope)) return
    const rules = checked(table, table.vectors ?? (yield* bundledVectors))
    if (rules) yield* remember(scope, request, [rules])
  })

  const remember = Effect.fnUntraced(function* (scope: string, request: GatewayRequest, recent: CurrentRules[]) {
    const retain = yield* Effect.cachedWithTTL(touchEgressRulesCache(request), "1 day")
    yield* retain
    tables.set(scope, { recent, retain })
  })

  /** Take a served table as current once it passes, or reject it and say so to the gateway. */
  const accept = Effect.fn("JolliEgressRuleStore.accept")(function* (
    scope: string,
    request: GatewayRequest,
    table: EgressRules,
  ) {
    const held = latest(scope)
    if (held.revision === table.revision) return held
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
    yield* writeEgressRulesCache(request, table)
    yield* remember(scope, request, [rules, held])
    return rules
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
    const scope = yield* identity(org)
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
