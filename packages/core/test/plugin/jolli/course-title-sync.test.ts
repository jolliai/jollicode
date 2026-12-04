import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { JolliAuth } from "@opencode/core/plugin/jolli/auth"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import { JolliCourseTitle } from "@opencode/core/plugin/jolli/course-title"
import { Session } from "@opencode/core/session"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { Event } from "@opencode/schema/event"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Context, Deferred, Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { scopedRequest } from "../../../src/plugin/jolli/api.js"
import { testEffect } from "../../lib/effect.js"
import { makePluginTestLayer } from "../fixture.js"

const binding = { courseId: "shared:math:7", assistantId: "shared:math:8" }
const identity = {
  generation: "title-tests",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  cacheIdentity: "student",
  connection: { type: "credential", id: Credential.ID.make("cred_titles"), label: "Student", method: "oauth" },
  source: "stored",
} as const
const auth = JolliAuth.Service.of({
  current: () => Effect.succeed(identity),
  assertCurrent: () => Effect.void,
  request: (scope) =>
    Effect.succeed({
      identity,
      request: scopedRequest({ origin: identity.tenant, token: "fixture", identity: identity.cacheIdentity }, scope),
    }),
  localRequest: () => Effect.succeed(undefined),
  refused: () => Effect.succeed(undefined),
  refresh: Effect.succeed,
})
const decodeTitle = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ title: Schema.String })))
const writes: Array<{ title: string; org: string | undefined }> = []
let onWrite = (_title: string): Effect.Effect<void> => Effect.void
const http = HttpClient.make((request) =>
  Effect.gen(function* () {
    if (request.method === "PATCH" && request.body._tag === "Uint8Array") {
      const decoded = decodeTitle(new TextDecoder().decode(request.body.body))
      if (decoded._tag === "Some") {
        writes.push({ title: decoded.value.title, org: request.headers["x-org-slug"] })
        yield* onWrite(decoded.value.title)
      }
    }
    return HttpClientResponse.fromWeb(request, Response.json({}))
  }),
)
const it = testEffect(
  makePluginTestLayer(undefined, undefined, [
    Flag.node.replace(Flag.testLayer([], { overrides: "jolli_login,jolli_session" })),
    JolliAuth.node.replace(Layer.succeed(JolliAuth.Service, auth)),
    httpClient.replace(Layer.succeed(HttpClient.HttpClient, http)),
  ]),
)

const course = Effect.fnUntraced(function* () {
  writes.length = 0
  onWrite = () => Effect.void
  const location = yield* Location.Service
  const sessions = yield* Session.Service
  const owners = yield* JolliCourseOwner.Service
  const titles = yield* JolliCourseTitle.Service
  const inbox = yield* SessionInbox.Service
  const session = yield* sessions.create({ location: { directory: location.directory }, metadata: { jolli: binding } })
  expect(yield* owners.allows(session.id, identity, true)).toBe(true)
  const id = SessionMessage.ID.create()
  yield* SessionAdmission.withOrigin(
    "interactive",
    id,
    inbox.admit({
      sessionID: session.id,
      id,
      item: { type: "user", payload: { text: "First question" }, delivery: "steer" },
    }),
  )
  yield* inbox.promote(session.id, "input")
  const sources = yield* SessionAdmission.snapshot(session.id)
  const sequence = sources[0]?.sequence
  if (sequence === undefined) return yield* Effect.die("Missing fixture admission")
  const accept = yield* titles.confirmation(session.id, identity, binding, sequence)
  return { titles, sessions, session, accept }
})

it.live("syncs committed native renames in order and does not send a replayed rename", () =>
  Effect.gen(function* () {
    const { sessions, session, titles, accept } = yield* course()
    const rename = (title: string) => sessions.rename({ sessionID: session.id, title })
    yield* rename("Before acceptance")
    expect(writes).toEqual([])
    yield* accept
    yield* titles.sync({ session, title: "Before acceptance", identity, enabled: Effect.succeed(true) })

    const first = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const latest = yield* Deferred.make<void>()
    onWrite = (title) => {
      if (title === "First rename")
        return Deferred.succeed(first, undefined).pipe(Effect.andThen(Deferred.await(release)))
      if (title === "Latest rename") return Deferred.succeed(latest, undefined).pipe(Effect.asVoid)
      return Effect.void
    }
    yield* rename("First rename")
    yield* Deferred.await(first)
    yield* rename("Intermediate rename")
    yield* rename("Latest rename")
    expect((yield* sessions.get(session.id)).title).toBe("Latest rename")
    expect(writes.map((write) => write.title)).toEqual(["Before acceptance", "First rename"])
    yield* Deferred.succeed(release, undefined)
    yield* Deferred.await(latest)
    expect(writes).toEqual([
      { title: "Before acceptance", org: "math" },
      { title: "First rename", org: "math" },
      { title: "Latest rename", org: "math" },
    ])

    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    yield* bus.replay(
      {
        id: Event.ID.create(),
        aggregateID: session.id,
        seq: (yield* Bus.latestSequence(db, session.id)) + 1,
        type: Bus.versionedType(SessionEvent.Renamed.type, SessionEvent.Renamed.durable.version),
        data: { sessionID: session.id, title: "From history" },
      },
      { publish: true },
    )
    expect((yield* sessions.get(session.id)).title).toBe("From history")
    expect(writes).toHaveLength(3)
  }),
)

it.live("restores confirmed title eligibility across service reloads and rejects an unproved replacement session", () =>
  Effect.gen(function* () {
    const { sessions, session, titles, accept } = yield* course()
    yield* accept
    const reloaded = Context.get(yield* Layer.build(Layer.fresh(JolliCourseTitle.layer)), JolliCourseTitle.Service)
    expect(reloaded).not.toBe(titles)
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Renamed, { sessionID: session.id, title: "After reload" })
    yield* reloaded.sync({
      session,
      title: "After reload",
      identity: { ...identity, generation: "new-account", cacheIdentity: "other-student" },
      enabled: Effect.succeed(true),
    })
    yield* reloaded.sync({ session, title: "After reload", identity, enabled: Effect.succeed(false) })
    expect(writes).toEqual([])
    yield* reloaded.sync({ session, title: "After reload", identity, enabled: Effect.succeed(true) })
    expect(writes).toEqual([{ title: "After reload", org: "math" }])

    yield* sessions.remove(session.id)
    const replacement = yield* sessions.create({
      id: session.id,
      location: session.location,
      title: "Replacement",
      metadata: { jolli: binding },
    })
    yield* reloaded.sync({ session: replacement, title: "Replacement", identity, enabled: Effect.succeed(true) })
    expect(writes).toHaveLength(1)
  }),
)
