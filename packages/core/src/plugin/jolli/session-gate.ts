export * as JolliSessionGate from "./session-gate.js"

import { JOLLI_PROVIDER_IDS } from "@opencode/jolli/gateway-config"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionRequestAdmit } from "@opencode/plugin/effect/session"
import { SessionRequest } from "@opencode/schema/session-request"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { JolliCourseToolRules } from "@opencode/jolli/course-tools"
import { JolliCourseToolPolicy } from "./course-tool-policy.js"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import { Isolation } from "../../isolation.js"
import type { PermissionConstraints } from "../../permission/constraints.js"
import { SessionStore } from "../../session/store.js"
import { JolliCourseTitle } from "./course-title.js"
import { JolliSourceRequest } from "./source-request.js"
import { delegatedInputs } from "./course-delegation.js"
import { hiddenTurn } from "./course-turn.js"
import { SessionRequestContext } from "../../session/request-context.js"
import { JolliSessionBinding } from "./session-binding.js"

/** A partial or damaged course binding still requires the course policy. */
export function protectedSession(store: Pick<SessionStore.Interface, "get">, sessionID: Session.ID) {
  return JolliSessionBinding.read(store, sessionID).pipe(
    Effect.map((binding) => binding.type === "course" || binding.type === "unavailable"),
  )
}

const localActions = new Set([
  "read",
  "edit",
  "glob",
  "grep",
  "external_directory",
  "skill",
  "question",
  "subagent",
  "todowrite",
])

/** The baseline outlet policy applies even before the Location's plugins have loaded. */
export function outlet(db: Database.Interface["db"], input: PermissionConstraints.Input) {
  return Effect.gen(function* (): Effect.fn.Return<PermissionConstraints.Constraint> {
    if (localActions.has(input.action) && input.execution?.type !== "fetch") return { effect: "allow" }
    if (!(yield* JolliSessionBinding.isProtected(db, input.sessionID))) return { effect: "allow" }
    const permit = input.execution?.type === "course-connector" ? input.execution : yield* JolliCourseToolPolicy.Current
    if (
      (JolliCourseToolRules.COURSE_TOOL_IDS.has(input.action) ||
        JolliCourseToolRules.ACCOUNT_TOOL_IDS.has(input.action) ||
        (input.action.startsWith("jolliedu_") &&
          JolliCourseToolRules.connector(input.action.slice("jolliedu_".length)))) &&
      permit?.sessionID === input.sessionID &&
      permit.action === input.action &&
      (yield* permit.valid)
    )
      return { effect: "allow" }
    return {
      effect: "mandatory-deny",
      message:
        input.action === "shell"
          ? "The network check for this course is off or not ready, so shell commands cannot run."
          : "Network access and submissions are not available in this course session yet.",
      key: "jolli-session-outlets-closed",
    }
  })
}

export const register = Effect.fn("JolliSessionGate.register")(function* (ctx: Context) {
  const flags = yield* Flag.Service
  const store = yield* SessionStore.Service
  const database = yield* Database.Service
  const admit = Effect.fnUntraced(function* (input: SessionRequestAdmit) {
    const session = input.envelope.session
    if (
      !JolliSessionBinding.marked(session.metadata) &&
      !(yield* JolliSessionBinding.isProtected(database.db, session.id))
    )
      return
    const binding = yield* JolliSessionBinding.read(store, session.id)
    if (
      binding.type === "ordinary" ||
      (binding.type === "missing" && !JolliSessionBinding.marked(input.envelope.session.metadata))
    )
      return
    if (binding.type !== "course")
      return yield* new SessionRequest.RejectedError({
        type: "jolli_course_binding_unavailable",
        message: "Could not confirm which course this session belongs to.",
      })
    if (!(yield* flags.enabled("jolli_session")))
      return yield* new SessionRequest.RejectedError({
        type: "jolli_session_disabled",
        message: "Course sessions are not available yet.",
      })
    if (!(yield* flags.enabled("same_user_isolation"))) {
      yield* Isolation.requireOnRestart(database.db)
      return yield* new SessionRequest.RejectedError({
        type: "jolli_isolation_restart_required",
        message: Isolation.restartMessage,
      })
    }
    if (input.envelope.kind === "title" || input.envelope.kind === "generate") {
      const title = input.envelope.kind === "title" ? yield* JolliCourseTitle.Current : undefined
      const sources = input.envelope.kind === "generate" ? yield* JolliSourceRequest.Current : undefined
      const valid =
        title?.session.id === input.envelope.session.id
          ? title.valid
          : sources?.sessionID === input.envelope.session.id
            ? sources.valid
            : undefined
      // The transport verifies the grant and encoded helper body again at the send boundary.
      if (valid && (yield* valid)) return
      return yield* new SessionRequest.RejectedError({
        type: "jolli_course_helper_unavailable",
        message: "A helper request in a course session needs permission from the app that is still valid.",
      })
    }
    if (
      !input.envelope.sources.some((source) => source.role === "user" && source.origin === "interactive") &&
      (yield* delegatedInputs(database.db, input.envelope)).length === 0
    ) {
      const continuation = yield* hiddenTurn({
        db: database.db,
        envelope: input.envelope,
        model: input.model,
        course: binding.selection,
        provenance: yield* SessionRequestContext.Admission,
      })
      if (continuation?.proof) return
      return yield* new SessionRequest.RejectedError({
        type: "jolli_student_input_required",
        message: "A course request needs trusted student input that has been delivered.",
      })
    }
  })
  // The model request layer blocks non-Jolli transports before any provider hook runs.
  for (const providerID of JOLLI_PROVIDER_IDS)
    yield* ctx.session.hook("experimental.request.admit", admit, { providerID })
})
