import { expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedFile } from "@opencode/core/isolation/file"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionConstraints } from "@opencode/core/permission/constraints"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { noToolCalls, toolIdentity } from "./lib/tool"
import { it } from "./lib/effect"

const fixture = Effect.fnUntraced(function* (interactive = false, isolation: boolean | readonly string[] = true) {
  const temporary = yield* tmpdirScoped()
  const directory = AbsolutePath.make(path.join(temporary.path, "project"))
  yield* Effect.promise(() => Bun.write(path.join(directory, "ordinary.txt"), "ordinary"))
  const context = yield* Layer.build(
    AppNodeBuilder.build(
      LayerNode.group([
        Permission.node,
        Plugin.node,
        PluginHost.requirements,
        FileAccess.node,
        FileWrite.node,
        FileMutation.node,
        Location.node,
        Database.node,
        Agent.node,
        Bus.node,
        Global.node,
        Session.node,
      ]),
      [
        Isolation.node.replace(Isolation.testLayer(isolation)),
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
    context,
    services: yield* CodeModeTool.services.pipe(Effect.provide(context)),
    db: Context.get(context, Database.Service).db,
    invocation,
    sessions,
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

const runCode = (input: Effect.Success<ReturnType<typeof fixture>>, code: string) =>
  CodeModeTool.create(
    { tools: new Map() },
    () => Effect.die("unexpected tool"),
    input.permission,
    input.services,
  ).execute({ code }, { ...input.invocation, progress: () => Effect.void, tool: noToolCalls })

it.live("Code Mode treats a path below a regular file as missing without relaxing write checks", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const result = yield* runCode(input, 'return [await Bun.file("ordinary.txt/child").exists()]')
    expect(result.output.output).toBe("[false]")
    const write = yield* input.writes.target("ordinary.txt/child", input.invocation).pipe(Effect.exit)
    expect(Exit.isFailure(write)).toBe(true)
  }),
)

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
  it.live("writes through a linked Plan directory parent but denies links out of Plan", () =>
    Effect.gen(function* () {
      const input = yield* fixture(false, false)
      const config = path.join(input.global.home, ".jollicode")
      const directory = path.join(config, "plan")
      yield* Effect.promise(async () => {
        await fs.mkdir(input.global.home, { recursive: true })
        await fs.symlink(path.dirname(input.outside), config)
        await Bun.write(input.outside, "unchanged")
      })
      const plugins = Context.get(input.context, Plugin.Service)
      const host = yield* PluginHost.make(plugins, PlanPlugin.Plugin.id).pipe(Effect.provide(input.context))
      yield* PlanPlugin.Plugin.effect(host).pipe(Effect.provide(input.context))
      const invocation = { ...input.invocation, agent: Agent.ID.make("plan") }
      yield* input.writes.write({ path: path.join(directory, "work.md"), content: "plan" }, invocation)
      expect(yield* Effect.promise(() => Bun.file(path.join(path.dirname(input.outside), "plan/work.md")).text())).toBe(
        "plan",
      )
      const link = path.join(directory, "link.md")
      yield* Effect.promise(() => fs.symlink(input.outside, link))
      expect(
        yield* input.writes.write({ path: link, content: "blocked" }, invocation).pipe(Effect.flip),
      ).toBeInstanceOf(Permission.BlockedError)
      expect(yield* Effect.promise(() => Bun.file(input.outside).text())).toBe("unchanged")
    }),
  )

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

// JOLLI: v1 managed `writable-path.ts` and `external-directory.ts` rules, enforced under v2 isolation.
// Creating directory symlinks can require elevated privileges on Windows.
if (process.platform !== "win32")
  it.live("refuses file-tool writes to repository Git metadata, also through a link", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const git = path.join(input.directory, ".git")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(git, "config"), "[core]\n")
        await fs.mkdir(path.join(git, "objects"))
        await fs.symlink(git, path.join(input.directory, "metadata"))
        await fs.symlink(path.join(git, "objects"), path.join(input.directory, "objects-link"))
      })
      for (const target of [
        path.join(git, "config"),
        path.join(input.directory, ".GIT", "hooks", "pre-commit"),
        path.join(input.directory, "metadata", "config"),
        path.join(input.directory, "objects-link", "pack"),
      ]) {
        const failure = yield* input.permission
          .assertNotDenied({
            ...Permission.invocation(input.invocation),
            action: "edit",
            resources: [target],
            paths: [target],
          })
          .pipe(Effect.flip)
        expect(failure.message).toContain("Git metadata is read-only")
      }
      expect(
        Exit.isFailure(
          yield* input.writes
            .write(
              { path: path.join(input.directory, "metadata", "config"), content: "[core]\n\tfsmonitor = x\n" },
              input.invocation,
            )
            .pipe(Effect.exit),
        ),
      ).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(path.join(git, "config")).text())).toBe("[core]\n")
      const ordinary = path.join(input.directory, "ordinary.txt")
      yield* input.writes.write({ path: ordinary, content: "changed" }, input.invocation)
      expect(yield* Effect.promise(() => Bun.file(ordinary).text())).toBe("changed")
    }),
  )

if (process.platform !== "win32")
  it.live("treats a project link that leads outside the project as an external directory", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const outside = path.join(path.dirname(input.outside), "shared")
      yield* Effect.promise(async () => {
        await fs.mkdir(outside, { recursive: true })
        await fs.symlink(outside, path.join(input.directory, "linked"))
        await fs.mkdir(path.join(input.directory, "inner"))
        await fs.symlink(path.join(input.directory, "inner"), path.join(input.directory, "inner-link"))
      })
      const escaped = yield* input.access.resolve({ path: "linked/missing.txt", kind: "file" })
      expect(escaped.externalDirectory?.action).toBe("external_directory")
      expect(escaped.resource).toBe(path.join(input.directory, "linked", "missing.txt"))
      yield* input.agents.transform((editor) =>
        editor.update(input.invocation.agent, (agent) => {
          agent.permissions = [
            ...agent.permissions,
            { action: "edit", resource: path.join(input.directory, "linked", "*"), effect: "deny" },
          ]
        }),
      )
      expect(yield* input.writes.authorize(escaped, input.invocation).pipe(Effect.flip)).toBeInstanceOf(
        Permission.BlockedError,
      )
      const handle = yield* input.access.authorizeRead("linked/missing.txt", input.invocation)
      expect(yield* input.writes.authorize(handle, input.invocation).pipe(Effect.flip)).toMatchObject({
        resources: ["linked/missing.txt", escaped.resource, path.join(outside, "missing.txt")],
      })
      const dotdot = yield* input.access.resolve({ path: "linked/../linked/notes.txt", kind: "file" })
      expect(dotdot.externalDirectory?.action).toBe("external_directory")
      const internal = yield* input.access.resolve({ path: "inner-link/notes.txt", kind: "file" })
      expect(internal.externalDirectory).toBeUndefined()
    }),
  )

if (process.platform !== "win32") {
  it.live("enforces the destination edit rule for a linked write without isolation", () =>
    Effect.gen(function* () {
      const input = yield* fixture(false, false)
      const file = path.join(input.directory, ".env")
      yield* Effect.promise(async () => {
        await fs.writeFile(file, "original")
        await fs.symlink(".env", path.join(input.directory, "notes.txt"))
      })
      yield* input.agents.transform((editor) =>
        editor.update(input.invocation.agent, (agent) => {
          agent.permissions = [...agent.permissions, { action: "edit", resource: ".env", effect: "deny" }]
        }),
      )
      const denied = yield* input.writes
        .write({ path: "notes.txt", content: "changed" }, input.invocation)
        .pipe(Effect.flip)
      expect(denied).toMatchObject({ resources: ["notes.txt", ".env"] })
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("original")
    }),
  )

  it.live("Code Mode delete and unlink remove only the requested links under isolation", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      yield* Effect.promise(async () => {
        await fs.symlink("ordinary.txt", path.join(input.directory, "notes.txt"))
        await fs.symlink("ordinary.txt", path.join(input.directory, "alias.txt"))
      })
      const result = yield* runCode(
        input,
        'await Bun.file("notes.txt").delete(); await Bun.file("alias.txt").unlink(); return []',
      )
      expect(result.metadata?.files).toMatchObject([
        { file: "notes.txt", status: "deleted" },
        { file: "alias.txt", status: "deleted" },
      ])
      expect(yield* Effect.promise(() => fs.readdir(input.directory))).toEqual(["ordinary.txt"])
      expect(yield* Effect.promise(() => Bun.file(path.join(input.directory, "ordinary.txt")).text())).toBe("ordinary")
    }),
  )

  it.live("Code Mode recreates the requested name after unlinking a file handle", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const link = path.join(input.directory, "notes.txt")
      yield* Effect.promise(() => fs.symlink("ordinary.txt", link))
      const result = yield* runCode(
        input,
        `const f = Bun.file("notes.txt")
        const slice = f.slice(0, 2)
        await f.delete()
        const exists = await f.exists()
        const missing = await f.text().then(() => false, e => e.code === "ENOENT")
        const count = await f.write("hello")
        return [exists, missing, count, await f.text(), await slice.text(), (await f.stat()).size]`,
      )
      expect(JSON.parse(result.output.output)).toEqual([false, true, 5, "hello", "he", 5])
      expect(yield* Effect.promise(() => fs.lstat(link).then((info) => info.isFile()))).toBe(true)
      expect(yield* Effect.promise(() => fs.readFile(path.join(input.directory, "ordinary.txt"), "utf8"))).toBe(
        "ordinary",
      )
    }),
  )

  it.live("Code Mode writers follow existing links but replace a deleted link on first flush", () =>
    Effect.gen(function* () {
      const input = yield* fixture(false, false)
      const link = path.join(input.directory, "notes.txt")
      yield* Effect.promise(() => fs.symlink("ordinary.txt", link))
      const result = yield* runCode(
        input,
        `const f = Bun.file("notes.txt")
        await f.write("linked")
        const writer = f.writer()
        await f.unlink()
        writer.write("one")
        await writer.flush()
        writer.write("two")
        await writer.end()
        return [await f.text()]`,
      )
      expect(JSON.parse(result.output.output)).toEqual(["onetwo"])
      expect(yield* Effect.promise(() => fs.readFile(link, "utf8"))).toBe("onetwo")
      expect(yield* Effect.promise(() => fs.readFile(path.join(input.directory, "ordinary.txt"), "utf8"))).toBe(
        "linked",
      )
    }),
  )

  it.live("Code Mode keeps an open writer on its first destination when the handle recreates a link name", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const link = path.join(input.directory, "notes.txt")
      yield* Effect.promise(() => fs.symlink("ordinary.txt", link))
      const result = yield* runCode(
        input,
        `const f = Bun.file("notes.txt")
        const writer = f.writer()
        writer.write("one")
        await writer.flush()
        await f.delete()
        await Bun.write(f, "separate")
        writer.write("two")
        await writer.end()
        return [await f.text()]`,
      )
      expect(JSON.parse(result.output.output)).toEqual(["separate"])
      expect(yield* Effect.promise(() => fs.readFile(path.join(input.directory, "ordinary.txt"), "utf8"))).toBe(
        "onetwo",
      )
    }),
  )

  it.live("honors a deny on either side of an external directory link", () =>
    Effect.gen(function* () {
      const input = yield* fixture(false, false)
      const destination = path.join(path.dirname(input.outside), "screenshots")
      const alias = path.join(path.dirname(input.outside), "linked")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(destination, "report.txt"), "fixture")
        await fs.symlink(destination, alias)
      })
      yield* Effect.forEach([destination, alias], (denied) =>
        Effect.gen(function* () {
          yield* input.agents.transform((editor) =>
            editor.update(input.invocation.agent, (agent) => {
              agent.permissions = [
                { action: "*", resource: "*", effect: "allow" },
                { action: "external_directory", resource: path.join(denied, "*"), effect: "deny" },
              ]
            }),
          )
          const read = (file: string) => input.access.authorizeRead(file, input.invocation).pipe(Effect.flip)
          expect(yield* read(alias)).toBeInstanceOf(Permission.BlockedError)
          expect(yield* read(path.join(alias, "report.txt"))).toBeInstanceOf(Permission.BlockedError)
        }),
      )
    }),
  )

  it.live("requires managed confirmation for a directory link inside tool output", () =>
    Effect.gen(function* () {
      const input = yield* fixture(false, ["managed-launcher"])
      const output = path.join(input.global.data, "tool-output")
      const alias = path.join(output, "linked")
      yield* Effect.promise(async () => {
        await fs.mkdir(output, { recursive: true })
        await Bun.write(input.outside, "outside")
        await fs.symlink(path.dirname(input.outside), alias)
      })
      const failure = yield* input.access
        .authorizeRead(path.join(alias, "outside.txt"), input.invocation)
        .pipe(Effect.flip)
      expect(String(failure)).toContain("local interactive client")
    }),
  )

  // A file link has an internal lexical parent even when the file itself is external.
  it.live("requires managed confirmation for a project file link to an outside file", () =>
    Effect.gen(function* () {
      const input = yield* fixture(true, ["managed-launcher"])
      yield* Effect.promise(async () => {
        await Bun.write(input.outside, "outside")
        await fs.symlink(input.outside, path.join(input.directory, "linked.txt"))
      })
      const target = yield* input.access.resolve({ path: "linked.txt" })
      const request = FileAccess.externalDirectoryRequest([target])
      if (!request) throw new Error("Expected an external directory request")
      const decision = yield* input.permission.ask({ ...Permission.invocation(input.invocation), ...request })
      expect(decision.effect).toBe("ask")
      expect((yield* input.permission.get(decision.id))?.experimental?.confirmation).toBe("required")
      const real = yield* Effect.promise(() => fs.realpath(input.outside))
      expect(request.resources).toEqual([path.join(path.dirname(real), "*")])
      expect(target.absolute).toBe(AbsolutePath.make(path.join(input.directory, "linked.txt")))
    }),
  )

  it.live("requires managed confirmation for a tool-output file link even alongside an ordinary output", () =>
    Effect.gen(function* () {
      const input = yield* fixture(true, ["managed-launcher"])
      const output = path.join(input.global.data, "tool-output")
      const link = path.join(output, "linked.txt")
      yield* Effect.promise(async () => {
        await Bun.write(path.join(output, "ordinary.txt"), "ordinary")
        await Bun.write(input.outside, "outside")
        await fs.symlink(input.outside, link)
      })
      const ordinary = yield* input.access.authorizeRead(path.join(output, "ordinary.txt"), input.invocation)
      const linked = yield* input.access.resolve({ path: link })
      const request = FileAccess.externalDirectoryRequest([ordinary, linked])
      if (!request) throw new Error("Expected an external directory request")
      const decision = yield* input.permission.ask({ ...Permission.invocation(input.invocation), ...request })
      expect(decision.effect).toBe("ask")
      expect((yield* input.permission.get(decision.id))?.experimental?.confirmation).toBe("required")
      expect(request.resources).toEqual([path.join(output, "*"), path.join(path.dirname(input.outside), "*")])
      expect(linked.absolute).toBe(AbsolutePath.make(link))

      // A link used on its own must still respect an explicit deny on the directory it was written in.
      yield* input.agents.transform((editor) =>
        editor.update(input.invocation.agent, (agent) => {
          agent.permissions = [
            ...agent.permissions,
            { action: "external_directory", resource: path.join(output, "*"), effect: "deny" },
          ]
        }),
      )
      const single = FileAccess.externalDirectoryRequest([linked])
      if (!single) throw new Error("Expected an external directory request")
      const denied = yield* input.permission.ask({ ...Permission.invocation(input.invocation), ...single })
      expect(denied.effect).toBe("deny")
    }),
  )

  it.live("keeps a literal POSIX backslash distinct from the managed tool-output root", () =>
    Effect.gen(function* () {
      const input = yield* fixture(false, ["managed-launcher"])
      const output = path.join(input.global.data, "tool-output")
      const other = path.join(path.dirname(input.global.data), "data\\tool-output")
      const link = path.join(output, "link.txt")
      yield* Effect.promise(async () => {
        await fs.mkdir(output, { recursive: true })
        await Bun.write(path.join(other, "outside.txt"), "outside")
        await fs.symlink(path.join(other, "outside.txt"), link)
      })
      const result = yield* input.access.authorizeRead(link, input.invocation).pipe(Effect.result)
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(Permission.BlockedError)
        expect(result.failure.message).toContain("local interactive client")
      }
      const target = yield* input.access.resolve({ path: link })
      expect(FileAccess.externalDirectoryRequest([target])?.resources).toEqual([
        path.join(output, "*"),
        path.join(other, "*"),
      ])
    }),
  )

  for (const { name, sibling, persistent } of [
    { name: "reports?", sibling: "reports2", persistent: false },
    { name: "reports*", sibling: "reports2026", persistent: false },
    { name: "reports\\new", sibling: "reports/new", persistent: true },
    { name: "reports", sibling: "reports2", persistent: true },
  ]) {
    it.live("keeps external link approval scoped to the literal directory " + name, () =>
      Effect.gen(function* () {
        const input = yield* fixture(true)
        yield* input.db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: input.directory, sandboxes: [] })
          .onConflictDoNothing()
          .run()
        yield* input.agents.transform((editor) =>
          editor.update(input.invocation.agent, (agent) => {
            agent.permissions = [...agent.permissions, { action: "external_directory", resource: "*", effect: "ask" }]
          }),
        )
        const root = path.dirname(input.outside)
        const link = path.join(root, "output", "link.txt")
        const target = path.join(root, name, "file.txt")
        const other = path.join(root, sibling, "file.txt")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(link))
          await Bun.write(target, "linked")
          await Bun.write(other, "unrelated")
          await fs.symlink(target, link)
        })
        const request = FileAccess.externalDirectoryRequest([yield* input.access.resolve({ path: link })])
        const separate = FileAccess.externalDirectoryRequest([yield* input.access.resolve({ path: other })])
        if (!request || !separate) throw new Error("Expected external directory requests")
        const context = Permission.invocation(input.invocation)
        expect(yield* input.permission.allows({ ...context, ...separate })).toBe(false)
        const decision = yield* input.permission.ask({ ...context, ...request })
        expect(decision.effect).toBe("ask")
        // Even a client sending "always" when it was not offered must not persist an ambiguous glob.
        yield* input.permission.reply({ requestID: decision.id, reply: "always" })
        expect(yield* input.permission.allows({ ...context, ...separate })).toBe(false)
        expect(yield* input.permission.allows({ ...context, ...request })).toBe(persistent)
        expect(request.save).toEqual(persistent ? request.resources : [])
      }),
    )
  }

  for (const mode of ["direct read", "filename recovery"]) {
    it.live(`blocks a tool-output file link without a local confirmation channel during ${mode}`, () =>
      Effect.gen(function* () {
        const input = yield* fixture(false, ["managed-launcher"])
        const output = path.join(input.global.data, "tool-output")
        const link = path.join(output, "notes\u202ffinal.txt")
        yield* Effect.promise(async () => {
          await fs.mkdir(output, { recursive: true })
          await Bun.write(input.outside, "outside")
          await fs.symlink(input.outside, link)
        })
        const options =
          mode === "filename recovery"
            ? { siblingOf: yield* input.access.authorizeRead(path.join(output, "notes final.txt"), input.invocation) }
            : undefined
        const result = yield* input.access.authorizeRead(link, input.invocation, options).pipe(Effect.result)
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure") {
          expect(result.failure).toBeInstanceOf(Permission.BlockedError)
          expect(result.failure.message).toContain("local interactive client")
        }
      }),
    )
  }

  it.live("filename recovery cannot reuse an internal sibling's approval for an outside file link", () =>
    Effect.gen(function* () {
      const input = yield* fixture(false, ["managed-launcher"])
      yield* Effect.promise(async () => {
        await Bun.write(input.outside, "outside")
        await fs.symlink(input.outside, path.join(input.directory, "notes\u202ffinal.txt"))
      })
      const original = yield* input.access.authorizeRead("notes final.txt", input.invocation)
      const recovered = yield* input.access
        .authorizeRead("notes\u202ffinal.txt", input.invocation, { siblingOf: original })
        .pipe(Effect.exit)
      expect(Exit.isFailure(recovered)).toBe(true)
      if (Exit.isFailure(recovered)) expect(String(recovered.cause)).toContain("local interactive client")
    }),
  )
}

// JOLLI: v1 #99 reads `gitdir:` and `commondir` too, so a separate Git directory without a `.git` segment is metadata.
it.live("refuses file-tool writes to a separate Git directory a .git file names", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const separate = path.join(input.directory, "metadata-store")
    const common = path.join(input.directory, "common-store")
    yield* Effect.promise(async () => {
      await Bun.write(path.join(input.directory, ".git"), "gitdir: metadata-store\n")
      await Bun.write(path.join(separate, "commondir"), "../common-store\n")
      await Bun.write(path.join(separate, "config"), "[core]\n")
      await Bun.write(path.join(common, "config"), "[core]\n")
    })
    for (const target of [
      path.join(separate, "config"),
      path.join(separate, "hooks", "pre-commit"),
      path.join(common, "config"),
    ]) {
      const failure = yield* input.permission
        .assertNotDenied({
          ...Permission.invocation(input.invocation),
          action: "write",
          resources: [target],
          paths: [target],
        })
        .pipe(Effect.flip)
      expect(failure.message).toContain("Git metadata is read-only")
    }
    const ordinary = path.join(input.directory, "ordinary.txt")
    yield* input.writes.write({ path: ordinary, content: "changed" }, input.invocation)
    expect(yield* Effect.promise(() => Bun.file(ordinary).text())).toBe("changed")
  }),
)

it.live("explains that a managed course blocks all shell commands without prompting", () =>
  Effect.gen(function* () {
    const managed = yield* fixture(true, ["managed-launcher"])
    yield* managed.sessions.setMetadata({ sessionID: managed.invocation.sessionID, metadata: { jolli: {} } })
    const request = Permission.invocation(managed.invocation)
    const failure = yield* managed.permission
      .assert({ ...request, action: "shell", resources: ["ls"] })
      .pipe(Effect.flip)
    expect(failure._tag).toBe("Permission.BlockedError")
    expect(failure.message).toContain(
      "The network check for this course is off or not ready, so shell commands cannot run.",
    )
    expect(yield* managed.permission.list()).toEqual([])
    const other = yield* managed.permission
      .assert({ ...request, action: "webfetch", resources: ["https://example.test"] })
      .pipe(Effect.flip)
    expect(other.message).toContain("Network access and submissions are not available in this course session yet.")
  }),
)

// JOLLI: v1 #99 once-only approvals. A managed service has the person confirm each shell command and outside
// directory through the trusted channel, even when rules allow it; nothing is saved.
it.live("asks a managed service's person to confirm every shell command and outside directory", () =>
  Effect.gen(function* () {
    const shell = { action: "shell", resources: ["ls"], save: ["ls *"] }
    const outside = { action: "external_directory", resources: ["/elsewhere/*"], save: ["/elsewhere/*"] }

    const ordinary = yield* fixture(true)
    expect((yield* ordinary.permission.ask({ ...Permission.invocation(ordinary.invocation), ...shell })).effect).toBe(
      "allow",
    )

    const managed = yield* fixture(true, ["managed-launcher"])
    const asked = yield* managed.permission.ask({ ...Permission.invocation(managed.invocation), ...shell })
    expect(asked.effect).toBe("ask")
    expect((yield* managed.permission.get(asked.id))?.experimental).toEqual({ confirmation: "required" })
    const reply = yield* managed.permission.reply({ requestID: asked.id, reply: "always" }).pipe(Effect.flip)
    expect(reply._tag).toBe("Permission.ConfirmationRequiredError")
    const confirmation = yield* managed.permission.interaction(asked.id)
    yield* confirmation.approve
    // The approval answered that request only.
    expect((yield* managed.permission.ask({ ...Permission.invocation(managed.invocation), ...shell })).effect).toBe(
      "ask",
    )
    expect((yield* managed.permission.ask({ ...Permission.invocation(managed.invocation), ...outside })).effect).toBe(
      "ask",
    )
    // The session's own writable roots outside the project, such as truncated tool output, keep the ordinary rules.
    const output = path.join(managed.global.data, "tool-output")
    expect(
      (yield* managed.permission.ask({
        ...Permission.invocation(managed.invocation),
        action: "external_directory",
        resources: [`${output}/*`],
      })).effect,
    ).toBe("allow")

    // Without a trusted local channel there is nobody who can confirm.
    const remote = yield* fixture(false, ["managed-launcher"])
    expect((yield* remote.permission.ask({ ...Permission.invocation(remote.invocation), ...shell })).effect).toBe(
      "deny",
    )
  }),
)
