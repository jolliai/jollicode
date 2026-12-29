export * as ConfigAgentFile from "./agent-file.js"

import { Document, Info, type Directory } from "@opencode/schema/config"
import { ConfigAgent } from "@opencode/schema/config/agent"
import path from "path"
import { Effect, Result, SchemaIssue, SchemaParser } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { ConfigMarkdown } from "./markdown.js"
import { ConfigAgentV1 } from "../v1/config/agent.js"
import { ConfigMigrateV1 } from "../v1/config/migrate.js"
import { AbsolutePath } from "../schema.js"
import { PermissionPolicy } from "../permission/policy.js"
import { ConfigTrust } from "./trust.js"
import type { ProtectedPaths } from "../isolation/paths.js"
import { ProtectedFile } from "../isolation/file.js"

const legacySources = [
  { pattern: "{agent,agents}/**/*.md", primary: false },
  { pattern: "{mode,modes}/*.md", primary: true },
] as const
// Keep in sync with the legacySources patterns and the name-strip regex in decode.
export const sourceDirectories = ["agent", "agents", "mode", "modes"] as const
const decodeAgent = SchemaParser.decodeUnknownResult(ConfigAgent.Info)
const decodeLegacyAgent = SchemaParser.decodeUnknownResult(ConfigAgentV1.Info)
const formatIssue = SchemaIssue.makeFormatterDefault()
const agentKeys = new Set(["name", "variant", ...Object.keys(ConfigAgent.Info.fields)])
// Fields only V2 understands. A file that uses any of them is read as V2, whatever else it contains.
const nativeKeys = ["permissions", "request", "system", "disabled"]

export const load = Effect.fnUntraced(function* (
  entry: Directory,
  fs: FSUtil.Interface,
  paths: ProtectedPaths.Interface,
) {
  const files = yield* discover(fs, entry.path)
  return yield* Effect.forEach(files, (file) =>
    paths.assert(file.filepath, "read").pipe(
      Effect.andThen(ProtectedFile.readStringSafe(paths, fs, file.filepath)),
      Effect.flatMap((content) => (content ? decode(file, content) : Effect.succeed(undefined))),
      Effect.catch((cause) =>
        Effect.logWarning("agent file skipped", { filepath: file.filepath, cause }).pipe(Effect.as(undefined)),
      ),
    ),
  ).pipe(
    Effect.map((documents) =>
      documents
        .filter((document): document is Document => document !== undefined)
        .map((document) => (ConfigTrust.isTrusted(entry) ? ConfigTrust.trust(document) : document)),
    ),
  )
})

// Read unapproved agent files only for the policy hook, which can tighten but never grant access.
export function limited(agents: Info["agents"], home: string): Info["agents"] {
  if (!agents) return
  return Object.fromEntries(
    Object.entries(agents).flatMap(([name, agent]) => {
      if (!agent.permissions) return []
      const permissions = PermissionPolicy.expand(agent.permissions, home)
      return [[name, new ConfigAgent.Info({ permissions })]]
    }),
  )
}

function discover(fs: FSUtil.Interface, directory: string) {
  return Effect.forEach(legacySources, (source) =>
    fs
      .scan(source.pattern, { cwd: directory, absolute: true, dot: true, symlink: true, ignore: FSUtil.ignoreGlobs })
      .pipe(
        Effect.map((files) => files.toSorted().map((filepath) => ({ directory, filepath, primary: source.primary }))),
      ),
  ).pipe(
    Effect.map((files) => files.flat()),
    Effect.orElseSucceed(() => []),
  )
}

const decode = Effect.fnUntraced(function* (
  file: { directory: string; filepath: string; primary: boolean },
  content: string,
) {
  const markdown = ConfigMarkdown.parseOption(content)
  if (!markdown) {
    yield* Effect.logWarning("agent file skipped", { filepath: file.filepath, reason: "markdown" })
    return
  }
  const name =
    typeof markdown.data.name === "string"
      ? markdown.data.name
      : path
          .relative(file.directory, file.filepath)
          .replaceAll("\\", "/")
          .replace(/^(agent|agents|mode|modes)\//, "")
          .replace(/\.md$/, "")
  const body = markdown.content.trim()
  const keys = Object.keys(markdown.data)
  const unsupported = keys.filter((key) => !agentKeys.has(key))
  const legacy = unsupported.length > 0 && !keys.some((key) => nativeKeys.includes(key))
  if (!legacy && unsupported.length > 0)
    yield* Effect.logWarning("ignored unsupported agent fields", { path: file.filepath, fields: unsupported })
  // Native files join a legacy model + variant without sending request/permissions through migration.
  const decoded = legacy
    ? Result.map(
        decodeLegacyAgent({ name, ...markdown.data, prompt: body }, { errors: "all" }),
        ConfigMigrateV1.migrateAgent,
      )
    : decodeAgent({ ...ConfigMarkdown.joinLegacyVariant(markdown.data), system: body }, { errors: "all" })
  if (Result.isFailure(decoded)) {
    yield* Effect.logWarning("agent file skipped", {
      filepath: file.filepath,
      reason: "frontmatter",
      issue: formatIssue(decoded.failure),
    })
    return
  }
  // Native rules may still name the media tools by their old experimental names.
  const permissions = decoded.success.permissions?.map((rule) => ({
    ...rule,
    action: ConfigMigrateV1.renamedTool(rule.action),
  }))
  const agent = permissions ? ConfigAgent.Info.make({ ...decoded.success, permissions }) : decoded.success
  const info = Info.make({
    agents: { [name]: file.primary ? ConfigAgent.Info.make({ ...agent, mode: "primary" }) : agent },
  })
  return new Document({ type: "document", path: AbsolutePath.make(file.filepath), info })
})
