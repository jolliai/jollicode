import { existsSync } from "node:fs"
import { join } from "node:path"
import { Brand } from "@opencode/util/brand"
import { Effect } from "effect"
import type { make } from "./platform"

export const loadPlatform = Effect.fn("Updater.loadPlatform")(function* (
  build: { readonly packaged: boolean; readonly channel: string },
  resources: string,
  options: Parameters<typeof make>[1],
) {
  // Distro packages that manage their own updates remove the feed.
  if (!Brand.updatesEnabled || !build.packaged || !existsSync(join(resources, "app-update.yml"))) return
  const platform = yield* Effect.promise(() => import("./platform"))

  return yield* platform.make(build.channel, options)
})
