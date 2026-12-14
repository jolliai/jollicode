import { expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, FileSystem } from "effect"
import { chmod, link, symlink, unlink } from "node:fs/promises"
import path from "node:path"
import { sameDatabase } from "../src/database-path"
import { ServiceConfig } from "../src/services/service-config"
import { withEnv } from "../../core/test/fixture/env"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("mixed build channels share discovery exactly when they share the default database", async () => {
  await using root = await tmpdir()
  const channels = ["latest", "prod", "dev", "beta", "next", "local", "pr", "jolli-release", "detached"]
  const env = isolatedEnv(root.path, {
    JOLLICODE_DB: undefined,
    OPENCODE_DB: undefined,
    JOLLICODE_DISABLE_CHANNEL_DB: undefined,
    OPENCODE_DISABLE_CHANNEL_DB: undefined,
    JOLLICODE_CONFIG_DIR: undefined,
    OPENCODE_CONFIG_DIR: undefined,
  })
  const results = await Promise.all(
    channels.map(async (channel) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--define",
          `OPENCODE_CHANNEL:${JSON.stringify(channel)}`,
          path.join(import.meta.dir, "../src/index.ts"),
          "debug",
          "paths",
          "db",
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      )
      const [output, error, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ code, error }).toEqual({ code: 0, error: "" })
      return {
        channel,
        db: output.trim(),
        service: ServiceConfig.filename(channel),
        port: ServiceConfig.defaultPort(channel),
      }
    }),
  )
  const shared = path.join(root.path, "data", "jollicode", "jollicode.db")
  expect(results.slice(0, 5).map((result) => [result.db, result.service, result.port])).toEqual(
    Array.from({ length: 5 }, () => [shared, "service.json", ServiceConfig.defaultPort("latest")]),
  )
  for (const result of results.slice(5)) {
    expect(result.db).toBe(path.join(root.path, "data", "jollicode", `jollicode-${result.channel}.db`))
    expect(result.service).toBe(`service-${result.channel}.json`)
  }
  expect(await Bun.file(path.join(root.path, "state", "jollicode", "service.json")).exists()).toBe(false)
})

// Permission checks only deny access reliably for an unprivileged POSIX process.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a registered database hidden by permissions does not prove separation",
  async () => {
    await using root = await tmpdir()
    const restricted = path.join(root.path, "restricted")
    const owner = path.join(restricted, "owner.db")
    const selected = path.join(root.path, "selected.db")
    await Bun.write(owner, "registered database fixture")
    await chmod(restricted, 0)
    try {
      await expect(
        Effect.runPromise(sameDatabase(selected, owner).pipe(Effect.provide(NodeFileSystem.layer))),
      ).rejects.toHaveProperty("reason._tag", "PermissionDenied")
      // Model an ancestor becoming inaccessible after the initial stat missed the database.
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            return yield* sameDatabase(selected, owner).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                stat: (file) => fs.stat(file === owner ? path.join(root.path, "missing.db") : file),
              }),
            )
          }).pipe(Effect.provide(NodeFileSystem.layer)),
        ),
      ).rejects.toMatchObject({
        message: `Cannot resolve the registered database at ${owner}`,
        cause: { code: "EACCES" },
      })
    } finally {
      await chmod(restricted, 0o700)
    }
  },
)

test("database aliases are checked against the shared file, while private files and memory are exempt", async () => {
  await using root = await tmpdir()
  const data = path.join(root.path, "data")
  const shared = path.join(data, "jollicode.db")
  const alias = path.join(root.path, "alias")
  const hardlink = path.join(data, "alias.db")
  const privateDB = path.join(data, "private.db")
  await Bun.write(shared, "database fixture")
  await Bun.write(privateDB, "independent database fixture")
  await symlink(data, alias, "junction")
  await link(shared, hardlink)
  const check = (file: string, owner = shared) =>
    Effect.runPromise(sameDatabase(file, owner).pipe(Effect.provide(NodeFileSystem.layer)))
  expect(await check(shared)).toBe(true)
  expect(await check(path.join(alias, "jollicode.db"))).toBe(true)
  expect(await check(hardlink)).toBe(true)
  expect(await check(privateDB)).toBe(false)
  expect(await check(":memory:")).toBe(false)
  const missing = path.join(data, "new.db")
  const aliasMissing = path.join(alias, "new.db")
  expect(await check(aliasMissing, missing)).toBe(true)
  expect(await check(aliasMissing, path.join(data, "different.db"))).toBe(false)
  const nested = path.join(data, "new", "nested", "database.db")
  const aliasNested = path.join(alias, "new", "nested", "database.db")
  expect(await check(nested, aliasNested)).toBe(true)
  expect(await check(aliasNested, nested)).toBe(true)
  expect(await check(nested)).toBe(false)
  expect(await check(nested, path.join(data, "other", "nested", "database.db"))).toBe(false)
  expect(await check(privateDB, path.join(data, "removed", "a.db"))).toBe(false)
  expect(await check(privateDB, path.join(privateDB, "a.db"))).toBe(false)
  // A file symlink can require additional privileges on Windows.
  if (process.platform !== "win32") {
    await unlink(shared)
    await symlink(path.basename(shared), shared)
    expect(await check(privateDB)).toBe(false)
    const checkLoop = (override: string | undefined) =>
      Effect.runPromise(
        withEnv({ JOLLICODE_DB: override }, () => sameDatabase(shared, privateDB)).pipe(
          Effect.provide(NodeFileSystem.layer),
        ),
      )
    await expect(checkLoop(undefined)).rejects.toThrow("Check the database path and its symbolic links")
    await expect(checkLoop(shared)).rejects.toThrow("Check the path configured by JOLLICODE_DB and its symbolic links")
    const delayedLoop = path.join(data, "delayed-loop.db")
    await symlink("uncreated/../delayed-loop.db", delayedLoop)
    await expect(check(delayedLoop, privateDB)).rejects.toThrow(/too many symbolic links/i)
  }
})
