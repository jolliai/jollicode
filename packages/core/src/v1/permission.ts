export * as PermissionV1 from "./permission"

import { Schema } from "effect"
export * from "@opencode-ai/schema/permission-v1"
import { ID } from "@opencode-ai/schema/permission-v1"
import type { Request } from "@opencode-ai/schema/permission-v1"

export function isManagedPermission(permission: string) {
  return permission === "bash" || permission === "external_directory"
}

export function requiresExplicitApproval(request: Partial<Pick<Request, "permission" | "metadata">>) {
  return (
    request.metadata?.["requireExplicitApproval"] === true &&
    request.permission !== undefined &&
    isManagedPermission(request.permission)
  )
}

/** The request is only made because the user did not trust the project. */
export function isUntrusted(request: Partial<Pick<Request, "metadata">>) {
  return request.metadata?.["untrustedProject"] === true
}

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("PermissionRejectedError", {}) {
  override get message() {
    return "The user rejected permission to use this specific tool call."
  }
}

export class CorrectedError extends Schema.TaggedErrorClass<CorrectedError>()("PermissionCorrectedError", {
  feedback: Schema.String,
}) {
  override get message() {
    return `The user rejected permission to use this specific tool call with the following feedback: ${this.feedback}`
  }
}

export class DeniedError extends Schema.TaggedErrorClass<DeniedError>()("PermissionDeniedError", {
  ruleset: Schema.Any,
}) {
  override get message() {
    return `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(this.ruleset)}`
  }
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Permission.NotFoundError", {
  requestID: ID,
}) {}

/** Nobody was there to ask, so nobody refused either. */
export class UnansweredError extends Schema.TaggedErrorClass<UnansweredError>()("PermissionUnansweredError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export type Error = DeniedError | RejectedError | CorrectedError | UnansweredError
