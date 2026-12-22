export * as TrustEvents from "./trust-events"

import type { ProjectTrustEvent } from "@opencode-ai/schema/project-trust-event"
import { Effect, Scope } from "effect"
import { GlobalBus, type GlobalEvent } from "@/bus/global"

export type Step = (typeof ProjectTrustEvent.Preparing.Type)["data"]["step"]

export const updated = (directory: string) =>
  Effect.sync(() =>
    GlobalBus.emit("event", { directory, payload: { type: "project.trust.updated", properties: { directory } } }),
  )

const preparing = (directory: string, step: Step) =>
  Effect.sync(() =>
    GlobalBus.emit("event", { directory, payload: { type: "project.preparing", properties: { directory, step } } }),
  )

/** Tells the user what they are waiting for, if it takes longer than a second. */
export const slow =
  (directory: string, step: Exclude<Step, "done">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Scope.make(),
      (scope) =>
        Effect.sleep("1 second").pipe(
          Effect.andThen(
            Effect.acquireRelease(preparing(directory, step), () => preparing(directory, "done")).pipe(
              Scope.provide(scope),
            ),
          ),
          Effect.forkIn(scope),
          Effect.andThen(effect),
        ),
      Scope.close,
    )

/** Prints what the user waits for while `load` runs. For the time before a terminal UI has its screen. */
export async function report<A>(
  load: () => Promise<A>,
  print: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
) {
  const listen = (event: GlobalEvent) => {
    if (event.payload.type !== "project.preparing") return
    if (event.payload.properties.step === "installing") print("Installing the project's dependencies…")
    if (event.payload.properties.step === "checking") print("Checking the project…")
  }
  GlobalBus.on("event", listen)
  return load().finally(() => GlobalBus.off("event", listen))
}
