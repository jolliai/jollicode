export * as JolliCourseSessionClaim from "./course-session-claim.js"

import type { CourseBinding } from "@opencode/jolli/binding"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import type { Location } from "../../location.js"
import type { SessionStore } from "../../session/store.js"
import type { JolliAuth } from "./auth.js"
import type { JolliCourseOwner } from "./course-owner.js"
import type { AccountIdentity } from "./gateway-auth.js"
import { JolliSessionBinding } from "./session-binding.js"

/**
 * The tail both course starts share once the gateway accepted the conversation: the local Session must carry the
 * requested binding at the requested Location, then the account claims it. The binding is checked before the claim so
 * a mismatched Session is never reserved for the account. Callers write their own proof and the opener record next.
 */
export const claim = Effect.fn("JolliCourseSessionClaim.claim")(function* (
  services: {
    readonly store: Pick<SessionStore.Interface, "get">
    readonly owners: JolliCourseOwner.Interface
    readonly auth: Pick<JolliAuth.Interface, "assertCurrent">
  },
  session: Session.Info,
  input: { readonly binding: CourseBinding; readonly location: Location.Ref; readonly identity: AccountIdentity },
) {
  const selected = yield* JolliSessionBinding.read(services.store, session.id)
  if (
    session.parentID ||
    session.fork ||
    selected.type !== "course" ||
    selected.selection.courseId !== input.binding.courseId ||
    selected.selection.assistantId !== input.binding.assistantId ||
    session.location.directory !== input.location.directory ||
    session.location.workspaceID !== input.location.workspaceID
  )
    return "mismatch" as const
  if (!(yield* services.owners.allows(session.id, input.identity, true))) return "owned" as const
  yield* services.auth.assertCurrent(input.identity)
  return "claimed" as const
})
