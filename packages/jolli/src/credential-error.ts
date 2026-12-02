import { Schema } from "effect"

/** The credential is gone or rejected and the student needs to sign in again. */
export class JolliSignedOut extends Schema.TaggedError<JolliSignedOut>()("Jolli.SignedOut", {
  message: Schema.String,
}) {}

/** The credential is still stored, but authentication is temporarily unavailable. */
export class JolliUnavailable extends Schema.TaggedError<JolliUnavailable>()("Jolli.Unavailable", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
