import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { makeRuntime } from "@opencode-ai/core/effect/runtime"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { Effect } from "effect"
import { existsSync } from "fs"
import path from "path"

/** Tests build this next to the app, so that both use the same database. */
export const trustStoreLayer = AppNodeBuilder.build(ProjectTrust.node)

/** Trusts a project as its user would, after the test has written all its files. */
export const trustProject = (directory: string) =>
  Effect.gen(function* () {
    const trust = yield* ProjectTrust.Service
    const target = {
      directory,
      worktree: existsSync(path.join(directory, ".git")) ? directory : path.parse(directory).root,
    }
    const report = yield* trust.inspect(target)
    if (!report.fingerprint) return yield* Effect.die(new Error(`nothing to trust in ${directory}`))
    yield* trust.decide({ ...target, fingerprint: report.fingerprint, decision: "trusted" })
  }).pipe(Effect.orDie)

const shared = makeRuntime(ProjectTrust.Service, trustStoreLayer)

/** The same for tests whose app runs on the process-wide services. */
export const trustSharedProject = (directory: string) => shared.runPromise(() => trustProject(directory))
