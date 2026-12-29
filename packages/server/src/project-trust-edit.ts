import { ConfigDiscovery } from "@opencode/core/config/discovery"
import { Location } from "@opencode/core/location"
import { ProjectTrustContent } from "@opencode/core/project/trust-content"
import { ProjectTrustGenerated } from "@opencode/core/project/trust-generated"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

// Only the writing CLI knows the intended bytes. Compute their exact expected fingerprint locally,
// without loading a second Location or sending configuration contents to the server.
export const expectedFingerprint = Effect.fn("ProjectTrustEdit.expectedFingerprint")(function* (
  input: unknown,
  before: string,
  replacement: ProjectTrustContent.Replacement,
) {
  const location = yield* Schema.decodeUnknownEffect(Location.Info)(input)
  const global = yield* Global.Service
  const sources = yield* ConfigDiscovery.discover().pipe(
    Effect.provideService(Location.Service, location),
    Effect.provide(FSUtil.layer),
  )
  const target = { directory: location.directory, worktree: location.project.directory }
  const git = (...args: string[]) =>
    promisify(execFile)("git", ["-C", target.worktree, "-c", "core.quotePath=false", ...args], {
      maxBuffer: Infinity,
    }).then((result) => result.stdout)
  const generated = ProjectTrustGenerated.find(target.worktree, {
    ignored: (names) => git("check-ignore", "--no-index", "--", ...names).then((output) => new Set(output.split("\n"))),
    tracked: () => git("ls-files", "-z").then((output) => output.split("\0").filter(Boolean)),
  })
  // The CLI doesn't know the server's isolation setting. Only continue from an exact match of its snapshot.
  for (const isolated of [true, false]) {
    const content = yield* Effect.tryPromise(() =>
      ProjectTrustContent.read(target, global, sources, isolated, generated),
    ).pipe(Effect.orElseSucceed(() => undefined))
    if (content?.fingerprint !== before) continue
    const entries = ProjectTrustContent.replaced(content, [replacement])
    return entries && ProjectTrustContent.fingerprint(entries)
  }
})
