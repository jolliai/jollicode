import { approvedProject } from "../../core/test/fixture/project-trust"
import fs from "fs/promises"
import { expect } from "bun:test"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { Command } from "@opencode/core/command"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ModelsDev } from "@opencode/core/models-dev"
import { Session } from "@opencode/core/session"
import { SessionCommandCompletion } from "@opencode/core/session/command-completion"
import { SessionExecution } from "@opencode/core/session/execution"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer, Redacted } from "effect"
import path from "path"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { InteractivePrompt } from "../src/interactive-prompt"
import { createEmbeddedRoutes } from "../src/routes"

it.live("admits synthetic messages and compaction requests without booting or requiring the session Location", () =>
  Effect.gen(function* () {
    const activeDir = yield* tmpdirScoped()
    const deletedDir = yield* tmpdirScoped()
    yield* Effect.promise(() =>
      Bun.write(path.join(activeDir.path, ".jollicode/commands/preflight.md"), "Result: !`echo shell-fixture`"),
    )
    const activeLocation = LocationServiceMap.canonical(
      Location.Ref.make({ directory: AbsolutePath.make(activeDir.path) }),
    )
    const deletedLocation = LocationServiceMap.canonical(
      Location.Ref.make({ directory: AbsolutePath.make(deletedDir.path) }),
    )

    const replacements: LayerNode.Replacements = [
      approvedProject,
      Global.node.replace(tempGlobalLayer),
      Database.node.replace(Database.node),
      Bus.node.replace(Bus.node),
      App.node.replace(App.node),
      ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ]

    const context = yield* Layer.build(
      createEmbeddedRoutes({}, replacements).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const sessions = Context.get(context, Session.Service)
    const db = Context.get(context, Database.Service).db
    const locations = Context.get(context, LocationServiceMap.Service)
    const key = Redacted.make("session-admission-fixture")
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(Effect.provideService(InteractivePrompt.Key, key), HttpEffect.toWebHandlerWith(context))

    const post = (route: string, body: unknown, signed = false) =>
      Effect.promise(() => {
        const json = JSON.stringify(body)
        return handler(
          new Request(`http://opencode.local${route}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(signed ? { [InteractivePrompt.header]: InteractivePrompt.sign(key, route, json) } : {}),
            },
            body: json,
          }),
        )
      })

    const coldSession = yield* sessions.create({ location: activeLocation, title: "cold" })
    const strandedSession = yield* sessions.create({ location: deletedLocation, title: "stranded" })

    // Remove the worktree directory after session creation to model a pruned worktree.
    yield* Effect.promise(() => fs.rm(deletedDir.path, { recursive: true, force: true }))
    expect(yield* locations.keys).toEqual([])

    const coldSynthetic = yield* post(`/api/session/${coldSession.id}/synthetic`, {
      text: "background notice",
      resume: false,
    })
    expect(coldSynthetic.status).toBe(200)
    expect(yield* locations.keys).toEqual([])

    const coldCompact = yield* post(`/api/session/${coldSession.id}/compact`, {})
    expect(coldCompact.status).toBe(200)
    expect(yield* locations.keys).toEqual([])

    const strandedSynthetic = yield* post(`/api/session/${strandedSession.id}/synthetic`, {
      text: "note on deleted worktree",
      resume: false,
    })
    expect(strandedSynthetic.status).toBe(200)

    const strandedCompact = yield* post(`/api/session/${strandedSession.id}/compact`, {})
    expect(strandedCompact.status).toBe(200)

    expect((yield* sessions.inbox(strandedSession.id)).map((item) => item.type)).toEqual(["synthetic", "compaction"])

    const messageID = SessionMessage.ID.create()
    const command = `/api/session/${coldSession.id}/command`
    const run = (text: string) => post(command, { name: "init", text, experimental: { messageID } })
    expect(
      (yield* Effect.all([run("first admission"), run("concurrent retry")], { concurrency: "unbounded" })).map(
        (response) => response.status,
      ),
    ).toEqual([204, 204])
    expect(yield* SessionCommandCompletion.get(db, messageID)).toMatchObject({
      session_id: coldSession.id,
      admission_seq: expect.any(Number),
      dispatched: true,
      completed_message_id: null,
    })
    const uncertainID = SessionMessage.ID.create()
    yield* SessionCommandCompletion.reserve(db, { sessionID: coldSession.id, messageID: uncertainID, name: "init" })
    const uncertain = yield* post(command, {
      name: "init",
      text: "uncertain",
      experimental: { messageID: uncertainID },
    })
    expect(uncertain.status).toBe(500)
    expect(yield* Effect.promise(() => uncertain.text())).toContain("execution status is unknown")
    expect(
      (yield* post(command, {
        name: "init",
        text: "do not expand",
        experimental: { messageID },
      })).status,
    ).toBe(204)
    const renamed = yield* post(command, {
      name: "removed-command",
      text: "do not expand",
      experimental: { messageID },
    })
    expect(renamed.status).toBe(500)
    expect(yield* Effect.promise(() => renamed.text())).toContain("conflicts with an existing durable record")
    const items = yield* sessions.inbox(coldSession.id)
    expect(items.filter((item) => item.type === "user")).toMatchObject([{ id: messageID }])
    const course = yield* sessions.create({
      location: activeLocation,
      metadata: { jolli: { courseId: "example:course:3", assistantId: "example:course:5" } },
    })
    const courseCommand = `/api/session/${course.id}/command`
    const conflictingInput = {
      name: "init",
      text: "different Session",
      experimental: { messageID },
    }
    const unsigned = yield* post(courseCommand, conflictingInput)
    expect(unsigned.status).toBe(500)
    expect(yield* Effect.promise(() => unsigned.text())).toContain(
      "Commands in a course session must be sent from a trusted client",
    )
    const conflict = yield* post(courseCommand, conflictingInput, true)
    expect(conflict.status).toBe(500)
    expect(yield* Effect.promise(() => conflict.text())).toContain("conflicts with an existing durable record")
    const shell = yield* post(`/api/session/${course.id}/shell`, { command: "exit 0" })
    expect(shell.status).toBe(503)
    expect(yield* Effect.promise(() => shell.text())).toContain(
      "Shell commands are not available in course sessions yet",
    )
    expect(yield* sessions.inbox(course.id)).toEqual([])

    const preflightID = SessionMessage.ID.create()
    const preflight = () =>
      post(
        courseCommand,
        {
          name: "preflight",
          text: "",
          experimental: { messageID: preflightID },
        },
        true,
      )
    yield* Effect.forEach(yield* Effect.all([preflight(), preflight()], { concurrency: "unbounded" }), (response) =>
      Effect.gen(function* () {
        expect(response.status).toBe(500)
        expect(yield* Effect.promise(() => response.text())).toContain(
          "Command templates cannot run shell commands in a course session",
        )
      }),
    )
    expect(yield* SessionCommandCompletion.get(db, preflightID)).toBeUndefined()
    expect(
      (yield* post(
        courseCommand,
        {
          name: "init",
          text: "retry after correcting the command",
          experimental: { messageID: preflightID },
        },
        true,
      )).status,
    ).toBe(204)
    expect(yield* sessions.inbox(course.id)).toMatchObject([{ id: preflightID }])

    const locationContext = yield* locations.contextEffect(activeLocation)
    const commands = Context.get(locationContext, Command.Service)
    const calls: string[] = []
    yield* commands.transform((editor) => {
      editor.add({
        name: "started-failure",
        execute: () =>
          Effect.sync(() => calls.push("external work")).pipe(
            Effect.andThen(Effect.fail(new Error("external failure"))),
          ),
      })
    })
    const startedID = SessionMessage.ID.create()
    const started = () => post(command, { name: "started-failure", text: "", experimental: { messageID: startedID } })
    const failed = yield* started()
    expect(failed.status).toBe(500)
    expect(yield* Effect.promise(() => failed.text())).toContain("external failure")
    const retry = yield* started()
    expect(retry.status).toBe(500)
    expect(yield* Effect.promise(() => retry.text())).toContain("execution status is unknown")
    expect(calls).toEqual(["external work"])
  }),
)
