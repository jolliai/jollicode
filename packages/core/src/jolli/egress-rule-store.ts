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
 * ⚠ AN INSTITUTION'S DATA RULE DEVICE SET IS HELD FOR 5 MINUTES. A step names the revision it was admitted with and
 * carries a grant to download it; `deviceSet` returns that set once it hashes to its revision and every rule compiles,
 * and otherwise reports a `guard_error` and answers `unavailable`, which refuses the step's outlet calls as unchecked.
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
  fetchEgressDeviceSet,
  fetchEgressMode,
  fetchEgressRules,
  fetchEgressSessionMode,
  type EgressSessionQuery,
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
import { compileDeviceSet, type CompiledDeviceSet } from "./egress-data-rules"
import type { EgressMode, EgressOrgRules } from "./egress-step"
import type { OrgScope } from "./org-scoped-id"
import { JolliSession } from "./session"

/** A table ready for the engine, named by its revision. */
export type CurrentRules = CompiledRules & { readonly revision: string }

/** Available even if compiling the bundled table fails. */
export const bundledRefusalBodies = schema1.refusalBodies

export interface EgressRuleStore {
  /** The last confirmed gateway pin for `org`, or the bundled table. */
  readonly current: (org: OrgScope | undefined) => Effect.Effect<CurrentRules>
  /**
   * Bind this step to its login and organization. Its authority check runs only for a protected operation. Given the
   * session a step's grant is bound to, the lookup also says which data rule device set the step would be admitted with.
   */
  readonly prepare: (
    org: OrgScope | undefined,
    session?: EgressSessionQuery,
  ) => Effect.Effect<{
    readonly rules: CurrentRules
    readonly readMode: Effect.Effect<EgressMode>
    readonly readOrg?: Effect.Effect<EgressOrgRules | "none" | "unknown">
    /** The revision of the device set last held for this login and org, or `none`, as the guard header names it. */
    readonly heldOrg: string
  }>
  /**
   * The data rule device set of `revision` for a session, downloaded with the step's grant and held for 5 minutes, or
   * `unavailable` when it cannot be had in time or is not the set it says it is (then reported once as a guard error).
   * It never fails.
   */
  readonly deviceSet: (
    org: OrgScope | undefined,
    input: { readonly session: EgressSessionQuery; readonly revision: string; readonly grant: string },
    timeout: Duration.Input,
  ) => Effect.Effect<CompiledDeviceSet | "unavailable">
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
const DEVICE_SET_HOLD_NANOS = 300_000_000_000n
/** Device sets held at once; the oldest goes first. */
const MAX_DEVICE_SETS = 32
/** Device set revisions remembered as reported; one forgotten may be reported once more. */
const MAX_REPORTED_SETS = 256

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
    // Bounds a case gained with this engine, which a gateway that predates it serves without; every gateway serving these
    // tables runs engine 9 or later, so knows the older ones. Kept with the table, so the file this engine writes passes
    // its own self-check on the next start too.
    const cases = yield* boundVectors(table.vectors, 9)
    const rules = checked(table, cases)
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
      yield* writeEgressRulesCache(request, { ...table, vectors: cases }, true)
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

  const fetchSessionMode = Effect.fn("JolliEgressRuleStore.fetchSessionMode")(
    function* (org: OrgScope | undefined, scope: string | undefined, session: EgressSessionQuery) {
      if (!scope) return undefined
      const base = yield* options.request()
      if (!base) return undefined
      const request = scopedRequest(base, org)
      if (egressRulesCachePath(request) !== scope) return undefined
      const answer = yield* fetchEgressSessionMode(request, session)
      const orgRules: EgressOrgRules | "none" | "unknown" =
        answer.org === undefined || answer.org === "none"
          ? "none"
          : answer.org_grant
            ? { revision: answer.org, grant: answer.org_grant }
            : "unknown"
      return { mode: answer.mode, org: orgRules }
    },
    Effect.provide(http),
    Effect.timeout("5 seconds"),
    Effect.catchCause(() => Effect.succeed(undefined)),
  )

  const prepare = Effect.fn("JolliEgressRuleStore.prepare")(function* (
    org: OrgScope | undefined,
    session?: EgressSessionQuery,
  ) {
    const scope = yield* localState(org)
    const now = yield* Clock.currentTimeNanos
    if (session) {
      const lookup = yield* Effect.cached(fetchSessionMode(org, scope, session))
      // A delayed or previously cached answer belongs only to the login that started the step.
      const answer = Effect.gen(function* () {
        const found = yield* lookup
        return found && (yield* identity(org)) === scope ? found : undefined
      })
      return {
        rules: latest(scope),
        readMode: Effect.map(answer, (found) => found?.mode ?? ("unknown" as const)),
        readOrg: Effect.map(answer, (found) => found?.org ?? ("unknown" as const)),
        heldOrg: heldOrg(scope, now),
      }
    }
    const lookup = yield* Effect.cached(fetchMode(org, scope))
    // A delayed or previously cached permissive answer belongs only to the login that started the step.
    const readMode = Effect.gen(function* () {
      const mode = yield* lookup
      return (yield* identity(org)) === scope ? mode : ("unknown" as const)
    })
    return { rules: latest(scope), readMode, heldOrg: heldOrg(scope, now) }
  })

  /** The most recently stored device set of a login and org still held, or `none`. */
  function heldOrg(scope: string | undefined, now: bigint) {
    if (!scope) return "none"
    const held = [...deviceSets.entries()].findLast(([key, entry]) => key.startsWith(`${scope}|`) && entry.until > now)
    return held?.[1].set.revision ?? "none"
  }

  /** Device sets by scope and revision, with when each stops being held, least recently stored first. */
  const deviceSets = new Map<string, { readonly set: CompiledDeviceSet; readonly until: bigint }>()
  /** Device set revisions already reported to their organization, the oldest forgotten first. */
  const reportedSets = new Set<string>()
  /** The download in flight for a scope and revision, which every call arriving meanwhile waits on. */
  const deviceLoads = new Map<string, Effect.Effect<CompiledDeviceSet | "unavailable" | "rejected">>()
  /** Retry deadlines after a device set could not be had, keyed like `deviceSets`. */
  const deviceRetryAfter = new Map<string, bigint>()

  const loadDeviceSet = Effect.fnUntraced(function* (
    org: OrgScope | undefined,
    scope: string,
    input: { readonly session: EgressSessionQuery; readonly revision: string; readonly grant: string },
  ) {
    const base = yield* options.request()
    if (!base) return "unavailable" as const
    const request = scopedRequest(base, org)
    if (egressRulesCachePath(request) !== scope) return "unavailable" as const
    const served = yield* fetchEgressDeviceSet(request, {
      ...input.session,
      revision: input.revision,
      grant: input.grant,
    }).pipe(Effect.provide(http), Effect.exit)
    if (served._tag === "Failure") return "unavailable" as const
    if (served.value.revision !== input.revision) return "rejected" as const
    return Result.getOrElse(
      Result.try(() => compileDeviceSet(input.revision, served.value)),
      () => "rejected" as const,
    )
  })

  const deviceSet = Effect.fn("JolliEgressRuleStore.deviceSet")(
    function* (
      org: OrgScope | undefined,
      input: { readonly session: EgressSessionQuery; readonly revision: string; readonly grant: string },
      timeout: Duration.Input,
    ) {
      const local = yield* localRequest(org)
      if (!local) return "unavailable" as const
      const scope = egressRulesCachePath(local)
      const key = `${scope}|${input.revision}`
      const now = yield* Clock.currentTimeNanos
      const held = deviceSets.get(key)
      if (held && held.until > now) return held.set
      if ((deviceRetryAfter.get(key) ?? 0n) > now) return "unavailable" as const
      // Parallel calls of a step share one download.
      const shared = yield* withRegistration(
        Effect.gen(function* () {
          const known = deviceLoads.get(key)
          if (known) return known
          const made = yield* Effect.cached(
            loadDeviceSet(org, scope, input).pipe(
              Effect.timeoutOption(timeout),
              Effect.map((outcome) => Option.getOrElse(outcome, () => "unavailable" as const)),
              Effect.catchCause(() => Effect.succeed("unavailable" as const)),
              Effect.ensuring(Effect.sync(() => deviceLoads.delete(key))),
            ),
          )
          deviceLoads.set(key, made)
          return made
        }),
      )
      // A caller may stop waiting without interrupting the download the others share.
      const loaded = yield* Effect.flatMap(Effect.forkDetach(shared), Fiber.join)
      if (typeof loaded === "string") {
        deviceRetryAfter.set(key, now + FETCH_RETRY_DELAY_NANOS)
        // Every set that could not be used counts once as a guard error of this machine.
        if (!reportedSets.has(key)) {
          reportedSets.add(key)
          const oldest = reportedSets.values().next()
          if (reportedSets.size > MAX_REPORTED_SETS && !oldest.done) reportedSets.delete(oldest.value)
          const base = yield* options.request().pipe(Effect.catchCause(() => Effect.succeed(undefined)))
          if (base) yield* Effect.forkDetach(report(scopedRequest(base, org), input.revision))
        }
        return "unavailable" as const
      }
      deviceSets.delete(key)
      deviceSets.set(key, { set: loaded, until: now + DEVICE_SET_HOLD_NANOS })
      if (deviceSets.size > MAX_DEVICE_SETS) {
        const oldest = deviceSets.keys().next()
        if (!oldest.done) deviceSets.delete(oldest.value)
      }
      return (yield* identity(org)) === scope ? loaded : ("unavailable" as const)
    },
    Effect.catchCause(() => Effect.succeed("unavailable" as const)),
  )

  return { current, ensure, prepare, deviceSet }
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
