#!/usr/bin/env bun
import { $ } from "bun"
import { exists } from "node:fs/promises"
import path from "node:path"
import { cliVersion, copyBuiltCliToResources, downloadCliToResources, getCurrentCli, resolveChannel } from "./utils"
import { verifyBundles } from "./verify-bundles"

// Prepares resources/ (icons, metainfo, the bundled CLI) for OPENCODE_CHANNEL and builds the app into out/.
// Build the matching Jolli CLI from this checkout when a development build has no bundled CLI yet.
const dir = path.resolve(import.meta.dir, "..")

const cli = path.resolve(dir, "../cli/dist")

const channel = resolveChannel()

const version = cliVersion()

process.chdir(dir)

await $`bun ./script/copy-icons.ts ${channel}`

await $`bun ./script/copy-metainfo.ts ${channel}`

const platformPackage = getCurrentCli().directory

const download = process.argv.includes("--download-cli")

if (download) {
  if (!version) throw new Error("--download-cli requires JOLLICODE_CLI_VERSION")
  await downloadCliToResources(version)
}

if (!download) {
  const built = await exists(path.join(cli, platformPackage))

  if (channel !== "dev" && !built)
    throw new Error(`Strict desktop builds bundle the pinned CLI from ${cli}; build it first`)

  if (!built)
    await $`bun run --cwd ../cli build --single --skip-install`.env({
      ...process.env,
      OPENCODE_VERSION: version ?? `0.0.0-dev-${Date.now()}`,
      OPENCODE_CHANNEL: process.env.OPENCODE_CHANNEL ?? "dev",
      OPENCODE_TARGET: platformPackage.slice("cli-".length),
    })

  await copyBuiltCliToResources(cli)
}

await $`bun x electron-vite build`

await verifyBundles(path.join(dir, "out"))

await $`bun ./script/licenses.ts`
