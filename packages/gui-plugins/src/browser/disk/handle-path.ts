import { HandlePaths } from "@opencode/util/handle-path"
import { FileVerificationError } from "../file-verification"

export type HandlePath = HandlePaths.HandlePath

/** Keep preview failures specific to the GUI while sharing kernel handle verification with other host callers. */
export function createHandlePath() {
  let reported = false

  return HandlePaths.createHandlePath({
    unavailable: (cause) => {
      // A page may request hundreds of resources from the same unavailable verifier.
      if (!reported) {
        reported = true
        console.warn(
          FileVerificationError.code,
          cause instanceof Error ? cause.message : FileVerificationError.description,
        )
      }

      throw new FileVerificationError()
    },
  })
}
