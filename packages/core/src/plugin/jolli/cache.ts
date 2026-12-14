import { readdir, rename, rm, stat, readFile, mkdir, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Clock, Duration, Effect, Exit, Fiber, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import { Flock } from "@opencode/util/flock"
import { Hash } from "@opencode/util/hash"
import { addressOf, isVisibleCourse, type ListedCourse } from "@opencode/jolli/catalog"
import { ENGINE_VERSION } from "@opencode/jolli/egress-rules"
import { orgScopedId, sameOrg } from "@opencode/jolli/org-scoped-id"
import {
  fetchMyCourses,
  fetchCourses,
  fetchAssistantChoices,
  fetchModelIndex,
  EgressRules,
  AgentModel,
  CourseListItem,
  CourseAssistantChoice,
  OrgRef,
  JolliApiError,
  scopedRequest,
  type CatalogModel,
  type GatewayRequest,
} from "./api.js"

export const STARTUP_DEADLINE = Duration.seconds(20)

export const CATALOG_SCHEMA = 5

export interface CatalogSnapshot {
  readonly schema?: number

  readonly courses: readonly ListedCourse[]

  readonly home?: OrgRef

  readonly assistants: Readonly<Record<string, readonly CourseAssistantChoice[]>>
  readonly models: readonly CatalogModel[]

  readonly unavailable?: readonly OrgRef[]

  readonly assistantsKept?: readonly string[]
  /** Failed choices without a previously verified answer, persisted across retries and restarts. */
  readonly assistantsUnknown?: readonly string[]

  readonly incompleteRuns?: number

  readonly fetchedAt?: number
}

export type CatalogLoad =
  | {
      readonly kind: "ok"
      readonly snapshot: CatalogSnapshot

      readonly error?: JolliApiError
    }
  | { readonly kind: "unreachable"; readonly error: JolliApiError }

export interface LoadOptions {
  readonly timeout?: Duration.Input

  readonly fresh?: boolean
  /** Wait for a partial snapshot's shared retry instead of returning its stale answer immediately. */
  readonly wait?: boolean
}

type RefreshAsk = {
  readonly requested: number
  readonly since: number
  readonly fresh: boolean
  readonly generation: string
  readonly futureSnapshot?: number
}

type Refreshed =
  | { readonly ok: true; readonly snapshot: CatalogSnapshot }
  | { readonly ok: false; readonly error: JolliApiError }

const CatalogFile = Schema.Struct({
  schema: Schema.Literals([3, 4, CATALOG_SCHEMA]),
  courses: Schema.Array(Schema.Struct({ ...CourseListItem.fields, org: Schema.optional(OrgRef) })),
  home: Schema.optional(OrgRef),
  assistants: Schema.Record(Schema.String, Schema.Array(CourseAssistantChoice)),
  models: Schema.Array(
    Schema.Struct({ ...AgentModel.fields, protocol: Schema.String, vendor: Schema.optional(Schema.String) }),
  ),
  unavailable: Schema.optional(Schema.Array(OrgRef)),
  assistantsKept: Schema.optional(Schema.Array(Schema.String)),
  assistantsUnknown: Schema.optional(Schema.Array(Schema.String)),
  incompleteRuns: Schema.optional(Schema.Number),
  fetchedAt: Schema.optional(Schema.Number),
  cacheEpoch: Schema.optional(Schema.String),
})
const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(CatalogFile))

export function unknownAssistants(snapshot: CatalogSnapshot): ReadonlySet<string> {
  // Older partial caches did not distinguish an empty retained answer from a failed first lookup.
  return new Set(
    snapshot.assistantsUnknown ?? snapshot.assistantsKept?.filter((id) => !snapshot.assistants[id]?.length) ?? [],
  )
}
const decodeMcp = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      schema: Schema.Literal(1),
      mcp: Schema.Record(Schema.String, Schema.Unknown),
      cacheEpoch: Schema.optional(Schema.String),
    }),
  ),
)

export const make = Effect.fn("JolliCatalog.make")(function* (input: {
  readonly directory: string
  readonly lockDirectory: string
  readonly validate?: (request: GatewayRequest) => Effect.Effect<void, JolliApiError>
}) {
  const http = yield* HttpClient.HttpClient
  const scope = yield* Effect.scope
  let localGeneration = 0
  const epochFile = path.join(input.directory, ".jolli-catalog-epoch")
  const readEpoch = Effect.promise(() =>
    readFile(epochFile, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "" : undefined)),
  )
  const generation = Effect.gen(function* () {
    const local = localGeneration
    const epoch = yield* readEpoch
    // With no readable epoch we cannot prove that a result survived a concurrent clear.
    return `${local}/${epoch ?? randomUUID()}`
  })
  // Unstamped snapshots belong to the initial epoch. Once a clear advances it, no reader can use them.
  const visible = (epoch: string | undefined) => Effect.map(readEpoch, (current) => current === (epoch ?? ""))

  // Serialize cache publication with invalidation across processes. This lock never covers a gateway request.
  const withFilesLock = <A, E, R>(io: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Flock.effect("jolli-cache-files", {
        dir: path.join(input.directory, ".jolli-cache-locks"),
        staleMs: 5_000,
        timeoutMs: 1_000,
        baseDelayMs: 20,
        maxDelayMs: 100,
      }).pipe(Effect.andThen(Effect.uninterruptible(io))),
    )

  const TTL = Duration.minutes(5)

  const RETRY = Duration.minutes(1)

  const REFRESH_DEADLINE = Duration.seconds(45)

  const LOCK_STALE = Duration.seconds(10)

  const PREFIX = "jolli-catalog-"

  const catalogCachePath = (request: GatewayRequest) =>
    path.join(
      input.directory,
      `${PREFIX}${Hash.fast(`${request.origin}|${request.tenantSlug ?? ""}|${request.identity}`)}.json`,
    )

  const RETENTION = Duration.days(7)

  const readSnapshot = Effect.fn("Jolli.readSnapshot")(function* (file: string) {
    const text = yield* Effect.promise(() => readFile(file, "utf8").catch(() => ""))
    const value = Option.getOrUndefined(decodeSnapshot(text))
    if (!value || (value.schema === 3 && !value.home)) return undefined
    if (yield* visible(value.cacheEpoch)) return value
  })

  const isFresh = Effect.fn("Jolli.isFresh")(function* (file: string, ttl = TTL) {
    const mtime = yield* Effect.promise(() =>
      stat(file)
        .then((info) => info.mtimeMs)
        .catch(() => undefined),
    )
    if (mtime === undefined) return false
    const age = (yield* Clock.currentTimeMillis) - Math.floor(mtime)
    return age >= 0 && age < Duration.toMillis(ttl)
  })

  const listCourses = Effect.fn("Jolli.listCourses")(function* (
    request: GatewayRequest,
    previous: CatalogSnapshot | undefined,
  ) {
    const crossOrg = fetchMyCourses(request).pipe(
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.succeed(undefined),
      ),
    )
    if (previous?.home) {
      const mine = yield* crossOrg
      if (mine?.home) return { courses: mine.courses, unavailable: mine.unavailable ?? [], home: mine.home }
      return { courses: yield* fetchCourses(request), unavailable: [] as readonly OrgRef[], home: undefined }
    }

    const [mine, homeOnly] = yield* Effect.all([Effect.exit(crossOrg), Effect.exit(fetchCourses(request))], {
      concurrency: 2,
    })
    if (Exit.isSuccess(mine) && mine.value?.home)
      return { courses: mine.value.courses, unavailable: mine.value.unavailable ?? [], home: mine.value.home }
    if (Exit.isSuccess(homeOnly))
      return { courses: homeOnly.value, unavailable: [] as readonly OrgRef[], home: undefined }
    return yield* Effect.failCause(Exit.isFailure(mine) ? mine.cause : homeOnly.cause)
  })

  const refreshFrom = Effect.fn("Jolli.refreshFrom")(function* (
    request: GatewayRequest,
    previous: CatalogSnapshot | undefined,
    started: string,
  ) {
    if (input.validate) yield* input.validate(request)
    const fetchedAt = yield* Clock.currentTimeMillis
    const file = catalogCachePath(request)
    const [listed, models] = yield* Effect.all([listCourses(request, previous), fetchModelIndex(request)], {
      concurrency: 2,
    })
    const home = listed.home

    const prior = previous && (!previous.home || sameOrg(previous.home, home)) ? previous : undefined
    const unknown = prior ? unknownAssistants(prior) : new Set<string>()
    const fetched = listed.courses.filter(isVisibleCourse)
    const answers = yield* Effect.forEach(
      fetched,
      (course) => {
        const org = addressOf(course, home)
        const id = orgScopedId(org, course.id)
        return fetchAssistantChoices(scopedRequest(request, org), course.id).pipe(
          Effect.map((choices) => ({ id, choices, kept: false, unknown: false })),
          Effect.catch((error) =>
            Effect.logDebug("Jolli: could not list a course's assistants", { course: id, error }).pipe(
              Effect.as(
                error.status === 404
                  ? { id, choices: [] as readonly CourseAssistantChoice[], kept: false, unknown: false }
                  : {
                      id,
                      choices: prior?.assistants[id] ?? [],
                      kept: true,
                      unknown: prior?.assistants[id] === undefined || unknown.has(id),
                    },
              ),
            ),
          ),
        )
      },
      { concurrency: 6 },
    )
    const assistantsKept = answers.filter((answer) => answer.kept).map((answer) => answer.id)
    const incomplete = listed.unavailable.length > 0 || assistantsKept.length > 0
    const incompleteRuns = previous && !isComplete(previous) ? (previous.incompleteRuns ?? 1) + 1 : 1
    const kept = carriedForward(
      prior,
      home,
      listed.unavailable,
      new Set(listed.courses.map((course) => orgScopedId(addressOf(course, home), course.id))),
    )
    const snapshot: CatalogSnapshot = {
      schema: CATALOG_SCHEMA,
      courses: [...fetched, ...kept.courses],
      ...(home ? { home } : {}),
      assistants: { ...kept.assistants, ...Object.fromEntries(answers.map((answer) => [answer.id, answer.choices])) },
      assistantsUnknown: [
        ...Object.keys(kept.assistants).filter((id) => unknown.has(id)),
        ...answers.filter((answer) => answer.unknown).map((answer) => answer.id),
      ],
      models: Array.from(models.values()),
      ...(listed.unavailable.length > 0 ? { unavailable: listed.unavailable } : {}),
      ...(assistantsKept.length > 0 ? { assistantsKept } : {}),
      ...(incomplete ? { incompleteRuns } : {}),
      fetchedAt,
    }

    if (input.validate) yield* input.validate(request)
    const written = yield* writeCacheFile(file, snapshot, started)
    if (written) yield* Effect.logWarning("Jolli: could not write the catalogue snapshot", { file, cause: written })
    yield* sweepOrphans(file, started)
    return snapshot
  })

  function carriedForward(
    prior: CatalogSnapshot | undefined,
    home: OrgRef | undefined,
    unavailable: readonly OrgRef[],
    listed: ReadonlySet<string>,
  ) {
    if (!prior || unavailable.length === 0) return { courses: [], assistants: {} }
    const courses = prior.courses
      .filter((course) => course.org && unavailable.some((org) => sameOrg(org, course.org)))
      .map((course) => ({ course, id: orgScopedId(addressOf(course, home), course.id) }))
      .filter((kept) => !listed.has(kept.id))
    return {
      courses: courses.map((kept) => kept.course),
      assistants: Object.fromEntries(
        courses.flatMap((kept) => (prior.assistants[kept.id] ? [[kept.id, prior.assistants[kept.id]]] : [])),
      ),
    }
  }

  const isComplete = (snapshot: CatalogSnapshot) => !snapshot.unavailable?.length && !snapshot.assistantsKept?.length

  const stands = (file: string, snapshot: CatalogSnapshot) =>
    isFresh(file, isComplete(snapshot) ? TTL : retryWindow(snapshot))

  const retryWindow = (snapshot: CatalogSnapshot) =>
    Duration.min(Duration.times(RETRY, 2 ** ((snapshot.incompleteRuns ?? 1) - 1)), TTL)

  const touch = (file: string) =>
    Effect.gen(function* () {
      const now = new Date(yield* Clock.currentTimeMillis)
      return yield* Effect.promise(() => utimes(file, now, now).catch(() => {}))
    })

  const touchIfCurrent = (file: string, started: string) =>
    Effect.gen(function* () {
      if (started === (yield* generation)) yield* touch(file)
    }).pipe(
      withFilesLock,
      Effect.catchDefect(() => Effect.void),
    )

  // File I/O continues after interruption. Hold the lock until publication or cleanup finishes.
  const writeCacheFile = (file: string, contents: object, started: string) =>
    Effect.gen(function* () {
      const epoch = yield* readEpoch
      if (epoch === undefined || started !== `${localGeneration}/${epoch}`) return undefined
      return yield* Effect.promise(() =>
        atomicWrite(file, JSON.stringify({ ...contents, ...(epoch ? { cacheEpoch: epoch } : {}) })),
      )
    }).pipe(withFilesLock, Effect.catchDefect(Effect.succeed))

  const MCP_CONFIG_SCHEMA = 1

  const mcpConfigCachePath = (request: GatewayRequest) =>
    path.join(
      input.directory,
      `${PREFIX}mcp-${Hash.fast(`${request.origin}|${request.tenantSlug ?? ""}|${request.identity}`)}.json`,
    )

  const readMcpConfigCache = Effect.fn("Jolli.readMcpConfigCache")(function* (request: GatewayRequest) {
    const file = mcpConfigCachePath(request)
    const text = yield* Effect.promise(() => readFile(file, "utf8").catch(() => ""))
    const value = Option.getOrUndefined(decodeMcp(text))
    const fresh = yield* isFresh(file)
    if (value && (yield* visible(value.cacheEpoch))) return { mcp: value.mcp, fresh }
  })

  const writeMcpConfigCache = Effect.fn("Jolli.writeMcpConfigCache")(function* (
    request: GatewayRequest,
    mcp: Readonly<Record<string, unknown>>,
    started: string,
  ) {
    const file = mcpConfigCachePath(request)
    const written = yield* writeCacheFile(file, { schema: MCP_CONFIG_SCHEMA, mcp }, started)
    if (written) yield* Effect.logWarning("Jolli: could not write the MCP discovery answer", { file, cause: written })
  })

  const dropMcpConfigCache = Effect.fn("Jolli.dropMcpConfigCache")(function* (request: GatewayRequest) {
    yield* Effect.promise(() => rm(mcpConfigCachePath(request), { force: true }).catch(() => {})).pipe(
      withFilesLock,
      Effect.catchDefect(() => Effect.void),
    )
  })

  /**
   * The file's layout, not the engine's version. Keys are only ever added, as optional keys, so every engine reads every
   * file and it stays 1; the reader decides by `engine` what to trust (see `JolliEgressRuleStore`). Raise it only for a
   * change an older reader would misread, which then discards every older file.
   */
  const EGRESS_RULES_CACHE_SCHEMA = 1

  const EgressRulesCache = Schema.Struct({
    schema: Schema.Literal(EGRESS_RULES_CACHE_SCHEMA),
    engine: Schema.optionalKey(Schema.Number),
    pinned: Schema.optionalKey(Schema.Boolean),
    ...EgressRules.fields,
    cacheEpoch: Schema.optional(Schema.String),
    // Older files kept the table without its gateway-supplied self-check.
    vectors: Schema.optionalKey(EgressRules.fields.vectors),
  })

  const egressRulesCachePath = (request: GatewayRequest) =>
    path.join(
      input.directory,
      `${PREFIX}egress-${Hash.fast(
        `${request.origin}|${request.tenantSlug ?? ""}|${request.identity}|${request.scope?.tenantSlug ?? ""}:${request.scope?.orgSlug ?? ""}`,
      )}.json`,
    )

  const touchEgressRulesCache = (request: GatewayRequest, started: string) =>
    touchIfCurrent(egressRulesCachePath(request), started)

  const readEgressRulesCache = Effect.fn("Jolli.readEgressRulesCache")(function* (request: GatewayRequest) {
    const text = yield* Effect.promise(() => readFile(egressRulesCachePath(request), "utf8").catch(() => ""))
    const value = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(EgressRulesCache))(text))
    if (value && (yield* visible(value.cacheEpoch))) return value
  })

  const writeEgressRulesCache = Effect.fn("Jolli.writeEgressRulesCache")(function* (
    request: GatewayRequest,
    table: EgressRules,
    pinned: boolean,
    started: string,
  ) {
    const written = yield* writeCacheFile(
      egressRulesCachePath(request),
      {
        schema: EGRESS_RULES_CACHE_SCHEMA,
        engine: ENGINE_VERSION,
        pinned,
        schemaVersion: table.schemaVersion,
        revision: table.revision,
        rules: table.rules,
        vectors: table.vectors,
      },
      started,
    )
    if (written)
      yield* Effect.logWarning("Jolli: could not write the egress rule table", {
        error: written instanceof Error ? `${written.name}: ${written.message}` : "unknown",
      })
  })

  /** Delete the table kept for this credential and org. A file that will not delete is left for the orphan sweep. */
  const dropEgressRulesCache = Effect.fn("Jolli.dropEgressRulesCache")(function* (request: GatewayRequest) {
    yield* Effect.promise(() => rm(egressRulesCachePath(request), { force: true }).catch(() => {})).pipe(
      withFilesLock,
      Effect.catchDefect(() => Effect.void),
    )
  })

  const sweepOrphans = (keep: string, started: string) =>
    Effect.gen(function* () {
      if (started !== (yield* generation)) return
      const now = yield* Clock.currentTimeMillis
      return yield* Effect.promise(async () => {
        const dir = path.dirname(keep)
        const cutoff = now - Duration.toMillis(RETENTION)
        const entries = await readdir(dir).catch(() => [] as string[])
        await Promise.all(
          entries
            .filter((entry) => entry.startsWith(PREFIX))
            .map((entry) => path.join(dir, entry))
            .filter((target) => target !== keep)
            .map(async (target) => {
              const info = await stat(target).catch(() => undefined)
              if (!info || info.mtimeMs > cutoff) return
              await rm(target, { force: true }).catch(() => {})
            }),
        )
      })
    }).pipe(
      withFilesLock,
      Effect.catchDefect(() => Effect.void),
    )

  const lastFailure = new Map<
    string,
    { readonly token: string; readonly at: number; readonly generation: string; readonly error: JolliApiError }
  >()

  const failureOver = (file: string, request: GatewayRequest, snapshot: CatalogSnapshot, started: string) => {
    const failed = lastFailure.get(file)
    if (!failed || failed.token !== request.token || failed.generation !== started) return undefined
    if ((snapshot.fetchedAt ?? Number.NEGATIVE_INFINITY) >= failed.at) return undefined
    return failed.error
  }

  const refreshFailed = (file: string, cause: unknown) => ({
    ok: false as const,
    error: new JolliApiError({ path: file, message: `Jolli catalogue refresh failed: ${cause}` }),
  })

  const refreshLocked = (request: GatewayRequest, file: string, ask: RefreshAsk) =>
    // Cross-process: the desktop's main process and its sidecar can arrive here together.
    Effect.scoped(
      Effect.gen(function* () {
        if (ask.generation !== (yield* generation)) return yield* Effect.interrupt
        yield* Flock.effect(`jolli-catalog:${file}`, {
          dir: input.lockDirectory,
          staleMs: Duration.toMillis(LOCK_STALE),
        })
        if (ask.generation !== (yield* generation)) return yield* Effect.interrupt

        const cached = yield* readSnapshot(file)
        const fetchedAt = cached?.fetchedAt ?? Number.NEGATIVE_INFINITY
        if (cached && fetchedAt !== ask.futureSnapshot && fetchedAt <= (yield* Clock.currentTimeMillis)) {
          if (fetchedAt >= ask.since || (!ask.fresh && (yield* stands(file, cached)))) return cached
        }
        // Start the retry interval now, even if this attempt fails without writing a new snapshot.
        if (cached && !isComplete(cached)) yield* touchIfCurrent(file, ask.generation)
        return yield* refreshFrom(request, cached, ask.generation)
      }),
    ).pipe(
      Effect.map((snapshot) => ({ ok: true as const, snapshot })),
      Effect.catch((error: JolliApiError) => Effect.succeed({ ok: false as const, error })),
      // The deadline interrupts both waiting for the lease and fetching. Scoped cleanup can still finish.
      Effect.timeout(REFRESH_DEADLINE),

      Effect.catchCause((cause) => Effect.succeed(refreshFailed(file, cause))),
      Effect.tap((result) =>
        Effect.gen(function* () {
          if (!result.ok && ask.generation === (yield* generation))
            lastFailure.set(file, {
              token: request.token,
              at: ask.requested,
              generation: ask.generation,
              error: result.error,
            })
        }),
      ),
    )

  const shared = new Map<string, Fiber.Fiber<Refreshed>>()
  const refreshing = new Set<Fiber.Fiber<Refreshed>>()
  const forkRefresh = Effect.fn("Jolli.forkRefresh")(function* (
    request: GatewayRequest,
    file: string,
    ask: RefreshAsk,
  ) {
    const fiber = yield* refreshLocked(request, file, ask).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.forkIn(scope),
    )
    refreshing.add(fiber)
    fiber.addObserver(() => refreshing.delete(fiber))
    return fiber
  })

  const refreshShared = Effect.fn("Jolli.refreshShared")(function* (
    request: GatewayRequest,
    file: string,
    ask: RefreshAsk,
  ) {
    const key = `${file}|${ask.generation}`
    const running = shared.get(key)
    if (running) return running
    const fiber = yield* forkRefresh(request, file, ask)
    shared.set(key, fiber)
    // Registered only once the fiber is in the map, so it cannot remove an entry it never made.
    fiber.addObserver(() => {
      if (shared.get(key) === fiber) shared.delete(key)
    })
    return fiber
  })

  const loadCatalogEffect = Effect.fnUntraced(function* (
    request: GatewayRequest,
    file: string,
    started: string,
    options?: LoadOptions,
  ) {
    const pending = options?.wait && !options.fresh ? shared.get(`${file}|${started}`) : undefined
    if (pending) return yield* awaitRefresh(request, file, started, pending, options)
    const requested = yield* Clock.currentTimeMillis
    if (!options?.fresh && (yield* isFresh(file))) {
      const cached = yield* readSnapshot(file)
      if (cached && (cached.fetchedAt ?? requested) <= requested && (yield* stands(file, cached))) {
        // A retry can touch the file while the reads above wait, making its stale answer look fresh.
        const pending = options?.wait ? shared.get(`${file}|${started}`) : undefined
        if (pending) return yield* awaitRefresh(request, file, started, pending, options)
        return {
          kind: "ok",
          snapshot: cached,
          error: failureOver(file, request, cached, started),
        } satisfies CatalogLoad
      }
      // Serve a usable snapshot without waiting for a file lock. The background refresh marks the retry
      // after acquiring its lease. A concurrent retry can satisfy it by publishing or touching the file.
      const answeredAt = cached?.fetchedAt ?? Number.NEGATIVE_INFINITY
      if (cached && answeredAt <= requested && requested - answeredAt < Duration.toMillis(TTL)) {
        const attempt = yield* refreshShared(request, file, {
          requested,
          since: answeredAt + 1,
          fresh: false,
          generation: started,
        })
        if (options?.wait) return yield* awaitRefresh(request, file, started, attempt, options)
        return {
          kind: "ok",
          snapshot: cached,
          error: failureOver(file, request, cached, started),
        } satisfies CatalogLoad
      }
    }
    // This caller's deadline stops only its own wait. The detached refresh has its own deadline.
    const fetchedAt = (yield* readSnapshot(file))?.fetchedAt
    // A clock rollback can leave a future snapshot whose timestamp passes the cutoff while we wait for the lock.
    const futureSnapshot =
      fetchedAt !== undefined && fetchedAt > (yield* Clock.currentTimeMillis) ? fetchedAt : undefined
    const ask = { requested, since: requested, fresh: options?.fresh ?? false, generation: started, futureSnapshot }
    const attempt = ask.fresh ? yield* forkRefresh(request, file, ask) : yield* refreshShared(request, file, ask)
    return yield* awaitRefresh(request, file, started, attempt, options)
  })

  const awaitRefresh = Effect.fn("Jolli.awaitRefresh")(function* (
    request: GatewayRequest,
    file: string,
    started: string,
    attempt: Fiber.Fiber<Refreshed>,
    options: LoadOptions | undefined,
  ) {
    const refreshed = yield* Fiber.join(attempt).pipe(
      Effect.timeout(options?.timeout ?? REFRESH_DEADLINE),
      Effect.catchCause((cause) => Effect.succeed(refreshFailed(file, cause))),
    )
    if (input.validate) yield* input.validate(request)
    // An answer the lock found standing rather than fetched may still be behind a retry that failed.
    if (refreshed.ok)
      return {
        kind: "ok",
        snapshot: refreshed.snapshot,
        error: failureOver(file, request, refreshed.snapshot, started),
      } satisfies CatalogLoad

    const stale = yield* readSnapshot(file)
    if (stale) {
      yield* Effect.logDebug("Jolli: serving a stale catalogue", { error: refreshed.error })
      // The error travels with the answer rather than only into the log — see `CatalogLoad`.
      return { kind: "ok", snapshot: stale, error: refreshed.error } satisfies CatalogLoad
    }
    return { kind: "unreachable", error: refreshed.error } satisfies CatalogLoad
  })

  const loadCatalog = Effect.fn("Jolli.loadCatalog")(
    function* (request: GatewayRequest, options?: LoadOptions) {
      if (input.validate) yield* input.validate(request)
      const file = catalogCachePath(request)
      const started = yield* generation
      const loaded = yield* loadCatalogEffect(request, file, started, options)
      if (started !== (yield* generation))
        return { kind: "unreachable", error: refreshFailed(file, "cache was cleared").error } satisfies CatalogLoad
      return loaded
    },
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.catch((error) => Effect.succeed({ kind: "unreachable" as const, error })),
  )

  const readCatalog = (request: GatewayRequest): Effect.Effect<CatalogSnapshot | undefined> =>
    readSnapshot(catalogCachePath(request)).pipe(
      Effect.tap(() => (input.validate ? input.validate(request) : Effect.void)),
      Effect.orElseSucceed(() => undefined),
    )

  const advanceEpoch = Effect.gen(function* () {
    const failed = yield* Effect.promise(() => atomicWrite(epochFile, randomUUID()))
    if (failed) yield* Effect.logWarning("Jolli: could not invalidate the shared catalogue cache", { cause: failed })
  })

  const clearCatalogCache = Effect.fn("Jolli.clearCatalogCache")(function* (options: { readonly wait?: boolean } = {}) {
    const pending = yield* Effect.gen(function* () {
      localGeneration++
      shared.clear()
      lastFailure.clear()
      const active = [...refreshing]
      yield* Effect.gen(function* () {
        yield* advanceEpoch
        yield* Effect.promise(async () => {
          const entries = await readdir(input.directory).catch(() => [] as string[])
          await Promise.all(
            entries
              .filter((entry) => entry.startsWith(PREFIX))
              .map((entry) => rm(path.join(input.directory, entry), { force: true }).catch(() => {})),
          )
        })
      }).pipe(
        withFilesLock,
        Effect.catchDefect((cause) =>
          // A writer can still finish with its old epoch, but that file will no longer be visible.
          Effect.logWarning("Jolli: could not delete the shared catalogue cache", { cause }).pipe(
            Effect.andThen(advanceEpoch),
          ),
        ),
      )
      return active
    }).pipe(Effect.uninterruptible)
    // Credential checks can invalidate from a refresh's own HTTP child. Joining that refresh here
    // would wait for this child to finish the very check that is clearing it.
    if (options.wait === false) {
      yield* Effect.forEach(pending, (fiber) => Fiber.interrupt(fiber).pipe(Effect.forkIn(scope), Effect.asVoid), {
        discard: true,
      })
      return
    }
    // A canceled refresh can be waiting for the file lease. Release it before joining old fibers.
    yield* Effect.forEach(pending, Fiber.interrupt, { concurrency: "unbounded" })
  })

  return {
    // Capture before starting a request whose result may outlive clearing the cache.
    generation,
    catalogCachePath,
    mcpConfigCachePath,
    readMcpConfigCache,
    writeMcpConfigCache,
    dropMcpConfigCache,
    egressRulesCachePath,
    touchEgressRulesCache,
    readEgressRulesCache,
    writeEgressRulesCache,
    dropEgressRulesCache,
    loadCatalog,
    readCatalog,
    clearCatalogCache,
  }
})

export type Interface = Effect.Success<ReturnType<typeof make>>

async function atomicWrite(file: string, contents: string) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(temp, contents)
    await rename(temp, file)
    return undefined
  } catch (cause) {
    await rm(temp, { force: true }).catch(() => {})
    return cause
  }
}

export * as JolliCatalog from "./cache.js"
