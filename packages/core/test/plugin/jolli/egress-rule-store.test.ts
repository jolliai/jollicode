import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises"
import { Clock, Deferred, Effect, Exit, Fiber, Layer, Schedule, Scheduler, Scope } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { GatewayRequest } from "../../../src/plugin/jolli/api.js"
import { makeCacheForTest } from "./egress-cache-fixture.js"
import type { Interface } from "../../../src/plugin/jolli/cache.js"
import { JolliEgressRuleStore } from "../../../src/plugin/jolli/egress-rule-store.js"
import { ENGINE_VERSION, SCHEMA_VERSION, type RuleData, type Vector } from "@opencode/jolli/egress-rules"
import type { OrgScope } from "@opencode/jolli/org-scoped-id"
import { revisionOf } from "../../../src/plugin/jolli/egress-rules.js"
import { JolliEgressDataRuleSets } from "../../../src/plugin/jolli/egress-data-rules.js"
import schema1 from "../../../src/plugin/jolli/egress-rules/schema-1.json"
import rollback from "../../../src/plugin/jolli/egress-rules/schema-1-rollback.json"
import vectors from "../../../src/plugin/jolli/egress-rules/vectors.json"
import { firstHit } from "@opencode/jolli/egress-data-rules"
import catalog from "../../fixtures/data-rule-catalog.json"
import { it } from "../../lib/effect.js"

import os from "node:os"
import path from "node:path"

const bundled = revisionOf(schema1)
const org = { tenantSlug: "acme", orgSlug: "cs" }

let directory: string
let owner: Scope.Closeable
let cache: Interface
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "jolli-egress-store-"))
  owner = Scope.makeUnsafe()
  cache = makeCacheForTest(directory, owner)
})
afterEach(async () => {
  await Effect.runPromise(Scope.close(owner, Exit.void))
  await rm(directory, { force: true, recursive: true })
})

function make(options: Omit<JolliEgressRuleStore.Options, "cache">) {
  return Effect.runSync(
    JolliEgressRuleStore.make({ ...options, cache }).pipe(Effect.provideService(Scope.Scope, owner)),
  )
}

function prepare(store: JolliEgressRuleStore.EgressRuleStore) {
  return Effect.map(store.prepare(org), (step) => {
    if (!step) throw new Error("Expected the bundled rule table")
    return step
  })
}

function current(store: JolliEgressRuleStore.EgressRuleStore, scope: OrgScope | undefined) {
  return Effect.map(store.current(scope), (rules) => {
    if (!rules) throw new Error("Expected the bundled rule table")
    return rules
  })
}

function req(origin: string): GatewayRequest {
  return { origin, token: "jwt", identity: "student-a" }
}

/** A table the bundled vectors still pass: one more program counts as sending over the network. */
const widened: RuleData = { ...schema1, networkPrograms: [...schema1.networkPrograms, "egress-store-test-tool"] }

function served(rules: RuleData, over: { revision?: string; vectors?: ReadonlyArray<Vector> } = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: over.revision ?? revisionOf(rules),
    rules,
    vectors: over.vectors ?? vectors,
  }
}

/** A bundled case engine 12 decides differently, bounded at 11: tables written before engine 12 carry it unbounded. */
const BOUNDED_AT_11 = "checks an ordinary conjunction"

/** A schema 1 device set and the revision the gateway names it by (jolliedu DataRuleSetRevision.test.ts). */
const deviceRules = [
  { id: 7, title: "Student ID", countsTypedText: false, match: { kind: "pattern", pattern: "N#######" } },
  {
    id: 9,
    title: "Project Falcon",
    countsTypedText: true,
    match: { kind: "phrases", phrases: [["project", "falcon"]] },
  },
]
const deviceRevision = "803f3cffbbab0fad"
const deviceSession = { session: "ses_a", space: 4, agent: 9 }

/** A vector that cannot pass: the call carries the secret, and the vector says it does not. */
function failing(minEngine: number): Vector {
  return {
    name: "a vector no engine gets right",
    minEngine,
    toolResults: ["key sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z here"],
    askerTexts: [],
    outlet: { tool: "webfetch", args: { url: "https://example.org/?k=sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z" } },
    expectSecrets: ["sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z"],
    expectMatched: false,
  }
}

/** A gateway that serves `answer` for the rules and records every request; reports answer 204. */
function gateway(
  answer: (url: URL, grant: string | undefined) => Response | Promise<Response> | Effect.Effect<Response>,
) {
  const fetched: string[] = []
  const reports: unknown[] = []
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
      Effect.gen(function* () {
        const url = new URL(request.url)
        if (url.pathname === "/api/jollicode/egress/reports") {
          const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
          reports.push(JSON.parse(body))
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))
        }
        fetched.push(`${url.pathname}${url.search} ${request.headers["x-org-slug"] ?? "-"}`)
        const response = answer(url, request.headers["x-jolli-egress-grant"])
        return HttpClientResponse.fromWeb(
          request,
          Effect.isEffect(response) ? yield* response : yield* Effect.promise(() => Promise.resolve(response)),
        )
      }),
    ),
  )
  return { fetched, reports, layer }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** Wait for fire-and-forget work, such as a report, to land. */
async function settle(done: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 100; tries++) {
    if (await done()) return
    await Bun.sleep(5)
  }
}

describe("egress rule store", () => {
  test("declares the engine using the rule table selected by the ready host", async () => {
    const request = req("https://egress-declaration.invalid")
    const http = gateway(() => json(served(widened)))
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const rules = await Effect.runPromise(store.ensure(org, revisionOf(widened), "5 seconds"))
    if (rules === "unavailable") throw new Error("Expected the validated rule table")
    expect(JolliEgressRuleStore.ready).toBe(true)
    expect(JolliEgressRuleStore.declaration(rules)).toEqual({
      engine: ENGINE_VERSION,
      schema: SCHEMA_VERSION,
      rules: revisionOf(widened),
      org: "none",
    })
    expect(JolliEgressRuleStore.declaration(rules, "fedcba9876543210")?.org).toBe("fedcba9876543210")
    expect(JolliEgressRuleStore.declaration(undefined)).toBeUndefined()
  })

  test("reads the delegation mode for the current organization on each command", async () => {
    const modes = ["shadow", "enforce", "off", "unexpected"]
    const http = gateway(() => json({ mode: modes.shift() }))
    const request = req("https://egress-delegation.invalid")
    const store = make({ request: () => Effect.succeed(request), http: http.layer })

    for (const expected of ["shadow", "enforce", "off", "unknown"] as const)
      expect(await Effect.runPromise(Effect.flatMap(prepare(store), (step) => step.readMode))).toBe(expected)
    expect(http.fetched).toEqual(Array(4).fill("/api/jollicode/egress/mode cs"))
  })

  test("reads the session's mode and data rule device set, and none from a gateway that names no set", async () => {
    const answers: unknown[] = [
      { mode: "off", childReceipts: 1, org: deviceRevision, org_grant: "v1.1.grant", engine: 10 },
      { mode: "enforce", childReceipts: 1 },
      { mode: "shadow", org: deviceRevision },
      { mode: "shadow", org: deviceRevision, org_grant: "invalid grant" },
      { mode: "shadow", org: deviceRevision, org_grant: "invalid\rgrant" },
      { mode: "shadow", org: deviceRevision, org_grant: "x".repeat(257) },
      { mode: "enforce", org: "../etc" },
    ]
    const http = gateway(() => json(answers.shift()))
    const request = req("https://egress-session-mode.invalid")
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const session = { session: "ses_parent", space: 4, agent: 9 }
    const read = () => Effect.runPromise(store.readSession(org, session))

    expect(await read()).toEqual({ mode: "off", org: { revision: deviceRevision, grant: "v1.1.grant" } })
    expect(await read()).toEqual({ mode: "enforce", org: "none" })
    // A set named without the grant to download it cannot be checked against.
    expect(await read()).toEqual({ mode: "shadow", org: "unknown" })
    for (let index = 0; index < 3; index++) expect(await read()).toEqual({ mode: "shadow", org: "unknown" })
    // An answer naming no revision this engine could download does not decode.
    expect(await read()).toBeUndefined()
    expect(http.fetched[0]).toBe("/api/jollicode/egress/mode?session=ses_parent&space=4&agent=9 cs")
    const signedOut = make({ request: () => Effect.succeed(undefined), http: http.layer })
    expect(await Effect.runPromise(signedOut.readSession(org, session))).toBeUndefined()
    expect(http.fetched).toHaveLength(7)
  })

  it.effect("isolates device set download failures by grant and session and reports distinct outcomes", () =>
    Effect.gen(function* () {
      const http = gateway((url, grant) => {
        const session = url.searchParams.get("session")
        if (session === "ses_a" && grant === "expired") return json({ code: "grant_expired" }, 403)
        return json({
          revision: session === "ses_b" ? "0123456789abcdef" : deviceRevision,
          schemaVersion: 1,
          rules: deviceRules,
          institution: "Northfield",
        })
      })
      const request = req("https://egress-device-set-session-failures.invalid")
      const store = make({ request: () => Effect.succeed(request), http: http.layer })
      const get = (session: string, grant: string) =>
        store.deviceSet(org, { session: { ...deviceSession, session }, revision: deviceRevision, grant }, "1 second")

      expect(yield* get("ses_a", "expired")).toBe("unavailable")
      expect(yield* get("ses_a", "expired")).toBe("unavailable")
      expect(yield* get("ses_b", "expired")).toBe("rejected")
      expect(yield* get("ses_a", "valid")).toMatchObject({ revision: deviceRevision })
      expect(http.fetched).toHaveLength(3)
      yield* Effect.promise(() => settle(() => http.reports.length === 2))
      expect(http.reports).toEqual(
        Array(2).fill({ kind: "guard_error", engine: ENGINE_VERSION, rules: deviceRevision }),
      )
    }),
  )

  it.effect("starts a new download for another grant while the old grant's request is pending", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const http = gateway((_url, grant) =>
        grant === "expired"
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(json({ code: "grant_expired" }, 403)),
            )
          : json({ revision: deviceRevision, schemaVersion: 1, rules: deviceRules, institution: "Northfield" }),
      )
      const request = req("https://egress-device-set-concurrent-grants.invalid")
      const store = make({ request: () => Effect.succeed(request), http: http.layer })
      const get = (grant: string) =>
        store.deviceSet(org, { session: deviceSession, revision: deviceRevision, grant }, "5 seconds")
      const old = yield* get("expired").pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(started)
      const fresh = yield* get("valid").pipe(Effect.forkChild({ startImmediately: true }))
      expect(yield* TestClock.withLive(Fiber.join(fresh).pipe(Effect.timeout("5 seconds")))).toMatchObject({
        revision: deviceRevision,
      })
      expect(http.fetched).toHaveLength(2)
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(old)).toBe("unavailable")
    }),
  )

  it.effect("publishes device set successes and failures after the only waiter times out", () =>
    Effect.gen(function* () {
      for (const valid of [true, false]) {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const http = gateway(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(
              valid
                ? json({ revision: deviceRevision, schemaVersion: 1, rules: deviceRules, institution: "Northfield" })
                : json({ code: "grant_expired" }, 403),
            ),
          ),
        )
        const request = req(`https://egress-device-set-detached-${valid}.invalid`)
        const store = make({ request: () => Effect.succeed(request), http: http.layer })
        const get = () =>
          store.deviceSet(org, { session: deviceSession, revision: deviceRevision, grant: "g" }, "5 seconds")
        const waiting = yield* get().pipe(
          Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed("waiter-timeout" as const) }),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(started)
        yield* TestClock.adjust("1 second")
        expect(yield* Fiber.join(waiting)).toBe("waiter-timeout")
        yield* Deferred.succeed(release, undefined)
        const clock = yield* Clock.Clock
        const published = valid
          ? Effect.map(store.heldOrg(org), (revision) => revision === deviceRevision)
          : Effect.sync(() => http.reports.length > 0)
        yield* TestClock.withLive(
          published.pipe(
            Effect.provideService(Clock.Clock, clock),
            Effect.repeat({ schedule: Schedule.spaced("5 millis"), until: (ready) => ready }),
            Effect.timeout("5 seconds"),
          ),
        )

        if (valid) {
          expect(yield* store.heldOrg(org)).toBe(deviceRevision)
          expect(yield* get()).toMatchObject({ revision: deviceRevision })
        } else {
          expect(http.reports).toEqual([{ kind: "guard_error", engine: ENGINE_VERSION, rules: deviceRevision }])
          expect(yield* get()).toBe("unavailable")
        }
        expect(http.fetched).toHaveLength(1)
      }
    }),
  )

  test("downloads a device set once for parallel calls, holds it, and reports one that is not what it says once", async () => {
    let served: unknown = { revision: deviceRevision, schemaVersion: 1, rules: deviceRules, institution: "Northfield" }
    const grants: Array<string | undefined> = []
    const http = gateway(async () => {
      await Bun.sleep(10)
      return json(served)
    })
    const request = req("https://egress-device-set.invalid")
    const store = make({
      request: () => Effect.succeed(request),
      http: Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((outbound) =>
          Effect.flatMap(HttpClient.HttpClient, (client) => {
            grants.push(outbound.headers["x-jolli-egress-grant"])
            return client.execute(outbound)
          }).pipe(Effect.provide(http.layer)),
        ),
      ),
    })
    const input = { session: deviceSession, revision: deviceRevision, grant: "g" }
    const get = () => Effect.runPromise(store.deviceSet(org, input, "1 second"))

    expect(await Effect.runPromise(store.heldOrg(org))).toBe("none")
    const [first, second] = await Promise.all([get(), get()])
    expect(first).toMatchObject({ revision: deviceRevision, institution: "Northfield" })
    expect(second).toBe(first)
    expect(await get()).toBe(first)
    expect(http.fetched).toEqual([
      `/api/jollicode/egress/org-rules?session=ses_a&space=4&agent=9&revision=${deviceRevision} cs`,
    ])
    // The grant goes in a header, never in the address.
    expect(grants).toEqual(["g"])
    expect(await Effect.runPromise(store.heldOrg(org))).toBe(deviceRevision)
    expect(await Effect.runPromise(store.heldOrg({ ...org, orgSlug: "physics" }))).toBe("none")

    served = { revision: "0123456789abcdef", schemaVersion: 1, rules: deviceRules, institution: "Northfield" }
    const altered = { ...input, revision: "0123456789abcdef" }
    expect(await Effect.runPromise(store.deviceSet(org, altered, "1 second"))).toBe("rejected")
    expect(await Effect.runPromise(store.deviceSet(org, altered, "1 second"))).toBe("rejected")
    await settle(() => http.reports.length > 0)
    expect(http.reports).toEqual([{ kind: "guard_error", engine: ENGINE_VERSION, rules: "0123456789abcdef" }])
    expect(http.fetched).toHaveLength(2)
  })

  it.effect(
    "tells a device set it could not download from one that does not compile, and retries each after a cooldown",
    () =>
      Effect.gen(function* () {
        const answers = [
          json({ code: "grant_expired" }, 403),
          json({ revision: deviceRevision, schemaVersion: 1, rules: deviceRules, institution: "Northfield" }),
        ]
        const http = gateway(() => answers.shift() ?? json({}, 404))
        const request = req("https://egress-device-set-failures.invalid")
        const store = make({ request: () => Effect.succeed(request), http: http.layer })
        const input = { session: deviceSession, revision: deviceRevision, grant: "g" }

        expect(yield* store.deviceSet(org, input, "5 seconds")).toBe("unavailable")
        expect(yield* store.deviceSet(org, input, "5 seconds")).toBe("unavailable")
        expect(http.fetched).toHaveLength(1)
        yield* TestClock.adjust("1 second")
        expect(yield* store.deviceSet(org, input, "5 seconds")).toMatchObject({ revision: deviceRevision })
        expect(http.fetched).toHaveLength(2)

        // A set holding a built-in entry in schema 1, or a validator at a version this engine does not run, is never used.
        const ssn = catalog.entries.find((entry) => entry.id === "us_ssn")!
        const builtIn = (schemaVersion: number, validatorVersion: number) => {
          const rules = [
            {
              id: 12,
              title: "US Social Security numbers",
              countsTypedText: false,
              match: {
                kind: "built_in" as const,
                catalogId: ssn.id,
                patterns: ssn.patterns,
                validator: ssn.validator,
                validatorVersion,
              },
            },
          ]
          return { schemaVersion, rules, institution: "Northfield" }
        }
        for (const set of [builtIn(1, 1), builtIn(2, 2)]) {
          const revision = JolliEgressDataRuleSets.revisionOf(set)
          answers.push(json({ ...set, revision }))
          expect(yield* store.deviceSet(org, { ...input, revision }, "5 seconds")).toBe("rejected")
        }
      }),
  )

  it.effect("holds a device set for five minutes, and a new login starts without it", () =>
    Effect.gen(function* () {
      const set = { revision: deviceRevision, schemaVersion: 1, rules: deviceRules, institution: "Northfield" }
      const http = gateway(() => json(set))
      const first = req("https://egress-device-set-hold.invalid")
      let active: GatewayRequest = first
      const store = make({ request: () => Effect.sync(() => active), http: http.layer })
      const input = { session: deviceSession, revision: deviceRevision, grant: "g" }

      expect(yield* store.deviceSet(org, input, "5 seconds")).toMatchObject({ revision: deviceRevision })
      expect(yield* store.heldOrg(org)).toBe(deviceRevision)
      active = { ...first, identity: "student-b" }
      expect(yield* store.heldOrg(org)).toBe("none")
      active = first
      yield* TestClock.adjust("4 minutes")
      expect(yield* store.heldOrg(org)).toBe(deviceRevision)
      expect(yield* store.deviceSet(org, input, "5 seconds")).toMatchObject({ revision: deviceRevision })
      expect(http.fetched).toHaveLength(1)
      yield* TestClock.adjust("1 minute")
      expect(yield* store.heldOrg(org)).toBe("none")
      expect(yield* store.deviceSet(org, input, "5 seconds")).toMatchObject({ revision: deviceRevision })
      expect(http.fetched).toHaveLength(2)

      // A clear starts the same account over: nothing it downloaded before is held.
      yield* makeCacheForTest(directory, owner).clearCatalogCache()
      expect(yield* store.heldOrg(org)).toBe("none")
      expect(yield* store.deviceSet(org, input, "5 seconds")).toMatchObject({ revision: deviceRevision })
      expect(http.fetched).toHaveLength(3)
    }),
  )

  it.effect("counts the retry pause and the hold of a device set from the end of a slow download", () =>
    Effect.gen(function* () {
      const set = { revision: deviceRevision, schemaVersion: 1, rules: deviceRules, institution: "Northfield" }
      const answers = [json({ code: "grant_expired" }, 403), json(set)]
      const fetched: string[] = []
      let started = yield* Deferred.make<void>()
      // Each download takes three seconds of the test clock before the gateway answers.
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url)
            if (url.pathname === "/api/jollicode/egress/reports")
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))
            fetched.push(url.pathname)
            yield* Deferred.succeed(started, undefined)
            yield* Effect.sleep("3 seconds")
            return HttpClientResponse.fromWeb(request, answers.shift() ?? json({}, 404))
          }),
        ),
      )
      const request = req("https://egress-device-set-slow.invalid")
      const store = make({ request: () => Effect.succeed(request), http })
      const input = { session: deviceSession, revision: deviceRevision, grant: "g" }
      const download = Effect.fnUntraced(function* () {
        started = yield* Deferred.make<void>()
        const fiber = yield* store.deviceSet(org, input, "5 seconds").pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(started)
        yield* Effect.yieldNow
        yield* TestClock.adjust("3 seconds")
        return yield* Fiber.join(fiber)
      })

      expect(yield* download()).toBe("unavailable")
      expect(fetched).toHaveLength(1)
      // The 1 s pause starts when the download failed, not when it began three seconds earlier.
      yield* TestClock.adjust("900 millis")
      expect(yield* store.deviceSet(org, input, "5 seconds")).toBe("unavailable")
      expect(fetched).toHaveLength(1)
      yield* TestClock.adjust("100 millis")
      expect(yield* download()).toMatchObject({ revision: deviceRevision })
      expect(fetched).toHaveLength(2)

      // The set is held for five minutes from the end of its download.
      yield* TestClock.adjust("4 minutes")
      yield* TestClock.adjust("59 seconds")
      expect(yield* store.heldOrg(org)).toBe(deviceRevision)
      expect(yield* store.deviceSet(org, input, "5 seconds")).toMatchObject({ revision: deviceRevision })
      expect(fetched).toHaveLength(2)
      yield* TestClock.adjust("1 second")
      expect(yield* store.heldOrg(org)).toBe("none")
    }),
  )

  test("downloads a device set with a built-in entry in schema 2, and it hashes to the gateway's revision", async () => {
    const ssn = catalog.entries.find((entry) => entry.id === "us_ssn")!
    const rules = [
      deviceRules[0],
      {
        id: 12,
        title: "US Social Security numbers",
        countsTypedText: false,
        match: {
          kind: "built_in",
          catalogId: ssn.id,
          patterns: ssn.patterns,
          validator: ssn.validator,
          validatorVersion: 1,
        },
      },
    ]
    // The revision the gateway's compiler gives this set (jolliedu DataRuleSetRevision.test.ts).
    const revision = "0161a3b541dfbc6c"
    const http = gateway(() => json({ revision, schemaVersion: 2, rules, institution: "Northfield" }))
    const request = req("https://egress-device-set-built-in.invalid")
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const input = { session: deviceSession, revision, grant: "g" }

    const set = await Effect.runPromise(store.deviceSet(org, input, "1 second"))

    if (typeof set === "string") throw new Error(`device set ${set}`)
    expect(set.revision).toBe(revision)
    expect(firstHit(set, ["My SSN is 536-90-4399, please keep it."], [])?.id).toBe(12)
    expect(firstHit(set, ["My SSN is 000-90-4399, please keep it."], [])).toBeUndefined()
  })

  test("does not authorize a command subtask when the mode or credential is unavailable", async () => {
    const http = gateway(() => json({}, 404))
    const request = req("https://egress-delegation-unavailable.invalid")
    const signedIn = make({ request: () => Effect.succeed(request), http: http.layer })
    const signedOut = make({ request: () => Effect.succeed(undefined), http: http.layer })
    expect(await Effect.runPromise(Effect.flatMap(prepare(signedIn), (step) => step.readMode))).toBe("unknown")
    expect(await Effect.runPromise(Effect.flatMap(prepare(signedOut), (step) => step.readMode))).toBe("unknown")
    expect(http.fetched).toEqual(["/api/jollicode/egress/mode cs"])
  })

  test("a delayed policy answer and previously accepted rules stay with their original login", async () => {
    const first = req("https://egress-identity.invalid")
    const lookup = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const http = gateway(async () => {
      if (http.fetched.at(-1)?.includes("/mode")) {
        lookup.resolve()
        await release.promise
        return json({ mode: "off" })
      }
      return json(served(widened))
    })
    let active: GatewayRequest | undefined = first
    const store = make({ request: () => Effect.succeed(active), http: http.layer })
    const revision = revisionOf(widened)
    await Effect.runPromise(store.ensure(org, revision, "5 seconds"))
    const step = await Effect.runPromise(prepare(store))
    expect(step.rules.revision).toBe(revision)
    const pending = Effect.runPromise(step.readMode)
    await lookup.promise
    active = { ...first, identity: "student-b" }
    release.resolve()
    expect(await pending).toBe("unknown")
    expect(await Effect.runPromise(step.readMode)).toBe("unknown")
    for (const changed of [
      active,
      { ...first, origin: "https://other.invalid" },
      { ...first, tenantSlug: "other" },
      undefined,
    ]) {
      active = changed
      expect((await Effect.runPromise(current(store, org))).revision).toBe(bundled)
    }
    active = first
    expect((await Effect.runPromise(current(store, org))).revision).toBe(revision)
  })

  test("a new login never joins a rule fetch still running for the old login", async () => {
    const first = req("https://egress-switch.invalid")
    const second = { ...first, identity: "student-b" }
    let active = first
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const http = gateway(async () => {
      if (http.fetched.length === 1) {
        started.resolve()
        await release.promise
      }
      return json(served(widened))
    })
    const store = make({ request: () => Effect.succeed(active), http: http.layer })
    const revision = revisionOf(widened)
    const pending = Effect.runPromise(store.ensure(org, revision, "5 seconds"))
    await started.promise
    active = second
    try {
      expect(await Effect.runPromise(store.ensure(org, revision, "1 second"))).toMatchObject({ revision })
    } finally {
      release.resolve()
    }
    expect(await pending).toBe("unavailable")
    expect(http.fetched).toHaveLength(2)
    expect(await Effect.runPromise(cache.readEgressRulesCache({ ...first, scope: org }))).toBeUndefined()
    expect((await Effect.runPromise(cache.readEgressRulesCache({ ...second, scope: org })))?.revision).toBe(revision)
  })

  test("a clear fences pending rule fetches and cached modes for the same account", async () => {
    const request = req("https://egress-clear.invalid")
    const first = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    const second = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    const fetches = [first, second]
    const answer = served(widened)
    const http = gateway(async () => {
      if (http.fetched.at(-1)?.includes("/mode")) return json({ mode: "off" })
      const fetch = fetches.shift()
      if (!fetch) return json({}, 503)
      fetch.started.resolve()
      await fetch.release.promise
      return json(answer)
    })
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const step = await Effect.runPromise(prepare(store))
    expect(await Effect.runPromise(step.readMode)).toBe("off")

    const older = Effect.runPromise(store.ensure(org, answer.revision, "5 seconds"))
    try {
      await Promise.race([first.started.promise, older])
      await Effect.runPromise(makeCacheForTest(directory, owner).clearCatalogCache())
      expect(await Effect.runPromise(step.readMode)).toBe("unknown")

      const newer = Effect.runPromise(store.ensure(org, answer.revision, "5 seconds"))
      await Promise.race([second.started.promise, newer])
      expect(fetches).toHaveLength(0)
      first.release.resolve()
      expect(await older).toBe("unavailable")
      expect(await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org }))).toBeUndefined()
      expect((await Effect.runPromise(current(store, org))).revision).toBe(bundled)

      second.release.resolve()
      expect(await newer).toMatchObject({ revision: answer.revision })
      expect((await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org })))?.revision).toBe(
        answer.revision,
      )
      expect((await Effect.runPromise(current(store, org))).revision).toBe(answer.revision)

      await Effect.runPromise(cache.clearCatalogCache())
      expect((await Effect.runPromise(current(store, org))).revision).toBe(bundled)
    } finally {
      first.release.resolve()
      second.release.resolve()
    }
  })

  test("gives the pin read and the exact lookup after it each the caller's budget", async () => {
    const request = req("https://egress-two-budgets.invalid")
    // Each answer alone fits in the budget; both together do not.
    const http = gateway(async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 600))
      return json(url.searchParams.has("revision") ? served(widened) : served(schema1))
    })
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const revision = revisionOf(widened)
    expect(await Effect.runPromise(store.ensure(org, revision, "1 second"))).toMatchObject({ revision })
    expect(http.fetched).toHaveLength(2)
  })

  test("protected operations share one mode lookup for the step and recheck the active identity", async () => {
    const first = req("https://egress-deferred.invalid")
    let active = first
    const http = gateway(() => json({ mode: "shadow" }))
    const store = make({ request: () => Effect.succeed(active), http: http.layer })
    const step = await Effect.runPromise(prepare(store))
    expect(http.fetched).toEqual([])
    expect(await Effect.runPromise(Effect.all([step.readMode, step.readMode], { concurrency: 2 }))).toEqual([
      "shadow",
      "shadow",
    ])
    active = { ...first, identity: "student-b" }
    expect(await Effect.runPromise(step.readMode)).toBe("unknown")
    expect(http.fetched).toHaveLength(1)
  })

  test("loads the bundled table when nothing is cached", async () => {
    const http = gateway(() => json(served(widened)))
    const store = make({ request: () => Effect.succeed(req("https://egress-bundled.invalid")), http: http.layer })

    expect((await Effect.runPromise(current(store, undefined))).revision).toBe(bundled)
    expect((await Effect.runPromise(current(store, org))).revision).toBe(bundled)
    expect((await Effect.runPromise(current(store, undefined))).networkPrograms.has("curl")).toBe(true)
    expect(await Effect.runPromise(store.ensure(undefined, bundled, "1 second"))).toBe(
      await Effect.runPromise(current(store, undefined)),
    )
    expect(http.fetched).toEqual([])
  })

  test("fetches a new revision and self-checks it", async () => {
    const request = req("https://egress-fetch.invalid")
    const http = gateway(() => json(served(widened)))
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const revision = revisionOf(widened)

    expect(await Effect.runPromise(store.ensure(org, revision, "5 seconds"))).toBe(
      await Effect.runPromise(current(store, org)),
    )
    expect(http.fetched).toEqual([`/api/jollicode/egress/rules?schema=${SCHEMA_VERSION} cs`])
    expect((await Effect.runPromise(current(store, org))).revision).toBe(revision)
    expect((await Effect.runPromise(current(store, org))).networkPrograms.has("egress-store-test-tool")).toBe(true)
    // Each org keeps its own table.
    expect((await Effect.runPromise(current(store, undefined))).revision).toBe(bundled)
    // The same table is compiled once, and asked for again it is not fetched again.
    expect(await Effect.runPromise(current(store, org))).toBe(await Effect.runPromise(current(store, org)))
    expect(await Effect.runPromise(store.ensure(org, revision, "5 seconds"))).toBe(
      await Effect.runPromise(current(store, org)),
    )
    expect(http.fetched).toHaveLength(1)

    // A legacy cache that still passes the bundled vectors also starts offline.
    const cached = await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org }))
    expect(cached?.revision).toBe(revision)
    await writeFile(
      cache.egressRulesCachePath({ ...request, scope: org }),
      JSON.stringify({ ...cached, vectors: undefined }),
    )
    const next = gateway(() => json(served(widened)))
    const restarted = make({ request: () => Effect.succeed(request), http: next.layer })
    expect(await Effect.runPromise(restarted.ensure(org, revision, "5 seconds"))).toBe(
      await Effect.runPromise(current(restarted, org)),
    )
    expect((await Effect.runPromise(current(restarted, org))).revision).toBe(revision)
    expect(next.fetched).toEqual([])
  })

  test("an exact rollback lookup leaves the selected rules in memory and on disk, including after restart", async () => {
    const request = req("https://egress-exact-rollback.invalid")
    const selected = revisionOf(widened)
    const old = served(rollback.rules, { vectors: [] })
    const http = gateway((url) => json(url.searchParams.has("revision") ? old : served(widened, { vectors: [] })))
    const options = { request: () => Effect.succeed(request), http: http.layer }
    const store = make(options)

    expect(await Effect.runPromise(store.ensure(org, old.revision, "5 seconds"))).toMatchObject({
      revision: old.revision,
    })
    expect((await Effect.runPromise(prepare(store))).rules.revision).toBe(selected)
    expect((await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org })))?.revision).toBe(selected)
    expect(http.fetched).toEqual([
      `/api/jollicode/egress/rules?schema=${SCHEMA_VERSION} cs`,
      `/api/jollicode/egress/rules?schema=${SCHEMA_VERSION}&revision=${old.revision} cs`,
    ])
    const offline = gateway(() => json({}, 503))
    const restarted = make({ ...options, http: offline.layer })
    expect((await Effect.runPromise(prepare(restarted))).rules.revision).toBe(selected)
    expect(await Effect.runPromise(restarted.ensure(org, selected, "5 seconds"))).toMatchObject({ revision: selected })
    expect(offline.fetched).toHaveLength(0)
  })

  test("a schema-only response promotes the selected rollback even when a different revision was requested", async () => {
    const request = req("https://egress-pin-rolls-back.invalid")
    const previous = served(rollback.rules, { vectors: [] })
    const next = served(widened, { vectors: [] })
    let selected = next
    const http = gateway((url) => {
      if (!url.searchParams.has("revision")) return json(selected)
      return url.searchParams.get("revision") === previous.revision ? json(previous) : json({}, 404)
    })
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const ensure = (revision: string) => Effect.runPromise(store.ensure(org, revision, "1 second"))
    expect(await ensure(previous.revision)).toMatchObject({ revision: previous.revision })
    expect((await Effect.runPromise(current(store, org))).revision).toBe(next.revision)

    selected = previous
    expect(await ensure("0123456789abcdef")).toBe("unavailable")
    expect((await Effect.runPromise(prepare(store))).rules.revision).toBe(previous.revision)
    expect((await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org })))?.revision).toBe(
      previous.revision,
    )
  })

  describe.each([
    ["cached", rollback.rules],
    ["bundled", schema1],
  ] as const)("using a %s historical revision", (_label, oldRules) => {
    it.effect("returns the held version while one background lookup confirms a real rollback", () =>
      Effect.gen(function* () {
        const request = req(`https://egress-held-pin-${_label}.invalid`)
        const scoped = { ...request, scope: org }
        const old = served(oldRules, { vectors: [] })
        const selected = served(widened, { vectors: [] })
        const refresh = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const http = gateway(async (url) => {
          if (url.searchParams.has("revision")) return json(old)
          if (!changed) return json(selected)
          refresh.resolve()
          await release.promise
          return json(old)
        })
        let changed = false
        const store = make({ request: () => Effect.succeed(request), http: http.layer })
        yield* store.ensure(org, selected.revision, "1 second")
        expect(yield* store.ensure(org, old.revision, "1 second")).toMatchObject({ revision: old.revision })
        const requests = http.fetched.length
        changed = true
        yield* TestClock.adjust("6 seconds")
        const held = yield* Effect.all(
          Array.from({ length: 8 }, () => store.ensure(org, old.revision, "1 second")),
          {
            concurrency: "unbounded",
          },
        )
        try {
          expect(held.every((result) => result !== "unavailable" && result.revision === old.revision)).toBe(true)
          yield* Effect.promise(() => refresh.promise)
          expect(http.fetched).toHaveLength(requests + 1)
          expect((yield* current(store, org)).revision).toBe(selected.revision)
        } finally {
          release.resolve()
        }
        yield* Effect.promise(() =>
          settle(async () => (await Effect.runPromise(current(store, org))).revision === old.revision),
        )
        expect((yield* cache.readEgressRulesCache(scoped))?.revision).toBe(old.revision)
        expect((yield* prepare(store)).rules.revision).toBe(old.revision)
      }),
    )
  })

  test("a revision-only response can serve a step without becoming the initial default", async () => {
    const request = req("https://egress-exact-only.invalid")
    const old = served(rollback.rules, { vectors: [] })
    const http = gateway((url) => (url.searchParams.has("revision") ? json(old) : json({}, 503)))
    const store = make({ request: () => Effect.succeed(request), http: http.layer })

    expect(await Effect.runPromise(store.ensure(org, old.revision, "5 seconds"))).toMatchObject({
      revision: old.revision,
    })
    expect((await Effect.runPromise(current(store, org))).revision).toBe(bundled)
    expect(await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org }))).toBeUndefined()
  })

  test("rechecks a cached rollback with its own vectors after an offline restart", async () => {
    const request = req("https://egress-offline-rollback.invalid")
    const previous = served(
      { ...schema1, prefixedSecrets: schema1.prefixedSecrets.filter((pattern) => !pattern.source.includes("xox")) },
      { vectors: [vectors[0]!] },
    )
    const file = cache.egressRulesCachePath({ ...request, scope: org })
    const online = gateway(() => json(previous))
    const offline = gateway(() => json({}, 503))
    const restart = (gateway: typeof online) => {
      const store = make({ request: () => Effect.succeed(request), http: gateway.layer })
      return Effect.runPromise(store.ensure(org, previous.revision, "5 seconds"))
    }

    expect(await restart(online)).toMatchObject({ revision: previous.revision })
    expect(await restart(offline)).toMatchObject({ revision: previous.revision })
    expect(offline.fetched).toHaveLength(0)

    // A legacy file has no vectors and fails the current bundle's Slack prefix check. Refresh it once online.
    await writeFile(file, JSON.stringify({ schema: 1, ...previous, vectors: undefined }))
    expect(await restart(online)).toMatchObject({ revision: previous.revision })
    expect(online.fetched).toHaveLength(2)
    expect(await restart(offline)).toMatchObject({ revision: previous.revision })
    expect(offline.fetched).toHaveLength(0)

    // Always rerun the cached vectors and verify the table hash, even when the cache can be decoded.
    await writeFile(file, JSON.stringify({ schema: 1, ...previous, vectors: [failing(1)] }))
    expect(await restart(offline)).toBe("unavailable")
    await writeFile(file, JSON.stringify({ schema: 1, ...previous, rules: widened }))
    expect(await restart(offline)).toBe("unavailable")
    expect(offline.fetched.length).toBeGreaterThan(0)
  })

  test("migrates an engine 8 rollback cache offline using the shipped cases for that exact revision", async () => {
    const request = req("https://egress-offline-upgrade.invalid")
    const scoped = { ...request, scope: org }
    const file = cache.egressRulesCachePath(scoped)
    const { maxEngine, ...legacyCase } = vectors.find(
      (vector) => vector.name === "keeps distinct bash arguments separate",
    )!
    expect(maxEngine).toBe(8)
    // Engine 8 cached this expectation before the rollout added its upper version bound.
    const old = served(rollback.rules, { vectors: [legacyCase] })
    const credentials: string[] = []
    const restart = () =>
      make({
        localRequest: () => Effect.succeed(request),
        request: () =>
          Effect.sync(() => {
            credentials.push("renew")
            return undefined
          }),
      })

    await writeFile(file, JSON.stringify({ ...old, schema: 1 }))
    const store = restart()
    expect(await Effect.runPromise(store.ensure(org, bundled, "1 second"))).toMatchObject({ revision: bundled })
    expect(await Effect.runPromise(store.ensure(org, old.revision, "1 second"))).toMatchObject({
      revision: old.revision,
    })
    // The old writer did not distinguish the active pin from a table fetched for one historical step.
    expect((await Effect.runPromise(prepare(restart()))).rules.revision).toBe(bundled)
    const migrated = await Effect.runPromise(cache.readEgressRulesCache(scoped))
    expect(migrated?.engine).toBe(ENGINE_VERSION)
    expect(migrated?.pinned).toBe(false)
    expect(migrated?.vectors).toEqual(rollback.vectors ?? vectors)
    expect(credentials).toEqual([])

    // A cache already checked by this engine must still pass its own vectors.
    await writeFile(file, JSON.stringify({ ...old, schema: 1, engine: ENGINE_VERSION }))
    expect(await Effect.runPromise(restart().ensure(org, old.revision, "1 second"))).toBe("unavailable")
    // A legacy cache cannot borrow rollback cases for a different table or content hash.
    await writeFile(file, JSON.stringify({ ...old, schema: 1, rules: widened }))
    expect(await Effect.runPromise(restart().ensure(org, old.revision, "1 second"))).toBe("unavailable")
    const unknown = served(widened, { vectors: [failing(8)] })
    await writeFile(file, JSON.stringify({ ...unknown, schema: 1 }))
    expect(await Effect.runPromise(restart().ensure(org, unknown.revision, "1 second"))).toBe("unavailable")
  })

  test("upgrades an unfamiliar engine 8 revision offline with its own cases and the local engine 9 checks", async () => {
    const request = req("https://egress-legacy-third-revision.invalid")
    const scoped = { ...request, scope: org }
    const file = cache.egressRulesCachePath(scoped)
    const bounded = vectors.find((vector) => vector.name === "keeps distinct bash arguments separate")!
    const opaque = vectors.find((vector) => vector.expectUnchecked === true)!
    const custom = { ...vectors[0]!, name: "a case supplied only with this revision" }
    const { maxEngine, ...beforeBound } = bounded
    const { expectUnchecked, ...beforeUnchecked } = opaque
    expect(maxEngine).toBe(8)
    expect(expectUnchecked).toBe(true)
    // A case a later engine than 8 bounded, as a gateway served it to engine 8 before the bound.
    const { maxEngine: laterBound, ...beforeLaterBound } = vectors.find((vector) => vector.name === BOUNDED_AT_11)!
    expect(laterBound).toBe(11)
    const table = served(widened, { vectors: [beforeBound, beforeUnchecked, beforeLaterBound, custom] })
    expect([bundled, revisionOf(rollback.rules)]).not.toContain(table.revision)
    const renewals: string[] = []
    const restart = () =>
      make({
        localRequest: () => Effect.succeed(request),
        request: () =>
          Effect.sync(() => {
            renewals.push("renew")
            return undefined
          }),
      })
    const restore = () => Effect.runPromise(restart().ensure(org, table.revision, "1 second"))
    const save = (value: object) => writeFile(file, JSON.stringify({ schema: 1, ...value }))

    await save(table)
    expect(await restore()).toMatchObject({ revision: table.revision })
    const migrated = await Effect.runPromise(cache.readEgressRulesCache(scoped))
    expect(migrated?.engine).toBe(ENGINE_VERSION)
    expect(migrated?.pinned).toBe(false)
    expect(migrated?.vectors).toEqual([...vectors, custom])
    expect((await Effect.runPromise(prepare(restart()))).rules.revision).toBe(bundled)
    expect(await restore()).toMatchObject({ revision: table.revision })
    expect(renewals).toHaveLength(0)

    // A matching name cannot suppress a different revision-specific check.
    await save({ ...table, vectors: [{ ...failing(8), name: bounded.name }] })
    expect(await restore()).toBe("unavailable")
    // An unfamiliar engine 9 case may have lost an expectation the old engine never decoded.
    await save({ ...table, vectors: [{ ...beforeUnchecked, name: "newer unpublished assertion" }] })
    expect(await restore()).toBe("unavailable")
    // The file can never serve this engine, so it is dropped instead of being refused again on every start.
    expect(await Effect.runPromise(cache.readEgressRulesCache(scoped))).toBeUndefined()
    // An older minimum does not restore a missing unchecked outcome for an unfamiliar negative case.
    const negative = vectors.find(
      (test) =>
        test.outlet.tool === "bash" &&
        test.expectSecrets.length > 0 &&
        !test.expectMatched &&
        !test.expectUnchecked &&
        test.minEngine <= 8 &&
        (test.maxEngine === undefined || test.maxEngine >= ENGINE_VERSION),
    )!
    await save({
      ...table,
      vectors: [{ ...negative, name: "R3 negative with missing unchecked", minEngine: 8, maxEngine: ENGINE_VERSION }],
    })
    expect(await restore()).toBe("unavailable")
    // Engine 8 preserved an explicit maxEngine=7. Its absence cannot identify an obsolete case.
    const historical = vectors.find(
      (test) => test.maxEngine === 7 && !test.expectMatched && test.expectSecrets.length > 0,
    )!
    const { maxEngine: seven, ...noUpperBound } = historical
    expect(seven).toBe(7)
    await save({ ...table, vectors: [noUpperBound] })
    expect(await restore()).toBe("unavailable")
    await save({ ...table, rules: schema1 })
    expect(await restore()).toBe("unavailable")
    // Engine 9 must retain and recheck its own expectations on subsequent starts.
    await save({ ...table, engine: ENGINE_VERSION })
    expect(await restore()).toBe("unavailable")

    const tooWeak = served({ ...widened, prefixedSecrets: [] }, { vectors: [] })
    await save(tooWeak)
    expect(await Effect.runPromise(restart().ensure(org, tooWeak.revision, "1 second"))).toBe("unavailable")
  })

  test("accepts a table a gateway older than this engine serves without the bounds its cases gained since", async () => {
    const olderGateway = vectors.map((test) => (test.name === BOUNDED_AT_11 ? { ...test, maxEngine: undefined } : test))
    expect(olderGateway).not.toEqual(vectors)
    const http = gateway(() => json(served(widened, { vectors: olderGateway })))
    const request = req("https://egress-older-gateway.invalid")
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    expect(await Effect.runPromise(store.ensure(org, revisionOf(widened), "5 seconds"))).toMatchObject({
      revision: revisionOf(widened),
    })
    // The file it wrote holds the bound too, so the table still serves after a restart with the gateway unreachable.
    const offline = make({ localRequest: () => Effect.succeed(request), request: () => Effect.succeed(undefined) })
    expect((await Effect.runPromise(prepare(offline))).rules.revision).toBe(revisionOf(widened))
  })

  test("serves a table an earlier engine 9 or later cached, pin and all, once it passes this engine's self-check", async () => {
    const request = req("https://egress-earlier-engine.invalid")
    const scoped = { ...request, scope: org }
    const file = cache.egressRulesCachePath(scoped)
    const table = served(widened)
    const restart = () =>
      make({ localRequest: () => Effect.succeed(request), request: () => Effect.succeed(undefined) })
    const save = (engine: number, value: object) =>
      writeFile(file, JSON.stringify({ schema: 1, engine, pinned: true, ...value }))

    for (const engine of [9, ENGINE_VERSION - 1]) {
      await save(engine, table)
      expect((await Effect.runPromise(prepare(restart()))).rules.revision).toBe(table.revision)
    }
    // Engine 11 saved its cases before one it read gained its upper bound: the bundled case lends the bound.
    const servedEarlier = vectors.map((test) =>
      test.name === BOUNDED_AT_11 ? { ...test, maxEngine: undefined } : test,
    )
    expect(servedEarlier).not.toEqual(vectors)
    await save(11, { ...table, vectors: servedEarlier })
    expect(await Effect.runPromise(restart().ensure(org, table.revision, "1 second"))).toMatchObject({
      revision: table.revision,
    })
    // Only a case that is otherwise the bundled one takes its bound.
    const unbounded = vectors.find((test) => test.name === BOUNDED_AT_11)!
    await save(11, {
      ...table,
      vectors: [...vectors, { ...unbounded, maxEngine: undefined, askerTexts: ["a note the bundled case lacks"] }],
    })
    expect(await Effect.runPromise(restart().ensure(org, table.revision, "1 second"))).toBe("unavailable")
    await save(ENGINE_VERSION - 1, { ...table, vectors: [...vectors, failing(ENGINE_VERSION - 1)] })
    expect(await Effect.runPromise(restart().ensure(org, table.revision, "1 second"))).toBe("unavailable")
  })

  test("serves a table a newer engine cached, offline and never as the pin, after its own self-check", async () => {
    const request = req("https://egress-downgrade.invalid")
    const scoped = { ...request, scope: org }
    const file = cache.egressRulesCachePath(scoped)
    const table = served(widened, { vectors: [...vectors, failing(ENGINE_VERSION + 1)] })
    const restart = () =>
      make({ localRequest: () => Effect.succeed(request), request: () => Effect.succeed(undefined) })
    const save = (value: object) =>
      writeFile(file, JSON.stringify({ schema: 1, engine: ENGINE_VERSION + 1, pinned: true, ...value }))

    await save(table)
    expect(await Effect.runPromise(restart().ensure(org, table.revision, "1 second"))).toMatchObject({
      revision: table.revision,
    })
    expect((await Effect.runPromise(prepare(restart()))).rules.revision).toBe(bundled)
    // A case this engine supports still has to pass.
    await save({ ...table, vectors: [...vectors, failing(ENGINE_VERSION)] })
    expect(await Effect.runPromise(restart().ensure(org, table.revision, "1 second"))).toBe("unavailable")
  })

  it.effect("retains an accepted rule file across restarts and repeated use in a long-lived process", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00Z"))
      const request = req("https://egress-active-file.invalid")
      const http = gateway(() => json(served(widened)))
      const options = { request: () => Effect.succeed(request), http: http.layer }
      const file = cache.egressRulesCachePath({ ...request, scope: org })
      const revision = revisionOf(widened)
      const old = new Date("2020-01-01")
      yield* make(options).ensure(org, revision, "5 seconds")
      yield* Effect.promise(() => utimes(file, old, old))
      const restarted = make(options)
      yield* restarted.ensure(org, revision, "5 seconds")
      expect((yield* Effect.promise(() => stat(file))).mtimeMs).toBeGreaterThan(old.getTime())
      yield* Effect.promise(() => utimes(file, old, old))
      yield* TestClock.adjust("2 days")
      yield* restarted.ensure(org, revision, "5 seconds")
      expect((yield* Effect.promise(() => stat(file))).mtimeMs).toBeGreaterThan(old.getTime())
      expect(http.fetched).toHaveLength(1)
    }),
  )

  it.effect("recovers when a gateway corrects the vectors for the same revision", () =>
    Effect.gen(function* () {
      const request = req("https://egress-rejected.invalid")
      const invalid = served(widened, { vectors: [failing(1)] })
      const answers = [invalid, invalid, served(widened)]
      const http = gateway(() => json(answers.shift()))
      const store = make({ request: () => Effect.succeed(request), http: http.layer })
      const revision = revisionOf(widened)
      const ensure = store.ensure(undefined, revision, "5 seconds")

      expect(yield* ensure).toBe("unavailable")
      expect((yield* current(store, undefined)).revision).toBe(bundled)
      expect(yield* cache.readEgressRulesCache(request)).toBeUndefined()
      yield* TestClock.adjust("59 seconds")
      expect(yield* ensure).toBe("unavailable")
      expect(http.fetched).toHaveLength(1)
      yield* TestClock.adjust("1 second")
      expect(yield* ensure).toBe("unavailable")
      yield* TestClock.adjust("1 minute")
      expect(yield* ensure).toMatchObject({ revision })
      expect(http.fetched).toHaveLength(3)
      expect(http.reports).toEqual([{ kind: "guard_error", engine: ENGINE_VERSION, rules: revision }])
      expect((yield* cache.readEgressRulesCache(request))?.revision).toBe(revision)
    }),
  )

  test("keeps the two latest accepted revisions per org without changing the declared current revision", async () => {
    const request = req("https://egress-rollout.invalid")
    const next = { ...widened, networkPrograms: [...widened.networkPrograms, "fixture-two"] }
    const latest = { ...next, networkPrograms: [...next.networkPrograms, "fixture-three"] }
    const responses = [widened, next, latest]
    const http = gateway(() => json(served(responses.shift() ?? latest)))
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const ensure = (revision: string) => Effect.runPromise(store.ensure(org, revision, "5 seconds"))

    const first = await ensure(revisionOf(widened))
    const second = await ensure(revisionOf(next))
    expect(first).not.toBe("unavailable")
    expect(second).not.toBe("unavailable")
    expect(await ensure(revisionOf(widened))).toBe(first)
    expect(second).toBe(await Effect.runPromise(current(store, org)))
    expect(http.fetched).toHaveLength(2)
    const third = await ensure(revisionOf(latest))
    expect(await ensure(revisionOf(next))).toBe(second)
    expect(await ensure(bundled)).toEqual(expect.objectContaining({ revision: bundled }))
    expect(third).toBe(await Effect.runPromise(current(store, org)))
    expect(http.fetched).toHaveLength(3)
    expect(await ensure(revisionOf(widened))).toBe("unavailable")
    expect(await Effect.runPromise(store.ensure(undefined, revisionOf(next), "5 seconds"))).toBe("unavailable")
    expect(http.fetched).toHaveLength(7)
  })

  test("checks the exact rule layout on the wire and on disk, allowing extra response metadata", async () => {
    const request = req("https://egress-layout.invalid")
    const table = served(widened)
    const extended = { ...table, rules: { ...widened, assignment: { ...widened.assignment, fixtureOption: true } } }
    const http = gateway(() => json(extended))
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    expect(await Effect.runPromise(store.ensure(org, table.revision, "5 seconds"))).toBe("unavailable")
    expect((await Effect.runPromise(current(store, org))).revision).toBe(bundled)

    const valid = gateway(() => json({ ...table, fixtureMetadata: {} }))
    const restored = make({ request: () => Effect.succeed(request), http: valid.layer })
    expect(await Effect.runPromise(restored.ensure(org, table.revision, "5 seconds"))).toBe(
      await Effect.runPromise(current(restored, org)),
    )
    const file = cache.egressRulesCachePath({ ...request, scope: org })
    await writeFile(file, JSON.stringify({ schema: 1, ...extended }))
    expect(await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org }))).toBeUndefined()
    const restarted = make({ request: () => Effect.succeed(request), http: valid.layer })
    expect(await Effect.runPromise(restarted.ensure(org, table.revision, "5 seconds"))).toBe(
      await Effect.runPromise(current(restarted, org)),
    )
    expect(valid.fetched).toHaveLength(2)

    // Even the correctly named extended table needs a new schema. The already accepted revision stays usable.
    const added = served(extended.rules)
    const unsupported = make({ request: () => Effect.succeed(request), http: gateway(() => json(added)).layer })
    expect(await Effect.runPromise(unsupported.ensure(org, added.revision, "5 seconds"))).toBe("unavailable")
    expect(await Effect.runPromise(unsupported.ensure(org, table.revision, "5 seconds"))).toBe(
      await Effect.runPromise(current(unsupported, org)),
    )
  })

  test("rejects a table that does not compile or is not the revision it names", async () => {
    const badRegex: RuleData = { ...schema1, placeholder: { ...schema1.placeholder, flags: "g" } }
    const unnamed = gateway(() => json(served(widened, { revision: "0123456789abcdef" })))
    const uncompiled = gateway(() => json(served(badRegex)))
    const first = make({ request: () => Effect.succeed(req("https://egress-unnamed.invalid")), http: unnamed.layer })
    const second = make({
      request: () => Effect.succeed(req("https://egress-badregex.invalid")),
      http: uncompiled.layer,
    })

    expect(await Effect.runPromise(first.ensure(undefined, "0123456789abcdef", "5 seconds"))).toBe("unavailable")
    expect(await Effect.runPromise(second.ensure(undefined, revisionOf(badRegex), "5 seconds"))).toBe("unavailable")
    await settle(() => unnamed.reports.length > 0 && uncompiled.reports.length > 0)
    expect(unnamed.reports).toEqual([{ kind: "guard_error", engine: ENGINE_VERSION, rules: "0123456789abcdef" }])
    expect(uncompiled.reports).toEqual([{ kind: "guard_error", engine: ENGINE_VERSION, rules: revisionOf(badRegex) }])
  })

  test("reports a guard error once per rejected revision and scope", async () => {
    const http = gateway(() => json(served(widened, { vectors: [failing(1)] })))
    const store = make({ request: () => Effect.succeed(req("https://egress-report.invalid")), http: http.layer })
    const revision = revisionOf(widened)

    await Effect.runPromise(store.ensure(org, revision, "5 seconds"))
    await settle(() => http.reports.length > 0)
    await Effect.runPromise(store.ensure(org, revision, "5 seconds"))
    await Effect.runPromise(store.ensure(undefined, revision, "5 seconds"))
    await Bun.sleep(20)

    expect(http.reports).toEqual(Array(2).fill({ kind: "guard_error", engine: ENGINE_VERSION, rules: revision }))
  })

  test("skips vectors above its engine", async () => {
    const http = gateway(() => json(served(widened, { vectors: [...vectors, failing(ENGINE_VERSION + 1)] })))
    const store = make({ request: () => Effect.succeed(req("https://egress-engine.invalid")), http: http.layer })

    expect(await Effect.runPromise(store.ensure(undefined, revisionOf(widened), "5 seconds"))).toBe(
      await Effect.runPromise(current(store, undefined)),
    )
    await Bun.sleep(20)
    expect(http.reports).toEqual([])
  })

  it.effect("waits before retrying a revision it could not fetch", () =>
    Effect.gen(function* () {
      const request = req("https://egress-retry.invalid")
      const answers = [json({}, 404), json({}, 404), json(served(widened))]
      const http = gateway(() => answers.shift() ?? json({ code: "schema_not_served" }, 404))
      const store = make({ request: () => Effect.succeed(request), http: http.layer })
      const revision = revisionOf(widened)

      expect(yield* store.ensure(undefined, revision, "5 seconds")).toBe("unavailable")
      yield* TestClock.adjust("500 millis")
      expect(yield* store.ensure(undefined, revision, "5 seconds")).toBe("unavailable")
      expect(http.fetched).toHaveLength(2)
      yield* TestClock.adjust("500 millis")
      expect(yield* store.ensure(undefined, revision, "5 seconds")).toBe(yield* current(store, undefined))
      expect(http.fetched).toHaveLength(3)
      expect(http.reports).toEqual([])
    }),
  )

  it.effect("retries a different org or revision without waiting for the first failure's cooldown", () =>
    Effect.gen(function* () {
      const request = req("https://egress-retry-scope.invalid")
      const alternate = { ...schema1, networkPrograms: [...schema1.networkPrograms, "egress-store-alternate-tool"] }
      const answers = [json({}, 404), json({}, 404), json(served(widened)), json(served(alternate))]
      const http = gateway(() => answers.shift() ?? json({ code: "schema_not_served" }, 404))
      const store = make({ request: () => Effect.succeed(request), http: http.layer })
      const revision = revisionOf(widened)

      expect(yield* store.ensure(undefined, revision, "5 seconds")).toBe("unavailable")
      expect(yield* store.ensure(org, revision, "5 seconds")).toBe(yield* current(store, org))
      expect(yield* store.ensure(undefined, revisionOf(alternate), "5 seconds")).toBe(yield* current(store, undefined))
      expect(yield* store.ensure(undefined, revision, "5 seconds")).toBe("unavailable")
      expect(http.fetched).toHaveLength(4)
    }),
  )

  test("is unavailable when there is no credential", async () => {
    const http = gateway(() => json(served(widened)))
    const store = make({ request: () => Effect.succeed(undefined), http: http.layer })

    expect(await Effect.runPromise(store.ensure(undefined, revisionOf(widened), "5 seconds"))).toBe("unavailable")
    expect(http.fetched).toEqual([])
  })

  it.effect("waits before retrying when the gateway serves a different revision", () =>
    Effect.gen(function* () {
      const request = req("https://egress-other.invalid")
      const http = gateway(() => json(served(widened)))
      const store = make({ request: () => Effect.succeed(request), http: http.layer })
      const requested = "fedcba9876543210"
      const received = revisionOf(widened)

      expect(yield* store.ensure(undefined, requested, "5 seconds")).toBe("unavailable")
      expect((yield* current(store, undefined)).revision).toBe(received)
      expect(yield* store.ensure(undefined, received, "5 seconds")).toBe(yield* current(store, undefined))
      yield* TestClock.adjust("500 millis")
      expect(yield* store.ensure(undefined, requested, "5 seconds")).toBe("unavailable")
      expect(http.fetched).toHaveLength(2)
      yield* TestClock.adjust("500 millis")
      expect(yield* store.ensure(undefined, requested, "5 seconds")).toBe("unavailable")
      expect(http.fetched).toHaveLength(4)
      expect((yield* current(store, undefined)).revision).toBe(received)
    }),
  )

  test("shares one fetch between concurrent callers on the first lookup", async () => {
    const request = req("https://egress-first-shared.invalid")
    const http = gateway(() => json(served(widened)))
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const revision = revisionOf(widened)

    const results = await Effect.runPromise(
      Effect.all(
        Array.from({ length: 64 }, () => store.ensure(org, revision, "5 seconds")),
        {
          concurrency: "unbounded",
        },
      ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 10)),
    )

    expect(results).toEqual(Array(64).fill(await Effect.runPromise(current(store, org))))
    expect(http.fetched).toHaveLength(1)
  })

  test("returns each requested snapshot when the same org accepts concurrent revisions", async () => {
    const request = req("https://egress-concurrent-revisions.invalid")
    const alternate = { ...schema1, networkPrograms: [...schema1.networkPrograms, "egress-store-alternate-tool"] }
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const http = gateway(async () => {
      const rules = http.fetched.length === 1 ? widened : alternate
      started.resolve()
      if (http.fetched.length === 2) release.resolve()
      await release.promise
      return json(served(rules))
    })
    const store = make({ request: () => Effect.succeed(request), http: http.layer })

    const first = Effect.runPromise(store.ensure(org, revisionOf(widened), "5 seconds"))
    await started.promise
    const second = Effect.runPromise(store.ensure(org, revisionOf(alternate), "5 seconds"))
    const snapshots = await Promise.all([first, second])

    expect(snapshots).toEqual([
      expect.objectContaining({ revision: revisionOf(widened) }),
      expect.objectContaining({ revision: revisionOf(alternate) }),
    ])
    expect(http.fetched).toHaveLength(2)
    const cached = await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org }))
    expect(cached).toBeDefined()
    expect(cached?.revision).toBe((await Effect.runPromise(current(store, org))).revision)
  })

  test("a delayed pin response can serve its step without superseding a later pin lookup", async () => {
    const request = req("https://egress-racing-rollout.invalid")
    const newer = { ...widened, networkPrograms: [...widened.networkPrograms, "fixture-newer"] }
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const http = gateway(async () => {
      if (http.fetched.length > 1) return json(served(widened))
      started.resolve()
      await release.promise
      return json(served(newer))
    })
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const waiting = Effect.runPromise(store.ensure(org, revisionOf(widened), "5 seconds"))
    await started.promise
    try {
      expect(await Effect.runPromise(store.ensure(org, "0123456789abcdef", "5 seconds"))).toBe("unavailable")
      expect((await Effect.runPromise(current(store, org))).revision).toBe(revisionOf(widened))
    } finally {
      release.resolve()
    }
    expect(await waiting).toEqual(expect.objectContaining({ revision: revisionOf(widened) }))
    expect((await Effect.runPromise(current(store, org))).revision).toBe(revisionOf(widened))
    expect((await Effect.runPromise(cache.readEgressRulesCache({ ...request, scope: org })))?.revision).toBe(
      revisionOf(widened),
    )
  })

  test("fetches for another org while a request is in progress", async () => {
    const request = req("https://egress-parallel.invalid")
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const http = gateway(async () => {
      if (http.fetched.length === 1) {
        started.resolve()
        await release.promise
      }
      return json(served(widened))
    })
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const revision = revisionOf(widened)

    const first = Effect.runPromise(store.ensure(undefined, revision, "5 seconds"))
    await started.promise
    try {
      expect(await Effect.runPromise(store.ensure(org, revision, "1 second"))).toBe(
        await Effect.runPromise(current(store, org)),
      )
    } finally {
      release.resolve()
    }
    expect(await first).toBe(await Effect.runPromise(current(store, undefined)))
    expect(http.fetched).toHaveLength(2)
  })

  test("keeps the shared fetch running when a caller times out", async () => {
    const request = req("https://egress-shared.invalid")
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const http = gateway(async () => {
      started.resolve()
      await release.promise
      return json(served(widened))
    })
    const store = make({ request: () => Effect.succeed(request), http: http.layer })
    const revision = revisionOf(widened)

    const early = Effect.runPromise(store.ensure(undefined, revision, "20 millis"))
    await started.promise
    const waiting = Promise.all([
      Effect.runPromise(store.ensure(undefined, revision, "5 seconds")),
      Effect.runPromise(store.ensure(undefined, revision, "5 seconds")),
    ])

    const timedOut = await early
    release.resolve()
    expect(timedOut).toBe("unavailable")
    expect(await waiting).toEqual([
      await Effect.runPromise(current(store, undefined)),
      await Effect.runPromise(current(store, undefined)),
    ])
    expect(http.fetched).toHaveLength(1)
  })
})
