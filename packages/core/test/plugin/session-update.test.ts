import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { KV } from "@opencode/core/kv"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { JolliSessionOpen } from "@opencode/core/plugin/jolli/session-open"
import { Session } from "@opencode/core/session"
import { Effect, Stream } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const it = testEffect(makePluginTestLayer(undefined, undefined, [Bus.node.replace(Bus.configured({ persist: true }))]))

it.live("plugins reject late course bindings without changing the title, metadata or event sequence", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const kv = yield* KV.Service
    const context = yield* PluginHost.make(plugins, "test")
    const session = yield* context.session.create({ title: "Original title", metadata: { source: "created" } })
    yield* JolliSessionOpen.write(kv, session.id)
    const log = yield* bus.log({ aggregateID: session.id }).pipe(Stream.runCollect)
    expect(log.some((event) => !Bus.isSynced(event))).toBe(true)
    expect(log.at(-1)).toMatchObject({ type: "log.synced", seq: expect.any(Number) })

    expect(
      yield* context.session
        .update({
          sessionID: session.id,
          title: "Rejected title",
          metadata: { jolli: { courseId: "school:course:7", assistantId: "school:course:8" } },
        })
        .pipe(Effect.flip),
    ).toBeInstanceOf(Session.MetadataConflictError)
    expect(yield* sessions.get(session.id)).toEqual(session)
    expect(yield* bus.log({ aggregateID: session.id }).pipe(Stream.runCollect)).toEqual(log)
  }),
)

it.live("plugins archive sessions through session.update", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const context = yield* PluginHost.make(plugins, "test")
    const session = yield* context.session.create()

    yield* context.session.update({ sessionID: session.id, archived: true })
    const archived = yield* sessions.get(session.id)
    expect(archived.time.archived).toBeDefined()

    yield* context.session.update({ sessionID: session.id, title: "still archived" })
    expect((yield* sessions.get(session.id)).time.archived).toEqual(archived.time.archived)
  }),
)

it.live("plugins unarchive sessions through session.update", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const context = yield* PluginHost.make(plugins, "test")
    const session = yield* context.session.create()
    yield* sessions.archive(session.id)

    yield* context.session.update({ sessionID: session.id, archived: false })
    expect((yield* sessions.get(session.id)).time.archived).toBeUndefined()
  }),
)
