import { existsSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { make } from "./platform"

export const loadPlatform = Effect.fn("Updater.loadPlatform")(function* (
  build: { readonly packaged: boolean; readonly channel: string },
  resources: string,
  options: Parameters<typeof make>[1],
) {
  // Distro packages that manage their own updates remove the feed. JOLLI: prod and beta builds update from Jolli's
  // release repositories; `Brand.updatesEnabled` stays the CLI's switch.
  if (!["prod", "beta"].includes(build.channel) || !build.packaged || !existsSync(join(resources, "app-update.yml")))
    return
  const platform = yield* Effect.promise(() => import("./platform"))

  return yield* platform.make(build.channel, options)
})
