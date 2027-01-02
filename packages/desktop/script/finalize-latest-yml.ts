import { Schema } from "effect"
import path from "node:path"

const manifest = Schema.Struct({
  version: Schema.NonEmptyString,
  files: Schema.NonEmptyArray(
    Schema.Struct({
      url: Schema.NonEmptyString,
      sha512: Schema.NonEmptyString,
      size: Schema.Number.check(Schema.isGreaterThan(0)),
      blockMapSize: Schema.optional(Schema.Number),
    }),
  ),
  releaseDate: Schema.NonEmptyString,
})

// Windows and macOS select their architecture from a shared manifest.
const manifests = new Map([
  ["windows-arm64", "latest.yml"],
  ["windows-x64", "latest.yml"],
  ["darwin-arm64", "latest-mac.yml"],
  ["darwin-x64", "latest-mac.yml"],
  ["linux-x64", "latest-linux.yml"],
  ["linux-arm64", "latest-linux-arm64.yml"],
])

export async function updates(dir: string, version: string, targets = [...manifests.keys()]) {
  if (!targets.length || new Set(targets).size !== targets.length || targets.some((target) => !manifests.has(target)))
    throw new Error("Expected distinct desktop targets")

  async function read(target: string, filename: string) {
    const file = path.join(dir, `desktop-${target}`, filename)
    const data = Schema.decodeUnknownSync(manifest)(Bun.YAML.parse(await Bun.file(file).text()))

    if (data.version !== version) throw new Error(`${file} has version ${data.version}, expected ${version}`)

    for (const item of data.files) {
      if (
        path.basename(item.url) !== item.url ||
        Bun.file(path.join(dir, `desktop-${target}`, item.url)).size !== item.size
      )
        throw new Error(`Missing or incomplete update asset ${item.url} for ${target}`)
    }

    return data
  }

  const files: Record<string, typeof manifest.Type> = {}

  for (const [target, filename] of manifests) {
    if (!targets.includes(target)) continue
    const data = await read(target, filename)
    const previous = files[filename]
    files[filename] = previous ? { ...previous, files: [...previous.files, ...data.files] } : data
  }

  return files
}

if (import.meta.main) {
  const dir = process.env.LATEST_YML_DIR
  const tag = process.env.RELEASE_TAG

  if (!dir || !tag?.startsWith("desktop-v")) throw new Error("Set LATEST_YML_DIR and a desktop-v RELEASE_TAG")

  const args = process.argv.slice(2).map((arg) => {
    if (!arg.startsWith("--target=")) throw new Error("Expected --target=<platform>-<arch>")

    return arg.slice("--target=".length)
  })

  const files = await updates(dir, tag.slice("desktop-v".length), args.length ? args : undefined)

  for (const [name, contents] of Object.entries(files))
    await Bun.write(path.join(dir, name), Bun.YAML.stringify(contents, null, 2) + "\n")
}
