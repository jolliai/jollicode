export * as ProtectedTarget from "./target.js"

import fs from "node:fs/promises"
import path from "node:path"
import { Context, Data, Effect } from "effect"

export class Inaccessible extends Data.TaggedError("ProtectedTarget.Inaccessible")<{
  readonly message: string
}> {}

/** Physical destinations fixed before a file operation asks for permission. */
export const Expected = Context.Reference<ReadonlyMap<string, string> | undefined>("@opencode/ProtectedFile/Expected", {
  defaultValue: () => undefined,
})

/** A case-only rename may leave both spellings naming one file. Never relax the approved physical parent. */
export const sameDestination = (expected: string, actual: string) => {
  if (expected === actual) return Effect.succeed(true)
  if (
    path.dirname(expected) !== path.dirname(actual) ||
    path.basename(expected).toLowerCase() !== path.basename(actual).toLowerCase()
  )
    return Effect.succeed(false)
  return Effect.tryPromise({
    try: () => Promise.all([fs.lstat(expected, { bigint: true }), fs.lstat(actual, { bigint: true })]),
    catch: (cause) => cause,
  }).pipe(
    Effect.map(([left, right]) => left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino),
    Effect.orElseSucceed(() => false),
  )
}
