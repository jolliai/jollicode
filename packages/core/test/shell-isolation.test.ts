import { describe, expect } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Context, Effect, Exit, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Isolation } from "@opencode/core/isolation"
import { Location } from "@opencode/core/location"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Shell } from "@opencode/core/shell"
import { Session } from "@opencode/schema/session"
import { ID } from "@opencode/schema/shell"
import { Global } from "@opencode/util/global"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"
import { tempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(tempGlobalLayer)

const world = Effect.fn(function* () {
  const daemon = yield* fakeDaemon()
  const global = yield* Global.Service
  const place = location(Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) }))
  const context = yield* Layer.build(
    AppNodeBuilder.build(PersistentPty.configured(daemon.options), [
      Global.node.replace(Layer.succeed(Global.Service, global)),
    ]),
  )
  const pty = Context.get(context, PersistentPty.Service)
  const start = (active: boolean) =>
    Layer.build(
      AppNodeBuilder.build(Shell.daemonNode, [
        Global.node.replace(Layer.succeed(Global.Service, global)),
        PersistentPty.node.replace(Layer.succeed(PersistentPty.Service, pty)),
        Isolation.node.replace(Isolation.testLayer(active)),
      ]),
    ).pipe(Effect.map((context) => Context.get(context, Shell.Daemon)))
  const createPipe = Effect.fn(function* (input: { otherLocation?: boolean; unknownMetadata?: boolean } = {}) {
    const id = ID.create()
    yield* Effect.promise(() => mkdir(path.join(global.data, Shell.DIRECTORY, place.project.id), { recursive: true }))
    return yield* pty
      .createPipe({
        program: "fixture-shell",
        args: ["fixture-command"],
        cwd: place.directory,
        env: {},
        groupID: place.project.id,
        outputPath: path.join(global.data, Shell.DIRECTORY, place.project.id, `${id}.out`),
        metadata: input.unknownMetadata
          ? { previousVersion: true }
          : {
              id,
              command: "fixture-command",
              shell: "fixture-shell",
              location: { directory: input.otherLocation ? path.dirname(place.directory) : place.directory },
              metadata: { background: true },
            },
      })
      .pipe(Effect.map((pipe) => ({ ...pipe, shellID: id })))
  })
  return { daemon, pty, place, start, createPipe }
})

describe("Shell isolation startup", () => {
  it.live("ends inherited command pipes before recovering any Location and preserves user terminals and output", () =>
    Effect.gen(function* () {
      const env = yield* world()
      const running = yield* env.createPipe()
      const elsewhere = yield* env.createPipe({ otherLocation: true })
      const unknown = yield* env.createPipe({ unknownMetadata: true })
      const finished = yield* env.createPipe()
      env.daemon.output(running.id, "previous output\n")
      env.daemon.exit(finished.id, 0)
      const terminal = yield* env.pty.create(Session.ID.make("ses_student"), {
        cwd: env.place.directory,
        command: "fixture-terminal",
        args: [],
        title: "Student terminal",
        env: {},
      })

      const server = yield* env.start(true)

      expect(yield* env.pty.listPipes()).toEqual([])
      expect((yield* env.pty.list()).map((item) => item.id)).toEqual([terminal.id])
      expect(env.daemon.requests.filter((request) => request.op === "terminate").map((request) => request.id)).toEqual([
        running.id,
        elsewhere.id,
        unknown.id,
        finished.id,
      ])
      expect(yield* Effect.promise(() => Bun.file(running.outputPath).text())).toBe("previous output\n")
      expect((yield* server.at(env.place)).list()).toEqual([])
    }),
  )

  it.live("keeps ordinary server restart recovery when isolation is off", () =>
    Effect.gen(function* () {
      const env = yield* world()
      const previous = yield* env.createPipe()
      const server = yield* env.start(false)
      const recovered = yield* server.at(env.place)

      expect(recovered.list().map((run) => run.info.id)).toEqual([previous.shellID])
      expect(env.daemon.requests.filter((request) => request.op === "terminate")).toEqual([])
      expect((yield* env.pty.getPipe(previous.id)).lifecycle.status).toBe("running")
    }),
  )

  it.live("does not repeat startup cleanup when a Location opens again", () =>
    Effect.gen(function* () {
      const env = yield* world()
      const server = yield* env.start(true)
      const current = yield* env.createPipe()
      const first = yield* server.at(env.place)
      const reopened = yield* server.at(env.place)

      expect(reopened).toBe(first)
      expect(reopened.list().map((run) => run.info.id)).toEqual([current.shellID])
      expect((yield* env.pty.getPipe(current.id)).lifecycle.status).toBe("running")
      expect(env.daemon.requests.filter((request) => request.op === "terminate")).toEqual([])
    }),
  )

  it.live("starts when an inherited pipe disappears before it is terminated", () =>
    Effect.gen(function* () {
      const env = yield* world()
      const vanished = yield* env.createPipe()
      const running = yield* env.createPipe()
      env.daemon.vanishOnTerminate.add(vanished.id)

      yield* env.start(true)

      expect(yield* env.pty.listPipes()).toEqual([])
      expect(env.daemon.requests.filter((request) => request.op === "terminate").map((request) => request.id)).toEqual([
        vanished.id,
        running.id,
      ])
    }),
  )

  it.live("fails startup when an unregistered inherited pipe cannot be stopped", () =>
    Effect.gen(function* () {
      const env = yield* world()
      const previous = yield* env.createPipe()
      env.daemon.failStop.add(previous.id)

      expect(Exit.isFailure(yield* env.start(true).pipe(Effect.exit))).toBe(true)
      expect(yield* env.pty.listPipes()).toEqual([])
    }),
  )

  it.live("fails startup when an inherited command cannot be terminated", () =>
    Effect.gen(function* () {
      const env = yield* world()
      const previous = yield* env.createPipe()
      env.daemon.failTerminate.add(`pty_persistent_${previous.id}`)

      expect(Exit.isFailure(yield* env.start(true).pipe(Effect.exit))).toBe(true)
      expect((yield* env.pty.getPipe(previous.id)).lifecycle.status).toBe("running")
    }),
  )
})
