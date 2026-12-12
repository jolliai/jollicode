import { expect, test } from "bun:test"
import { NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { binaryPath, bootstrap, discoverScript, parseRegistration, startScript } from "./bootstrap"
import { RemoteCli } from "./remote-cli"

test.skipIf(process.platform === "win32")("finds the Jolli service registration on discovery and start", async () => {
  const home = await mkdtemp(join(tmpdir(), "jolli-ssh-"))

  try {
    const state = join(home, "custom state")
    const cli = "#!/bin/sh\nif [ \"$2\" = status ]; then printf 'http://127.0.0.1:43210\\n'; fi\n"
    const installed = join(home, ".jollicode/bin/jollicode")
    const cached = join(home, ".opencode/desktop-ssh/2.4.3/opencode")
    const registration = { url: "http://127.0.0.1:43210", password: "remote", version: "2.4.3", pid: 42 }

    for (const path of [installed, cached]) {
      await Bun.write(path, cli)
      await chmod(path, 0o755)
    }

    await Bun.write(join(state, "jollicode/service-dev.json"), JSON.stringify(registration))

    for (const script of [
      discoverScript,
      startScript(`"${RemoteCli.installedCli}"`),
      startScript(`"${binaryPath("2.4.3")}"`),
    ]) {
      const result = Bun.spawnSync(["sh", "-s"], {
        stdin: Buffer.from(script),
        env: { HOME: home, XDG_STATE_HOME: state, PATH: "/usr/bin:/bin" },
      })

      expect(result.stderr.toString()).toBe("")
      expect(result.exitCode).toBe(0)
      expect(parseRegistration(result.stdout.toString())).toEqual(registration)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("ignores stopped services and registrations that do not match the healthy endpoint", () => {
  const registration = { url: "http://127.0.0.1:1234", password: "secret", version: "2.0.0", pid: 42 }
  const frame = `OPENCODE_SSH_REGISTRATION_BEGIN\n${JSON.stringify(registration)}\nOPENCODE_SSH_REGISTRATION_END\n`
  expect(parseRegistration(`OPENCODE_SSH_STATUS=stopped\n${frame}`)).toBeUndefined()
  expect(parseRegistration(`OPENCODE_SSH_STATUS=http://127.0.0.1:9999\n${frame}`)).toBeUndefined()
  expect(
    parseRegistration(
      `OPENCODE_SSH_STATUS=${registration.url}\nOPENCODE_SSH_REGISTRATION_BEGIN\ninvalid\nOPENCODE_SSH_REGISTRATION_END\n`,
    ),
  ).toBeUndefined()
})

test("rejects unsafe versions in remote installation paths", () => {
  expect(() => binaryPath('2.0.0"; whoami')).toThrow()
  expect(() => RemoteCli.installScript('2.0.0"; whoami')).toThrow()
  expect(binaryPath("local")).toContain("/local/")

  for (const version of ["local", "latest", "v2.4.3", "2.x", "2.4.3 "])
    expect(() => RemoteCli.installScript(version)).toThrow()
})

test.skipIf(process.platform === "win32")(
  "stages the Jolli pin privately and preserves both CLIs on installation failure",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "jolli-ssh-install-"))

    try {
      const curl = join(home, "fixture-bin/curl")
      const installer = join(home, "installer.sh")
      const bin = join(home, ".opencode/desktop-ssh/2.4.3")
      const cli = join(bin, "opencode")
      const global = join(home, ".jollicode/bin/jollicode")
      await Bun.write(
        curl,
        `#!/bin/sh
set -eu
test "$6" = https://jolli.ai/install
test "$7" = -o
cp "$TEST_INSTALLER" "$8"
`,
      )
      await chmod(curl, 0o755)
      await Bun.write(
        installer,
        `set -eu
test "$1" = --version
test "$2" = 2.4.3
test "$3" = --no-modify-path
mkdir -p "$HOME/.jollicode/bin"
printf '#!/bin/sh\\nprintf "jollicode v%s\\\\n"\\n' "$TEST_INSTALLER_VERSION" > "$HOME/.jollicode/bin/jollicode"
chmod 755 "$HOME/.jollicode/bin/jollicode"
exit "$TEST_INSTALLER_EXIT"
`,
      )
      await Bun.write(cli, "#!/bin/sh\nprintf 'jollicode v2.4.2\\n'\n")
      await chmod(cli, 0o755)
      await Bun.write(global, "user-installed CLI")

      const install = (version: string, exit = 0) =>
        Bun.spawnSync(["sh", "-s"], {
          stdin: Buffer.from(RemoteCli.installScript("2.4.3")),
          env: {
            HOME: home,
            PATH: `${join(home, "fixture-bin")}:/usr/bin:/bin`,
            TEST_INSTALLER: installer,
            TEST_INSTALLER_VERSION: version,
            TEST_INSTALLER_EXIT: String(exit),
          },
        })

      const interrupted = install("2.4.3", 7)

      expect(interrupted.stderr.toString()).toBe("")
      expect(interrupted.exitCode).toBe(7)
      expect(Bun.spawnSync([cli, "--version"]).stdout.toString().trim()).toBe("jollicode v2.4.2")
      expect(await readdir(bin)).toEqual(["opencode"])

      const wrong = install("2.4.4")

      expect(wrong.stderr.toString()).toContain("installer produced 2.4.4")
      expect(wrong.exitCode).toBe(1)
      expect(Bun.spawnSync([cli, "--version"]).stdout.toString().trim()).toBe("jollicode v2.4.2")
      expect(await readdir(bin)).toEqual(["opencode"])

      const matching = install("2.4.3")
      expect(matching.stderr.toString()).toBe("")
      expect(matching.exitCode).toBe(0)
      expect(Bun.spawnSync([cli, "--version"]).stdout.toString().trim()).toBe("jollicode v2.4.3")
      expect(await readdir(bin)).toEqual(["opencode"])
      expect(await Bun.file(global).text()).toBe("user-installed CLI")
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === "win32")(
  "bootstrap prefers the matching private CLI, reuses a development CLI and replaces only the service",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "jolli-ssh-bootstrap-"))

    try {
      const installed = join(home, ".jollicode/bin/jollicode")
      const staged = join(home, ".opencode/desktop-ssh/2.4.3/opencode")
      const ssh = join(home, "fixture-bin/ssh")
      const service = join(home, "service-running")
      const calls = join(home, "calls")

      const cli = (version: string) => `#!/bin/sh
set -eu
if [ "$1" = --version ]; then printf 'jollicode v${version}\\n'; exit 0; fi
if [ "$2" = status ]; then
  if [ -f "$TEST_SERVICE" ]; then printf 'http://127.0.0.1:43210\\n'; else printf 'stopped\\n'; fi
  exit 0
fi
printf '%s %s\\n' "$0" "$2" >> "$TEST_CALLS"
mkdir -p "$XDG_STATE_HOME/jollicode"
printf '%s\\n' '{"url":"http://127.0.0.1:43210","password":"fixture","version":"${version}","pid":42}' > "$XDG_STATE_HOME/jollicode/service-dev.json"
touch "$TEST_SERVICE"
`

      await Bun.write(ssh, "#!/bin/sh\nexec /bin/sh -s\n")
      await Bun.write(installed, cli("2.4.2"))
      await Bun.write(staged, cli("2.4.3"))
      await Bun.write(calls, "")

      for (const path of [ssh, installed, staged]) await chmod(path, 0o755)

      const connect = (input: { version: string; development?: boolean; replace?: boolean }) =>
        Effect.runPromise(
          bootstrap({
            ...input,
            target: { host: "fixture", args: [] },
            env: {
              HOME: home,
              XDG_STATE_HOME: join(home, "state"),
              PATH: `${join(home, "fixture-bin")}:/usr/bin:/bin`,
              TEST_SERVICE: service,
              TEST_CALLS: calls,
            },
          }).pipe(Effect.provide(NodeServices.layer)),
        )

      expect(await connect({ version: "2.4.3" })).toEqual({ host: "127.0.0.1", port: 43210, password: "fixture" })
      expect(await Bun.file(calls).text()).toBe(`${staged} start\n`)
      await rm(service)

      expect(await connect({ version: "local", development: true })).toEqual({
        host: "127.0.0.1",
        port: 43210,
        password: "fixture",
      })
      expect(await Bun.file(calls).text()).toBe(`${staged} start\n${installed} start\n`)

      await expect(connect({ version: "2.4.3" })).rejects.toMatchObject({ code: "version", detail: "2.4.2" })
      await connect({ version: "2.4.3", replace: true })
      expect(await Bun.file(calls).text()).toBe(`${staged} start\n${installed} start\n${staged} restart\n`)
      expect(await Bun.file(installed).text()).toBe(cli("2.4.2"))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  },
)
