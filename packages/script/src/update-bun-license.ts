#!/usr/bin/env bun
import path from "path"
import { BUN_LICENSE_DIR, downloadBunLicense } from "./licenses"

// Keep previous versions for builds that still use those compilers.
const file = path.join(BUN_LICENSE_DIR, `bun-${Bun.version}-LICENSE.md`)
await Bun.write(file, await downloadBunLicense(Bun.version))
console.log(`Wrote ${path.relative(process.cwd(), file)}`)
