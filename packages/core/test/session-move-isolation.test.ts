import { expect } from "bun:test"
import { Context, Deferred, Effect, Fiber, Layer, PlatformError, Stream } from "effect"
import path from "node:path"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance"
import { Isolation } from "@opencode/core/isolation"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionConstraints } from "@opencode/core/permission/constraints"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { WritableRoots } from "@opencode/core/writable-roots"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const fixture = Effect.fnUntraced(function* (interactive: boolean, denyDestination = false) {
  const temporary = yield* tmpdirScoped()
  const source = AbsolutePath.make(path.join(temporary.path, "source"))
  const destination = AbsolutePath.make(path.join(temporary.path, "destination"))
  const context = yield* Layer.build(
    AppNodeBuilder.build(
      LayerNode.group([
        Session.node,
        SessionExecution.node,
        SessionInbox.node,
        Instance.node,
        LocationServiceMap.node,
        Bus.node,
        FSUtil.node,
      ]),
      [
        Isolation.node.replace(Isolation.testLayer(true)),
        ...(denyDestination
          ? [
              FSUtil.node.replace(
                FSUtil.node.mapLayer((base) =>
                  Layer.effect(
                    FSUtil.Service,
                    Effect.map(FSUtil.Service, (fs) => ({
                      ...fs,
                      realPath: (file: string) =>
                        file === destination
                          ? Effect.fail(
                              PlatformError.systemError({
                                _tag: "PermissionDenied",
                                module: "FileSystem",
                                method: "realPath",
                                pathOrDescriptor: file,
                              }),
                            )
                          : fs.realPath(file),
                    })),
                  ).pipe(Layer.provide(base)),
                ),
              ),
            ]
          : []),
        Config.node.replace(Config.testLayer()),
        PermissionConstraints.confirmationChannelNode.replace(
          Layer.succeed(PermissionConstraints.ConfirmationChannel, interactive),
        ),
        Global.node.replace(
          Global.layerWith({
            home: path.join(temporary.path, "home"),
            data: path.join(temporary.path, "data"),
            config: path.join(temporary.path, "config"),
            state: path.join(temporary.path, "state"),
            cache: path.join(temporary.path, "cache"),
            tmp: path.join(temporary.path, "tmp"),
          }),
        ),
        offlineModels,
      ],
    ),
  )
  const fs = Context.get(context, FSUtil.Service)
  yield* fs.makeDirectory(source)
  yield* fs.makeDirectory(destination)
  const sessions = Context.get(context, Session.Service)
  const session = yield* sessions.create({
    location: Location.Ref.make({ directory: source }),
    agent: Agent.ID.make("build"),
  })
  const instances = Context.get(context, Instance.Service)
  const services = yield* Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
      }),
    )
    return { permission: yield* Permission.Service, roots: yield* WritableRoots.Service }
  }).pipe(instances.provide(session))
  return { source, destination, context, sessions, session, instances, ...services }
})

it.live("requires a single trusted confirmation before opening an external move destination", () =>
  Effect.gen(function* () {
    const input = yield* fixture(true)
    const bus = Context.get(input.context, Bus.Service)
    const locations = Context.get(input.context, LocationServiceMap.Service)
    const execution = Context.get(input.context, SessionExecution.Service)
    const asked = yield* Deferred.make<Permission.Request>()
    yield* bus.subscribe(Permission.Event.Asked).pipe(
      Stream.runForEach((event) =>
        event.data.sessionID === input.session.id
          ? Deferred.succeed(asked, event.data).pipe(Effect.asVoid)
          : Effect.void,
      ),
      Effect.forkChild({ startImmediately: true }),
    )
    const moving = yield* input.sessions
      .move({ sessionID: input.session.id, directory: input.destination })
      .pipe(Effect.forkChild({ startImmediately: true }))
    const request = yield* Deferred.await(asked)
    expect(request.action).toBe("session.move")
    expect(request.experimental?.confirmation).toBe("required")
    expect(request.save).toBeUndefined()
    expect(yield* locations.has(Location.Ref.make({ directory: input.destination }))).toBe(false)
    for (const reply of ["once", "always"] as const)
      expect(yield* input.permission.reply({ requestID: request.id, reply }).pipe(Effect.flip)).toBeInstanceOf(
        Permission.ConfirmationRequiredError,
      )
    const interaction = yield* input.permission.interaction(request.id)
    yield* interaction.approve
    yield* Fiber.join(moving)
    yield* execution.awaitIdle(input.session.id)
    const moved = yield* input.sessions.get(input.session.id)
    expect(moved.location.directory).toBe(input.destination)
    expect(yield* input.roots.contains(path.join(input.source, "file"), input.session.id)).toBe(true)
    expect(yield* input.roots.contains(path.join(input.destination, "file"), input.session.id)).toBe(false)
    expect(yield* interaction.approve.pipe(Effect.flip)).toBeInstanceOf(Permission.NotFoundError)
    yield* input.sessions.prompt({ sessionID: input.session.id, text: "Fork this preserved history", resume: false })
    const inbox = Context.get(input.context, SessionInbox.Service)
    yield* inbox.promote(input.session.id, "input")
    const forked = yield* input.sessions.fork({ sessionID: input.session.id })
    yield* input.sessions.remove(input.session.id)
    const forkRoots = yield* WritableRoots.Service.pipe(input.instances.provide(forked))
    expect(yield* forkRoots.contains(path.join(input.source, "file"), forked.id)).toBe(true)
    expect(yield* forkRoots.contains(path.join(input.destination, "file"), forked.id)).toBe(false)
  }),
)

it.live("refuses external session moves without a local confirmation channel", () =>
  Effect.gen(function* () {
    const input = yield* fixture(false)
    const failure = yield* input.sessions
      .move({ sessionID: input.session.id, directory: input.destination })
      .pipe(Effect.flip)
    expect(failure).toBeInstanceOf(Session.DestinationUnavailableError)
    expect(failure.message).toContain("local interactive client")
    expect((yield* input.sessions.get(input.session.id)).location.directory).toBe(input.source)
    expect(yield* input.sessions.inbox(input.session.id)).toEqual([])
    const repeated = yield* input.sessions.create({
      id: input.session.id,
      location: Location.Ref.make({ directory: input.destination }),
    })
    expect(repeated.location.directory).toBe(input.source)
    expect(yield* input.roots.contains(path.join(input.destination, "file"), repeated.id)).toBe(false)
    const locations = Context.get(input.context, LocationServiceMap.Service)
    expect(yield* locations.has(Location.Ref.make({ directory: input.destination }))).toBe(false)
  }),
)

it.live("reports an unverifiable move destination as unavailable", () =>
  Effect.gen(function* () {
    const input = yield* fixture(true, true)
    const denied = yield* input.sessions
      .move({ sessionID: input.session.id, directory: input.destination })
      .pipe(Effect.flip)
    expect(denied).toBeInstanceOf(Session.DestinationUnavailableError)
    expect(denied.message).toContain("could not verify this path")
    expect(yield* input.sessions.inbox(input.session.id)).toEqual([])
  }),
)
