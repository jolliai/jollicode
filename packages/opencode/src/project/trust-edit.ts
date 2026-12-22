export * as TrustEdit from "./trust-edit"

import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { makeRuntime } from "@opencode-ai/core/effect/runtime"
import { Flag } from "@opencode-ai/core/flag/flag"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { ProjectTrustContent } from "@opencode-ai/core/project/trust-content"
import { Effect } from "effect"
import { Filesystem } from "@/util/filesystem"
import { TrustNotice } from "./trust-notice"

type Write = (file: string, text: string) => Promise<void>
export type Save = (file: string, text: string, write?: Write) => Promise<void>

/**
 * Changes project files because the user asked for it, such as adding an MCP server. A project that did not need trust,
 * or had it, is trusted afterwards if nothing but the saved files changed. One that the user has not trusted stays so:
 * they agreed to this change, not to everything else in it.
 */
export const run = Effect.fn("TrustEdit.run")(function* <A>(
  target: ProjectTrust.Target,
  change: (save: Save) => Promise<A>,
) {
  const files: ProjectTrustContent.Replacement[] = []
  const save: Save = async (file, text, write = Filesystem.write) => {
    const from = (await Filesystem.exists(file)) ? await Filesystem.readText(file) : undefined
    await write(file, text)
    files.push({ path: file, from, to: text })
  }
  const attempt = Effect.tryPromise({ try: () => change(save), catch: (error) => error })
  if (Flag.JOLLICODE_MANAGED_CLI) return yield* attempt

  const trust = yield* ProjectTrust.Service
  const result: { value?: { readonly done: A } } = {}
  const report = yield* trust.update(target, (before) =>
    attempt.pipe(
      Effect.map((done) => {
        result.value = { done }
        return before.content && ProjectTrustContent.replaced(before.content, files)
      }),
    ),
  )
  if (report.state === "restricted") TrustNotice.restricted(target.directory)
  if (!result.value) return yield* Effect.die("the change to the project did not run")
  return result.value.done
})

const { runPromise } = makeRuntime(ProjectTrust.Service, AppNodeBuilder.build(ProjectTrust.node))

export function apply<A>(target: ProjectTrust.Target, change: (save: Save) => Promise<A>) {
  return runPromise(() => run(target, change))
}
