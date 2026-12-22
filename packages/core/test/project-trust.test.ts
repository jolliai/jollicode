import { describe, expect } from "bun:test"
import { $ } from "bun"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import fs from "fs/promises"
import path from "path"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProjectTrustTable } from "@opencode-ai/core/project/sql"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { ProjectTrustContent } from "@opencode-ai/core/project/trust-content"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EffectFlock.node, ProjectTrust.node])))
const file = path.join(".jollicode", "plugin", "a.ts")

const temporary = Effect.acquireRelease(
  Effect.promise(() => tmpdir()),
  (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
).pipe(Effect.map((tmp) => tmp.path))

function write(root: string, text: string, name = file) {
  return Effect.promise(async () => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await fs.writeFile(path.join(root, name), text)
  })
}

function repository(directory: string) {
  return Effect.promise(async () => {
    await fs.mkdir(directory, { recursive: true })
    await $`git init`.cwd(directory).quiet()
    await $`git config core.fsmonitor false`.cwd(directory).quiet()
    await $`git config commit.gpgsign false`.cwd(directory).quiet()
    await $`git config user.email test@opencode.test`.cwd(directory).quiet()
    await $`git config user.name Test`.cwd(directory).quiet()
    await $`git commit --allow-empty -m root`.cwd(directory).quiet()
  })
}

const target = (directory: string) => ({ directory, worktree: directory })

const inspect = (directory: string) => ProjectTrust.Service.use((trust) => trust.inspect(target(directory)))

const decide = Effect.fnUntraced(function* (directory: string, decision: ProjectTrust.Decision = "trusted") {
  const report = yield* inspect(directory)
  if (!report.fingerprint) return yield* Effect.die("no fingerprint")
  const trust = yield* ProjectTrust.Service
  return yield* trust.decide({ ...target(directory), fingerprint: report.fingerprint, decision })
})

const rows = Database.Service.use(({ db }) => db.select().from(ProjectTrustTable).all().pipe(Effect.orDie))

describe("ProjectTrust", () => {
  it.live("treats a project without protected content as plain", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, `{"model":"jolli/x"}`, "jollicode.json")
      const report = yield* inspect(root)
      expect(report.state).toBe("plain")
      expect(report.items).toEqual([])
      expect(yield* rows).toEqual([])
    }),
  )

  it.live("restricts until the current content is trusted", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      const first = yield* inspect(root)
      expect(first.state).toBe("restricted")
      expect(first.declined).toBe(false)
      expect(first.items).toEqual([{ kind: "plugin", path: ".jollicode/plugin/a.ts" }])
      expect((yield* decide(root)).state).toBe("trusted")
      expect((yield* inspect(root)).state).toBe("trusted")

      yield* write(root, "two")
      expect((yield* inspect(root)).state).toBe("restricted")
      yield* write(root, "one")
      expect((yield* inspect(root)).state).toBe("trusted")
    }),
  )

  it.live("keeps a declined project restricted until the user changes their mind", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      const declined = yield* decide(root, "declined")
      expect([declined.state, declined.declined]).toEqual(["restricted", true])
      expect((yield* decide(root)).state).toBe("trusted")
      expect((yield* decide(root, "declined")).state).toBe("restricted")
      expect(yield* rows).toHaveLength(1)
    }),
  )

  it.live("refuses a decision on content the user did not see", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      const seen = yield* inspect(root)
      yield* write(root, "two")
      const error = yield* ProjectTrust.Service.use((trust) =>
        trust.decide({ ...target(root), fingerprint: seen.fingerprint ?? "", decision: "trusted" }),
      ).pipe(Effect.flip)
      expect(error).toBeInstanceOf(ProjectTrust.ChangedError)
      expect(yield* rows).toEqual([])
    }),
  )

  it.live("shares trust between registered worktrees only", () =>
    Effect.gen(function* () {
      const tmp = yield* temporary
      const main = path.join(tmp, "main")
      const linked = path.join(tmp, "linked")
      const clone = path.join(tmp, "clone")
      const forged = path.join(tmp, "forged")
      yield* repository(main)
      yield* Effect.promise(async () => {
        await $`git worktree add --detach ${linked} HEAD`.cwd(main).quiet()
        await $`git clone ${main} ${clone}`.quiet()
        await fs.mkdir(forged)
        await fs.writeFile(path.join(forged, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "linked")}`)
      })
      for (const directory of [main, linked, clone, forged]) yield* write(directory, "one")
      yield* decide(main)

      expect((yield* inspect(linked)).state).toBe("trusted")
      expect((yield* inspect(clone)).state).toBe("restricted")
      expect((yield* inspect(forged)).state).toBe("restricted")
    }),
  )

  it.live("says when the content changed since the user last decided", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      expect((yield* inspect(root)).changed).toBeFalsy()
      expect((yield* decide(root)).changed).toBeFalsy()
      yield* write(root, "two")
      expect((yield* inspect(root)).changed).toBe(true)
      expect((yield* decide(root, "declined")).changed).toBeFalsy()
      expect((yield* inspect(root)).changed).toBeFalsy()
      yield* write(root, "three")
      expect((yield* inspect(root)).changed).toBe(true)
      const trust = yield* ProjectTrust.Service
      yield* trust.revoke(target(root))
      expect((yield* inspect(root)).changed).toBeFalsy()
    }),
  )

  it.live("can decline the present content while it revokes", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const trust = yield* ProjectTrust.Service
      const guard = yield* trust.open(target(root))
      expect(yield* trust.revoke(target(root), { decline: true })).toBe(1)
      expect(yield* guard.lost).toBe("revoked")
      const report = yield* inspect(root)
      expect([report.state, report.declined]).toEqual(["restricted", true])
      expect(yield* rows).toHaveLength(1)
    }),
  )

  it.live("revokes also when the present content cannot be read", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      yield* write(root, "x".repeat(21 * 1024 * 1024))
      const trust = yield* ProjectTrust.Service
      expect(yield* trust.revoke(target(root), { decline: true })).toBe(1)
      expect(yield* rows).toEqual([])
    }),
  )

  it.live("revokes every record of the repository and no other", () =>
    Effect.gen(function* () {
      const tmp = yield* temporary
      const main = path.join(tmp, "main")
      const linked = path.join(tmp, "linked")
      const other = path.join(tmp, "other")
      yield* repository(main)
      yield* repository(other)
      yield* Effect.promise(() => $`git worktree add --detach ${linked} HEAD`.cwd(main).quiet())
      yield* write(main, "one")
      yield* write(linked, "two")
      yield* write(other, "one")
      for (const directory of [main, linked, other]) yield* decide(directory)

      const trust = yield* ProjectTrust.Service
      expect(yield* trust.revoke(target(main))).toBe(2)
      expect((yield* inspect(main)).state).toBe("restricted")
      expect((yield* inspect(linked)).state).toBe("restricted")
      expect((yield* inspect(other)).state).toBe("trusted")
      expect(yield* trust.revoke(target(main))).toBe(0)
    }),
  )

  it.live("restricts content that is too large to check", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      yield* Effect.promise(() =>
        fs.writeFile(path.join(root, ".jollicode", "large"), Buffer.alloc(20 * 1024 * 1024 + 1)),
      )
      const report = yield* inspect(root)
      expect(report.state).toBe("restricted")
      expect(report.fingerprint).toBeUndefined()
      expect(report.problem).toEqual({ reason: "too_large", path: path.join(root, ".jollicode", "large") })
    }),
  )

  it.live("restricts a project it cannot identify", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const report = yield* inspect(path.join(root, "missing"))
      expect(report.state).toBe("restricted")
      expect(report.problem?.reason).toBe("unreadable")
    }),
  )

  it.live("restricts when the database fails, and says that nothing was saved", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const { db } = yield* Database.Service
      yield* db.run("DROP TABLE project_trust").pipe(Effect.orDie)

      const report = yield* inspect(root)
      expect(report.state).toBe("restricted")
      expect(report.problem?.reason).toBe("database")
      const trust = yield* ProjectTrust.Service
      const fingerprint = report.fingerprint ?? ""
      const failed = yield* trust.decide({ ...target(root), fingerprint, decision: "trusted" }).pipe(Effect.flip)
      expect(failed).toBeInstanceOf(ProjectTrust.StoreError)
      expect(yield* trust.revoke(target(root)).pipe(Effect.flip)).toBeInstanceOf(ProjectTrust.StoreError)
    }),
  )

  // Writes like Jolli Code does: `inside` is its own change, `outside` is someone else's at the same moment.
  const update = (root: string, inside: string, outside: Effect.Effect<unknown> = Effect.void) =>
    ProjectTrust.Service.use((trust) =>
      trust.update(target(root), (before) =>
        Effect.gen(function* () {
          const config = path.join(root, "jollicode.json")
          const from = before.content?.files.find((item) => item.path === config)?.text
          yield* write(root, inside, "jollicode.json")
          yield* outside
          return before.content && ProjectTrustContent.replaced(before.content, [{ path: config, from, to: inside }])
        }),
      ),
    )

  it.live("keeps a trusted project trusted after its own write", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      expect((yield* update(root, `{"mcp":{"a":{"type":"remote","url":"https://a.test"}}}`)).state).toBe("trusted")
      expect((yield* inspect(root)).state).toBe("trusted")
    }),
  )

  it.live("trusts what a user adds to a plain project", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      expect((yield* update(root, `{"mcp":{"a":{"type":"remote","url":"https://a.test"}}}`)).state).toBe("trusted")
    }),
  )

  it.live("does not extend trust to a change made at the same time", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      expect((yield* update(root, "{}", write(root, "two"))).state).toBe("restricted")
      expect((yield* inspect(root)).state).toBe("restricted")
    }),
  )

  it.live("does not extend trust that was removed during the write", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const trust = yield* ProjectTrust.Service
      expect((yield* update(root, "{}", Effect.orDie(trust.revoke(target(root))))).state).toBe("restricted")
      expect(yield* rows).toEqual([])
    }),
  )

  it.live("leaves a restricted project restricted after a write", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      expect((yield* update(root, "{}")).state).toBe("restricted")
      expect(yield* rows).toEqual([])
    }),
  )

  it.live("waits for a write in progress before calling a project restricted", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const written = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const trust = yield* ProjectTrust.Service
      const writing = yield* update(
        root,
        `{"shell":"/bin/sh"}`,
        Deferred.succeed(written, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      ).pipe(Effect.forkChild)
      yield* Deferred.await(written)
      expect((yield* inspect(root)).state).toBe("restricted")

      const settled = yield* trust.settle(target(root)).pipe(Effect.forkChild)
      yield* Effect.sleep("300 millis")
      expect(settled.pollUnsafe()).toBeUndefined()
      yield* Deferred.succeed(finish, undefined)
      expect((yield* Fiber.join(settled)).state).toBe("trusted")
      expect((yield* Fiber.join(writing)).state).toBe("trusted")
    }),
  )

  it.live("notices that trust is gone without reading the project", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const trust = yield* ProjectTrust.Service
      const guard = yield* trust.open(target(root))

      // Changed content is for `check` to find. The saved record is still there.
      yield* write(root, "two")
      expect(yield* guard.recorded).toBe("trusted")
      // As another process would remove it.
      yield* Database.Service.use(({ db }) => db.delete(ProjectTrustTable).run().pipe(Effect.orDie))
      expect(guard.state()).toBe("trusted")
      expect(yield* guard.recorded).toBe("restricted")
      expect(yield* guard.lost).toBe("revoked")
    }),
  )

  it.live("tells changed content from trust that was taken back", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const trust = yield* ProjectTrust.Service
      const guard = yield* trust.open(target(root))
      yield* write(root, "two")
      expect(yield* guard.check).toBe("restricted")
      expect(yield* guard.lost).toBe("changed")
      expect(yield* guard.recorded).toBe("restricted")
    }),
  )

  it.effect("keeps trust while a file is only being replaced", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const guard = yield* (yield* ProjectTrust.Service).open(target(root))
      const saving = path.join(root, ".jollicode", "plugin", "a.ts.tmp")
      yield* Effect.promise(() => fs.rename(path.join(root, file), saving))
      const check = yield* guard.check.pipe(Effect.forkChild({ startImmediately: true }))
      // Real time for the first look, which finds the file missing. The next one waits for the test's clock.
      yield* Effect.promise(() => Bun.sleep(100))
      expect(check.pollUnsafe()).toBeUndefined()
      yield* Effect.promise(() => fs.rename(saving, path.join(root, file)))
      // More than once, because on a busy computer the first look may still be going on.
      while (!check.pollUnsafe()) {
        yield* TestClock.adjust("1 second")
        yield* Effect.promise(() => Bun.sleep(5))
      }
      expect(yield* Fiber.join(check)).toBe("trusted")
      expect(guard.tightened()).toBe(false)
    }),
  )

  it.live("keeps an open project trusted while the database cannot be read, but not a changed one", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const guard = yield* (yield* ProjectTrust.Service).open(target(root))
      const { db } = yield* Database.Service
      yield* db.run("ALTER TABLE project_trust RENAME TO unavailable").pipe(Effect.orDie)
      expect(yield* guard.recorded).toBe("trusted")
      expect(yield* guard.check).toBe("trusted")
      yield* db.run("ALTER TABLE unavailable RENAME TO project_trust").pipe(Effect.orDie)
      expect(yield* guard.check).toBe("trusted")
      yield* db.run("ALTER TABLE project_trust RENAME TO unavailable").pipe(Effect.orDie)
      yield* write(root, "two")
      expect(yield* guard.check).toBe("restricted")
      expect(yield* guard.lost).toBe("changed")
    }),
  )

  it.live("keeps an open project trusted when the database fails while its settings load", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const guard = yield* (yield* ProjectTrust.Service).open(target(root))
      const { db } = yield* Database.Service
      const reads: string[] = []
      const load = (during: Effect.Effect<unknown>) =>
        guard.load((state) => during.pipe(Effect.andThen(Effect.sync(() => reads.push(state))), Effect.as(state)))
      expect(yield* load(db.run("ALTER TABLE project_trust RENAME TO unavailable").pipe(Effect.orDie))).toBe("trusted")
      expect(reads).toEqual(["trusted"])
      expect(guard.tightened()).toBe(false)
      expect(yield* load(write(root, "two"))).toBe("restricted")
      expect(yield* guard.lost).toBe("changed")
    }),
  )

  it.live("opens a trusted project as trusted when the database fails only once", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const { db } = yield* Database.Service
      yield* db.run("ALTER TABLE project_trust RENAME TO unavailable").pipe(Effect.orDie)
      const opening = yield* (yield* ProjectTrust.Service).open(target(root)).pipe(Effect.forkChild)
      // The first look takes a few milliseconds. The next one comes only after a pause.
      yield* Effect.sleep("100 millis")
      yield* db.run("ALTER TABLE unavailable RENAME TO project_trust").pipe(Effect.orDie)
      expect((yield* Fiber.join(opening)).state()).toBe("trusted")
    }),
  )

  it.live("says when a project turns out to be trusted that opened while the database failed", () =>
    Effect.gen(function* () {
      const [trusted, untrusted] = yield* Effect.all([temporary, temporary])
      yield* Effect.forEach([trusted, untrusted], (root) => repository(root).pipe(Effect.andThen(write(root, "one"))))
      yield* decide(trusted)
      const { db } = yield* Database.Service
      yield* db.run("ALTER TABLE project_trust RENAME TO unavailable").pipe(Effect.orDie)
      const trust = yield* ProjectTrust.Service
      const guards = yield* Effect.all([trust.open(target(trusted)), trust.open(target(untrusted))], {
        concurrency: "unbounded",
      })
      expect(guards.map((guard) => guard.state())).toEqual(["restricted", "restricted"])
      const other = yield* guards[1].recovered.pipe(Effect.forkChild({ startImmediately: true }))
      yield* db.run("ALTER TABLE unavailable RENAME TO project_trust").pipe(Effect.orDie)
      yield* guards[0].recovered.pipe(Effect.timeout("10 seconds"))
      // What is open was built without trust, so it stays restricted until the project is opened again.
      expect(yield* guards[0].check).toBe("restricted")
      expect((yield* trust.open(target(trusted))).state()).toBe("trusted")
      yield* Effect.sleep("1500 millis")
      expect(other.pollUnsafe()).toBeUndefined()
    }),
  )

  it.live("notices by itself that another process removed the trust", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      yield* repository(root)
      yield* write(root, "one")
      yield* decide(root)
      const guard = yield* (yield* ProjectTrust.Service).open(target(root))
      expect(guard.state()).toBe("trusted")
      const { db } = yield* Database.Service
      yield* db.delete(ProjectTrustTable).run().pipe(Effect.orDie)
      expect(yield* guard.lost.pipe(Effect.timeout("10 seconds"))).toBe("revoked")
      expect(guard.state()).toBe("restricted")
    }),
  )

  it.live("restricts every open window of a repository as soon as its trust is removed here", () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const other = yield* temporary
      yield* Effect.forEach([root, other], (directory) =>
        repository(directory).pipe(Effect.andThen(write(directory, "one")), Effect.andThen(decide(directory))),
      )
      const trust = yield* ProjectTrust.Service
      const guards = yield* Effect.all([trust.open(target(root)), trust.open(target(root)), trust.open(target(other))])
      yield* trust.revoke(target(root))
      expect(guards.map((guard) => guard.state())).toEqual(["restricted", "restricted", "trusted"])
      expect(yield* guards[0].lost).toBe("revoked")
    }),
  )
})
