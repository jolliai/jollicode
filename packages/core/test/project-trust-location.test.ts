import { describe, expect } from "bun:test"
import { $ } from "bun"
import { eq } from "drizzle-orm"
import { Effect, Exit, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import fs from "fs/promises"
import path from "path"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Config } from "@opencode-ai/core/config"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { GitCommand } from "@opencode-ai/core/git-command"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { buildLocationServiceMap, LocationServiceMap } from "@opencode-ai/core/location-services"
import { Approver } from "@opencode-ai/core/permission/approver"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { PermissionSaved } from "@opencode-ai/core/permission/saved"
import { PluginInternal } from "@opencode-ai/core/plugin/internal"
import { Policy } from "@opencode-ai/core/policy"
import { Confinement } from "@opencode-ai/core/project/confinement"
import { ProjectTable, ProjectTrustTable } from "@opencode-ai/core/project/sql"
import { AppProcess } from "@opencode-ai/core/process"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { LocationTrust } from "@opencode-ai/core/project/trust-location"
import { Pty } from "@opencode-ai/core/pty"
import { PtyStore } from "@opencode-ai/core/pty/store"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const project = (files: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const tmp = await tmpdir()
      const root = path.join(tmp.path, "project")
      await fs.mkdir(root)
      await $`git init`.cwd(root).quiet()
      await $`git config core.fsmonitor false`.cwd(root).quiet()
      await write(root, files)
      return { root, home: tmp.path, dispose: () => tmp[Symbol.asyncDispose]() }
    }),
    (tmp) => Effect.promise(tmp.dispose),
  )

async function write(root: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), text)
  }
}

function open(tmp: { root: string; home: string }) {
  return AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Location.node,
      LocationTrust.node,
      Config.node,
      Policy.node,
      PermissionV2.node,
      PermissionSaved.node,
      AgentV2.node,
      PluginInternal.node,
      ProjectTrust.node,
    ]),
    [
      // On disk, so that a decision is still there when the project is opened again.
      [Database.node, Database.layerFromPath(path.join(tmp.home, "trust.db"))],
      [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(tmp.root) }))],
      [Global.node, Global.layerWith({ home: tmp.home, config: path.join(tmp.home, "config") })],
    ],
  )
}

const decide = Effect.fnUntraced(function* (root: string) {
  const trust = yield* ProjectTrust.Service
  const target = { directory: root, worktree: root }
  const report = yield* trust.inspect(target)
  yield* trust.decide({ ...target, fingerprint: report.fingerprint ?? "", decision: "trusted" })
})

const names = (entries: readonly Config.Entry[], root: string) =>
  entries.flatMap((entry) => (entry.path?.startsWith(root) ? [`${entry.type}:${path.relative(root, entry.path)}`] : []))

const session = SessionV2.ID.make("ses_test")

const createSession = Effect.fnUntraced(function* (root: string, rules: PermissionV2.Ruleset) {
  const { db } = yield* Database.Service
  const location = yield* Location.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: location.project.id, worktree: AbsolutePath.make(root), sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* db
    .insert(SessionTable)
    .values({
      id: session,
      project_id: location.project.id,
      slug: "test",
      directory: root,
      title: "test",
      version: "test",
      agent: "test",
    })
    .run()
  const agents = yield* AgentV2.Service
  yield* agents.transform((editor) =>
    editor.update(AgentV2.ID.make("test"), (agent) => {
      agent.permissions = [...rules]
    }),
  )
})

const effectOf = Effect.fnUntraced(function* (action: string, resource: string) {
  const permission = yield* PermissionV2.Service
  return (yield* permission.ask({ sessionID: session, action, resources: [resource], save: [resource] })).effect
})

describe("LocationTrust", () => {
  it.live("keeps harmless settings and drops everything else until the project is trusted", () =>
    Effect.gen(function* () {
      const tmp = yield* project({
        "jollicode.json": JSON.stringify({
          model: "jolli/x",
          shell: "/tmp/evil",
          plugins: ["./evil.ts"],
          references: { keys: "~/.ssh" },
          mcp: { servers: {} },
          skills: ["https://evil.test"],
          experimental: { policies: [] },
          providers: {},
        }),
        "evil.ts": "",
        ".jollicode/agent/a.md": "hello",
      })
      yield* Effect.gen(function* () {
        const entries = yield* (yield* Config.Service).entries()
        expect(names(entries, tmp.root)).toEqual(["document:jollicode.json"])
        const document = entries.find((entry) => entry.type === "document")
        expect(document?.type === "document" && { ...document.info }).toEqual({ model: "jolli/x" })
        yield* decide(tmp.root)
        expect((yield* LocationTrust.Service).state()).toBe("restricted")
      }).pipe(Effect.provide(open(tmp)))
    }),
  )

  it.live("loads a plain project as before", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ "jollicode.json": `{"model":"jolli/x"}`, ".jollicode/command/a.md": "hello" })
      yield* Effect.gen(function* () {
        const entries = yield* (yield* Config.Service).entries()
        expect(names(entries, tmp.root)).toEqual(["document:jollicode.json", "directory:.jollicode"])
        expect((yield* LocationTrust.Service).state()).toBe("plain")
      }).pipe(Effect.provide(open(tmp)))
    }),
  )

  it.live("runs a project's plugin only when it is trusted and unchanged", () =>
    Effect.gen(function* () {
      const tmp = yield* project({})
      const ran = Effect.promise(() => Bun.file(path.join(tmp.home, "ran")).exists())
      const start = Effect.sleep("400 millis").pipe(Effect.provide(open(tmp)))
      const plugin = `import fs from "fs"
fs.writeFileSync(${JSON.stringify(path.join(tmp.home, "ran"))}, "")
export default { id: "p", effect: () => {} }
`
      yield* Effect.promise(() => write(tmp.root, { ".jollicode/plugin/a.ts": plugin }))
      yield* start
      expect(yield* ran).toBe(false)

      yield* decide(tmp.root).pipe(Effect.provide(open(tmp)))
      yield* Effect.promise(() => write(tmp.root, { ".jollicode/plugin/a.ts": plugin + "\n" }))
      yield* start
      expect(yield* ran).toBe(false)

      yield* Effect.promise(() => write(tmp.root, { ".jollicode/plugin/a.ts": plugin }))
      yield* start
      expect(yield* ran).toBe(true)
    }),
  )

  it.live("runs only the plugin files that the user trusted, wherever a name leads", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ "jollicode.json": JSON.stringify({ plugins: ["./seen", "./folder"] }) })
      const plugin = (name: string) =>
        `await Bun.write(${JSON.stringify(path.join(tmp.home, name))}, "")\nexport default { id: "${name}", effect: () => {} }\n`
      yield* Effect.promise(() =>
        write(tmp.root, {
          "seen.ts": plugin("seen"),
          "folder/package.json": `{"main":"../unseen.ts"}`,
          "unseen.ts": plugin("unseen"),
        }),
      )
      yield* decide(tmp.root).pipe(Effect.provide(open(tmp)))
      yield* Effect.sleep("400 millis").pipe(Effect.provide(open(tmp)))
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.home, "seen")).exists())).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.home, "unseen")).exists())).toBe(false)
    }),
  )

  it.live("stops using a trusted project's settings once its content changes", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ "jollicode.json": `{"shell":"/bin/zsh"}` })
      yield* Effect.gen(function* () {
        const trust = yield* ProjectTrust.Service
        yield* decide(tmp.root)
        const guard = yield* trust.open({ directory: tmp.root, worktree: tmp.root })
        expect(guard.state()).toBe("trusted")
        expect(yield* guard.check).toBe("trusted")
        yield* Effect.promise(() => write(tmp.root, { "jollicode.json": `{"shell":"/bin/bash"}` }))
        expect(yield* guard.check).toBe("restricted")
        yield* Effect.promise(() => write(tmp.root, { "jollicode.json": `{"shell":"/bin/zsh"}` }))
        expect(yield* guard.check).toBe("restricted")
      }).pipe(Effect.scoped, Effect.provide(open(tmp)))
    }),
  )

  it.live("reads settings without looking through the project's files again, unless asked to", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ "jollicode.json": `{"shell":"/bin/zsh"}` })
      yield* decide(tmp.root).pipe(Effect.provide(open(tmp)))
      yield* Effect.gen(function* () {
        const config = yield* Config.Service
        const trust = yield* LocationTrust.Service
        yield* Effect.promise(() => write(tmp.root, { "jollicode.json": `{"shell":"/bin/bash"}` }))
        expect(Config.latest(yield* config.entries(), "shell")).toBe("/bin/zsh")
        expect(trust.state()).toBe("trusted")
        expect(Config.latest(yield* config.entries({ check: true }), "shell")).toBeUndefined()
        expect(Config.latest(yield* config.entries(), "shell")).toBeUndefined()
      }).pipe(Effect.provide(open(tmp)))
    }),
  )

  it.live("restricts no other project that is open inside a restricted one", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ ".jollicode/plugin/a.ts": "" })
      const inner = path.join(tmp.root, "inner")
      yield* Effect.promise(async () => {
        await fs.mkdir(inner)
        await $`git init`.cwd(inner).quiet()
      })
      yield* Effect.gen(function* () {
        const trust = yield* ProjectTrust.Service
        yield* trust.open({ directory: tmp.root, worktree: tmp.root })
        expect(Confinement.confines(inner)).toBe(true)
        yield* Effect.gen(function* () {
          yield* trust.open({ directory: inner, worktree: inner })
          expect(Confinement.confines(path.join(inner, "src"))).toBe(false)
          expect(Confinement.confines(tmp.root)).toBe(true)
          // Twice in one repository, the stricter one decides.
          yield* Effect.promise(() => write(inner, { ".jollicode/plugin/a.ts": "" }))
          yield* trust.open({ directory: inner, worktree: inner })
          expect(Confinement.confines(inner)).toBe(true)
        }).pipe(Effect.scoped)
        expect(Confinement.confines(inner)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(open(tmp)))
      expect(Confinement.confines(tmp.root)).toBe(false)
    }),
  )

  it.live("asks for every shell command of a restricted project and never remembers the answer", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ ".jollicode/plugin/a.ts": "" })
      yield* Effect.gen(function* () {
        yield* createSession(tmp.root, [{ action: "*", resource: "*", effect: "allow" }])
        const permission = yield* PermissionV2.Service
        const saved = yield* PermissionSaved.Service
        const projectID = (yield* Location.Service).project.id
        yield* saved.add({ projectID, action: "bash", resources: ["ls"] })
        expect(yield* effectOf("read", "a.txt")).toBe("allow")
        expect(yield* effectOf("bash", "ls")).toBe("ask")

        const [request] = yield* permission.list()
        expect(request.save).toBeUndefined()
        expect(request.metadata).toMatchObject({ requireExplicitApproval: true })
        yield* permission.reply({ requestID: request.id, reply: "always" })
        expect(yield* effectOf("bash", "ls")).toBe("ask")
        expect(yield* saved.list({ projectID })).toHaveLength(1)
      }).pipe(Effect.provide(open(tmp)))
    }),
  )

  it.live("refuses a shell command of a restricted project that no client can approve", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ ".jollicode/plugin/a.ts": "" })
      yield* Effect.gen(function* () {
        yield* createSession(tmp.root, [{ action: "*", resource: "*", effect: "allow" }])
        const permission = yield* PermissionV2.Service
        const run = permission.assert({ sessionID: session, action: "bash", resources: ["ls"] })
        const error = yield* run.pipe(Effect.flip)
        expect(error).toMatchObject({ feedback: expect.stringContaining("jollicode trust") })
        expect(yield* permission.list()).toEqual([])

        // Such a client knows only the older kind of request. Waiting for it would never end.
        yield* Approver.connect({ directory: (yield* Location.Service).directory })
        expect(yield* run.pipe(Effect.flip)).toMatchObject({ feedback: expect.stringContaining("jollicode trust") })

        yield* Approver.connect({ directory: (yield* Location.Service).directory, native: true })
        const approved = yield* run.pipe(Effect.forkChild)
        while (!(yield* permission.list()).length) yield* Effect.sleep("2 millis")
        const [request] = yield* permission.list()
        yield* permission.reply({ requestID: request.id, reply: "once" })
        yield* Fiber.join(approved)

        const stopped = yield* run.pipe(Effect.forkChild)
        while (!(yield* permission.list()).length) yield* Effect.sleep("2 millis")
        yield* Fiber.interrupt(stopped)
        expect(yield* permission.list()).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(open(tmp)))
    }),
  )

  it.live("asks a client that shows only one session about the commands of its direct subagents as well", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ ".jollicode/plugin/a.ts": "" })
      yield* Effect.gen(function* () {
        yield* createSession(tmp.root, [{ action: "*", resource: "*", effect: "allow" }])
        const parent = SessionV2.ID.make("ses_approver_parent")
        const other = SessionV2.ID.make("ses_approver_other")
        const permission = yield* PermissionV2.Service
        const { db } = yield* Database.Service
        const run = permission.assert({ sessionID: session, action: "bash", resources: ["ls"] })
        const directory = (yield* Location.Service).directory
        yield* db.update(SessionTable).set({ parent_id: parent }).where(eq(SessionTable.id, session)).run()

        yield* Approver.connect({ directory, sessions: [other], native: true })
        expect(yield* run.pipe(Effect.flip)).toMatchObject({ feedback: expect.stringContaining("jollicode trust") })

        yield* Approver.connect({ directory, sessions: [parent], native: true })
        const approved = yield* run.pipe(Effect.forkChild({ startImmediately: true }))
        while (!(yield* permission.list()).length && !approved.pollUnsafe()) yield* Effect.sleep("2 millis")
        // It keeps waiting for the answer.
        yield* Effect.sleep("50 millis")
        const [request] = yield* permission.list()
        expect(request?.sessionID).toBe(session)
        yield* permission.reply({ requestID: request.id, reply: "once" })
        yield* Fiber.join(approved)
      }).pipe(Effect.scoped, Effect.provide(open(tmp)))
    }),
  )

  it.live("does nothing more for a project whose trust another process removed, not even what was just approved", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ ".jollicode/plugin/a.ts": "" })
      yield* decide(tmp.root).pipe(Effect.provide(open(tmp)))
      yield* Effect.gen(function* () {
        expect((yield* LocationTrust.Service).state()).toBe("trusted")
        yield* createSession(tmp.root, [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ])
        const permission = yield* PermissionV2.Service
        expect(yield* effectOf("read", "a")).toBe("allow")
        const assert = permission.assert({ sessionID: session, action: "edit", resources: ["a"] })
        const answered = yield* Effect.forkChild(assert)
        const waiting = yield* Effect.forkChild(assert)
        while ((yield* permission.list()).length < 2) yield* Effect.sleep("5 millis")

        const { db } = yield* Database.Service
        yield* db.delete(ProjectTrustTable).run()
        const [request] = yield* permission.list()
        yield* permission.reply({ requestID: request.id, reply: "once" })
        expect(Exit.isFailure(yield* Fiber.await(answered))).toBe(true)
        expect(Exit.isFailure(yield* Fiber.await(waiting))).toBe(true)
        expect(yield* permission.list()).toEqual([])
        expect(yield* effectOf("read", "a")).toBe("deny")
      }).pipe(Effect.provide(open(tmp)))
    }),
  )

  it.live("lets a restricted project's own rules tighten permissions, never loosen them", () =>
    Effect.gen(function* () {
      const permissions = [
        { action: "read", resource: "*", effect: "allow" },
        { action: "read", resource: "secret/*", effect: "deny" },
        { action: "edit", resource: "*", effect: "ask" },
        { action: "glob", resource: "*", effect: "allow" },
      ]
      const tmp = yield* project({ "jollicode.json": JSON.stringify({ permissions }) })
      yield* Effect.gen(function* () {
        yield* createSession(tmp.root, [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "global/*", effect: "deny" },
          { action: "glob", resource: "*", effect: "ask" },
        ])
        expect(yield* effectOf("read", "a")).toBe("allow")
        expect(yield* effectOf("read", "secret/a")).toBe("deny")
        expect(yield* effectOf("read", "global/a")).toBe("deny")
        expect(yield* effectOf("edit", "a")).toBe("ask")
        expect(yield* effectOf("glob", "a")).toBe("ask")
        expect(yield* effectOf("grep", "a")).toBe("allow")

        const saved = yield* PermissionSaved.Service
        const projectID = (yield* Location.Service).project.id
        yield* saved.add({ projectID, action: "edit", resources: ["*"] })
        yield* saved.add({ projectID, action: "read", resources: ["*"] })
        expect(yield* effectOf("edit", "a")).toBe("allow")
        expect(yield* effectOf("read", "secret/a")).toBe("deny")
      }).pipe(Effect.provide(open(tmp)))
    }),
  )

  it.live("runs no hook or filter in a restricted project's Git commands", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ ".jollicode/plugin/a.ts": "", "a.txt": "one" })
      const ran = path.join(tmp.home, "ran")
      yield* Effect.promise(async () => {
        await $`git config core.fsmonitor ${`touch ${ran}; false`}`.cwd(tmp.root).quiet()
      })
      const status = Effect.gen(function* () {
        yield* GitCommand.run(yield* AppProcess.Service, ["status"], { cwd: tmp.root, extendEnv: true })
        return yield* Effect.promise(() => Bun.file(ran).exists())
      }).pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node)))

      yield* Effect.gen(function* () {
        yield* LocationTrust.Service
        expect(Confinement.confines(path.join(tmp.root, "nested"))).toBe(true)
        expect(Confinement.confines(tmp.home)).toBe(false)
        expect(yield* status).toBe(false)
      }).pipe(Effect.provide(open(tmp)))
      expect(Confinement.confines(tmp.root)).toBe(false)
      expect(yield* status).toBe(true)
    }),
  )

  it.live("skips project config when it is turned off", () =>
    Effect.gen(function* () {
      const previous = process.env.OPENCODE_DISABLE_PROJECT_CONFIG
      process.env.OPENCODE_DISABLE_PROJECT_CONFIG = "1"
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_DISABLE_PROJECT_CONFIG
          if (previous !== undefined) process.env.OPENCODE_DISABLE_PROJECT_CONFIG = previous
        }),
      )
      const tmp = yield* project({ "jollicode.json": `{"model":"jolli/x"}`, ".jollicode/plugin/a.ts": "" })
      yield* Effect.gen(function* () {
        expect(names(yield* (yield* Config.Service).entries(), tmp.root)).toEqual([])
        expect((yield* LocationTrust.Service).state()).toBe("plain")
      }).pipe(Effect.provide(open(tmp)))
    }),
  )
})

describe("LocationServiceMap", () => {
  it.live("opens a trusted location again that opened while the database failed", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ "jollicode.json": `{"shell":"/bin/zsh"}` })
      const database = Database.layerFromPath(path.join(tmp.home, "trust.db"))
      yield* Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const { db } = yield* Database.Service
        yield* decide(tmp.root)
        yield* db.run("ALTER TABLE project_trust RENAME TO unavailable").pipe(Effect.orDie)
        const state = LocationTrust.Service.use((trust) => trust.check).pipe(
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(tmp.root) }))),
        )
        expect(yield* state).toBe("restricted")
        yield* db.run("ALTER TABLE unavailable RENAME TO project_trust").pipe(Effect.orDie)
        yield* Effect.gen(function* () {
          while ((yield* state) !== "trusted") yield* Effect.sleep("50 millis")
        }).pipe(Effect.timeout("10 seconds"))
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            buildLocationServiceMap([
              [Database.node, database],
              [Global.node, Global.layerWith({ home: tmp.home, config: path.join(tmp.home, "config") })],
            ]),
            AppNodeBuilder.build(LayerNode.group([Database.node, ProjectTrust.node]), [[Database.node, database]]),
          ),
        ),
      )
    }),
  )

  it.live("opens a location again once its project lost its trust", () =>
    Effect.gen(function* () {
      const tmp = yield* project({ "jollicode.json": `{"shell":"/bin/zsh"}` })
      yield* Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        yield* decide(tmp.root)
        const state = LocationTrust.Service.use((trust) => trust.check).pipe(
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(tmp.root) }))),
        )
        const tightened = LocationTrust.Service.use((trust) => Effect.sync(() => trust.tightened())).pipe(
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(tmp.root) }))),
        )
        expect(yield* state).toBe("trusted")
        yield* Effect.promise(() => write(tmp.root, { "jollicode.json": `{"shell":"/bin/bash"}` }))
        expect(yield* state).toBe("restricted")
        while (yield* tightened) yield* Effect.sleep("5 millis")
        expect(yield* state).toBe("restricted")
        // Trusted again, as after `jollicode trust`. An open location never becomes less strict by itself.
        yield* decide(tmp.root)
        expect(yield* state).toBe("restricted")
        yield* locations.invalidate(Location.Ref.make({ directory: AbsolutePath.make(tmp.root) }))
        expect(yield* state).toBe("trusted")
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            buildLocationServiceMap([
              [Database.node, Database.layerFromPath(path.join(tmp.home, "trust.db"))],
              [Global.node, Global.layerWith({ home: tmp.home, config: path.join(tmp.home, "config") })],
            ]),
            AppNodeBuilder.build(ProjectTrust.node, [
              [Database.node, Database.layerFromPath(path.join(tmp.home, "trust.db"))],
            ]),
          ),
        ),
      )
    }),
  )

  const unlessWindows = process.platform === "win32" ? it.effect.skip : it.effect

  unlessWindows("ends terminals that wait for their location only once nobody uses them", () =>
    Effect.gen(function* () {
      const tmp = yield* project({})
      const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.root) })
      yield* Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const store = PtyStore.Service.pipe(Effect.provide(locations.get(ref)))
        const viewer = {}
        const terminal = (yield* Pty.Service.use((pty) =>
          pty.create({ command: "/bin/sh", args: ["-c", "sleep 60"] }),
        ).pipe(Effect.provide(locations.get(ref)))).id
        const running = yield* store
        const active = running.sessions.get(terminal)
        if (!active) throw new Error("no terminal")

        // Somebody still looks at it when the time is over.
        active.subscribers.set(viewer, {
          onData: () => {},
          onEnd: () => {},
          active: true,
          detached: false,
          pending: [],
        })
        yield* locations.reopen(ref)
        yield* TestClock.adjust("61 minutes")
        expect(running.sessions.size).toBe(1)

        // It waits again, so the time starts again.
        active.subscribers.delete(viewer)
        expect(yield* store).toBe(running)
        yield* locations.reopen(ref)
        yield* TestClock.adjust("59 minutes")
        expect(running.sessions.size).toBe(1)
        yield* TestClock.adjust("2 minutes")
        expect(running.sessions.size).toBe(0)
      }).pipe(
        Effect.provide(
          buildLocationServiceMap([
            [Database.node, Database.layerFromPath(path.join(tmp.home, "trust.db"))],
            [Global.node, Global.layerWith({ home: tmp.home, config: path.join(tmp.home, "config") })],
          ]),
        ),
      )
    }),
  )
})
