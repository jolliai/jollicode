import { expect } from "bun:test"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { PermissionConstraints } from "@opencode/core/permission/constraints"
import { modelSwitchAction } from "@opencode/core/plugin/jolli/course-model-switch"
import { Form } from "@opencode/core/form"
import { SessionFeedback } from "@opencode/core/session/feedback"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect, Fiber, Layer, Redacted } from "effect"
import { HttpEffect, HttpRouter } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { eventually } from "../../core/test/lib/eventually"
import { ServerFetch } from "../src/fetch"
import { InteractivePrompt } from "../src/interactive-prompt"

it.live("reports the current denial and removes an obsolete ordinary approval", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    let denied = false
    const server = yield* ServerFetch.makeWithContext(
      {
        app: { version: "test" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          PermissionConstraints.node.replace(
            PermissionConstraints.node.mapLayer((layer) =>
              layer.pipe(
                Layer.tap((context) =>
                  Context.get(context, PermissionConstraints.Service).register(() =>
                    Effect.succeed(
                      denied ? { effect: "mandatory-deny", message: "Access was revoked." } : { effect: "allow" },
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      },
    )
    const sessions = Context.get(server.context, Session.Service)
    const locations = Context.get(server.context, LocationServiceMap.Service)
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }),
      permissions: [{ action: "read", resource: "*", effect: "ask" }],
    })
    const permission = yield* Permission.Service.pipe(Effect.provide(locations.get(session.location)))
    const pending = yield* permission.ask({ sessionID: session.id, action: "read", resources: ["local.txt"] })
    expect(pending.effect).toBe("ask")
    denied = true
    const response = yield* Effect.promise(() =>
      server.handler(
        new Request(`http://opencode.local/api/session/${session.id}/permission/${pending.id}/reply`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision: "once" }),
        }),
      ),
    )
    expect(response.status).toBe(409)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({ message: "Access was revoked." })
    expect(yield* permission.get(pending.id)).toBeUndefined()
  }),
)

it.live("settles a forced permission once through the signed standalone reply", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    let preview = "preview-a"
    const { context, handler: ordinary } = yield* ServerFetch.makeWithContext(
      {
        app: { version: "test" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          PermissionConstraints.confirmationChannelNode.replace(
            Layer.succeed(PermissionConstraints.ConfirmationChannel, true),
          ),
          PermissionConstraints.node.replace(
            PermissionConstraints.node.mapLayer((layer) =>
              layer.pipe(
                Layer.tap((context) =>
                  Context.get(context, PermissionConstraints.Service).register(() =>
                    Effect.succeed({ effect: "interactive-required", key: preview }),
                  ),
                ),
              ),
            ),
          ),
        ],
      },
    )
    const sessions = Context.get(context, Session.Service)
    const locations = Context.get(context, LocationServiceMap.Service)
    const key = Redacted.make("standalone-owner-key")
    const signed = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(Effect.provideService(InteractivePrompt.Key, key), HttpEffect.toWebHandlerWith(context))
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }),
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const permission = yield* Permission.Service.pipe(Effect.provide(locations.get(session.location)))
    const begin = Effect.fnUntraced(function* (requestID: Permission.ID) {
      const approval = yield* permission
        .assert({ id: requestID, sessionID: session.id, action: "submit-fixture", resources: ["Preview A"] })
        .pipe(Effect.result, Effect.forkScoped)
      yield* eventually(permission.get(requestID), (request) => request?.experimental?.confirmation === "required")
      return approval
    })
    const requestID = Permission.ID.create()
    const approval = yield* begin(requestID)
    const path = `/api/session/${session.id}/permission/${requestID}/reply`
    const body = '{"decision":"once"}'
    const proof = InteractivePrompt.sign(key, path, body)
    const post = (handler: typeof signed, payload: string, signature?: string, route = path) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local${route}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(signature === undefined ? {} : { [InteractivePrompt.header]: signature }),
            },
            body: payload,
          }),
        )
        await response.arrayBuffer()
        return response.status
      })

    expect(yield* post(signed, body)).toBe(409)
    expect(yield* post(ordinary, body, proof)).toBe(409)
    expect(yield* post(signed, body, InteractivePrompt.sign(key, path.replace(requestID, "per_other"), body))).toBe(409)
    expect(yield* post(signed, body + " ", proof)).toBe(409)
    const always = '{"decision":"always"}'
    expect(yield* post(signed, always, InteractivePrompt.sign(key, path, always))).toBe(409)
    expect(yield* permission.get(requestID)).toBeDefined()
    const reply = post(signed, body, proof)
    expect((yield* Effect.all([reply, reply], { concurrency: "unbounded" })).toSorted()).toEqual([204, 404])
    expect(yield* Fiber.join(approval)).toMatchObject({ _tag: "Success" })
    expect(yield* permission.get(requestID)).toBeUndefined()

    const staleID = Permission.ID.create()
    const staleApproval = yield* begin(staleID)
    const stalePath = path.replace(requestID, staleID)
    preview = "preview-b"
    expect(yield* post(signed, body, InteractivePrompt.sign(key, stalePath, body), stalePath)).toBe(409)
    // A changed preview settles the request, so its tool learns why instead of waiting for a reply that cannot approve.
    expect(yield* post(ordinary, '{"decision":"reject","message":"Review again"}', undefined, stalePath)).toBe(404)
    expect(yield* Fiber.join(staleApproval)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "Permission.CorrectedError" },
    })

    const rejectedID = Permission.ID.create()
    const rejected = yield* begin(rejectedID)
    const rejectedPath = path.replace(requestID, rejectedID)
    const feedback = 'Review "student 🧪" first'
    const rejection = JSON.stringify({ decision: "reject", message: feedback })
    const rejectionProof = InteractivePrompt.sign(key, rejectedPath, rejection)
    expect(yield* post(ordinary, rejection, rejectionProof, rejectedPath)).toBe(409)
    expect(yield* post(signed, rejection + " ", rejectionProof, rejectedPath)).toBe(409)
    expect(yield* post(signed, rejection, rejectionProof, rejectedPath)).toBe(204)
    const correction = yield* Fiber.join(rejected)
    expect(correction).toMatchObject({ _tag: "Failure", failure: { feedback } })
    expect(correction._tag === "Failure" && SessionFeedback.isInteractive(correction.failure)).toBe(true)

    const forms = yield* Form.Service.pipe(Effect.provide(locations.get(session.location)))
    for (const useSignature of [true, false]) {
      const form = yield* forms.create({
        sessionID: session.id,
        title: "Question",
        fields: [{ key: "q0", type: "string" }],
      })
      const formPath = `/api/session/${session.id}/form/${form.id}/reply`
      const answer = JSON.stringify({ answer: { q0: feedback } })
      const signature = InteractivePrompt.sign(key, formPath, answer)
      expect(yield* post(ordinary, answer, signature, formPath)).toBe(400)
      expect(yield* post(signed, answer + " ", signature, formPath)).toBe(400)
      expect(yield* post(signed, answer, useSignature ? signature : undefined, formPath)).toBe(204)
      const settled = yield* forms.state(form.id)
      expect(settled).toMatchObject({ status: "answered", answer: { q0: feedback } })
      expect(SessionFeedback.isInteractive(settled)).toBe(useSignature)
    }

    const modelSwitch = Permission.ID.create()
    const route = path.replace(requestID, modelSwitch)
    const switchApproval = yield* permission
      .assert({
        id: modelSwitch,
        sessionID: session.id,
        action: modelSwitchAction,
        resources: ["jolli-anthropic/fallback"],
      })
      .pipe(
        Effect.provideService(PermissionConstraints.Execution, {
          type: "model-switch",
          key: "scoped-request-fixture",
          message: "Switch to the approved course model?",
          valid: Effect.succeed(true),
        }),
        Effect.result,
        Effect.forkScoped,
      )
    yield* eventually(permission.get(modelSwitch), (request) => request?.experimental?.confirmation === "required")
    expect(yield* post(ordinary, body, InteractivePrompt.sign(key, route, body), route)).toBe(409)
    expect(yield* post(signed, body, InteractivePrompt.sign(key, route, body), route)).toBe(204)
    expect(yield* Fiber.join(switchApproval)).toMatchObject({ _tag: "Success" })
  }),
)
