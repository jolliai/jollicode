export * as RemoteCli from "./remote-cli"

import { Brand } from "@opencode/util/brand"
import { parseReleaseVersion } from "@opencode/util/release-version"
import { Schema } from "effect"

export class Failure extends Schema.TaggedError<Failure>()("RemoteCliFailure", {
  code: Schema.Literal("version"),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail
  }
}

export function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function requireVersion(version: string) {
  if (version !== "local" && (!parseReleaseVersion(version) || version !== version.trim() || version.startsWith("v")))
    throw new Failure({ code: "version", detail: version })

  return version
}

export const installedCli = `$HOME/.${Brand.bin}/bin/${Brand.bin}`

export function binaryPath(version: string) {
  return `$HOME/.opencode/desktop-ssh/${requireVersion(version)}/opencode`
}

export function discoverScript(options: { fromPath?: boolean; cache?: { directory: string; prefix: string } } = {}) {
  return `cli=${options.fromPath ? `$(command -v ${Brand.bin} || true)` : '""'}
if [ -z "$cli" ] && [ -x "${installedCli}" ]; then cli="${installedCli}"; fi
${
  options.cache
    ? `if [ -z "$cli" ]; then
  for binary in "$HOME"/${quote(options.cache.directory)}/${quote(options.cache.prefix)}*/opencode; do
    if [ -x "$binary" ]; then cli="$binary"; fi
  done
fi
`
    : ""
}if [ -n "$cli" ]; then printf '%s\\n' "$cli"; fi
`
}

// Adapters supply a quoted shell expression, including remote HOME or wslpath expansion.
export function versionScript(command: string) {
  return `if [ -x ${command} ]; then ${command} --version 2>/dev/null || true; fi\n`
}

export function parseVersion(output: string) {
  const line = output
    .split(/\r?\n/)
    .find((line) => line.trim())
    ?.trim()

  if (!line) return null
  const marker = line.lastIndexOf(" v")
  const version = marker === -1 ? line : line.slice(marker + 2)

  if (!version) throw new Error("V2 CLI did not provide a version")

  return version
}

export function installScript(version: string) {
  // A local source build has no published archive; never silently resolve a floating installer version.
  if (version === "local")
    throw new Failure({ code: "version", detail: "A local CLI requires a source binary, not a release download." })
  const pin = quote(requireVersion(version))

  return `set -eu
umask 077
destination="${binaryPath(version)}"
mkdir -p "$(dirname "$destination")"
stage=$(mktemp -d "$(dirname "$destination")/.install-XXXXXX")
trap 'rm -rf "$stage"' EXIT
curl -fsSL --connect-timeout 15 --max-time 60 ${Brand.url}/install -o "$stage/install.sh"
HOME="$stage" TMPDIR="$stage" GITHUB_ACTIONS=false bash "$stage/install.sh" --version ${pin} --no-modify-path
candidate="$stage/.${Brand.bin}/bin/${Brand.bin}"
actual=$("$candidate" --version | awk 'NF { version=$NF } END { sub(/^v/, "", version); print version }')
if [ "$actual" != ${pin} ]; then
  printf 'Expected Jolli Code %s; installer produced %s\\n' ${pin} "$actual" >&2
  exit 1
fi
test ! -d "$destination"
mv -f "$candidate" "$destination"
`
}
