import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { loadPlatform } from "./load-platform"

// JOLLI: only prod and beta builds update, from Jolli's release repositories. Loading the enabled platform needs
// Electron, so these cover the builds that stay off.
test.each([
  { packaged: true, channel: "dev" },
  { packaged: true, channel: "local" },
  { packaged: false, channel: "prod" },
])("a $channel build (packaged: $packaged) leaves the desktop updater disabled", async (build) => {
  const resources = await mkdtemp(join(tmpdir(), "jolli-update-"))

  try {
    await Bun.write(join(resources, "app-update.yml"), "provider: github\nowner: jolliai\nrepo: jollicode-releases\n")

    const platform = await Effect.runPromise(loadPlatform(build, resources, { installOnQuit: false }))

    expect(platform).toBeUndefined()
  } finally {
    await rm(resources, { recursive: true, force: true })
  }
})
