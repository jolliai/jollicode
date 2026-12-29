export * as DesktopCliState from "./desktop-cli-state"

import { Deferred, Effect, Exit } from "effect"
import { readFileSync } from "node:fs"
import path from "node:path"
import type { Resolved } from "./desktop-cli"

/** Where the lookup stands. A failed one returns to `idle`, so the next caller looks again. */
type State<A, E> =
  | { readonly status: "idle" }
  | { readonly status: "resolving"; readonly deferred: Deferred.Deferred<A, E> }
  | { readonly status: "resolved"; readonly value: A }

function idle<A, E>(): State<A, E> {
  return { status: "idle" }
}

/**
 * Runs `load` once for every caller that arrives while it runs, and keeps only a success. It runs in the layer's
 * scope, so a caller that gives up does not interrupt it for the others, and closing the scope interrupts it.
 */
export const make = Effect.fnUntraced(function* <
  A extends { readonly version: string; readonly validate?: () => Promise<void> },
  E,
>(load: Effect.Effect<A, E>) {
  const scope = yield* Effect.scope
  const current = { state: idle<A, E>() }

  // The claim and the fork are one uninterruptible step, so a caller interrupted between them cannot leave a
  // `resolving` state that nothing settles.
  const resolve = Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      const state = current.state

      // Staging verifies the published executable before resolving all boot waiters. Only a later
      // lookup reuses cached metadata, which alone cannot establish that the bytes are still intact.
      if (state.status === "resolved") {
        if (!state.value.validate) return Effect.succeed(state.value)

        return restore(Effect.tryPromise(state.value.validate).pipe(Effect.orDie, Effect.as(state.value)))
      }

      if (state.status === "resolving") return restore(Deferred.await(state.deferred))
      const deferred = Deferred.makeUnsafe<A, E>()
      current.state = { status: "resolving", deferred }

      return Effect.forkIn(load, scope).pipe(
        Effect.map((fiber) =>
          // An observer also runs for a fiber that a closed scope interrupted before it started.
          fiber.addObserver((exit) => {
            current.state = Exit.isSuccess(exit) ? { status: "resolved", value: exit.value } : idle()
            Deferred.doneUnsafe(deferred, exit)
          }),
        ),
        Effect.andThen(restore(Deferred.await(deferred))),
      )
    }),
  )

  return {
    resolve,
    peek: () => (current.state.status === "resolved" ? current.state.value : undefined),
  }
})

// On Windows the first staged copy may still be in progress when the plugin host's deadline
// expires. Plugins can run the package's own executable. The long-lived background service
// still needs the verified copy outside the install directory so updates can replace the app.
export const forPlugins = Effect.fnUntraced(function* (
  build: { packaged: boolean; platform: NodeJS.Platform; resources: string },
  resolve: Effect.Effect<Resolved>,
) {
  const serviceCommand = resolve.pipe(
    Effect.map((cli) => cli.command),
    Effect.timeout("60 seconds"),
  )

  const runPromise = Effect.runPromiseWith(yield* Effect.context())
  const resolveServiceCommand = (signal: AbortSignal) => runPromise(serviceCommand, { signal })

  if (build.packaged && build.platform === "win32") {
    const version = readFileSync(path.join(build.resources, "jollicode-cli.version"), "utf8").trim()

    if (!version) throw new Error("Missing bundled CLI version")
    const binary = path.join(build.resources, "opencode-cli.exe")

    return { cli: { version, binary, command: [binary], development: false }, resolveServiceCommand }
  }

  const cli = yield* resolve

  return {
    cli: {
      version: cli.version,
      command: cli.command,
      binary: cli.binary,
      development: !build.packaged && !cli.binary,
    },
    resolveServiceCommand,
  }
})
