#!/usr/bin/env bun

// Copies Jolli Code's egress engine into the gateway repo's standalone Bun check, which runs the served rule tables and
// vectors through it. Run it after every change to these files, and whenever ENGINE_VERSION goes up:
//   bun script/export-egress-engine.ts <path to the jolliedu checkout>
// The engine lives in the domain package; the marker needs node:crypto and stays in Core.
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { ENGINE_VERSION } from "../packages/jolli/src/egress-rules"

const domain = resolve(import.meta.dir, "../packages/jolli/src")
const core = resolve(import.meta.dir, "../packages/core/src/plugin/jolli")

const FILES = [
  ["egress-rules", "CodingEgressSnapshotRules", domain],
  ["egress-secrets", "CodingEgressSnapshotSecrets", domain],
  ["egress-outlets", "CodingEgressSnapshotOutlets", domain],
  ["egress-shell-literals", "CodingEgressSnapshotShellLiterals", domain],
  ["egress-text", "CodingEgressSnapshotText", domain],
  ["egress-marker", "CodingEgressSnapshotMarker", core],
] as const

const target = process.argv[2]
if (!target) {
  console.error("usage: bun script/export-egress-engine.ts <path to the jolliedu checkout>")
  process.exit(1)
}

const destination = join(resolve(target), "tools/coding-egress-bun-check/engine")
const exported = await Promise.all(
  FILES.map(async ([file, name, directory]) => {
    const text = await Bun.file(join(directory, `${file}.ts`)).text()
    const rewritten = FILES.reduce(
      (text, [module, snapshot]) =>
        text
          .replaceAll(`"./${module}.js"`, `"./${snapshot}"`)
          .replaceAll(`"@opencode/jolli/${module}"`, `"./${snapshot}"`),
      text,
    )
    return { name, rewritten }
  }),
)
// The snapshot runs on its own: every value import must resolve inside it. Type-only imports are erased by Bun.
const unresolved = exported.flatMap(({ name, rewritten }) =>
  [...rewritten.matchAll(/^import (?!type )[^\n]*from "((?:\.|@opencode\/)[^"]+)"/gm)]
    .map((match) => match[1])
    .filter((module) => !FILES.some(([, snapshot]) => module === `./${snapshot}`))
    .map((module) => `${name}: ${module}`),
)
if (unresolved.length > 0) {
  console.error(`the snapshot would import modules outside it:\n${unresolved.join("\n")}`)
  process.exit(1)
}
await mkdir(destination, { recursive: true })
await Promise.all(exported.map(({ name, rewritten }) => Bun.write(join(destination, `${name}.ts`), rewritten)))
await Bun.write(join(destination, "VERSION"), `${ENGINE_VERSION}\n`)
console.log(`exported ${FILES.length} files, engine version ${ENGINE_VERSION}, to ${destination}`)
