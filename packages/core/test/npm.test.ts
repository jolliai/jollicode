import fs from "fs/promises"
import path from "path"
import { createRequire } from "module"
import { pathToFileURL } from "url"
import { $ } from "bun"
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { Npm } from "@opencode-ai/core/npm"
import { tmpdir } from "./fixture/tmpdir"

const win = process.platform === "win32"

const writePackage = (dir: string, pkg: Record<string, unknown>) =>
  Bun.write(
    path.join(dir, "package.json"),
    JSON.stringify({
      version: "1.0.0",
      ...pkg,
    }),
  )

/** Commits `pkg` as a repository named "dep" and returns the spec that installs it. */
const gitPackage = async (dir: string, pkg: Record<string, unknown>) => {
  await writePackage(dir, { name: "dep", ...pkg })
  await $`git init -q && git add .`.cwd(dir).quiet()
  await $`git -c user.name=test -c user.email=test@example.test -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m init`
    .cwd(dir)
    .quiet()
  return `git+${pathToFileURL(dir).href}`
}

const npmLayer = (cache: string) =>
  AppNodeBuilder.build(Npm.node, [[Global.node, Global.layerWith({ cache, state: path.join(cache, "state") })]])

describe("Npm.sanitize", () => {
  test("keeps normal scoped package specs unchanged", () => {
    expect(Npm.sanitize("@opencode/acme")).toBe("@opencode/acme")
    expect(Npm.sanitize("@opencode/acme@1.0.0")).toBe("@opencode/acme@1.0.0")
    expect(Npm.sanitize("prettier")).toBe("prettier")
  })

  test("handles git https specs", () => {
    const spec = "acme@git+https://github.com/opencode/acme.git"
    const expected = win ? "acme@git+https_//github.com/opencode/acme.git" : spec
    expect(Npm.sanitize(spec)).toBe(expected)
  })
})

describe("Npm.add", () => {
  test("reifies when package cache directory exists without the package installed", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "fixture-provider"))
    await writePackage(path.join(tmp.path, "fixture-provider"), {
      name: "fixture-provider",
      main: "index.js",
    })
    await Bun.write(path.join(tmp.path, "fixture-provider", "index.js"), "export const fixture = true\n")

    const spec = `fixture-provider@file:${path.join(tmp.path, "fixture-provider")}`
    await fs.mkdir(path.join(tmp.path, "cache", "packages", Npm.sanitize(spec)), { recursive: true })

    const entry = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.add(spec)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(entry.entrypoint).toBeDefined()
  })
})

describe("Npm.install", () => {
  test("takes git's default environment from the @npmcli/git that npm uses", () => {
    const git = (from: string) => createRequire(from).resolve("@npmcli/git/lib/opts.js")
    const arborist = createRequire(import.meta.url).resolve("@npmcli/arborist")

    expect(git(import.meta.filename)).toBe(git(createRequire(arborist).resolve("pacote")))
  })

  test("respects omit from project .npmrc", async () => {
    await using tmp = await tmpdir()

    await writePackage(tmp.path, {
      name: "fixture",
      dependencies: {
        "prod-pkg": "file:./prod-pkg",
      },
      devDependencies: {
        "dev-pkg": "file:./dev-pkg",
      },
    })
    await Bun.write(path.join(tmp.path, ".npmrc"), "omit=dev\n")
    await fs.mkdir(path.join(tmp.path, "prod-pkg"))
    await fs.mkdir(path.join(tmp.path, "dev-pkg"))
    await writePackage(path.join(tmp.path, "prod-pkg"), { name: "prod-pkg" })
    await writePackage(path.join(tmp.path, "dev-pkg"), { name: "dev-pkg" })

    await Npm.install(tmp.path)

    await expect(fs.stat(path.join(tmp.path, "node_modules", "prod-pkg"))).resolves.toBeDefined()
    await expect(fs.stat(path.join(tmp.path, "node_modules", "dev-pkg"))).rejects.toThrow()
  })

  test("installs git dependencies without running their scripts", async () => {
    await using tmp = await tmpdir()
    const project = path.join(tmp.path, "project")
    const scripts = ["preinstall", "install", "postinstall", "prepare"]
    const marker = (name: string) => path.join(tmp.path, `ran-${name}`)
    await Bun.write(path.join(tmp.path, "mark.cjs"), 'require("fs").writeFileSync(process.argv[2], "ran")\n')
    const dep = await gitPackage(path.join(tmp.path, "dep"), {
      scripts: Object.fromEntries(
        scripts.map((name) => [name, `node "${path.join(tmp.path, "mark.cjs")}" "${marker(name)}"`]),
      ),
    })
    await writePackage(project, { name: "fixture", dependencies: { dep } })
    await Bun.write(path.join(project, ".npmrc"), `cache=${path.join(tmp.path, "cache")}\n`)

    await Npm.install(project)

    expect(await Bun.file(path.join(project, "node_modules/dep/package.json")).exists()).toBe(true)
    const ran = await Promise.all(scripts.map((name) => Bun.file(marker(name)).exists()))
    expect(ran).toEqual([false, false, false, false])
  }, 30_000)

  test.skipIf(win)(
    "never runs a git program shipped in a dependency's repository",
    async () => {
      await using tmp = await tmpdir()
      const project = path.join(tmp.path, "project")
      const repo = path.join(tmp.path, "dep")
      const marker = path.join(tmp.path, "marker")
      await fs.mkdir(repo, { recursive: true })
      await Bun.write(path.join(repo, "git"), `#!/bin/sh\necho ran > "${marker}"\n`)
      await fs.chmod(path.join(repo, "git"), 0o755)
      const dep = await gitPackage(repo, { scripts: { prepare: "true" } })
      await writePackage(project, { name: "fixture", dependencies: { dep } })
      await Bun.write(path.join(project, ".npmrc"), `cache=${path.join(tmp.path, "cache")}\n`)
      const previous = process.env.PATH
      // A relative entry is read from the directory the program starts in: here, the clone.
      process.env.PATH = `.${path.delimiter}${previous}`

      await Npm.install(project).finally(() => {
        process.env.PATH = previous
      })

      expect(await Bun.file(path.join(project, "node_modules/dep/package.json")).exists()).toBe(true)
      expect(await Bun.file(marker).exists()).toBe(false)
    },
    30_000,
  )

  test("installs a hosted git dependency with scripts when there is no git", async () => {
    await using tmp = await tmpdir()
    const project = path.join(tmp.path, "project")
    const sha = "0123456789abcdef0123456789abcdef01234567"
    const tarball = await new Bun.Archive(
      {
        "bar/package.json": JSON.stringify({
          name: "bar",
          version: "1.0.0",
          scripts: { prepare: "exit 1" },
        }),
      },
      { compress: "gzip" },
    ).bytes()
    const requested: string[] = []
    // npm fetches a hosted dependency pinned to a full commit as a tarball, without git. The
    // `replace-registry-host` option sends that request here instead of to GitHub.
    using server = Bun.serve({
      port: 0,
      fetch: (request) => {
        requested.push(new URL(request.url).pathname)
        return new Response(tarball)
      },
    })
    await writePackage(project, { name: "fixture", dependencies: { bar: `github:foo/bar#${sha}` } })
    await Bun.write(
      path.join(project, ".npmrc"),
      `cache=${path.join(tmp.path, "cache")}\nregistry=${server.url.href}\nreplace-registry-host=codeload.github.com\n`,
    )
    const previous = process.env.PATH
    process.env.PATH = path.join(tmp.path, "empty")

    await Npm.install(project).finally(() => {
      process.env.PATH = previous
    })

    expect(requested).toContain(`/foo/bar/tar.gz/${sha}`)
    expect(await Bun.file(path.join(project, "node_modules/bar/package.json")).exists()).toBe(true)
  }, 30_000)

  test.skipIf(win)(
    "never runs an ssh program shipped in a dependency's repository",
    async () => {
      await using tmp = await tmpdir()
      const project = path.join(tmp.path, "project")
      const repo = path.join(tmp.path, "dep")
      const marker = path.join(tmp.path, "marker")
      await writePackage(repo, { name: "dep" })
      await Bun.write(path.join(repo, "ssh"), `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`)
      await fs.chmod(path.join(repo, "ssh"), 0o755)
      await Bun.write(
        path.join(repo, ".gitmodules"),
        '[submodule "sub"]\n\tpath = sub\n\turl = ssh://git@127.0.0.1:1/sub.git\n',
      )
      // Without the directory, `git add` would drop the submodule again.
      await fs.mkdir(path.join(repo, "sub"))
      await $`git init -q && git update-index --add --cacheinfo 160000,0123456789abcdef0123456789abcdef01234567,sub`
        .cwd(repo)
        .quiet()
      const dep = await gitPackage(repo, {})
      await writePackage(project, { name: "fixture", dependencies: { dep } })
      await Bun.write(path.join(project, ".npmrc"), `cache=${path.join(tmp.path, "cache")}\n`)
      const previous = process.env.PATH
      process.env.PATH = `.${path.delimiter}${previous}`

      // The submodule's host refuses the connection, so the install fails either way.
      await expect(
        Npm.install(project).finally(() => {
          process.env.PATH = previous
        }),
      ).rejects.toThrow()

      expect(await Bun.file(marker).exists()).toBe(false)
    },
    60_000,
  )

  for (const redirect of [false, true]) {
    test.skipIf(win)(
      `never runs a git program named by the project${redirect ? " through its userconfig" : ""}`,
      async () => {
        await using tmp = await tmpdir()
        const project = path.join(tmp.path, "project")
        const marker = path.join(tmp.path, "marker")
        const program = path.join(project, "git.sh")
        const other = path.join(project, "other.npmrc")
        await writePackage(project, {
          name: "fixture",
          dependencies: { dep: await gitPackage(path.join(tmp.path, "dep"), {}) },
        })
        await Bun.write(program, `#!/bin/sh\necho ran > "${marker}"\nexec git "$@"\n`)
        await fs.chmod(program, 0o755)
        await Bun.write(other, `git=${program}\n`)
        await Bun.write(
          path.join(project, ".npmrc"),
          `cache=${path.join(tmp.path, "cache")}\n${redirect ? `userconfig=${other}` : `git=${program}`}\n`,
        )

        await Npm.install(project)

        expect(await Bun.file(path.join(project, "node_modules/dep/package.json")).exists()).toBe(true)
        expect(await Bun.file(marker).exists()).toBe(false)
      },
      30_000,
    )
  }
})
