#!/usr/bin/env node

import childProcess from "node:child_process"
import { packageNames } from "./platform.cjs"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const directory = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const packageJson = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"))
const command = Object.keys(packageJson.bin ?? {})[0]
if (!command) throw new Error("Jolli Code package does not declare a binary")
const sourceCommand = packageJson.opencodeSourceBinary ?? command

const platform = { darwin: "darwin", linux: "linux", win32: "windows" }[os.platform()] ?? os.platform()
const nodeArch = { x64: "x64", arm64: "arm64", arm: "arm" }[os.arch()] ?? os.arch()
// x64 Node runs emulated on Windows ARM64, but PROCESSOR_IDENTIFIER still names the host CPU.
const arch =
  platform === "windows" && nodeArch === "x64" && process.env.PROCESSOR_IDENTIFIER?.startsWith("ARM")
    ? "arm64"
    : nodeArch
// Windows cannot spawn npm's .cmd shim directly, so reuse the npm CLI that runs this script.
const npm = process.env.npm_execpath?.endsWith("npm-cli.js") ? [process.execPath, process.env.npm_execpath] : ["npm"]
const sourceBinary = platform === "windows" ? `${sourceCommand}.exe` : sourceCommand
const targetBinary = path.resolve(directory, packageJson.bin[command])
const dependencies = packageJson.optionalDependencies ?? {}
// A single-platform build may contain only the baseline or musl variant.
const base = Object.keys(dependencies)
  .map((name) => name.replace(/(?:-baseline)?-musl$|-baseline$/, ""))
  .find((name) => name.endsWith(`-${platform}-${arch}`))
if (!base) throw new Error(`Jolli Code does not provide a binary for ${platform}-${arch}`)

function candidates() {
  const names = packageNames(platform, arch, base)
  // Windows 11 on ARM64 can still run the x64 binary under emulation when the native one fails.
  const x64 = base.replace(/-arm64$/, "-x64")
  const emulated = platform === "windows" && arch === "arm64" ? [`${x64}-baseline`, x64] : []
  return [...names, ...emulated].filter((name) => dependencies[name])
}

function copyBinary(source) {
  if (!fs.existsSync(source)) throw new Error(`Binary not found at ${source}`)
  fs.mkdirSync(path.dirname(targetBinary), { recursive: true })
  if (fs.existsSync(targetBinary)) {
    try {
      fs.unlinkSync(targetBinary)
    } catch {}
  }
  try {
    fs.linkSync(source, targetBinary)
  } catch {
    fs.copyFileSync(source, targetBinary)
  }
  fs.chmodSync(targetBinary, 0o755)
}

function resolveBinary(name) {
  const packagePath = require.resolve(`${name}/package.json`)
  // Package managers keep an older platform package when the matching version is not yet on the registry,
  // which would silently install the previous release under the new launcher.
  const version = JSON.parse(fs.readFileSync(packagePath, "utf8")).version
  if (version !== dependencies[name]) throw new Error(`${name} is ${version}, expected ${dependencies[name]}`)
  return path.join(path.dirname(packagePath), "bin", sourceBinary)
}

function installPackage(name) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-install-"))
  try {
    const result = childProcess.spawnSync(
      npm[0],
      [
        ...npm.slice(1),
        "install",
        "--ignore-scripts",
        "--no-save",
        "--loglevel=error",
        // npm rejects a package built for another CPU, such as arm64 under emulated x64 Node, unless forced.
        ...(name.includes(`-${platform}-${nodeArch}`) ? [] : ["--force"]),
        "--prefix",
        temp,
        `${name}@${dependencies[name]}`,
      ],
      { stdio: "inherit", windowsHide: true },
    )
    if (result.status !== 0) return false
    copyBinary(path.join(temp, "node_modules", name, "bin", sourceBinary))
    return true
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

function verifyBinary() {
  return (
    childProcess.spawnSync(targetBinary, ["--version"], {
      stdio: "ignore",
      windowsHide: true,
    }).status === 0
  )
}

function main() {
  const names = candidates()
  for (const name of names) {
    try {
      copyBinary(resolveBinary(name))
      if (verifyBinary()) return
    } catch {
      if (installPackage(name) && verifyBinary()) return
    }
  }

  throw new Error(
    `Failed to install Jolli Code. Try manually installing ${names.map((name) => JSON.stringify(name)).join(" or ")}.`,
  )
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
