import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { updates } from "./finalize-latest-yml"

test("updater manifests merge both architectures and reject missing, incorrect or incomplete builds", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jolli-manifests-"))

  try {
    const targets = {
      "windows-x64": "latest.yml",
      "windows-arm64": "latest.yml",
      "darwin-x64": "latest-mac.yml",
      "darwin-arm64": "latest-mac.yml",
      "linux-x64": "latest-linux.yml",
      "linux-arm64": "latest-linux-arm64.yml",
    }

    for (const [target, file] of Object.entries(targets)) {
      const root = path.join(dir, `desktop-${target}`)
      await Bun.write(path.join(root, target), "build")
      await Bun.write(
        path.join(root, file),
        `version: '0.0.6'
files:
  - url: ${target}
    sha512: digest
    size: 5
    blockMapSize: 1
releaseDate: '2026-07-01T00:00:00.000Z'
`,
      )
    }

    const files = await updates(dir, "0.0.6")
    expect(Object.keys(files)).toHaveLength(4)
    expect(files["latest.yml"].files.map((item) => item.url)).toEqual(["windows-arm64", "windows-x64"])
    expect(files["latest-mac.yml"].files.map((item) => item.url)).toEqual(["darwin-arm64", "darwin-x64"])
    expect(files["latest-linux.yml"].files[0].url).toBe("linux-x64")
    expect(files["latest-linux-arm64.yml"].files[0].url).toBe("linux-arm64")

    for (const data of Object.values(files)) expect(Bun.YAML.parse(Bun.YAML.stringify(data, null, 2))).toEqual(data)
    await expect(updates(dir, "0.0.7")).rejects.toThrow("expected 0.0.7")
    await Bun.write(path.join(dir, "desktop-linux-x64", "linux-x64"), "shorter")
    await expect(updates(dir, "0.0.6")).rejects.toThrow("incomplete update asset")
    await rm(path.join(dir, "desktop-windows-arm64", "latest.yml"))
    await expect(updates(dir, "0.0.6")).rejects.toThrow("ENOENT")
    const single = await updates(dir, "0.0.6", ["darwin-x64"])
    expect(Object.keys(single)).toEqual(["latest-mac.yml"])
    expect(single["latest-mac.yml"].files.map((item) => item.url)).toEqual(["darwin-x64"])
    expect(await updates(dir, "0.0.6", ["darwin-x64", "darwin-arm64"])).toEqual({
      "latest-mac.yml": files["latest-mac.yml"],
    })
    await expect(updates(dir, "0.0.6", ["windows-arm64"])).rejects.toThrow("ENOENT")

    for (const selection of [[], ["unknown"], ["linux-x64", "linux-x64"]])
      await expect(updates(dir, "0.0.6", selection)).rejects.toThrow("distinct desktop targets")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
