import { Effect } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

declare const OPENCODE_LICENSES: string | undefined

export default Runtime.handler(
  Commands.commands.licenses,
  Effect.fn("cli.licenses")(function* () {
    if (typeof OPENCODE_LICENSES === "undefined") {
      process.stderr.write("License notices are embedded when building the CLI. Run the compiled jollicode binary.\n")
      process.exitCode = 1
      return
    }
    const text = OPENCODE_LICENSES
    // The full inventory exceeds the stdout buffer. Let a pipeline drain before exiting.
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          process.stdout.write(text, (error) => {
            if (error && !("code" in error && error.code === "EPIPE")) return reject(error)
            resolve()
          })
        }),
    )
  }),
)
