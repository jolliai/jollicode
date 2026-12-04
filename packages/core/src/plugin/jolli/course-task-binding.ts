export * as JolliCourseTaskBinding from "./course-task-binding.js"

import { parseOrgScopedId, sameOrg } from "@opencode/jolli/org-scoped-id"
import { Session } from "@opencode/schema/session"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { Flag } from "../../flag.js"
import { KV } from "../../kv.js"
import { Location } from "../../location.js"
import { PermissionConstraints } from "../../permission/constraints.js"
import { SessionStore } from "../../session/store.js"
import { JolliAuth } from "./auth.js"
import { JolliCourseOwner } from "./course-owner.js"
import type { AuthenticatedRequest } from "./gateway-auth.js"
import { JolliSessionBinding } from "./session-binding.js"

export const Task = Schema.Struct({ assignmentId: Schema.String, partId: Schema.String })
const stored = Schema.Struct({
  task: Task,
  courseId: Schema.String,
  assistantId: Schema.String,
  owner: Schema.String,
  createdAt: Schema.Number,
  startHead: Schema.optionalKey(Schema.String),
  groupID: Schema.optionalKey(Schema.Number),
})
export const decode = Schema.decodeUnknownOption(stored)
export const key = JolliSessionBinding.taskProofKey
export type VerifiedTask = {
  readonly proof: typeof stored.Type
  readonly session: Session.Info
  readonly account: AuthenticatedRequest
  readonly target: { readonly courseId: number; readonly assignmentId: number; readonly partId: number }
}

export class Service extends Context.Service<Service, (id: Session.ID) => Effect.Effect<VerifiedTask | undefined>>()(
  "@opencode/JolliCourseTaskBinding",
) {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    const auth = yield* JolliAuth.Service
    const store = yield* SessionStore.Service
    const location = yield* Location.Service
    const owners = yield* JolliCourseOwner.Service
    const kv = yield* KV.Service
    const interactive = yield* PermissionConstraints.ConfirmationChannel
    const localEnabled = interactive ? flags.enabled("jolli_session") : Effect.succeed(false)
    return Effect.fn("JolliCourseTaskBinding.verified")(function* (id: Session.ID) {
      if (!(yield* localEnabled)) return
      const session = yield* store.get(id)
      if (
        !session ||
        session.parentID ||
        session.fork ||
        !JolliSessionBinding.marked(session.metadata) ||
        session.location.directory !== location.directory ||
        session.location.workspaceID !== location.workspaceID
      )
        return
      const proof = decode(yield* kv.get(key(id)))
      if (proof._tag === "None" || proof.value.createdAt !== DateTime.toEpochMillis(session.time.created)) return
      const expected = proof.value
      const binding = yield* JolliSessionBinding.read(store, id)
      if (
        binding.type !== "course" ||
        binding.selection.courseId !== expected.courseId ||
        binding.selection.assistantId !== expected.assistantId
      )
        return
      const assignment = parseOrgScopedId(expected.task.assignmentId)
      const part = parseOrgScopedId(expected.task.partId)
      if (
        !assignment ||
        !part ||
        !sameOrg(assignment.org, binding.target.org) ||
        !sameOrg(part.org, binding.target.org)
      )
        return
      const account = yield* auth.localRequest(binding.target.org).pipe(Effect.orElseSucceed(() => undefined))
      if (
        !account ||
        JolliCourseOwner.fingerprint(account.identity) !== expected.owner ||
        !(yield* owners.allows(id, account.identity))
      )
        return
      return {
        proof: expected,
        session,
        account,
        target: { courseId: binding.target.courseId, assignmentId: assignment.id, partId: part.id },
      }
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Flag.node,
    JolliAuth.node,
    SessionStore.node,
    Location.node,
    JolliCourseOwner.node,
    KV.node,
    PermissionConstraints.confirmationChannelNode,
  ],
})
