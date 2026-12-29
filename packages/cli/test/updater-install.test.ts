import { NodeServices } from "@effect/platform-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Layer, PlatformError, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Updater } from "../src/services/updater"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_LOCAL, OPENCODE_VERSION } from "../src/version"
import { testEffect } from "../../core/test/lib/effect"

const it = testEffect(NodeServices.layer)

function fixture(
  respond: (command: {
    readonly command: string
    readonly args: ReadonlyArray<string>
  }) => Partial<AppProcess.RunResult> & {
    error?: AppProcess.AppProcessError
  } = () => ({}),
  options: {
    name?: string
    failCleanup?: boolean
    executable?: (
      root: string,
      home: string,
    ) => Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem>
    response?: () => Response
    installer?: string
    realInstaller?: boolean
  } = {},
) {
  return Effect.gen(function* () {
    const name = options.name ?? "@jolli.ai/jollicode"
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "jolli-updater-" })
    const execPath = process.execPath
    // npm's global layout on POSIX.
    const modules = path.join(root, "lib", "node_modules")
    const executable = options.executable
      ? yield* options.executable(root, path.join(root, "home"))
      : path.join(modules, ...name.split("/"), "bin", "jollicode")
    yield* fs.makeDirectory(path.dirname(executable), { recursive: true })
    yield* fs.writeFileString(executable, "binary")
    if (!options.executable)
      yield* fs.writeFileString(
        path.join(modules, ...name.split("/"), "package.json"),
        JSON.stringify({ name, bin: { jollicode: "bin/jollicode" } }),
      )
    const requests: string[] = []
    const agents: Array<string | null> = []
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request) {
            const url = new URL(request.url)
            requests.push(url.pathname + url.search)
            agents.push(request.headers.get("User-Agent"))
            if (url.pathname === "/install") return new Response(options.installer ?? "exit 0\n")
            return options.response?.() ?? Response.json({ version: "2.3.4", metadata: { package: name } })
          },
        }),
      ),
      (server) => Effect.sync(() => server.stop(true)),
    )
    const global = Global.make({
      home: path.join(root, "home"),
      data: path.join(root, "data"),
      cache: path.join(root, "cache"),
      config: path.join(root, "config"),
      state: path.join(root, "state"),
      tmp: path.join(root, "tmp"),
      bin: path.join(root, "bin"),
      log: path.join(root, "log"),
      repos: path.join(root, "repos"),
    })
    // Windows locates the installer's Git Bash through `git --exec-path`; answer it with a fixture install.
    const git = path.join(root, "Git")
    const bash = process.platform === "win32" ? path.join(git, "bin", "bash.exe") : "bash"
    if (process.platform === "win32") {
      yield* fs.makeDirectory(path.dirname(bash), { recursive: true })
      yield* fs.writeFileString(bash, "bash")
    }
    const realProcess = options.realInstaller
      ? yield* AppProcess.Service.pipe(Effect.provide(LayerNode.compile(AppProcess.node)))
      : undefined
    const commands: string[][] = []
    const paths: Array<string | undefined> = []
    const manifest = path.join(modules, ...name.split("/"), "package.json")
    const defaultUpdater = Updater.Service.pipe(
      Effect.provide(Updater.layer),
      Effect.provide(
        LayerNode.compile(EffectFlock.node, {
          replacements: [Global.node.replace(Layer.succeed(Global.Service, global))],
        }),
      ),
      Effect.provideService(Global.Service, global),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        remove: (target, removeOptions) =>
          options.failCleanup && target.startsWith(global.cache)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                }),
              )
            : fs.remove(target, removeOptions),
        realPath: (input) => (input === execPath ? fs.realPath(executable) : fs.realPath(input)),
      }),
      Effect.provideService(
        AppProcess.Service,
        AppProcess.Service.of({
          ...spawner,
          run: (command) =>
            Effect.suspend(() => {
              if (command._tag !== "StandardCommand") return Effect.die("Unexpected piped install command")
              const args = command.args.map(String)
              // Keep checking the logical tool and its flags after resolving the executable. Explicit prefix
              // paths and Git Bash must survive intact.
              expect(path.isAbsolute(command.command)).toBe(true)
              const file = command.command.startsWith(root + path.sep)
                ? command.command
                : path.basename(command.command).replace(/\.(exe|cmd|bat)$/i, "")
              const lookup = file === "git" && args[0] === "--exec-path"
              if (!lookup) commands.push([file, ...args])
              if (!lookup) paths.push(command.options.env?.PATH?.toString())
              if (realProcess && (file === "curl" || file === bash))
                return realProcess.run({
                  ...command,
                  options: {
                    ...command.options,
                    extendEnv: true,
                    env: {
                      HOME: global.home,
                      UPDATER_FIXTURE_RESULT: path.join(root, "installer-result"),
                      NO_PROXY: "127.0.0.1,localhost,::1",
                      no_proxy: "127.0.0.1,localhost,::1",
                    },
                  },
                })
              const result = lookup
                ? { stdout: Buffer.from(`${path.join(git, "mingw64", "libexec", "git-core")}\n`) }
                : respond({ command: file, args })
              if (result.error) return Effect.fail(result.error)
              // Successful installs replace the running copy, which the updater verifies afterwards.
              const installed = args.find((arg) => arg.startsWith(`${name}@`))?.slice(name.length + 1)
              if (!options.executable && installed && (result.exitCode ?? 0) === 0)
                writeFileSync(
                  manifest,
                  JSON.stringify({ name, version: installed, bin: { jollicode: "bin/jollicode" } }),
                )
              return Effect.succeed({
                command: command.command,
                exitCode: 0,
                stdout: Buffer.alloc(0),
                stderr: Buffer.alloc(0),
                stdoutTruncated: false,
                stderrTruncated: false,
                ...result,
              })
            }),
          runStream: () => Stream.die("Unexpected streaming install command"),
        }),
      ),
    )
    const sources = {
      feed: `${server.url.origin}/update`,
      installer: options.realInstaller ? `${server.url.origin}/install` : "https://jolli.ai/install",
    }
    const updater = yield* defaultUpdater.pipe(
      Effect.provideService(Updater.Enabled, true),
      Effect.provideService(Updater.Sources, sources),
    )
    const prefix = yield* fs.realPath(root)
    // Windows keeps the npm on PATH and its default prefix.
    const prefixArgs = process.platform === "win32" ? [] : ["--prefix", prefix]
    return {
      updater,
      defaultUpdater,
      commands,
      paths,
      requests,
      agents,
      sources,
      root,
      global,
      fs,
      executable,
      bash,
      prefix,
      prefixArgs,
    }
  })
}

const windows = process.platform === "win32" ? it.live : it.live.skip
const unix = process.platform === "win32" ? it.live.skip : it.live

it.live("blocks checks, version lookup and installs with the default update setting", () =>
  Effect.gen(function* () {
    const test = yield* fixture()
    const updater = yield* test.defaultUpdater
    expect(yield* updater.check()).toEqual({ type: "unavailable", message: Updater.updatesUnavailable })
    yield* Effect.forEach(Updater.methods, (method) =>
      Effect.gen(function* () {
        expect((yield* Effect.flip(updater.latest(method))).message).toBe(Updater.updatesUnavailable)
        expect((yield* Effect.flip(updater.upgrade(method, "2.3.4"))).message).toBe(Updater.updatesUnavailable)
      }),
    )
    expect(yield* updater.run()).toBeUndefined()
    expect((yield* Effect.flip(updater.apply("2.3.4"))).message).toBe(Updater.updatesUnavailable)
    expect(test.requests).toEqual([])
    expect(test.commands).toEqual([])
  }),
)

const installs = [
  {
    method: "npm",
    command: (prefixArgs: string[]) => [
      "npm",
      "install",
      "--global",
      ...prefixArgs,
      "--allow-scripts=@jolli.ai/jollicode",
      "--force",
      "@jolli.ai/jollicode@2.3.4-beta.1",
    ],
  },
  {
    method: "pnpm",
    command: () => ["pnpm", "add", "--global", "--allow-build=@jolli.ai/jollicode", "@jolli.ai/jollicode@2.3.4-beta.1"],
  },
  { method: "yarn", command: () => ["yarn", "global", "add", "@jolli.ai/jollicode@2.3.4-beta.1"] },
  { method: "vp", command: () => ["vp", "update", "-g", "@jolli.ai/jollicode@2.3.4-beta.1"] },
] as const

installs.forEach(({ method, command }) => {
  it.live(`${method} installs the explicit Jolli package version without a leading v`, () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      yield* test.updater.upgrade(method, "v2.3.4-beta.1")
      expect(test.commands).toEqual([command(test.prefixArgs)])
      expect(test.requests).toEqual([])
    }),
  )
})

// Installs a 2.2.7 package at <root>/<directory>, optionally with an npm in <root>/bin.
const installed = (directory: string[], npm = false) =>
  fixture(() => ({}), {
    executable: (root) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const pkg = path.join(root, ...directory)
        yield* fs.makeDirectory(pkg, { recursive: true })
        yield* fs.writeFileString(
          path.join(pkg, "package.json"),
          JSON.stringify({ name: "@jolli.ai/jollicode", version: "2.2.7", bin: { jollicode: "bin/jollicode" } }),
        )
        if (npm) {
          yield* fs.makeDirectory(path.join(root, "bin"), { recursive: true })
          yield* fs.writeFileString(path.join(root, "bin", "npm"), "npm")
        }
        return path.join(pkg, "bin", "jollicode")
      }),
  })
const npmGlobal = ["lib", "node_modules", "@jolli.ai", "jollicode"]

// Version managers such as fnm give each Node install its own prefix, while the npm on PATH may belong to another one.
unix("npm runs from the prefix that owns the running binary with that prefix's node first on PATH", () =>
  Effect.gen(function* () {
    const test = yield* installed(npmGlobal, true)
    const npm = path.join(test.prefix, "bin", "npm")
    yield* test.updater.method()
    yield* test.updater.upgrade("npm", "2.2.7")
    const removal = test.updater.removal("npm")
    if (!removal) return yield* Effect.die("Expected npm removal command")
    yield* removal.run
    expect(test.commands[0]).toEqual([npm, "list", "-g", "--depth=0", "--prefix", test.prefix, "@jolli.ai/jollicode"])
    expect(test.commands.slice(5).map((command) => command.slice(0, 5))).toEqual([
      [npm, "install", "--global", "--prefix", test.prefix],
      [npm, "uninstall", "--global", "--prefix", test.prefix],
    ])
    const first = path.join(test.prefix, "bin") + path.delimiter
    expect(test.paths.map((value) => value?.startsWith(first) ?? false)).toEqual([
      true,
      false,
      false,
      false,
      false,
      true,
      true,
    ])
  }),
)

unix("npm only derives a prefix when the running package is that prefix's global package", () =>
  Effect.gen(function* () {
    const test = yield* installed(["lib", "node_modules", "wrapper", "node_modules", "@jolli.ai", "jollicode"], true)
    yield* test.updater.method()
    expect(test.commands[0]).toEqual(["npm", "list", "-g", "--depth=0", "@jolli.ai/jollicode"])
    expect(test.paths[0]).toBeUndefined()
  }),
)

it.live("npm upgrades fail when the running copy keeps its old version", () =>
  Effect.gen(function* () {
    const test = yield* installed(npmGlobal)
    const error = yield* test.updater.upgrade("npm", "2.3.4").pipe(Effect.flip)
    expect(test.commands).toHaveLength(1)
    expect(error).toBeInstanceOf(Updater.UpgradeError)
    expect(error.message).toBe(
      `npm reported success, but ${yield* test.fs.realPath(test.executable)} is still version 2.2.7.`,
    )
  }),
)

const managers = [
  {
    name: "Volta",
    label: "~/.volta",
    directory: [".volta", "tools", "image", "packages", "@jolli.ai", "jollicode", ...npmGlobal],
    command: "volta install @jolli.ai/jollicode",
  },
  {
    name: "Volta",
    label: "custom VOLTA_HOME",
    directory: ["volta-home", "tools", "image", "packages", "@jolli.ai", "jollicode", ...npmGlobal],
    command: "volta install @jolli.ai/jollicode",
  },
  {
    name: "mise",
    label: "mise npm backend",
    directory: ["mise", "installs", "npm-jolli.ai-jollicode", "2.2.7", ...npmGlobal],
    command: "mise use -g npm:@jolli.ai/jollicode",
  },
] as const

managers.forEach((manager) => {
  it.live(`${manager.label} installs print the ${manager.name} command instead of updating in place`, () =>
    Effect.gen(function* () {
      const test = yield* installed([...manager.directory], true)
      expect(yield* test.updater.method()).toBeUndefined()
      const latest = yield* test.updater.managed()
      const pinned = yield* test.updater.managed("v2.2.6")
      expect(test.requests).toHaveLength(1)
      expect(latest?.title).toBe(`Jolli Code is managed by ${manager.name}`)
      expect(latest?.command).toBe(`${manager.command}@2.3.4`)
      expect(pinned?.command).toBe(`${manager.command}@2.2.6`)
      const applied = yield* test.updater.apply("2.3.4").pipe(Effect.flip)
      expect(applied.message).toBe(`Jolli Code is managed by ${manager.name}. Update it with ${manager.command}@2.3.4`)
      // An explicit --method keeps its existing command, and the version check reports the untouched copy.
      const explicit = yield* test.updater.upgrade("npm", "2.3.4").pipe(Effect.flip)
      expect(explicit.message).toContain("is still version 2.2.7")
      expect(test.commands).toEqual([
        ["npm", "install", "--global", "--allow-scripts=@jolli.ai/jollicode", "--force", "@jolli.ai/jollicode@2.3.4"],
      ])
    }),
  )
})
;[
  ["mise", "installs", "node", "24.22.2"],
  [".volta", "tools", "image", "node", "22.23.4"],
].forEach((node) => {
  it.live(`npm globals under ${node.slice(0, 3).join("/")} stay npm installs`, () =>
    Effect.gen(function* () {
      const test = yield* installed([...node, ...npmGlobal])
      expect(yield* test.updater.managed()).toBeUndefined()
      yield* test.updater.method()
      expect(test.commands).toHaveLength(5)
    }),
  )
})

it.live("vp removes the package from its managed global store", () =>
  Effect.gen(function* () {
    const test = yield* fixture()
    const removal = test.updater.removal("vp")
    if (!removal) return yield* Effect.die("Expected vp removal command")
    expect(removal.command).toEqual(["vp", "uninstall", "-g", "@jolli.ai/jollicode"])
    yield* removal.run
    expect(test.commands).toEqual([["vp", "uninstall", "-g", "@jolli.ai/jollicode"]])
  }),
)
;[0, 1].forEach((exitCode) => {
  it.live(`bun isolates and removes its install cache after exit ${exitCode}`, () =>
    Effect.gen(function* () {
      const test = yield* fixture((command) => {
        expect(command.command).toBe("bun")
        expect(existsSync(command.args[4])).toBe(true)
        return { exitCode, stderr: Buffer.from("bun install failed") }
      })
      const result = yield* test.updater.upgrade("bun", "v2.3.4-beta.1").pipe(Effect.flip, Effect.option)
      const cache = test.commands[0]?.[5]
      expect(cache).toStartWith(path.join(test.global.cache, "update-"))
      expect(test.commands).toEqual([
        ["bun", "install", "--global", "--trust", "--cache-dir", cache, "@jolli.ai/jollicode@2.3.4-beta.1"],
      ])
      expect(yield* test.fs.readDirectory(test.global.cache)).toEqual([])
      expect(result._tag).toBe(exitCode === 0 ? "None" : "Some")
      if (result._tag === "Some") expect(result.value.message).toBe("bun install failed")
    }),
  )
})

it.live("bun ignores install cache cleanup failures", () =>
  Effect.gen(function* () {
    const test = yield* fixture(() => ({}), { failCleanup: true })
    yield* test.updater.upgrade("bun", "v2.3.4-beta.1")
    expect(test.commands).toHaveLength(1)
  }),
)
;["success", "download", "install"].forEach((failure) => {
  it.live(`curl uses the Jolli installer and cleans its directory: ${failure}`, () =>
    Effect.gen(function* () {
      const test = yield* fixture((command) => {
        const installer = command.command === "curl" ? command.args[2] : command.args[0]
        expect(existsSync(path.dirname(installer))).toBe(true)
        return {
          exitCode:
            path.basename(command.command, ".exe") ===
            (failure === "download" ? "curl" : failure === "install" ? "bash" : "")
              ? 1
              : 0,
          stderr: Buffer.from(`${failure} failed`),
        }
      })
      const result = yield* test.updater.upgrade("curl", "v2.3.4-beta.1").pipe(Effect.flip, Effect.option)
      const installer = test.commands[0]?.[3]
      expect(installer).toStartWith(path.join(test.global.cache, "update-"))
      expect(test.commands).toEqual([
        ["curl", "-fsSL", "-o", installer, "https://jolli.ai/install"],
        ...(failure === "download" ? [] : [[test.bash, installer, "--version", "2.3.4-beta.1", "--no-modify-path"]]),
      ])
      expect(yield* test.fs.readDirectory(test.global.cache)).toEqual([])
      expect(result._tag).toBe(failure === "success" ? "None" : "Some")
      if (result._tag === "Some") expect(result.value.message).toBe(`${failure} failed`)
    }),
  )
})

it.live("invalid version targets never execute a command or create a cache", () =>
  Effect.gen(function* () {
    const test = yield* fixture()
    yield* Effect.forEach(Updater.methods, (method) =>
      Effect.forEach(
        ["", "latest", "2.3", "01.2.3", "vv2.3.4", "2.3.4; echo unsafe", "--global", "v2.3.4\n--force"],
        (version) =>
          Effect.gen(function* () {
            const error = yield* test.updater.upgrade(method, version).pipe(Effect.flip)
            expect(error.message).toBe(`Invalid version: ${version}`)
          }),
      ),
    )
    expect(test.commands).toEqual([])
    expect(yield* test.fs.exists(test.global.cache)).toBe(false)
  }),
)

it.live("install failures expose stderr and process errors do not report success", () =>
  Effect.gen(function* () {
    const failed = yield* fixture(() => ({ exitCode: 1, stderr: Buffer.from("  registry denied access\n") }))
    const error = yield* failed.updater.upgrade("npm", "2.3.4").pipe(Effect.flip)
    expect(error.message).toBe("registry denied access")
    const missing = yield* fixture(() => ({ error: new AppProcess.AppProcessError({ command: "npm" }) }))
    const unavailable = yield* missing.updater.upgrade("npm", "2.3.4").pipe(Effect.flip)
    expect(unavailable.message).toBe("Failed to update with npm")
    expect(failed.commands).toHaveLength(1)
    expect(missing.commands).toHaveLength(1)
  }),
)
;(["npm", "pnpm", "bun", "yarn", "vp", undefined] as const).forEach((method) => {
  it.live(`method detection identifies ${method ?? "an unknown installation"} using the Jolli package`, () =>
    Effect.gen(function* () {
      const test = yield* fixture((command) => ({
        stdout: Buffer.from(
          command.command === method
            ? method === "vp"
              ? JSON.stringify([{ name: "@jolli.ai/jollicode", version: "2.3.4" }])
              : "@jolli.ai/jollicode@2.3.4"
            : command.command === "vp"
              ? "[]"
              : "opencode-ai@1.0.0",
        ),
      }))
      expect(yield* test.updater.method()).toBe(method)
      expect(test.commands).toEqual([
        ["npm", "list", "-g", "--depth=0", ...test.prefixArgs, "@jolli.ai/jollicode"],
        ["pnpm", "list", "-g", "--depth=0", "@jolli.ai/jollicode"],
        ["bun", "pm", "ls", "-g"],
        ["yarn", "global", "list"],
        ["vp", "list", "-g", "--json", "@jolli.ai/jollicode"],
      ])
    }),
  )
})

it.live("method detection tolerates unavailable package managers", () =>
  Effect.gen(function* () {
    const test = yield* fixture((command) =>
      command.command === "yarn"
        ? { stdout: Buffer.from("@jolli.ai/jollicode@2.3.4") }
        : { error: new AppProcess.AppProcessError({ command: command.command }) },
    )
    expect(yield* test.updater.method()).toBe("yarn")
    expect(test.commands).toHaveLength(5)
  }),
)

it.live("vp detection ignores no-match output that repeats the package name", () =>
  Effect.gen(function* () {
    const test = yield* fixture((command) => ({
      stdout: Buffer.from(command.command === "vp" ? "No global packages matching '@jolli.ai/jollicode'." : ""),
    }))
    expect(yield* test.updater.method()).toBeUndefined()
  }),
)

it.live("unconfigured Homebrew and WinGet methods never query, install or remove upstream packages", () =>
  Effect.gen(function* () {
    const test = yield* fixture()
    yield* Effect.forEach(["brew", "winget"] as const, (method) =>
      Effect.gen(function* () {
        expect((yield* test.updater.latest(method).pipe(Effect.flip)).message).toContain("are not configured")
        expect((yield* test.updater.upgrade(method, "2.3.4").pipe(Effect.flip)).message).toContain("are not configured")
        expect(test.updater.removal(method)).toBeUndefined()
      }),
    )
    expect(test.requests).toEqual([])
    expect(test.commands).toEqual([])
  }),
)

// Links are named opencode-upgrade-<pid>-<random>.exe; read them from inside the installer run.
const links = (directory: string) =>
  existsSync(directory) ? readdirSync(directory).filter((name) => name.startsWith("opencode-")) : []
const upgradeLinks = (directory: string) =>
  links(directory).filter((name) => name.startsWith(`opencode-upgrade-${process.pid}-`))

windows("windows keeps a second link to the running binary in the cache while the installer runs", () =>
  Effect.gen(function* () {
    const layout = { executable: "", cache: "" }
    const test = yield* fixture(() => {
      expect(readFileSync(layout.executable, "utf8")).toBe("binary")
      const held = upgradeLinks(layout.cache)
      expect(held).toHaveLength(1)
      expect(readFileSync(path.join(layout.cache, held[0]), "utf8")).toBe("binary")
      return {}
    })
    layout.executable = test.executable
    layout.cache = test.global.cache
    yield* test.fs.makeDirectory(test.global.cache, { recursive: true })
    // pid 999999999 does not exist; pid 4 is System, alive but not openable (EPERM).
    yield* test.fs.writeFileString(path.join(test.global.cache, "opencode-upgrade-999999999-dead.exe"), "exited")
    yield* test.fs.writeFileString(path.join(test.global.cache, "opencode-service-4-aa.exe"), "inaccessible")
    yield* test.updater.upgrade("bun", "2.3.4")
    expect(test.commands).toHaveLength(1)
    // The installed path never disappears; the extra link is released and only dead ones are swept.
    expect(yield* test.fs.readFileString(test.executable)).toBe("binary")
    expect(links(test.global.cache)).toEqual(["opencode-service-4-aa.exe"])
  }),
)

windows("windows releases the link when the installer fails", () =>
  Effect.gen(function* () {
    const layout = { cache: "" }
    const test = yield* fixture(() => {
      expect(upgradeLinks(layout.cache)).toHaveLength(1)
      return { exitCode: 1, stderr: Buffer.from("registry denied access") }
    })
    layout.cache = test.global.cache
    const error = yield* test.updater.upgrade("npm", "2.3.4").pipe(Effect.flip)
    expect(error.message).toBe("registry denied access")
    expect(yield* test.fs.readFileString(test.executable)).toBe("binary")
    expect(links(test.global.cache)).toEqual([])
  }),
)

windows("windows keeps the uninstall link in the temporary directory, not the removed cache", () =>
  Effect.gen(function* () {
    const layout = { tmp: "" }
    const test = yield* fixture(() => {
      expect(upgradeLinks(layout.tmp)).toHaveLength(1)
      return {}
    })
    layout.tmp = test.global.tmp
    yield* test.fs.makeDirectory(test.global.cache, { recursive: true })
    const removal = test.updater.removal("bun")
    if (!removal) return yield* Effect.die("Expected bun removal command")
    yield* removal.run
    expect(test.commands).toEqual([["bun", "remove", "--global", "@jolli.ai/jollicode"]])
    expect(links(test.global.cache)).toEqual([])
    expect(links(test.global.tmp)).toEqual([])
  }),
)

windows("windows links the curl binary before the installer replaces it", () =>
  Effect.gen(function* () {
    const layout = { executable: "", cache: "" }
    const test = yield* fixture(
      (command) => {
        if (path.basename(command.command, ".exe") === "bash") {
          expect(readFileSync(layout.executable, "utf8")).toBe("binary")
          expect(upgradeLinks(layout.cache)).toHaveLength(1)
        }
        return {}
      },
      { executable: (_root, home) => Effect.succeed(path.join(home, ".jollicode", "bin", "jollicode.exe")) },
    )
    layout.executable = test.executable
    layout.cache = test.global.cache
    const original = process.execPath
    process.execPath = layout.executable
    yield* Effect.addFinalizer(() => Effect.sync(() => (process.execPath = original)))
    expect(yield* test.updater.method()).toBe("curl")
    yield* test.updater.upgrade("curl", "2.3.4")
    expect(test.commands.map((command) => command[0])).toEqual(["curl", test.bash])
    expect(yield* test.fs.readFileString(layout.executable)).toBe("binary")
    expect(links(test.global.cache)).toEqual([])
  }),
)

unix("curl method detection resolves symlinked home directories", () =>
  Effect.gen(function* () {
    const test = yield* fixture(() => ({}), {
      executable: (root, home) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const realHome = path.join(root, "real-home")
          const bin = path.join(realHome, ".jollicode", "bin", "jollicode")
          yield* fs.makeDirectory(path.dirname(bin), { recursive: true })
          yield* fs.symlink(realHome, home)
          return bin
        }),
    })
    expect(yield* test.updater.method()).toBe("curl")
    expect(test.commands).toEqual([])
  }),
)

windows("windows leaves a source checkout's runtime alone", () =>
  Effect.gen(function* () {
    const layout = { cache: "" }
    const test = yield* fixture(
      () => {
        expect(links(layout.cache)).toEqual([])
        return {}
      },
      { name: "other-runtime" },
    )
    layout.cache = test.global.cache
    yield* test.updater.upgrade("bun", "2.3.4")
    expect(test.commands).toHaveLength(1)
  }),
)

unix("other platforms never link the running binary", () =>
  Effect.gen(function* () {
    const layout = { cache: "" }
    const test = yield* fixture(() => {
      expect(links(layout.cache)).toEqual([])
      return {}
    })
    layout.cache = test.global.cache
    yield* test.updater.upgrade("bun", "2.3.4")
    expect(yield* test.fs.readFileString(test.executable)).toBe("binary")
  }),
)

it.live("upstream Homebrew and WinGet layouts do not identify a Jolli installation", () =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      [
        ["Cellar", "opencode", "2.3.4", "bin", "opencode"],
        ["WinGet", "Packages", "Anomaly.OpenCode_Microsoft.Winget.Source", "opencode.exe"],
      ],
      (segments) =>
        Effect.gen(function* () {
          const test = yield* fixture(() => ({}), {
            executable: (root) => Effect.succeed(path.join(root, ...segments)),
          })
          expect(yield* test.updater.method()).toBeUndefined()
          expect(test.updater.removal("brew")).toBeUndefined()
          expect(test.updater.removal("winget")).toBeUndefined()
          expect(test.requests).toEqual([])
          expect(test.commands).toEqual([])
        }),
    )
  }),
)

it.live("enabling updates without configuring a feed never falls back to an upstream service", () =>
  Effect.gen(function* () {
    const test = yield* fixture()
    const updater = yield* test.defaultUpdater.pipe(Effect.provideService(Updater.Enabled, true))
    expect((yield* updater.latest("npm").pipe(Effect.flip)).message).toBe(Updater.updatesUnavailable)
    // An exact package version needs no discovery request, even when the host has no feed.
    yield* updater.upgrade("npm", "v2.3.4")
    expect(test.commands).toHaveLength(1)
    expect(test.commands[0].at(-1)).toBe("@jolli.ai/jollicode@2.3.4")
    expect(test.requests).toEqual([])
  }),
)

it.live("local release fixture receives channel, artifact, version and Jolli user agent", () =>
  Effect.gen(function* () {
    const test = yield* fixture()
    expect(yield* test.updater.latest("npm")).toBe("2.3.4")
    expect(test.requests).toEqual([
      `/update/api/${OPENCODE_CHANNEL}/${OPENCODE_ARTIFACT}/npm?current=${encodeURIComponent(OPENCODE_VERSION)}`,
    ])
    expect(test.agents).toEqual([`jollicode/${OPENCODE_CHANNEL}/${OPENCODE_VERSION}/${OPENCODE_ARTIFACT}`])
    expect(test.commands).toEqual([])
  }),
)

const invalidReleases = [
  { version: "latest", metadata: { package: "@jolli.ai/jollicode" } },
  { version: "2.3.4", metadata: { package: "@opencode/cli" } },
  { version: "2.3.4", metadata: { package: "@jolli.ai/jollicode-node" } },
  { version: "2.3.4" },
  { version: 234, metadata: { package: "@jolli.ai/jollicode" } },
  null,
]
invalidReleases.forEach((release) => {
  it.live(`invalid release fixture is rejected before install: ${JSON.stringify(release)}`, () =>
    Effect.gen(function* () {
      const test = yield* fixture(() => ({}), {
        response: () => Response.json(release),
      })
      expect((yield* test.updater.latest("npm").pipe(Effect.flip)).message).toContain("invalid Jolli release")
      expect(test.requests).toHaveLength(1)
      expect(test.commands).toEqual([])
    }),
  )
})

it.live("HTTP and malformed JSON fixture errors remain actionable", () =>
  Effect.gen(function* () {
    const http = yield* fixture(() => ({}), {
      response: () => new Response("unavailable", { status: 503 }),
    })
    expect((yield* http.updater.latest("npm").pipe(Effect.flip)).message).toContain("HTTP 503")
    const malformed = yield* fixture(() => ({}), {
      response: () => new Response("{broken"),
    })
    expect((yield* malformed.updater.latest("npm").pipe(Effect.flip)).message).toContain("invalid Jolli release")
    expect(http.commands).toEqual([])
    expect(malformed.commands).toEqual([])
  }),
)
;["@opencode/cli", "@opencode-ai/cli", "@jolli.ai/jollicode-node", "bun"].forEach((name) => {
  it.live(`does not claim or remove another package installation: ${name}`, () =>
    Effect.gen(function* () {
      const test = yield* fixture(() => ({}), { name })
      expect(yield* test.updater.method()).toBeUndefined()
      expect(yield* test.updater.managed("2.3.4")).toBeUndefined()
      expect(test.updater.removal("npm")).toBeUndefined()
      expect(test.commands).toEqual([])
      expect(test.requests).toEqual([])
    }),
  )
})
;[false, true].forEach((fails) => {
  unix(`real local installer receives exact version and cleans temporary files (failure=${fails})`, () =>
    Effect.gen(function* () {
      const test = yield* fixture(() => ({}), {
        realInstaller: true,
        installer: `#!/usr/bin/env bash
set -eu
printf '%s\n' "$@" > "$UPDATER_FIXTURE_RESULT"
${fails ? 'echo "fixture installation failed" >&2; exit 3' : 'test "$1" = "--version"; test "$2" = "2.3.4-beta.1"; test "$3" = "--no-modify-path"'}
`,
      })
      const result = yield* test.updater.upgrade("curl", "v2.3.4-beta.1").pipe(Effect.flip, Effect.option)
      expect(result._tag).toBe(fails ? "Some" : "None")
      if (result._tag === "Some") expect(result.value.message).toBe("fixture installation failed")
      expect(yield* test.fs.readFileString(path.join(test.root, "installer-result"))).toBe(
        "--version\n2.3.4-beta.1\n--no-modify-path\n",
      )
      expect(test.requests).toEqual(["/install"])
      expect(test.commands).toHaveLength(2)
      expect(test.commands[0].at(-1)).toBe(test.sources.installer)
      expect(yield* test.fs.readDirectory(test.global.cache)).toEqual([])
    }),
  )
})

if (!OPENCODE_LOCAL) {
  it.live("installed update flow checks, applies and reports a locally installed Jolli release", () =>
    Effect.gen(function* () {
      const test = yield* fixture((command) => ({
        stdout: Buffer.from(command.command === "npm" && command.args[0] === "list" ? "@jolli.ai/jollicode@2.3.3" : ""),
      }))
      expect(yield* test.updater.check()).toEqual({ type: "available", version: "2.3.4" })
      expect(yield* test.updater.run()).toEqual({ type: "available", version: "2.3.4" })
      yield* test.updater.apply("2.3.4")
      expect(yield* test.updater.check()).toEqual({ type: "installed", version: "2.3.4" })
      expect(yield* test.updater.run()).toBeUndefined()
      expect(test.requests).toEqual(Array(4).fill("/update/api/jolli-release/cli/npm?current=2.3.3"))
      expect(test.commands.filter((command) => command.includes("install"))).toHaveLength(1)
    }),
  )
}

test("installed build definitions exercise the real updater lifecycle against a local feed", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      import.meta.path,
      "--define",
      'OPENCODE_CHANNEL="jolli-release"',
      "--define",
      'OPENCODE_VERSION="2.3.3"',
      "--test-name-pattern",
      "^installed update flow",
    ],
    {
      cwd: path.join(import.meta.dir, ".."),
      stdout: "ignore",
      stderr: "pipe",
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    },
  )
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(code, stderr).toBe(0)
  expect(stderr).toContain("1 pass")
})
