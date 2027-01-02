import { afterEach, beforeEach, expect, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Brand } from "@opencode/util/brand"
import { cliVersion, copyBuiltCliToResources, getCurrentCli, resolveChannel, versionFile, windowsify } from "./utils"

const environment = {
  OPENCODE_CHANNEL: process.env.OPENCODE_CHANNEL,
  OPENCODE_VERSION: process.env.OPENCODE_VERSION,
  OPENCODE_TARGET: process.env.OPENCODE_TARGET,
  JOLLICODE_CLI_VERSION: process.env.JOLLICODE_CLI_VERSION,
  JOLLICODE_GATEWAY_URL: process.env.JOLLICODE_GATEWAY_URL,
}

// A pinned build machine's own pin must not reach the tests that do not set one.
beforeEach(() => {
  delete process.env.JOLLICODE_GATEWAY_URL
})

afterEach(() => {
  Object.entries(environment).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key]

    if (value !== undefined) process.env[key] = value
  })
})

test.each([
  { raw: undefined, mapped: "dev", strict: false },
  { raw: "local", mapped: "dev", strict: false },
  { raw: "dev", mapped: "dev", strict: false },
  { raw: "beta", mapped: "beta", strict: true },
  ...["latest", "prod", "next", "pr", "jolli-release", "detached", "unknown", ""].map((raw) => ({
    raw,
    mapped: "prod",
    strict: true,
  })),
])("desktop channel $raw maps to $mapped and requires a CLI pin: $strict", ({ raw, mapped, strict }) => {
  if (raw === undefined) delete process.env.OPENCODE_CHANNEL

  if (raw !== undefined) process.env.OPENCODE_CHANNEL = raw
  delete process.env.JOLLICODE_CLI_VERSION
  process.env.OPENCODE_VERSION = "9.0.0"
  expect(resolveChannel()).toBe(mapped)

  if (strict) expect(cliVersion).toThrow("JOLLICODE_CLI_VERSION is required")

  if (!strict) expect(cliVersion()).toBeUndefined()
  process.env.JOLLICODE_CLI_VERSION = "0.0.6-beta.2"
  expect(cliVersion()).toBe("0.0.6-beta.2")
})

test.each(["", "dev", "latest", "^0.0.6", "0.0.x", " 0.0.6 "])("rejects a floating/invalid CLI pin %s", (version) => {
  process.env.JOLLICODE_CLI_VERSION = version
  expect(cliVersion).toThrow("exact CLI version")
})

test.each([
  ["windows-x64", "opencode-cli.exe"],
  ["linux-x64", "opencode-cli"],
  ["darwin-arm64", "opencode-cli"],
])("names the bundled resource for %s independently of the build host", (target, name) => {
  process.env.OPENCODE_TARGET = target
  expect(windowsify("resources/opencode-cli")).toBe(`resources/${name}`)
})

test.each(["matching", "wrong-package", "wrong-binary"] as const)(
  "copies and verifies an independently versioned local CLI: %s",
  async (kind) => {
    const root = await mkdtemp(path.join(tmpdir(), "jolli-desktop-cli-"))
    delete process.env.OPENCODE_TARGET
    process.env.OPENCODE_CHANNEL = "beta"
    process.env.OPENCODE_VERSION = "9.0.0"
    process.env.JOLLICODE_CLI_VERSION = kind === "wrong-binary" ? "0.0.6" : Bun.version
    const pkg = path.join(root, getCurrentCli().directory)
    const dest = windowsify(path.join(root, "resources", "opencode-cli"))

    try {
      await mkdir(path.join(pkg, "bin"), { recursive: true })
      await Bun.write(path.join(pkg, "bin", "THIRD-PARTY-LICENSES"), "CLI inventory")
      await mkdir(path.dirname(dest))
      await Bun.write(
        path.join(pkg, "package.json"),
        JSON.stringify({ version: kind === "matching" ? Bun.version : "0.0.6" }),
      )
      // A real native executable exercises --version on every platform without a shell or test-only production seam.
      await copyFile(process.execPath, path.join(pkg, "bin", windowsify(Brand.bin)))

      if (kind === "matching") {
        await copyBuiltCliToResources(root, dest)
        expect(await Bun.file(versionFile(dest)).text()).toBe(Bun.version)
        expect(await Bun.file(path.join(path.dirname(dest), "jollicode-cli-THIRD-PARTY-LICENSES.txt")).text()).toBe(
          "CLI inventory",
        )
        expect(path.basename(versionFile(dest))).toBe("jollicode-cli.version")
        expect(await Bun.file(dest).exists()).toBe(true)

        return
      }

      await expect(copyBuiltCliToResources(root, dest)).rejects.toThrow(
        kind === "wrong-package" ? "does not match JOLLICODE_CLI_VERSION" : "binary version does not match",
      )
      expect(await Bun.file(versionFile(dest)).exists()).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

test("bundles only a CLI built with the Desktop build's own gateway pin, and refuses an invalid one", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jolli-desktop-cli-pin-"))
  delete process.env.OPENCODE_TARGET
  process.env.OPENCODE_CHANNEL = "beta"
  process.env.OPENCODE_VERSION = "9.0.0"
  process.env.JOLLICODE_CLI_VERSION = Bun.version
  const pkg = path.join(root, getCurrentCli().directory)
  const dest = windowsify(path.join(root, "resources", "opencode-cli"))
  const valid = "https://gw.example/t/secret"
  const other = "https://other.example/t/secret"
  const invalid = ["https://gw.example/t/secret?", "https://gw.example/t/secret#", "https://user:pw@gw.example"]

  // Each Desktop pin and CLI pin (undefined: none) with the error it gives, or none when the CLI is bundled.
  const cases: Array<[string | undefined, string | undefined, string | undefined]> = [
    [undefined, undefined, undefined],
    [valid, valid, undefined],
    [valid, `${valid}/`, undefined],
    [valid, undefined, "built with no Jolli gateway pin"],
    [valid, other, "built with a different Jolli gateway pin"],
    [undefined, valid, "but this Desktop build pins none"],
    ...invalid.flatMap(
      (pin): Array<[string | undefined, string | undefined, string]> => [
        [pin, undefined, "JOLLICODE_GATEWAY_URL must be"],
        [pin, valid, "JOLLICODE_GATEWAY_URL must be"],
        [undefined, pin, "The bundled CLI's Jolli gateway pin must be"],
        [valid, pin, "The bundled CLI's Jolli gateway pin must be"],
      ],
    ),
  ]

  try {
    await mkdir(path.join(pkg, "bin"), { recursive: true })
    await Bun.write(path.join(pkg, "bin", "THIRD-PARTY-LICENSES"), "CLI inventory")
    await mkdir(path.dirname(dest))
    await copyFile(process.execPath, path.join(pkg, "bin", windowsify(Brand.bin)))

    for (const [desktop, cli, error] of cases) {
      if (desktop === undefined) delete process.env.JOLLICODE_GATEWAY_URL

      if (desktop !== undefined) process.env.JOLLICODE_GATEWAY_URL = desktop
      await Bun.write(path.join(pkg, "package.json"), JSON.stringify({ version: Bun.version, jolliGatewayPin: cli }))

      const result = await copyBuiltCliToResources(root, dest).then(
        () => undefined,
        (cause: Error) => cause.message,
      )

      if (error === undefined) expect(result).toBeUndefined()

      if (error !== undefined) expect(result).toContain(error)
      // A pin's path may carry a tenant secret: no message names one.
      expect(result ?? "").not.toContain("secret")
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// A real local registry protects the package/OS/CPU/version contract without a publishing prerequisite.
test.skipIf(process.platform === "win32")(
  "downloads a pinned Jolli platform package from a local registry",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "jolli-cli-registry-"))
    delete process.env.OPENCODE_TARGET
    const cli = getCurrentCli()
    const requests: string[] = []
    const manifest = { version: "0.0.6" }

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        requests.push(decodeURIComponent(url.pathname))

        if (url.pathname === "/cli.tgz") return new Response(Bun.file(path.join(root, "cli.tgz")))

        return Response.json({
          name: cli.package,
          "dist-tags": { latest: "9.0.0" },
          versions: {
            "0.0.6": {
              name: cli.package,
              version: "0.0.6",
              os: [cli.os],
              cpu: [cli.cpu],
              dist: { tarball: `${server.url.origin}/cli.tgz?version=${manifest.version}` },
            },
          },
        })
      },
    })

    try {
      await mkdir(path.join(root, "package", "bin"), { recursive: true })
      await Bun.write(path.join(root, "package", "bin", "THIRD-PARTY-LICENSES"), "CLI inventory")
      // A failing postinstall must never execute when downloading a platform executable.
      await Bun.write(path.join(root, "package", "bin", Brand.bin), "#!/bin/sh\necho 'jollicode v0.0.6'\n")

      const archive = async () => {
        await Bun.write(
          path.join(root, "package", "package.json"),
          JSON.stringify({ name: cli.package, ...manifest, scripts: { postinstall: "exit 99" } }),
        )
        const tar = Bun.spawn(["tar", "czf", path.join(root, "cli.tgz"), "package"], { cwd: root, stderr: "pipe" })
        expect(await tar.exited, await new Response(tar.stderr).text()).toBe(0)
      }

      const dest = path.join(root, "resources", "opencode-cli")
      await mkdir(path.dirname(dest))
      const downloads = { count: 0 }

      const download = async (pin = "0.0.6") => {
        const child = Bun.spawn(
          [
            process.execPath,
            "-e",
            `import { downloadCliToResources } from ${JSON.stringify(import.meta.dir + "/utils.ts")}; await downloadCliToResources("0.0.6", ${JSON.stringify(dest)})`,
          ],
          {
            cwd: root,
            env: {
              ...process.env,
              OPENCODE_CHANNEL: "beta",
              OPENCODE_VERSION: "9.0.0",
              JOLLICODE_CLI_VERSION: pin,
              npm_config_registry: server.url.origin,
              BUN_CONFIG_REGISTRY: server.url.origin,
              BUN_INSTALL_CACHE_DIR: path.join(root, `cache-${++downloads.count}`),
              NO_PROXY: "127.0.0.1,localhost,::1",
              no_proxy: "127.0.0.1,localhost,::1",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        )

        const [code, output, error] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])

        return { code, output, error }
      }

      await archive()
      const success = await download()
      expect(success.code, success.error).toBe(0)
      expect(await Bun.file(versionFile(dest)).text()).toBe("0.0.6")
      expect(requests).toContain(`/${cli.package}`)
      expect(requests).toContain("/cli.tgz")
      manifest.version = "0.0.7"
      await Bun.write(path.join(root, "package", "bin", Brand.bin), "#!/bin/sh\necho 'jollicode v0.0.7'\n")
      await archive()
      const mismatch = await download()
      expect(mismatch.code, JSON.stringify({ mismatch, requests })).not.toBe(0)
      expect(mismatch.error).toMatch(/does not match JOLLICODE_CLI_VERSION|binary version does not match/)
      requests.length = 0
      const pin = await download("0.0.7")
      expect(pin.code).not.toBe(0)
      expect(pin.error).toContain("must match JOLLICODE_CLI_VERSION")
      expect(requests).toEqual([])
    } finally {
      server.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  },
)
