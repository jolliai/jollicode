import { expect, test } from "bun:test"
import { Service } from "@opencode/client/service"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

// util-linux script supplies a real controlling terminal; its flags are unavailable on macOS and Windows.
test.skipIf(process.platform !== "linux" || !Bun.which("script"))(
  "mini upgrades an older shared service before opening its terminal interface",
  async () => {
    await using root = await tmpdir()
    using reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
    await Bun.write(
      path.join(root.path, "config/service.json"),
      JSON.stringify({ port: reservation.port, password: "fixture" }),
    )
    reservation.stop(true)
    const registration = path.join(root.path, "state/jollicode/service.json")
    const entry = path.join(import.meta.dir, "../src/index.ts")
    const preload = Bun.resolveSync("@opentui/solid/preload", path.join(import.meta.dir, ".."))
    // The real Bun config also pins children started by selfCommand, without mocking the version module.
    const pin = (version: string) =>
      Bun.write(
        path.join(root.path, "bunfig.toml"),
        `preload = [${JSON.stringify(preload)}]\n[define]\nOPENCODE_VERSION = '${JSON.stringify(version)}'\nOPENCODE_CHANNEL = '"latest"'\n`,
      )
    const env = {
      ...isolatedEnv(root.path, {
        OPENCODE_FLAGS: "-jolli_login,-jolli_session",
        JOLLICODE_DB: undefined,
        OPENCODE_DB: undefined,
      }),
      TERM: "xterm-256color",
    }
    await pin("0.1.1")
    const owner = Bun.spawn([process.execPath, entry, "serve", "--service"], {
      cwd: root.path,
      env,
      stdout: "ignore",
      stderr: "pipe",
    })
    const ownerError = new Response(owner.stderr).text()
    const stdout = path.join(root.path, "mini.stdout")
    const stderr = path.join(root.path, "mini.stderr")
    const state: { mini?: ReturnType<typeof Bun.spawn> } = {}
    const ready = async (version: string) => {
      const deadline = Date.now() + 20_000
      while (true) {
        const info = await Bun.file(registration)
          .json()
          .catch(() => undefined)
        if (info?.version === version && (await Service.discover({ file: registration }))) return info
        if (owner.exitCode !== null && version === "0.1.1") throw new Error(await ownerError)
        if (Date.now() >= deadline || (state.mini && state.mini.exitCode !== null))
          throw new Error(
            `Mini did not elect service ${version}; registered version ${info?.version ?? "missing"}\n${await Bun.file(
              stdout,
            )
              .text()
              .catch(() => "")}\n${await Bun.file(stderr)
              .text()
              .catch(() => "")}`,
          )
        await Bun.sleep(10)
      }
    }
    try {
      const before = await ready("0.1.1")
      await pin("0.1.2")
      const command = [process.execPath, entry, "mini", "--model", "fixture/absent"]
        .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
        .join(" ")
      const mini = Bun.spawn(["script", "-qec", command, "/dev/null"], {
        cwd: root.path,
        env,
        stdin: "pipe",
        stdout: Bun.file(stdout),
        stderr: Bun.file(stderr),
        signal: AbortSignal.timeout(30_000),
      })
      state.mini = mini
      const after = await ready("0.1.2")
      expect(after.pid).not.toBe(before.pid)
      await owner.exited
    } finally {
      state.mini?.kill("SIGTERM")
      if (state.mini) await state.mini.exited
      await Service.stop({ file: registration })
      if (owner.exitCode === null) owner.kill()
      await owner.exited
      await ownerError
    }
  },
  // Two real source-server boots plus a source CLI running in a real PTY.
  60_000,
)
