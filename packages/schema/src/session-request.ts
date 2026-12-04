export * as SessionRequest from "./session-request.js"

import { Schema } from "effect"

/** An admission policy refused this request before provider execution. */
export class RejectedError extends Schema.TaggedError<RejectedError>()("Session.RequestRejected", {
  type: Schema.String,
  message: Schema.String,
}) {}
