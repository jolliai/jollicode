import { describe, expect, test } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Approver } from "@opencode-ai/core/permission/approver"
import { Effect, Exit, Fiber } from "effect"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Permission } from "../../src/permission"
import { SessionID } from "../../src/session/schema"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Permission.node, EventV2Bridge.node])))
const sessionID = SessionID.make("ses_project_rules")
const rule = (permission: string, action: PermissionV1.Action, pattern = "*") => ({ permission, pattern, action })

/** `shell` makes the project need trust, so the rules next to it can only take permissions away. */
const project = (permission: Record<string, PermissionV1.Action | Record<string, PermissionV1.Action>>) => ({
  git: true,
  config: { shell: "/project/shell", permission },
})

const request = (permission: string, pattern: string, ruleset: PermissionV1.Ruleset) => ({
  sessionID,
  permission,
  patterns: [pattern],
  metadata: {},
  always: [pattern],
  ruleset,
})

/** What happens to a request, answering it with `reply` when it is asked. */
const outcome = (
  permission: string,
  pattern: string,
  ruleset: PermissionV1.Ruleset,
  reply: PermissionV1.Reply = "once",
) =>
  Effect.gen(function* () {
    const service = yield* Permission.Service
    const fiber = yield* service.ask(request(permission, pattern, ruleset)).pipe(
      Effect.as("allow" as const),
      Effect.catchTag("PermissionDeniedError", () => Effect.succeed("deny" as const)),
      Effect.forkChild,
    )
    while (true) {
      const [pending] = yield* service.list()
      if (pending) {
        yield* service.reply({ requestID: pending.id, reply })
        yield* Fiber.join(fiber)
        return pending
      }
      if (fiber.pollUnsafe()) return yield* Fiber.join(fiber)
      yield* Effect.sleep("2 millis")
    }
  })

const action = (result: PermissionV1.Request | "allow" | "deny") => (typeof result === "string" ? result : "ask")

describe("permission rules of a restricted project", () => {
  it.instance(
    "only make the user's result stricter",
    () =>
      Effect.gen(function* () {
        const expected = {
          deny: { denies: "deny", asks: "deny", allows: "deny", silent: "deny" },
          ask: { denies: "deny", asks: "ask", allows: "ask", silent: "ask" },
          allow: { denies: "deny", asks: "ask", allows: "allow", silent: "allow" },
        } as const
        const own = ["deny", "ask", "allow"] as const
        const actual = yield* Effect.forEach(own, (effect) =>
          Effect.forEach(["denies", "asks", "allows", "silent"], (name) =>
            outcome(name, "file", [rule("*", effect)]).pipe(Effect.map((result) => [name, action(result)] as const)),
          ).pipe(Effect.map((row) => [effect, Object.fromEntries(row)] as const)),
        )
        expect(Object.fromEntries(actual)).toEqual(expected)
      }),
    project({ denies: "deny", asks: "ask", allows: "allow" }),
  )

  it.instance(
    "keep their own exceptions",
    () =>
      Effect.gen(function* () {
        const own = [rule("*", "allow")]
        expect(action(yield* outcome("read", "lib/a.ts", own))).toBe("ask")
        expect(action(yield* outcome("read", "src/a.ts", own))).toBe("allow")
      }),
    project({ read: { "*": "ask", "src/*": "allow" } }),
  )

  it.instance(
    "are satisfied by a remembered approval, unless they deny",
    () =>
      Effect.gen(function* () {
        const own = [rule("*", "allow")]
        expect(action(yield* outcome("webfetch", "https://example.com", own, "always"))).toBe("ask")
        expect(action(yield* outcome("webfetch", "https://example.com", own))).toBe("allow")

        const asks = [rule("*", "ask")]
        expect(action(yield* outcome("edit", "*", asks, "always"))).toBe("ask")
        expect(action(yield* outcome("edit", "src/a.ts", asks))).toBe("allow")
        expect(action(yield* outcome("edit", "secret/a.ts", asks))).toBe("deny")
      }),
    project({ webfetch: "ask", edit: { "secret/*": "deny" } }),
  )

  it.instance(
    "ask for every shell command, whatever was answered before",
    () =>
      Effect.gen(function* () {
        yield* Approver.connect({ directory: (yield* TestInstance).directory })
        for (const reply of ["always", "once"] as const) {
          const result = yield* outcome("bash", "ls", [rule("*", "allow")], reply)
          expect(result).toMatchObject({ metadata: { requireExplicitApproval: true }, always: [] })
        }
        expect(yield* outcome("bash", "rm", [rule("*", "allow"), rule("bash", "deny", "rm")])).toBe("deny")
      }),
    project({}),
  )

  it.instance(
    "refuse a shell command that nobody can approve, and say how to go on",
    () =>
      Effect.gen(function* () {
        const service = yield* Permission.Service
        const error = yield* service.ask(request("bash", "ls", [rule("*", "allow")])).pipe(Effect.flip)
        expect(error._tag).toBe("PermissionUnansweredError")
        expect(error.message).toContain("jollicode trust")
        expect(yield* service.list()).toEqual([])

        // Other requests wait as before.
        const other = yield* service.ask(request("webfetch", "a", [rule("*", "ask")])).pipe(Effect.forkChild)
        while (!(yield* service.list()).length) yield* Effect.sleep("2 millis")
        yield* Fiber.interrupt(other)
      }),
    project({}),
  )

  it.instance(
    "end a shell request whose reply was stopped, and tell the clients",
    () =>
      Effect.gen(function* () {
        const service = yield* Permission.Service
        const events = yield* EventV2Bridge.Service
        const replied: unknown[] = []
        yield* Effect.acquireRelease(
          events.listen((event) =>
            Effect.sync(() => {
              if (event.type === "permission.replied") replied.push(event.data)
            }),
          ),
          (stop) => stop,
        )
        yield* Approver.connect({ directory: (yield* TestInstance).directory })
        // A tool call is not interrupted, it gets a signal.
        const abort = new AbortController()
        const asking = { ...request("bash", "ls", [rule("*", "allow")]), [Permission.AskStopped]: abort.signal }
        for (const stop of [
          (fiber: Fiber.Fiber<void, unknown>) => Fiber.interrupt(fiber),
          (fiber: Fiber.Fiber<void, unknown>) =>
            Effect.sync(() => abort.abort()).pipe(Effect.andThen(Fiber.await(fiber))),
        ]) {
          const fiber = yield* service.ask(asking).pipe(Effect.forkChild)
          while (!(yield* service.list()).length) yield* Effect.sleep("2 millis")
          const [pending] = yield* service.list()
          yield* stop(fiber)
          expect(yield* service.list()).toEqual([])
          expect(replied.splice(0)).toEqual([{ sessionID, requestID: pending.id, reply: "reject" }])
        }
        // Stopped before it asked.
        expect(Exit.isFailure(yield* service.ask(asking).pipe(Effect.exit))).toBe(true)
        expect(yield* service.list()).toEqual([])
      }),
    project({}),
  )

  it.instance(
    "leave a project that needs no trust as it was",
    () =>
      Effect.gen(function* () {
        expect(yield* outcome("bash", "ls", [rule("*", "allow")])).toBe("allow")
        expect(action(yield* outcome("webfetch", "a", [rule("*", "ask")], "always"))).toBe("ask")
        expect(yield* outcome("webfetch", "a", [rule("*", "ask")])).toBe("allow")
      }),
    { git: true, config: { model: "test/model" } },
  )
})

test("a tool is hidden when either side disables it", () => {
  const tools = ["read", "edit", "write", "webfetch", "task"]
  const hidden = (own: PermissionV1.Ruleset, restrictions: PermissionV1.Ruleset) => [
    ...Permission.disabled(tools, own, restrictions),
  ]
  const allow = [rule("*", "allow")]
  expect(hidden(allow, [rule("edit", "deny")])).toEqual(["edit", "write"])
  expect(hidden(allow, [rule("*", "deny"), rule("read", "allow")])).toEqual(["edit", "write", "webfetch", "task"])
  expect(hidden([...allow, rule("task", "deny")], [rule("task", "allow")])).toEqual(["task"])
  expect(hidden(allow, [rule("read", "deny", "*.env")])).toEqual([])
  expect(hidden(allow, [])).toEqual([])
})
