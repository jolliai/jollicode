import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createWslRuntime, wslArgs, wslCliInstallCommand } from "./runtime"
import { installScript } from "./remote-cli"

test("wslArgs bypasses the distro default shell", () => {
  expect(wslArgs(["sh", "-lc", 'printf "%s\\n" "$HOME"'], "Debian")).toEqual([
    "-d",
    "Debian",
    "--exec",
    "sh",
    "-lc",
    'printf "%s\\n" "$HOME"',
  ])
  expect(wslArgs(["bash", "-se"], "Debian", "root")).toEqual([
    "-d",
    "Debian",
    "--user",
    "root",
    "--exec",
    "bash",
    "-se",
  ])
})

test.skipIf(process.platform === "win32")(
  "source CLI installs beside OpenCode and keeps the previous build on failure",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "jolli-wsl-cli-"))

    try {
      const source = join(home, "source with 'quotes'")
      const upstream = join(home, ".jollicode/bin/jollicode")
      const installed = join(home, ".local/share/jollicode/wsl/bin/jollicode")
      const executable = "#!/bin/sh\nprintf 'jollicode v2.4.3\\n'\n"
      await Bun.write(source, executable)
      await Bun.write(upstream, "upstream fixture")

      const install = (version: string) =>
        Bun.spawnSync(
          ["bash", "-c", "wslpath() { printf '%s\\n' \"$2\"; }\n" + wslCliInstallCommand({ version, binary: source })],
          { env: { ...process.env, HOME: home } },
        )

      expect(install("2.4.3").exitCode).toBe(0)
      expect(await Bun.file(installed).text()).toBe(executable)
      expect(install("2.4.4").exitCode).toBe(1)
      expect(await Bun.file(installed).text()).toBe(executable)
      expect(await readdir(dirname(installed))).toEqual(["jollicode"])
      expect(await Bun.file(upstream).text()).toBe("upstream fixture")
      await Bun.write(source, "#!/bin/sh\nprintf 'local\\n'\n")
      expect(install("local").exitCode).toBe(0)
      expect(await Bun.file(installed).text()).toContain("local")
      expect(() => wslCliInstallCommand({ version: "local" })).toThrow()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === "win32")(
  "managed WSL installs verify staged downloads and local binaries before replacing the previous CLI",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "jolli-wsl-install-"))

    try {
      const curl = join(home, "fixture-bin/curl")
      const installer = join(home, "installer.sh")
      const bin = join(home, ".jollicode/bin")
      const installed = join(bin, "jollicode")
      const source = join(home, "source with 'quotes'")
      const cli = (version: string) => `#!/bin/sh\nprintf 'jollicode v${version}\\n'\n`

      await Bun.write(
        curl,
        `#!/bin/sh
set -eu
if [ "$#" = 2 ]; then
  test "$2" = https://jolli.ai/install
  cat "$TEST_INSTALLER"
  exit 0
fi
test "$6" = https://jolli.ai/install
test "$7" = -o
cp "$TEST_INSTALLER" "$8"
`,
      )
      await chmod(curl, 0o755)
      await Bun.write(
        installer,
        `set -eu
if [ "\${3:-}" != --no-modify-path ]; then printf 'installer profile change\\n' >> "$HOME/.profile"; fi
mkdir -p "$HOME/.jollicode/bin"
if [ "$1" = --binary ]; then
  test "$2" = "$TEST_BINARY"
  cp "$2" "$HOME/.jollicode/bin/jollicode"
else
  test "$1" = --version
  test "$2" = 2.4.3
  printf '#!/bin/sh\\nprintf "jollicode v%s\\\\n"\\n' "$TEST_INSTALLER_VERSION" > "$HOME/.jollicode/bin/jollicode"
fi
chmod 755 "$HOME/.jollicode/bin/jollicode"
exit "$TEST_INSTALLER_EXIT"
`,
      )

      const install = (binary: string | undefined, version: string, exit = 0) =>
        Bun.spawnSync(["sh", "-s"], {
          stdin: Buffer.from(installScript({ version: "2.4.3", binary })),
          env: {
            HOME: home,
            PATH: `${join(home, "fixture-bin")}:/usr/bin:/bin`,
            TEST_INSTALLER: installer,
            TEST_INSTALLER_VERSION: version,
            TEST_INSTALLER_EXIT: String(exit),
            TEST_BINARY: source,
          },
        })

      for (const binary of [undefined, source]) {
        await Bun.write(installed, cli("2.4.2"))
        await chmod(installed, 0o755)
        await Bun.write(source, cli("2.4.3"))

        const interrupted = install(binary, "2.4.3", 7)

        expect(interrupted.stderr.toString()).toBe("")
        expect(interrupted.exitCode).toBe(7)
        expect(await Bun.file(installed).text()).toBe(cli("2.4.2"))
        expect(await readdir(bin)).toEqual(["jollicode"])
        await Bun.write(source, cli("2.4.4"))

        const wrong = install(binary, "2.4.4")

        expect(wrong.stderr.toString()).toContain("installer produced 2.4.4")
        expect(wrong.exitCode).toBe(1)
        expect(await Bun.file(installed).text()).toBe(cli("2.4.2"))
        expect(await readdir(bin)).toEqual(["jollicode"])
        await Bun.write(source, cli("2.4.3"))

        const matching = install(binary, "2.4.3")

        expect(matching.stderr.toString()).toBe("")
        expect(matching.exitCode).toBe(0)
        expect(Bun.spawnSync([installed, "--version"]).stdout.toString().trim()).toBe("jollicode v2.4.3")
        expect(await readdir(bin)).toEqual(["jollicode"])
        expect(await Bun.file(join(home, ".profile")).exists()).toBe(false)
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  },
)

// Exercise the real wsl.exe argv path: with `--`, WSL routes the command line through the distro's
// default shell, which expands `$cli` to "" before `sh` runs the script (#48640).
const runtime = createWslRuntime((key) => key)

const distro =
  process.platform === "win32" && (await runtime.probeRuntime()).available
    ? (await runtime.listInstalled().catch(() => [])).find((item) => item.isDefault)?.name
    : undefined

// A cold WSL VM takes several seconds to answer.
test.skipIf(!distro)(
  "inline scripts keep their own variable expansion inside WSL",
  async () => {
    const result = await runtime.runWslSh(['cli="from-script"', 'printf "%s\\n" "$cli"'].join("\n"), distro)
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("from-script")
  },
  30_000,
)

test.skipIf(!distro)(
  "a WSL execution failure is distinct from a missing CLI or version",
  async () => {
    const unavailable = `jolli-test-${randomUUID()}`

    await expect(runtime.resolveCli(unavailable)).rejects.toThrow()
    await expect(runtime.readCliVersion("/usr/bin/jollicode", unavailable)).rejects.toThrow()
  },
  30_000,
)
