import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Exit, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedPaths } from "@opencode/core/isolation/paths"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { tmpdirScoped } from "./fixture/tmpdir"
import { withEnv } from "./fixture/env"
import { it } from "./lib/effect"

const originalText = "ordinary original directory contents"
const replacementText = "ordinary replacement directory contents"

const fixture = Effect.fnUntraced(function* () {
  const temporary = yield* tmpdirScoped()
  const global = {
    home: path.join(temporary.path, "home"),
    data: path.join(temporary.path, "data"),
    state: path.join(temporary.path, "state"),
    config: path.join(temporary.path, "config"),
    cache: path.join(temporary.path, "cache"),
    tmp: path.join(temporary.path, "tmp"),
    log: path.join(temporary.path, "data", "log"),
    bin: path.join(temporary.path, "bin"),
    repos: path.join(temporary.path, "repos"),
  }
  const project = path.join(temporary.path, "project")
  yield* Effect.promise(() =>
    Promise.all([...Object.values(global), project].map((directory) => fs.mkdir(directory, { recursive: true }))),
  )
  const context = yield* withEnv(
    {
      HOME: global.home,
      USERPROFILE: global.home,
      XDG_CONFIG_HOME: path.join(global.home, ".config"),
      APPDATA: path.join(global.home, "appdata"),
      LOCALAPPDATA: path.join(global.home, "localappdata"),
      JOLLICODE_DESKTOP_USER_DATA: undefined,
      OPENCODE_DESKTOP_USER_DATA: undefined,
      GIT_CONFIG_GLOBAL: path.join(global.home, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: undefined,
      GIT_CONFIG_COUNT: undefined,
      GIT_CONFIG_PARAMETERS: undefined,
      HGRCPATH: path.join(global.home, ".hgrc"),
    },
    () =>
      Layer.build(
        AppNodeBuilder.build(LayerNode.group([ProtectedPaths.node, AppProcess.node]), [
          Global.node.replace(Global.layerWith(global)),
          Isolation.node.replace(Isolation.testLayer(true)),
        ]),
      ),
  )
  const paths = Context.get(context, ProtectedPaths.Service)
  const processes = Context.get(context, AppProcess.Service)
  const make = (policy = paths) => Environment.makeFiles(Environment.makeLocalDriver(processes, policy))
  return { project, paths, make, files: make() }
})

/** Keep the real policy and swap only after its selected check succeeds. */
function afterCheck(
  input: Effect.Success<ReturnType<typeof fixture>>,
  target: string,
  access: ProtectedPaths.Access,
  swap: () => Promise<void>,
) {
  const state = { switched: false }
  const files = input.make({
    ...input.paths,
    assert: (absolute, intent, opened) =>
      input.paths.assert(absolute, intent, opened).pipe(
        Effect.tap(() => {
          if (absolute !== target || intent !== access || state.switched) return Effect.void
          state.switched = true
          return Effect.promise(swap)
        }),
      ),
  })
  return { files, switched: () => state.switched }
}

it.live("creates nested ordinary directories recursively and lists their real entry types", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const directory = path.join(input.project, "nested", "directory")
    yield* input.files.mkdir(directory)
    yield* input.files.mkdir(directory)
    yield* Effect.promise(async () => {
      await fs.writeFile(path.join(directory, "ordinary.txt"), originalText)
      await fs.mkdir(path.join(directory, "child"))
    })
    expect((yield* input.files.list(directory)).toSorted((left, right) => left.name.localeCompare(right.name))).toEqual(
      [
        { name: "child", type: "directory" },
        { name: "ordinary.txt", type: "file" },
      ],
    )
    expect(yield* Effect.promise(() => fs.readFile(path.join(directory, "ordinary.txt"), "utf8"))).toBe(originalText)
  }),
)

it.live("moves ordinary files and directories into an existing directory using their basename", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const source = path.join(input.project, "source")
    const destination = path.join(input.project, "destination")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(source, "folder"), { recursive: true })
      await fs.mkdir(destination)
      await fs.writeFile(path.join(source, "ordinary.txt"), originalText)
      await fs.writeFile(path.join(source, "folder", "nested.txt"), originalText)
      await fs.writeFile(path.join(destination, "existing.txt"), replacementText)
    })
    yield* input.files.move(path.join(source, "ordinary.txt"), destination)
    yield* input.files.move(path.join(source, "folder"), destination)
    expect(yield* Effect.promise(() => fs.readdir(source))).toEqual([])
    expect((yield* Effect.promise(() => fs.readdir(destination))).toSorted()).toEqual([
      "existing.txt",
      "folder",
      "ordinary.txt",
    ])
    expect(yield* Effect.promise(() => fs.readFile(path.join(destination, "ordinary.txt"), "utf8"))).toBe(originalText)
    expect(yield* Effect.promise(() => fs.readFile(path.join(destination, "folder", "nested.txt"), "utf8"))).toBe(
      originalText,
    )
    expect(yield* Effect.promise(() => fs.readFile(path.join(destination, "existing.txt"), "utf8"))).toBe(
      replacementText,
    )
  }),
)

it.live("removes an ordinary directory recursively and accepts an already missing directory", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const directory = path.join(input.project, "removed")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(directory, "nested", "child"), { recursive: true })
      await fs.writeFile(path.join(directory, "nested", "child", "ordinary.txt"), originalText)
      await fs.writeFile(path.join(input.project, "retained.txt"), replacementText)
    })
    yield* input.files.remove(directory)
    yield* input.files.remove(directory)
    expect(yield* Effect.promise(() => fs.readdir(input.project))).toEqual(["retained.txt"])
    expect(yield* Effect.promise(() => fs.readFile(path.join(input.project, "retained.txt"), "utf8"))).toBe(
      replacementText,
    )
  }),
)

// Windows CI does not promise permission to create symlinks; ordinary directory operations above run everywhere.
if (process.platform !== "win32") {
  it.live("follows a final directory symlink when listing and preserves nested symlink entry types", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const directory = path.join(input.project, "directory")
      const alias = path.join(input.project, "alias")
      yield* Effect.promise(async () => {
        await fs.mkdir(directory)
        await fs.writeFile(path.join(directory, "ordinary.txt"), originalText)
        await fs.symlink(path.join(directory, "ordinary.txt"), path.join(directory, "file-link"))
        await fs.symlink(directory, alias)
      })
      expect((yield* input.files.list(alias)).toSorted((left, right) => left.name.localeCompare(right.name))).toEqual([
        { name: "file-link", type: "symlink" },
        { name: "ordinary.txt", type: "file" },
      ])
    }),
  )

  it.live("recursive directory removal unlinks nested directory symlinks without following them", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const removed = path.join(input.project, "removed")
      const retained = path.join(input.project, "retained")
      const alias = path.join(input.project, "alias")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(removed, "nested"), { recursive: true })
        await fs.mkdir(retained)
        await fs.writeFile(path.join(removed, "nested", "ordinary.txt"), originalText)
        await fs.writeFile(path.join(retained, "retained.txt"), replacementText)
        await fs.symlink(retained, path.join(removed, "nested", "directory-link"))
        await fs.symlink(retained, alias)
      })
      yield* input.files.remove(removed)
      yield* input.files.remove(alias)
      expect(yield* Effect.promise(() => fs.readdir(input.project))).toEqual(["retained"])
      expect(yield* Effect.promise(() => fs.readdir(retained))).toEqual(["retained.txt"])
      expect(yield* Effect.promise(() => fs.readFile(path.join(retained, "retained.txt"), "utf8"))).toBe(
        replacementText,
      )
    }),
  )
}

// The handle-relative backend uses Linux /proc/self/fd; other platforms retain pathname checks for now.
if (process.platform === "linux") {
  it.live("closes child directory handles while removing a shallow tree", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const removed = path.join(input.project, "removed")
      yield* Effect.promise(() =>
        Promise.all(
          Array.from({ length: 100 }, async (_, index) => {
            const directory = path.join(removed, `child-${index}`)
            await fs.mkdir(directory, { recursive: true })
            await fs.writeFile(path.join(directory, "ordinary.txt"), originalText)
          }),
        ),
      )
      const observed = { peak: 0 }
      const files = input.make({
        ...input.paths,
        handlePath: (fd) =>
          input.paths.handlePath(fd).pipe(
            Effect.tap(() =>
              Effect.promise(async () => {
                const targets = await Promise.all(
                  (await fs.readdir("/proc/self/fd")).map((name) =>
                    fs.readlink(`/proc/self/fd/${name}`).then(
                      (target) => target,
                      () => undefined,
                    ),
                  ),
                )
                observed.peak = Math.max(
                  observed.peak,
                  targets.filter(
                    (target) => target === input.project || target?.startsWith(`${input.project}${path.sep}`),
                  ).length,
                )
              }),
            ),
          ),
      })
      yield* files.remove(removed)
      expect(observed.peak).toBeGreaterThan(0)
      expect(observed.peak).toBeLessThanOrEqual(8)
      expect(yield* Effect.promise(() => fs.readdir(input.project))).toEqual([])
    }),
  )

  it.live("reports directory reads and file-child metadata failures through the public filesystem errors", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const file = path.join(input.project, "ordinary.txt")
      const child = path.join(file, "child")
      yield* Effect.promise(() => fs.writeFile(file, originalText))
      const rootRead = yield* input.files.read("/").pipe(Effect.flip)
      expect(rootRead).toBeInstanceOf(Environment.WrongKind)
      expect(rootRead).toMatchObject({ path: "/", actual: "directory" })
      const listing = yield* input.files.list(file).pipe(Effect.flip)
      expect(listing).toBeInstanceOf(Environment.WrongKind)
      expect(listing).toMatchObject({ path: file, actual: "file" })
      expect(yield* input.files.stat(child).pipe(Effect.flip)).toBeInstanceOf(Environment.NotFound)
      if (!input.files.realpath) return yield* Effect.fail(new Error("Local filesystem has no realpath operation."))
      expect(yield* input.files.realpath(child).pipe(Effect.flip)).toBeInstanceOf(Environment.NotFound)
    }),
  )

  it.live("directory removal rejects or retains the original object after an ordinary directory replaces it", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const removed = path.join(input.project, "removed")
      const original = path.join(input.project, "original")
      const replacement = path.join(input.project, "replacement")
      yield* Effect.promise(async () => {
        await fs.mkdir(removed)
        await fs.mkdir(replacement)
        await fs.writeFile(path.join(removed, "original.txt"), originalText)
        await fs.writeFile(path.join(replacement, "replacement.txt"), replacementText)
      })
      const raced = afterCheck(input, removed, "write", async () => {
        await fs.rename(removed, original)
        await fs.rename(replacement, removed)
      })
      const result = yield* raced.files.remove(removed).pipe(Effect.exit)
      expect(raced.switched()).toBe(true)
      expect(yield* Effect.promise(() => fs.readdir(removed))).toEqual(["replacement.txt"])
      expect(yield* Effect.promise(() => fs.readFile(path.join(removed, "replacement.txt"), "utf8"))).toBe(
        replacementText,
      )
      if (Exit.isSuccess(result))
        expect(yield* Effect.promise(() => fs.readdir(input.project))).not.toContain("original")
    }),
  )

  it.live(
    "moving into a directory rejects or retains the original object after an ordinary directory replaces it",
    () =>
      Effect.gen(function* () {
        const input = yield* fixture()
        const destination = path.join(input.project, "destination")
        const original = path.join(input.project, "original")
        const replacement = path.join(input.project, "replacement")
        const source = path.join(input.project, "moved")
        yield* Effect.promise(async () => {
          await fs.mkdir(destination)
          await fs.mkdir(replacement)
          await fs.mkdir(source)
          await fs.writeFile(path.join(source, "ordinary.txt"), originalText)
          await fs.writeFile(path.join(replacement, "replacement.txt"), replacementText)
        })
        const raced = afterCheck(input, destination, "write", async () => {
          await fs.rename(destination, original)
          await fs.rename(replacement, destination)
        })
        const result = yield* raced.files.move(source, destination).pipe(Effect.exit)
        expect(raced.switched()).toBe(true)
        expect(yield* Effect.promise(() => fs.readdir(destination))).toEqual(["replacement.txt"])
        expect(yield* Effect.promise(() => fs.readFile(path.join(destination, "replacement.txt"), "utf8"))).toBe(
          replacementText,
        )
        if (Exit.isSuccess(result))
          expect(yield* Effect.promise(() => fs.readFile(path.join(original, "moved", "ordinary.txt"), "utf8"))).toBe(
            originalText,
          )
      }),
  )

  it.live("listing stays on the validated directory or fails when its parent is replaced after the check", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const parent = path.join(input.project, "parent")
      const original = path.join(input.project, "original")
      const replacement = path.join(input.project, "replacement")
      const listed = path.join(parent, "listed")
      yield* Effect.promise(async () => {
        await fs.mkdir(listed, { recursive: true })
        await fs.mkdir(path.join(replacement, "listed"), { recursive: true })
        await fs.writeFile(path.join(listed, "original.txt"), originalText)
        await fs.writeFile(path.join(replacement, "listed", "replacement.txt"), replacementText)
      })
      const raced = afterCheck(input, listed, "read", async () => {
        await fs.rename(parent, original)
        await fs.symlink(replacement, parent)
      })
      const result = yield* raced.files.list(listed).pipe(Effect.exit)
      expect(raced.switched()).toBe(true)
      if (Exit.isSuccess(result)) expect(result.value).toEqual([{ name: "original.txt", type: "file" }])
      expect(yield* Effect.promise(() => fs.readFile(path.join(original, "listed", "original.txt"), "utf8"))).toBe(
        originalText,
      )
      expect(
        yield* Effect.promise(() => fs.readFile(path.join(replacement, "listed", "replacement.txt"), "utf8")),
      ).toBe(replacementText)
    }),
  )

  it.live("directory removal stays in the validated parent or fails after an ordinary symlink replacement", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const parent = path.join(input.project, "parent")
      const original = path.join(input.project, "original")
      const replacement = path.join(input.project, "replacement")
      const removed = path.join(parent, "removed")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(removed, "nested"), { recursive: true })
        await fs.mkdir(path.join(replacement, "removed", "nested"), { recursive: true })
        await fs.writeFile(path.join(removed, "nested", "original.txt"), originalText)
        await fs.writeFile(path.join(replacement, "removed", "nested", "replacement.txt"), replacementText)
      })
      const raced = afterCheck(input, removed, "write", async () => {
        await fs.rename(parent, original)
        await fs.symlink(replacement, parent)
      })
      const result = yield* raced.files.remove(removed).pipe(Effect.exit)
      expect(raced.switched()).toBe(true)
      expect(
        yield* Effect.promise(() =>
          fs.readFile(path.join(replacement, "removed", "nested", "replacement.txt"), "utf8"),
        ),
      ).toBe(replacementText)
      if (Exit.isSuccess(result)) expect(yield* Effect.promise(() => fs.readdir(original))).toEqual([])
    }),
  )

  it.live("recursive mkdir stays in the validated parent or fails after an ordinary symlink replacement", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const parent = path.join(input.project, "parent")
      const original = path.join(input.project, "original")
      const replacement = path.join(input.project, "replacement")
      const created = path.join(parent, "new", "nested", "child")
      yield* Effect.promise(async () => {
        await fs.mkdir(parent)
        await fs.mkdir(replacement)
        await fs.writeFile(path.join(parent, "original.txt"), originalText)
        await fs.writeFile(path.join(replacement, "replacement.txt"), replacementText)
      })
      const raced = afterCheck(input, created, "write", async () => {
        await fs.rename(parent, original)
        await fs.symlink(replacement, parent)
      })
      const result = yield* raced.files.mkdir(created).pipe(Effect.exit)
      expect(raced.switched()).toBe(true)
      expect(yield* Effect.promise(() => fs.readdir(replacement))).toEqual(["replacement.txt"])
      expect(yield* Effect.promise(() => fs.readFile(path.join(replacement, "replacement.txt"), "utf8"))).toBe(
        replacementText,
      )
      if (Exit.isSuccess(result))
        expect(
          (yield* Effect.promise(() => fs.stat(path.join(original, "new", "nested", "child")))).isDirectory(),
        ).toBe(true)
    }),
  )

  it.live("a directory move retains its validated source or fails when the source parent changes after the check", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const parent = path.join(input.project, "parent")
      const original = path.join(input.project, "original")
      const replacement = path.join(input.project, "replacement")
      const source = path.join(parent, "moved")
      const destination = path.join(input.project, "destination")
      yield* Effect.promise(async () => {
        await fs.mkdir(source, { recursive: true })
        await fs.mkdir(path.join(replacement, "moved"), { recursive: true })
        await fs.writeFile(path.join(source, "ordinary.txt"), originalText)
        await fs.writeFile(path.join(replacement, "moved", "ordinary.txt"), replacementText)
      })
      const raced = afterCheck(input, source, "write", async () => {
        await fs.rename(parent, original)
        await fs.symlink(replacement, parent)
      })
      const result = yield* raced.files.move(source, destination).pipe(Effect.exit)
      expect(raced.switched()).toBe(true)
      expect(yield* Effect.promise(() => fs.readFile(path.join(replacement, "moved", "ordinary.txt"), "utf8"))).toBe(
        replacementText,
      )
      if (Exit.isSuccess(result)) {
        expect(yield* Effect.promise(() => fs.readdir(original))).toEqual([])
        expect(yield* Effect.promise(() => fs.readFile(path.join(destination, "ordinary.txt"), "utf8"))).toBe(
          originalText,
        )
      }
    }),
  )

  for (const boundary of ["directory", "child"] as const)
    it.live(
      `a directory move retains its validated destination or fails when its parent changes after the ${boundary} check`,
      () =>
        Effect.gen(function* () {
          const input = yield* fixture()
          const parent = path.join(input.project, "parent")
          const original = path.join(input.project, "original")
          const replacement = path.join(input.project, "replacement")
          const source = path.join(input.project, "moved")
          const destination = path.join(parent, "destination")
          yield* Effect.promise(async () => {
            await fs.mkdir(source)
            await fs.mkdir(destination, { recursive: true })
            await fs.mkdir(path.join(replacement, "destination"), { recursive: true })
            await fs.writeFile(path.join(source, "ordinary.txt"), originalText)
            await fs.writeFile(path.join(replacement, "destination", "replacement.txt"), replacementText)
          })
          const raced = afterCheck(
            input,
            boundary === "directory" ? destination : path.join(destination, path.basename(source)),
            "write",
            async () => {
              await fs.rename(parent, original)
              await fs.symlink(replacement, parent)
            },
          )
          const result = yield* raced.files.move(source, destination).pipe(Effect.exit)
          expect(raced.switched()).toBe(true)
          expect(yield* Effect.promise(() => fs.readdir(path.join(replacement, "destination")))).toEqual([
            "replacement.txt",
          ])
          expect(
            yield* Effect.promise(() => fs.readFile(path.join(replacement, "destination", "replacement.txt"), "utf8")),
          ).toBe(replacementText)
          if (Exit.isSuccess(result))
            expect(
              yield* Effect.promise(() =>
                fs.readFile(path.join(original, "destination", "moved", "ordinary.txt"), "utf8"),
              ),
            ).toBe(originalText)
        }),
    )

  for (const parents of ["existing", "missing"] as const)
    it.live(`a write to a missing file creates no replacement-directory artifacts with ${parents} parents`, () =>
      Effect.gen(function* () {
        const input = yield* fixture()
        const parent = path.join(input.project, "parent")
        const original = path.join(input.project, "original")
        const replacement = path.join(input.project, "replacement")
        const relative = parents === "existing" ? "new.txt" : path.join("new", "nested", "new.txt")
        const written = path.join(parent, relative)
        yield* Effect.promise(async () => {
          await fs.mkdir(parent)
          await fs.mkdir(replacement)
          await fs.writeFile(path.join(parent, "original.txt"), originalText)
          await fs.writeFile(path.join(replacement, "replacement.txt"), replacementText)
        })
        const raced = afterCheck(input, written, "write", async () => {
          await fs.rename(parent, original)
          await fs.symlink(replacement, parent)
        })
        const result = yield* raced.files.write(written, new TextEncoder().encode(originalText)).pipe(Effect.exit)
        expect(raced.switched()).toBe(true)
        expect(yield* Effect.promise(() => fs.readdir(replacement))).toEqual(["replacement.txt"])
        expect(yield* Effect.promise(() => fs.readFile(path.join(replacement, "replacement.txt"), "utf8"))).toBe(
          replacementText,
        )
        if (Exit.isSuccess(result))
          expect(yield* Effect.promise(() => fs.readFile(path.join(original, relative), "utf8"))).toBe(originalText)
      }),
    )

  it.live("stat preserves dangling symlink metadata and symlink removal or moves preserve the original target", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const missing = path.join(input.project, "missing")
      const dangling = path.join(input.project, "dangling")
      const retained = path.join(input.project, "retained")
      const removed = path.join(input.project, "removed-link")
      const moved = path.join(input.project, "moved-link")
      const destination = path.join(input.project, "destination")
      yield* Effect.promise(async () => {
        await fs.mkdir(retained)
        await fs.mkdir(destination)
        await fs.writeFile(path.join(retained, "ordinary.txt"), originalText)
        await fs.symlink(missing, dangling)
        await fs.symlink(retained, removed)
        await fs.symlink(retained, moved)
      })
      expect((yield* input.files.stat(dangling)).type).toBe("symlink")
      yield* input.files.remove(removed)
      yield* input.files.move(moved, destination)
      yield* input.files.move(dangling, destination)
      expect((yield* input.files.stat(path.join(destination, "moved-link"))).type).toBe("symlink")
      expect((yield* input.files.stat(path.join(destination, "dangling"))).type).toBe("symlink")
      expect(yield* Effect.promise(() => fs.readlink(path.join(destination, "moved-link")))).toBe(retained)
      expect(yield* Effect.promise(() => fs.readlink(path.join(destination, "dangling")))).toBe(missing)
      expect(yield* Effect.promise(() => fs.readdir(input.project))).toEqual(["destination", "retained"])
      expect(yield* Effect.promise(() => fs.readFile(path.join(retained, "ordinary.txt"), "utf8"))).toBe(originalText)
    }),
  )
}
