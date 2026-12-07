import { expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createWslRuntime, wslArgs, wslCliInstallCommand } from "./runtime"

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
