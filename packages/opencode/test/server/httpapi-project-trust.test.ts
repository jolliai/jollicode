import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { afterEach, describe, expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { mkdir, realpath } from "fs/promises"
import path from "path"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { trustSharedProject } from "../fixture/trust"
import { testEffect } from "../lib/effect"
import { withEnv } from "../lib/with-env"
import { waitGlobalBusEvent } from "./global-bus"

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

const config = { formatter: false, lsp: false, shell: "/bin/sh" } as const
const item = { kind: "setting", path: "jollicode.json", detail: "shell: /bin/sh" }

const request = (directory: string, method = "GET", body?: unknown, route = "/project/trust") =>
  Effect.promise(async () => {
    const response = await Server.Default().app.request(route, {
      method,
      headers: { "content-type": "application/json", "x-jollicode-directory": directory },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  })

const next = (type: string, directory: string) =>
  waitGlobalBusEvent({
    message: `timed out waiting for ${type}`,
    predicate: (event) => event.payload.type === type && event.directory === directory,
  }).pipe(Effect.forkScoped({ startImmediately: true }))

const recording = (directory: string) =>
  Effect.gen(function* () {
    const types: string[] = []
    const listen = (event: GlobalEvent) => {
      if (event.directory === directory) types.push(event.payload.type)
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => GlobalBus.on("event", listen)),
      () => Effect.sync(() => GlobalBus.off("event", listen)),
    )
    return types
  })

describe("project trust HttpApi", () => {
  it.live("names the same root for every directory of a repository", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config })
      const sub = path.join(dir, "sub")
      yield* Effect.promise(() => mkdir(sub))
      const root = yield* Effect.promise(() => realpath(path.join(dir, ".git")))
      expect((yield* request(dir)).body.root).toBe(root)
      expect((yield* request(sub)).body.root).toBe(root)
    }),
  )

  it.live("shows what a project wants to run, and opens it again once it is trusted", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config })
      const before = yield* request(dir)
      expect(before).toMatchObject({
        status: 200,
        body: { available: true, active: "restricted", state: "restricted", declined: false, changed: false },
      })
      expect(before.body.items).toContainEqual(item)
      expect(before.body).not.toHaveProperty("content")

      const updated = yield* next("project.trust.updated", dir)
      const disposed = yield* next("server.instance.disposed", dir)
      const decided = yield* request(dir, "POST", { fingerprint: before.body.fingerprint, decision: "trusted" })
      expect(decided).toMatchObject({ status: 200, body: { state: "trusted" } })
      yield* Fiber.join(updated)
      yield* Fiber.join(disposed)
      expect((yield* request(dir)).body).toMatchObject({ active: "trusted", state: "trusted" })
      expect((yield* request(dir, "GET", undefined, "/config")).body).toMatchObject({ shell: "/bin/sh" })
    }),
  )

  it.live("remembers that the user declined and does not open the project again", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config })
      const { fingerprint } = (yield* request(dir)).body
      const events = yield* recording(dir)
      expect(yield* request(dir, "POST", { fingerprint, decision: "declined" })).toMatchObject({
        status: 200,
        body: { active: "restricted", state: "restricted", declined: true },
      })
      expect((yield* request(dir)).body).toMatchObject({ declined: true })
      yield* Effect.sleep("50 millis")
      expect(events).toContain("project.trust.updated")
      expect(events).not.toContain("server.instance.disposed")
    }),
  )

  it.live("refuses a decision about content that is not there any more and returns the new list", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config })
      const { fingerprint } = (yield* request(dir)).body
      yield* Effect.promise(() => Bun.write(path.join(dir, ".jollicode/plugin/new.ts"), "export default {}\n"))
      const refused = yield* request(dir, "POST", { fingerprint, decision: "trusted" })
      expect(refused).toMatchObject({
        status: 409,
        body: { _tag: "ProjectTrustChangedError", trust: { active: "restricted", state: "restricted" } },
      })
      expect(refused.body.trust.fingerprint).not.toBe(fingerprint)
      expect(refused.body.trust.items.map((entry: { kind: string }) => entry.kind)).toContain("plugin")
      expect((yield* request(dir)).body).toMatchObject({ state: "restricted", declined: false })
    }),
  )

  it.live("takes trust away and does not ask about the same content again", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config })
      yield* Effect.promise(() => trustSharedProject(dir))
      expect((yield* request(dir)).body).toMatchObject({ active: "trusted", state: "trusted" })
      const disposed = yield* next("server.instance.disposed", dir)
      expect(yield* request(dir, "DELETE")).toMatchObject({
        status: 200,
        body: { active: "restricted", state: "restricted", declined: true },
      })
      yield* Fiber.join(disposed)
      expect((yield* request(dir)).body).toMatchObject({ active: "restricted", declined: true })
    }),
  )

  it.live("opens a restricted project again when nothing in it needs trust any more", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config })
      yield* request(dir)
      yield* Effect.promise(() => Bun.write(path.join(dir, "jollicode.json"), `{"model":"a/b"}`))
      const { active, state, fingerprint } = (yield* request(dir)).body
      expect({ active, state }).toEqual({ active: "restricted", state: "plain" })
      const disposed = yield* next("server.instance.disposed", dir)
      expect((yield* request(dir, "POST", { fingerprint, decision: "trusted" })).status).toBe(200)
      yield* Fiber.join(disposed)
      expect((yield* request(dir)).body).toMatchObject({ active: "plain", state: "plain" })
      // Nothing was recorded, so new content is asked about as in a project that was never trusted.
      yield* Effect.promise(() => Bun.write(path.join(dir, "jollicode.json"), `{"shell":"/bin/sh"}`))
      expect((yield* request(dir)).body).toMatchObject({ active: "plain", state: "restricted", changed: false })
    }),
  )

  // The command that stands in for a reply is a shell script.
  const unlessWindows = process.platform === "win32" ? it.live.skip : it.live
  unlessWindows("answers at once while a reply is running, and opens the project again after it", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true, config })
      const { fingerprint } = (yield* request(dir)).body
      const session = (yield* request(dir, "POST", {}, "/session")).body
      const started = path.join(dir, ".git", "started")
      const go = path.join(dir, ".git", "go")
      const reply = yield* request(
        dir,
        "POST",
        { agent: "build", command: `touch '${started}'; until [ -f '${go}' ]; do sleep 0.02; done; echo finished` },
        `/session/${session.id}/shell`,
      ).pipe(Effect.forkScoped({ startImmediately: true }))
      while (!(yield* Effect.promise(() => Bun.file(started).exists()))) yield* Effect.sleep("5 millis")

      const events = yield* recording(dir)
      const disposed = yield* next("server.instance.disposed", dir)
      for (const _ of [1, 2]) {
        expect((yield* request(dir, "POST", { fingerprint, decision: "trusted" })).body).toMatchObject({
          active: "restricted",
          state: "trusted",
        })
      }
      yield* Effect.sleep("100 millis")
      expect(events).not.toContain("server.instance.disposed")
      yield* Effect.promise(() => Bun.write(go, ""))
      expect(JSON.stringify((yield* Fiber.join(reply)).body)).toContain("finished")
      yield* Fiber.join(disposed)
      expect((yield* request(dir)).body).toMatchObject({ active: "trusted" })
      expect(events.filter((type) => type === "server.instance.disposed")).toHaveLength(1)
    }),
  )

  it.live("offers no trust in managed mode", () =>
    withEnv({ JOLLICODE_MANAGED_CLI: "1" }, () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped({ git: true, config })
        const { body } = yield* request(dir)
        expect(body).toMatchObject({ available: false, active: "plain", state: "plain", items: [] })
        const decision = { fingerprint: "x", decision: "trusted" }
        expect((yield* request(dir, "POST", decision)).status).toBe(403)
        expect((yield* request(dir, "DELETE")).status).toBe(403)
      }),
    ),
  )
})
