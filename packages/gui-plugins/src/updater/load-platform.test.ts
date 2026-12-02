import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { loadPlatform } from "./load-platform"

test("a packaged Jolli build with an update feed leaves the desktop updater disabled", async () => {
  const resources = await mkdtemp(join(tmpdir(), "jolli-update-"))

  try {
    await Bun.write(join(resources, "app-update.yml"), "provider: generic\nurl: https://example.test/releases\n")

    const platform = await Effect.runPromise(
      loadPlatform({ packaged: true, channel: "prod" }, resources, {
        installOnQuit: false,
      }),
    )

    expect(platform).toBeUndefined()
  } finally {
    await rm(resources, { recursive: true, force: true })
  }
})
