/**
 * TELLING JOLLI EDU WHAT A SESSION IS CALLED.
 *
 * ⚠ THE GATEWAY HAS NO OTHER WAY TO KNOW. It creates a coding-agent conversation from the first
 * model call's headers — no title, auto-titling off — and the title this client generates or the
 * student types stays in the local session store. Without this push the web lists every Jolli Code
 * session as untitled.
 *
 * ⚠ IT NEVER FAILS ITS CALLER. A title is a label, not the work: signed out, unreachable or refused
 * all end here as a log line, and the local title is untouched either way.
 */
import { Effect, Schedule } from "effect"
import { FetchHttpClient } from "effect/http"
import { renameConversation, scopedRequest } from "./api.js"
import type { SessionLike } from "@opencode/jolli/binding"
import { bindingOrg, type OrgScope } from "@opencode/jolli/org-scoped-id"
import type { AccountIdentity, GatewayAuth, ManagedGatewayAuth } from "./gateway-auth.js"

/** The primary response established the conversation, so a missing target is not retried. */
export const syncAcceptedTitle = Effect.fn("Jolli.syncAcceptedTitle")(
  function* (input: {
    readonly auth: ManagedGatewayAuth
    readonly identity: AccountIdentity
    readonly sessionID: string
    readonly scope: OrgScope | undefined
    readonly title: string
    readonly valid: Effect.Effect<boolean>
  }) {
    const send = Effect.fnUntraced(function* () {
      if (!(yield* input.valid)) return false
      const account = yield* input.auth.request(input.scope)
      if (
        !account ||
        account.identity.generation !== input.identity.generation ||
        account.identity.cacheIdentity !== input.identity.cacheIdentity
      )
        return false
      yield* input.auth.assertCurrent(input.identity)
      if (!(yield* input.valid)) return false
      return yield* renameConversation(account.request, input.sessionID, input.title).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.as(true),
        Effect.catchTag("Jolli.ApiError", (error) =>
          error.status === 401 ? Effect.succeed(account.request.token) : Effect.fail(error),
        ),
      )
    })
    const rejected = yield* send()
    if (typeof rejected === "boolean") return rejected
    const replacement = yield* input.auth.refused({ identity: input.identity, token: rejected })
    return replacement !== undefined && replacement !== rejected && (yield* send()) === true
  },
  Effect.timeout("8 seconds"),
  Effect.orElseSucceed(() => false),
)

/**
 * ⚠ THE SESSION, NOT ITS ID, because the conversation lives in the org its course binding names, and
 * a rename sent anywhere else would find nothing there to rename.
 */
export const syncTitle = Effect.fn("Jolli.syncTitle")(function* (
  auth: Pick<GatewayAuth, "request" | "refused">,
  target: SessionLike & { readonly id: string },
  title: string,
) {
  const sessionID = target.id
  const signedIn = yield* auth.request().pipe(Effect.orElseSucceed(() => undefined))
  if (!signedIn) return
  const request = scopedRequest(signedIn, bindingOrg(target))
  yield* renameConversation(request, sessionID, title).pipe(
    /**
     * ⚠ 404 IS RETRIED BECAUSE THE TITLE CAN OUTRUN THE CONVERSATION. The title is generated
     * alongside the first turn, not after it, so its PATCH can reach the gateway before the model
     * call that creates the conversation does. About fifteen seconds of backoff covers that race;
     * anything longer is a conversation that is genuinely not there.
     */
    Effect.retry({ schedule: Schedule.exponential("1 second"), times: 4, while: (error) => error.status === 404 }),
    Effect.catch((error) => {
      if (error.status === 401) return auth.refused(request.token).pipe(Effect.ignore)
      return Effect.logDebug("Jolli: conversation title not synced", { sessionID, status: error.status })
    }),
  )
})
