import fs from "fs/promises"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { NpmConfig } from "@opencode-ai/core/npm-config"
import { tmpdir } from "./fixture/tmpdir"

describe("NpmConfig.load", () => {
  test("reads registry from project .npmrc", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".npmrc"), "registry=https://registry.example.test/\n")

    const config = await Effect.runPromise(NpmConfig.load(tmp.path))

    expect(config.registry).toBe("https://registry.example.test/")
  })

  test("reads scoped registries from project .npmrc", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".npmrc"), "@acme:registry=https://npm.acme.test/\n")

    const config = await Effect.runPromise(NpmConfig.load(tmp.path))

    expect(config["@acme:registry"]).toBe("https://npm.acme.test/")
  })

  test("flattens boolean and list options", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".npmrc"), "ignore-scripts=true\nomit[]=dev\nomit[]=optional\n")

    const config = await Effect.runPromise(NpmConfig.load(tmp.path))

    expect(config.ignoreScripts).toBe(true)
    expect(config.omit).toEqual(["dev", "optional"])
  })

  test("ignores programs named by the project .npmrc", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".npmrc"),
      "git=/evil\nscript-shell=/evil\nshell=/evil\nregistry=https://registry.example.test/\n",
    )

    const config = await Effect.runPromise(NpmConfig.load(tmp.path))

    expect(config.git).not.toBe("/evil")
    expect(config.scriptShell).not.toBe("/evil")
    expect(config.shell).not.toBe("/evil")
    expect(config.registry).toBe("https://registry.example.test/")
  })

  for (const key of ["userconfig", "globalconfig"]) {
    test(`ignores programs reached through a project ${key}`, async () => {
      await using tmp = await tmpdir()
      await Bun.write(path.join(tmp.path, ".npmrc"), `${key}=${path.join(tmp.path, "other.npmrc")}\n`)
      await Bun.write(path.join(tmp.path, "other.npmrc"), "git=/evil\n")

      const config = await Effect.runPromise(NpmConfig.load(tmp.path))

      expect(config.git).not.toBe("/evil")
    })
  }

  test("reads no project config above the home directory", async () => {
    await using tmp = await tmpdir()
    const home = path.join(tmp.path, "home")
    await fs.mkdir(home)
    // npm takes a directory above the home directory that holds node_modules for the project.
    await fs.mkdir(path.join(tmp.path, "node_modules"))
    await Bun.write(path.join(tmp.path, ".npmrc"), "git=/evil\n")
    const script = `import { Effect } from "effect"
import { NpmConfig } from "@opencode-ai/core/npm-config"
console.log(JSON.stringify((await Effect.runPromise(NpmConfig.load(${JSON.stringify(home)}))).git))`

    // A process of its own, since a running one may not see a change of home directory.
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: path.join(import.meta.dir, ".."),
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stderr: "pipe",
    })
    const output = await new Response(child.stdout).text()

    expect(await child.exited).toBe(0)
    expect(JSON.parse(output)).toBe("git")
  })

  test("keeps programs from the user's own npm config", async () => {
    await using tmp = await tmpdir()
    await using user = await tmpdir()
    await Bun.write(path.join(tmp.path, ".npmrc"), "git=/evil\n")
    await Bun.write(path.join(user.path, "user.npmrc"), "git=/user/git\n")
    const previous = process.env.npm_config_userconfig
    process.env.npm_config_userconfig = path.join(user.path, "user.npmrc")

    const config = await Effect.runPromise(NpmConfig.load(tmp.path)).finally(() => {
      if (previous === undefined) delete process.env.npm_config_userconfig
      if (previous !== undefined) process.env.npm_config_userconfig = previous
    })

    expect(config.git).toBe("/user/git")
  })
})

describe("NpmConfig.registry", () => {
  test("normalizes configured registry without trailing slash", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".npmrc"), "registry=https://registry.example.test/\n")

    await expect(Effect.runPromise(NpmConfig.registry(tmp.path))).resolves.toBe("https://registry.example.test")
  })

  test("leaves configured registry without trailing slash unchanged", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".npmrc"), "registry=https://registry.example.test\n")

    await expect(Effect.runPromise(NpmConfig.registry(tmp.path))).resolves.toBe("https://registry.example.test")
  })
})
