import { expect, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("the shared installer and launcher probes use fixed system paths", () => {
  // Record the actual probes in a child so no other test sees the substituted platform or commands.
  const root = join(tmpdir(), "windows")
  const result = Bun.spawnSync(
    [
      "node",
      "-e",
      `
    const probes = []
    require("node:fs").existsSync = () => false
    require("node:child_process").spawnSync = (file) => {
      probes.push(file)
      return { status: 0, stdout: "1" }
    }
    const { packageNames } = require("./script/platform.cjs")
    const names = ["darwin", "windows", "linux"].map(platform => packageNames(platform, "x64", "cli"))
    require("node:fs").writeSync(1, JSON.stringify({ probes, names }))
  `,
    ],
    { cwd: join(import.meta.dir, ".."), env: { ...process.env, SystemRoot: root } },
  )
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    probes: ["/usr/sbin/sysctl", join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "/usr/bin/ldd"],
    names: [["cli", "cli-baseline"], ["cli", "cli-baseline"], expect.arrayContaining(["cli", "cli-musl"])],
  })
})

test.skipIf(process.platform === "win32").each(process.arch === "x64" ? ["", "-baseline"] : [""])(
  "the packaged postinstall runs with only a local binary%s and no PATH",
  async (suffix) => {
    const root = await mkdtemp(join(tmpdir(), "cli-install-"))
    try {
      const name = "cli-" + process.platform + "-" + process.arch + suffix
      const pkg = join(root, "node_modules", name)
      await mkdir(join(pkg, "bin"), { recursive: true })
      await Promise.all(
        ["postinstall.mjs", "platform.cjs"].map((file) =>
          copyFile(join(import.meta.dir, "../script", file), join(root, file)),
        ),
      )
      await Bun.write(
        join(root, "package.json"),
        JSON.stringify({ bin: { jollicode: "bin/jollicode" }, optionalDependencies: { [name]: "1.0.0" } }),
      )
      await Bun.write(join(pkg, "package.json"), JSON.stringify({ name, version: "1.0.0" }))
      const binary = '#!/bin/sh\ntest "$1" = "--version"\n'
      await Bun.write(join(pkg, "bin/jollicode"), binary)
      const result = Bun.spawnSync([Bun.which("node")!, "postinstall.mjs"], {
        cwd: root,
        env: { ...process.env, PATH: "" },
      })
      expect(result.stderr.toString()).toBe("")
      expect(result.exitCode).toBe(0)
      expect(await Bun.file(join(root, "bin/jollicode")).text()).toBe(binary)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
