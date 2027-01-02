import { parseCliVersion, parseReleaseVersion } from "@opencode/util/release-version"
import { Brand } from "@opencode/util/brand"
import { GatewayPin } from "@opencode/util/gateway-pin"
import { allowsDeveloperOverrides } from "@opencode/util/channel"
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Option, Schema } from "effect"

const Manifest = Schema.fromJsonString(
  Schema.Struct({ version: Schema.NonEmptyString, jolliGatewayPin: Schema.optional(Schema.String) }),
)

export type Channel = "dev" | "beta" | "prod"

export function resolveChannel(): Channel {
  const raw = process.env.OPENCODE_CHANNEL

  if (raw === undefined || allowsDeveloperOverrides(raw)) return "dev"

  if (raw === "beta") return "beta"

  // JOLLI: custom/branch channels must not become development builds through the GUI identity mapping.
  return "prod"
}

/** Desktop's OPENCODE_VERSION never selects the bundled CLI version. */
export function cliVersion() {
  const version = process.env.JOLLICODE_CLI_VERSION

  if (version !== undefined) {
    if (!parseReleaseVersion(version) || version !== version.trim() || version.startsWith("v"))
      throw new Error("JOLLICODE_CLI_VERSION must be an exact CLI version")

    return version
  }

  if (resolveChannel() !== "dev") throw new Error("JOLLICODE_CLI_VERSION is required for strict desktop builds")
}

export const CLI_BINARIES: Array<{ target: string; package: string; directory: string; os: string; cpu: string }> = [
  {
    target: "darwin-arm64",
    package: `${Brand.npm}-darwin-arm64`,
    directory: "cli-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
  },
  {
    target: "darwin-x64",
    package: `${Brand.npm}-darwin-x64-baseline`,
    directory: "cli-darwin-x64-baseline",
    os: "darwin",
    cpu: "x64",
  },
  {
    target: "windows-arm64",
    package: `${Brand.npm}-windows-arm64`,
    directory: "cli-windows-arm64",
    os: "win32",
    cpu: "arm64",
  },
  {
    target: "windows-x64",
    package: `${Brand.npm}-windows-x64-baseline`,
    directory: "cli-windows-x64-baseline",
    os: "win32",
    cpu: "x64",
  },
  {
    target: "linux-x64",
    package: `${Brand.npm}-linux-x64-baseline`,
    directory: "cli-linux-x64-baseline",
    os: "linux",
    cpu: "x64",
  },
  {
    target: "linux-arm64",
    package: `${Brand.npm}-linux-arm64`,
    directory: "cli-linux-arm64",
    os: "linux",
    cpu: "arm64",
  },
]

function nativeTarget() {
  const { platform, arch } = process

  if (platform === "darwin") return arch === "arm64" ? "darwin-arm64" : "darwin-x64"

  if (platform === "win32") return arch === "arm64" ? "windows-arm64" : "windows-x64"

  if (platform === "linux") return arch === "arm64" ? "linux-arm64" : "linux-x64"
  throw new Error(`Unsupported platform: ${platform}/${arch}`)
}

export function getCurrentCli(target = process.env.OPENCODE_TARGET ?? nativeTarget()) {
  const binaryConfig = CLI_BINARIES.find((item) => item.target === target)

  if (!binaryConfig) throw new Error(`CLI configuration not available for target '${target}'`)

  return binaryConfig
}

export function nodePtyPackage(target?: string) {
  const cli = getCurrentCli(target)

  return `@lydell/node-pty-${cli.os}-${cli.cpu}`
}

export async function downloadCliToResources(version: string, dest = windowsify("resources/opencode-cli")) {
  const { $ } = await import("bun")
  const cli = getCurrentCli()
  const expected = cliVersion()

  if (expected !== undefined && version !== expected) throw new Error("Downloaded CLI must match JOLLICODE_CLI_VERSION")

  if (!parseReleaseVersion(version) || version !== version.trim() || version.startsWith("v"))
    throw new Error("Downloaded CLI requires an exact version")
  const directory = await mkdtemp(join(tmpdir(), "jollicode-cli-"))

  try {
    await $`bun install --no-save --ignore-scripts --no-cache --cwd ${directory} ${`${cli.package}@${version}`} ${`--os=${cli.os}`} ${`--cpu=${cli.cpu}`}`
    await copyCliToResources(join(directory, "node_modules", cli.package), dest, version)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }

  console.log(`Copied ${cli.package}@${version} to ${dest}`)
}

export async function copyBuiltCliToResources(root: string, dest = windowsify("resources/opencode-cli")) {
  const cli = getCurrentCli()
  await copyCliToResources(join(root, cli.directory), dest)
}

// The package directory is an npm package: its package.json version is the string the executable
// prints for --version. Writing it next to the executable spares the desktop a ~400 ms spawn of the
// 200 MB binary on first launch.
async function copyCliToResources(pkg: string, dest: string, expected = cliVersion()) {
  const manifest = Option.getOrUndefined(
    Schema.decodeUnknownOption(Manifest)(await Bun.file(join(pkg, "package.json")).text()),
  )

  if (!manifest) throw new Error(`Bundled CLI package has no version: ${pkg}`)

  if (expected !== undefined && manifest.version !== expected)
    throw new Error(`Bundled CLI version ${manifest.version} does not match JOLLICODE_CLI_VERSION=${expected}`)

  // JOLLI: the service accepts only the gateway pin its CLI was built with, so a pinned Desktop needs a CLI built with
  // the same one. Checked here, at build time: at run time it is a background service that never starts. An invalid
  // pin on either side is an error, never the same as none: Desktop would silently use the default gateway.
  const pin = GatewayPin.strict(process.env.JOLLICODE_GATEWAY_URL || undefined, "JOLLICODE_GATEWAY_URL")

  if (pin instanceof Error) throw pin

  const built = GatewayPin.strict(manifest.jolliGatewayPin, "The bundled CLI's Jolli gateway pin")

  if (built instanceof Error) throw built

  if (built !== pin)
    throw new Error(
      `The bundled CLI was built with ${built ? "a different Jolli gateway pin" : "no Jolli gateway pin"}, but this Desktop build ${pin ? "pins one" : "pins none"}`,
    )

  const cli = getCurrentCli()
  await copyFile(join(pkg, "bin", cli.os === "win32" ? `${Brand.bin}.exe` : Brand.bin), dest)
  await prepareCli(dest)

  // Cross-target packages are checked by the packaging architecture check; only native binaries can run here.
  if (cli.os === process.platform && cli.cpu === process.arch) {
    const binary = Bun.spawn([dest, "--version"], { stdout: "pipe", stderr: "pipe" })

    const [output, error, code] = await Promise.all([
      new Response(binary.stdout).text(),
      new Response(binary.stderr).text(),
      binary.exited,
    ])

    if (code !== 0) throw new Error(`Bundled CLI --version failed: ${error.trim()}`)

    if (parseCliVersion(output.trim()) !== manifest.version)
      throw new Error(`Bundled CLI binary version does not match package version ${manifest.version}`)
  }

  await copyFile(
    join(pkg, "bin", "THIRD-PARTY-LICENSES"),
    join(dirname(dest), "jollicode-cli-THIRD-PARTY-LICENSES.txt"),
  )
  await Bun.write(versionFile(dest), manifest.version)
}

export function versionFile(cli: string) {
  return join(dirname(cli), "jollicode-cli.version")
}

async function prepareCli(dest: string) {
  const { $ } = await import("bun")

  if (process.platform !== "win32") await chmod(dest, 0o755)

  if (process.platform === "darwin") await $`codesign --force --sign - ${dest}`
}

export function windowsify(path: string) {
  if (path.endsWith(".exe")) return path

  return `${path}${getCurrentCli().os === "win32" ? ".exe" : ""}`
}
