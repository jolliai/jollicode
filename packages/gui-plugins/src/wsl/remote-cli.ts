// Keep shell quoting and version parsing in step with SSH. WSL source builds install through
// wslCliInstallCommand's binary path; downloads require an exact release pin.

import { parseReleaseVersion } from "@opencode/util/release-version"
import { Brand } from "@opencode/util/brand"

export function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function requireVersion(version: string) {
  if (!parseReleaseVersion(version) || version !== version.trim() || version.startsWith("v")) throw new Error(version)

  return version
}

export function discoverScript() {
  return `cli=""
if [ -z "$cli" ] && [ -x "$HOME/.${Brand.bin}/bin/${Brand.bin}" ]; then cli="$HOME/.${Brand.bin}/bin/${Brand.bin}"; fi
if [ -n "$cli" ]; then printf '%s\\n' "$cli"; fi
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

/** Stage the Jolli installer under a temporary home and verify its result before replacing the managed CLI. */
export function installScript(input: { version: string; binary?: string }) {
  const version = quote(requireVersion(input.version))

  return `set -eu
umask 077
destination="$HOME/.${Brand.bin}/bin/${Brand.bin}"
mkdir -p "$(dirname "$destination")"
stage=$(mktemp -d "$(dirname "$destination")/.install-XXXXXX")
trap 'rm -rf "$stage"' EXIT
curl -fsSL --connect-timeout 15 --max-time 60 ${Brand.url}/install -o "$stage/install.sh"
HOME="$stage" TMPDIR="$stage" GITHUB_ACTIONS=false bash "$stage/install.sh" ${input.binary ? `--binary ${quote(input.binary)}` : `--version ${version}`} --no-modify-path
candidate="$stage/.${Brand.bin}/bin/${Brand.bin}"
actual=$("$candidate" --version | awk 'NF { version=$NF } END { sub(/^v/, "", version); print version }')
if [ "$actual" != ${version} ]; then
  printf 'Expected Jolli Code %s; installer produced %s\\n' ${version} "$actual" >&2
  exit 1
fi
test ! -d "$destination"
mv -f "$candidate" "$destination"
`
}
