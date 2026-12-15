export * as ConfigCompatibilityPlugin from "./compatibility.js"

import { define } from "@opencode/plugin/effect/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import path from "path"
import { Effect, FiberMap, PubSub, Semaphore, Stream } from "effect"
import { Config } from "../../config.js"
import { Watcher } from "../../filesystem/watcher.js"
import { Skill } from "../../skill.js"
import { Location } from "../../location.js"
import { Isolation } from "../../isolation.js"
import { ConfigManagedLauncher } from "../managed-launcher.js"
import { SkillFile } from "./skill-file.js"
import { SkillScan } from "./skill-scan.js"
import { ProtectedPaths } from "../../isolation/paths.js"
import { ProtectedFile } from "../../isolation/file.js"

export const Plugin = define({
  id: "opencode.config.compatibility",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const paths = yield* ProtectedPaths.Service
    const watcher = yield* Watcher.Service
    // JOLLI: under a managed service a skill file inside the project cannot lead outside it (v1 #99).
    const location = yield* Location.Service
    const managed = Isolation.managed(yield* Isolation.Service)
      ? yield* ConfigManagedLauncher.root(fs, location)
      : undefined
    const watches = yield* FiberMap.make<string>()
    const changes = yield* PubSub.sliding<string>(1)
    const lock = Semaphore.makeUnsafe(1)
    const skills: Skill.Info[] = []
    const compatibility = () =>
      config.compatibility ? config.compatibility() : Effect.succeed({ claude: [], agents: [] })

    const watch = Effect.fn("ConfigCompatibilityPlugin.watch")(function* (target: string, type: "file" | "directory") {
      const updates = yield* watcher.subscribe(
        type === "directory" ? { path: target, type, ignore: SkillScan.ignore } : { path: target, type },
      )
      yield* FiberMap.run(
        watches,
        `${type}:${target}`,
        updates.pipe(Stream.runForEach((update) => PubSub.publish(changes, update.path).pipe(Effect.asVoid))),
        { onlyIfMissing: true, startImmediately: true },
      )
    })

    const refresh = Effect.fn("ConfigCompatibilityPlugin.refresh")(
      function* () {
        yield* FiberMap.clear(watches)
        const roots = yield* compatibility()
        const directories = [...roots.claude, ...roots.agents].map((root) => path.join(root, "skills"))
        const loaded = new Map<Skill.ID, Skill.Info>()
        for (const directory of directories) {
          // A project `skills` directory that links outside the project is judged as written: once resolved, the files
          // it holds no longer read as inside the project.
          if (managed && (yield* ConfigManagedLauncher.escapes(fs, managed, directory))) continue
          const resolved = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined))
          if (!resolved) continue
          yield* watch(resolved, "directory")
          for (const filepath of yield* SkillScan.scan(resolved).pipe(
            Effect.provideService(ProtectedPaths.Service, paths),
            Effect.catch((cause) =>
              Effect.logWarning("skill directory skipped", { directory, cause }).pipe(Effect.as([] as string[])),
            ),
          )) {
            if (managed && (yield* ConfigManagedLauncher.escapes(fs, managed, filepath))) continue
            const content = yield* paths.assert(filepath, "read").pipe(
              Effect.andThen(ProtectedFile.readStringSafe(paths, fs, filepath)),
              Effect.catch((cause) =>
                Effect.logWarning("skill file skipped", { filepath, cause }).pipe(Effect.as(undefined)),
              ),
            )
            if (!content) continue
            const parsed = SkillFile.parse(resolved, filepath, content)
            if (parsed._tag === "Parsed") loaded.set(parsed.skill.id, parsed.skill)
          }
        }
        skills.splice(0, skills.length, ...loaded.values())
      },
      (effect) => lock.withPermit(effect),
    )

    const reload = refresh().pipe(Effect.andThen(ctx.skill.reload()))
    const updates = yield* PubSub.subscribe(changes)
    yield* Stream.fromSubscription(updates).pipe(
      Stream.debounce("100 millis"),
      Stream.runForEach(() => reload),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* config.changes().pipe(
      Stream.filterEffect((update) =>
        Effect.map(compatibility(), (roots) => isCompatibilitySource(roots, update.path)),
      ),
      Stream.runForEach((update) => PubSub.publish(changes, update.path).pipe(Effect.asVoid)),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh()
    yield* ctx.skill.transform((editor) => {
      for (const skill of skills) editor.add(skill)
    })
  }),
})

const sourceDirectories = [".claude", ".agents"] as const

function isCompatibilitySource(
  roots: { readonly claude: readonly string[]; readonly agents: readonly string[] },
  file: string,
) {
  return (
    sourceDirectories.some((name) => path.basename(file) === name) ||
    [...roots.claude, ...roots.agents].some((root) => FSUtil.contains(root, file))
  )
}
