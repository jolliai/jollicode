import { expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
import { FileWrite } from "@opencode/core/file-write"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedFile } from "@opencode/core/isolation/file"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionConstraints } from "@opencode/core/permission/constraints"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { toolIdentity } from "./lib/tool"
import { it } from "./lib/effect"

const fixture = Effect.fnUntraced(function* (interactive = false) {
  const temporary = yield* tmpdirScoped()
  const directory = AbsolutePath.make(path.join(temporary.path, "project"))
  yield* Effect.promise(() => Bun.write(path.join(directory, "ordinary.txt"), "ordinary"))
  const context = yield* Layer.build(
    AppNodeBuilder.build(
      LayerNode.group([
        Permission.node,
        FileAccess.node,
        FileWrite.node,
        Database.node,
        Agent.node,
        Bus.node,
        Global.node,
        Session.node,
      ]),
      [
        Isolation.node.replace(Isolation.testLayer(true)),
        Config.node.replace(Config.testLayer()),
        Location.node.replace(Layer.succeed(Location.Service, location({ directory }))),
        Global.node.replace(
          Global.layerWith({
            home: path.join(temporary.path, "home"),
            data: path.join(temporary.path, "data"),
            cache: path.join(temporary.path, "cache"),
            config: path.join(temporary.path, "config"),
            state: path.join(temporary.path, "state"),
            tmp: path.join(temporary.path, "tmp"),
          }),
        ),
        PermissionConstraints.confirmationChannelNode.replace(
          Layer.succeed(PermissionConstraints.ConfirmationChannel, interactive),
        ),
        offlineModels,
      ],
    ),
  )
  const agents = Context.get(context, Agent.Service)
  const sessions = Context.get(context, Session.Service)
  const session = yield* sessions.create({ location: Location.Ref.make({ directory }), agent: toolIdentity.agent })
  const invocation = { ...toolIdentity, sessionID: session.id, id: Tool.CallID.make("call-file-isolation") }
  yield* agents.transform((editor) =>
    editor.update(invocation.agent, (agent) => {
      agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
    }),
  )
  return {
    invocation,
    directory,
    outside: path.join(temporary.path, "outside.txt"),
    global: Context.get(context, Global.Service),
    access: Context.get(context, FileAccess.Service),
    writes: Context.get(context, FileWrite.Service),
    permission: Context.get(context, Permission.Service),
    bus: Context.get(context, Bus.Service),
    agents,
  }
})

it.live("does not replace a conflicting inherited write boundary", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const target = yield* input.writes.target("ordinary.txt", input.invocation)
    const failure = yield* input.writes
      .withBoundary([target])(Effect.void)
      .pipe(Effect.provideService(ProtectedFile.Expected, new Map([[target.absolute, input.outside]])), Effect.flip)
    expect(String(failure.cause)).toContain("conflicts with an existing boundary")
    expect(yield* Effect.promise(() => Bun.file(target.absolute).text())).toBe("ordinary")
  }),
)

// Windows keeps the old spelling usable after a case-only rename; verify the active write boundary keeps its pin.
if (process.platform === "win32")
  it.live("commits an approved file after a case-only rename in the same physical parent", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const target = yield* input.writes.target("ordinary.txt", input.invocation)
      yield* input.writes.authorize(target, input.invocation)
      const renamed = path.join(input.directory, "Ordinary.txt")
      yield* Effect.promise(() => fs.rename(target.absolute, renamed))
      yield* input.writes.commit(target, "after case rename")
      expect(yield* Effect.promise(() => fs.readFile(renamed, "utf8"))).toBe("after case rename")
      expect(yield* Effect.promise(() => fs.readdir(input.directory))).toContain("Ordinary.txt")
      expect(yield* input.permission.list()).toEqual([])
    }),
  )

// Creating file symlinks can require elevated privileges on Windows.
if (process.platform !== "win32")
  it.live("refuses an ordinary outside destination substituted while approval is pending", () =>
    Effect.gen(function* () {
      const input = yield* fixture(true)
      const original = path.join(input.directory, "ordinary.txt")
      const alias = path.join(input.directory, "alias.txt")
      yield* Effect.promise(async () => {
        await Bun.write(input.outside, "outside original")
        await fs.symlink(original, alias)
      })
      yield* input.agents.transform((editor) =>
        editor.update(input.invocation.agent, (agent) => {
          agent.permissions = [{ action: "*", resource: "*", effect: "ask" }]
        }),
      )
      const asked = yield* Deferred.make<Permission.Request>()
      const watching = yield* input.bus.subscribe(Permission.Event.Asked).pipe(
        Stream.runForEach((event) =>
          event.data.action === "edit" ? Deferred.succeed(asked, event.data).pipe(Effect.asVoid) : Effect.void,
        ),
        Effect.forkChild({ startImmediately: true }),
      )
      const writing = yield* input.writes
        .write({ path: alias, content: "replaced" }, input.invocation)
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      const request = yield* Deferred.await(asked)
      yield* Effect.promise(async () => {
        await fs.unlink(alias)
        await fs.symlink(input.outside, alias)
      })
      yield* input.permission.reply({ requestID: request.id, reply: "once" })
      expect(Exit.isFailure(yield* Fiber.join(writing))).toBe(true)
      yield* Fiber.interrupt(watching)
      expect(yield* Effect.promise(() => Bun.file(original).text())).toBe("ordinary")
      expect(yield* Effect.promise(() => Bun.file(input.outside).text())).toBe("outside original")
    }),
  )

it.live("rejects secret reads and readonly writes before creating an approval or reading an edit preview", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const secret = path.join(input.global.data, "account.db")
    const config = path.join(input.global.config, "jollicode.json")
    yield* Effect.promise(() => Bun.write(secret, "synthetic-token"))
    yield* Effect.promise(() => Bun.write(config, "original"))
    expect(Exit.isFailure(yield* input.access.authorizeRead(secret, input.invocation).pipe(Effect.exit))).toBe(true)
    expect(
      Exit.isFailure(
        yield* input.writes.write({ path: config, content: "changed" }, input.invocation).pipe(Effect.exit),
      ),
    ).toBe(true)
    expect(yield* input.permission.list()).toEqual([])
    expect(yield* Effect.promise(() => Bun.file(config).text())).toBe("original")
    const ancestor = yield* input.permission
      .assertNotDenied({
        ...Permission.invocation(input.invocation),
        action: "edit",
        resources: [input.global.home],
        paths: [input.global.home],
      })
      .pipe(Effect.flip)
    expect(ancestor.message).toContain("protected path")
  }),
)

it.live(
  "allows the pinned project but denies outside writes without a local interaction channel despite wildcard allow",
  () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const inside = path.join(input.directory, "new.txt")
      yield* input.writes.write({ path: inside, content: "allowed" }, input.invocation)
      expect(yield* Effect.promise(() => Bun.file(inside).text())).toBe("allowed")
      expect(
        Exit.isFailure(
          yield* input.writes.write({ path: input.outside, content: "denied" }, input.invocation).pipe(Effect.exit),
        ),
      ).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(input.outside).exists())).toBe(false)
      expect(yield* input.permission.list()).toEqual([])
    }),
)

it.live("requires a fresh trusted confirmation for each outside write and never accepts an always reply", () =>
  Effect.gen(function* () {
    const input = yield* fixture(true)
    for (const content of ["first", "second"]) {
      const asked = yield* Deferred.make<Permission.Request>()
      const watching = yield* input.bus.subscribe(Permission.Event.Asked).pipe(
        Stream.runForEach((event) =>
          event.data.action === "edit" ? Deferred.succeed(asked, event.data).pipe(Effect.asVoid) : Effect.void,
        ),
        Effect.forkChild({ startImmediately: true }),
      )
      const writing = yield* input.writes
        .write({ path: input.outside, content }, input.invocation)
        .pipe(Effect.forkChild({ startImmediately: true }))
      const request = yield* Deferred.await(asked)
      expect(request.experimental?.confirmation).toBe("required")
      expect(
        yield* input.permission.reply({ requestID: request.id, reply: "always" }).pipe(Effect.flip),
      ).toBeInstanceOf(Permission.ConfirmationRequiredError)
      const interaction = yield* input.permission.interaction(request.id)
      yield* interaction.approve
      yield* Fiber.join(writing)
      yield* Fiber.interrupt(watching)
      expect(yield* Effect.promise(() => Bun.file(input.outside).text())).toBe(content)
    }
  }),
)
