#!/usr/bin/env bun

// Copies Jolli Code's egress engine into the gateway repo's standalone Bun check, which runs the served rule
// tables and vectors through it, and the gateway's data rule catalog and parity vectors through its data rule
// matcher. Run it after every change to these files, and whenever ENGINE_VERSION goes up:
//   bun script/export-egress-engine.ts <path to the jolliedu checkout>
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { ENGINE_VERSION } from "../packages/core/src/jolli/egress-rules"

const FILES = [
  ["egress-rules", "CodingEgressSnapshotRules"],
  ["egress-secrets", "CodingEgressSnapshotSecrets"],
  ["egress-outlets", "CodingEgressSnapshotOutlets"],
  ["egress-shell-literals", "CodingEgressSnapshotShellLiterals"],
  ["egress-text", "CodingEgressSnapshotText"],
  ["egress-marker", "CodingEgressSnapshotMarker"],
  ["egress-data-rules", "CodingEgressSnapshotDataRules"],
] as const

const target = process.argv[2]
if (!target) {
  console.error("usage: bun script/export-egress-engine.ts <path to the jolliedu checkout>")
  process.exit(1)
}

const source = resolve(import.meta.dir, "../packages/core/src/jolli")
const destination = join(resolve(target), "tools/coding-egress-bun-check/engine")
await mkdir(destination, { recursive: true })
await Promise.all(
  FILES.map(async ([file, exported]) => {
    const text = await Bun.file(join(source, `${file}.ts`)).text()
    const rewritten = FILES.reduce((text, [source, target]) => text.replaceAll(`"./${source}"`, `"./${target}"`), text)
    await Bun.write(join(destination, `${exported}.ts`), rewritten)
  }),
)
await Bun.write(join(destination, "VERSION"), `${ENGINE_VERSION}\n`)
console.log(`exported ${FILES.length} files, engine version ${ENGINE_VERSION}, to ${destination}`)
