import { CourseSkillName } from "@opencode-ai/schema/course-skill-name"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import path from "path"
import { Effect, Layer, Context, Schema } from "effect"
import { NamedError } from "@opencode-ai/core/util/error"
import type { Agent } from "@/agent/agent"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceTrust } from "@/project/instance-trust"
import { Global } from "@opencode-ai/core/global"
import { SkillPlugin } from "@opencode-ai/core/plugin/skill"
import { Permission } from "@/permission"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Confinement } from "@opencode-ai/core/project/confinement"
import { ProjectTrustContent } from "@opencode-ai/core/project/trust-content"
import { Config } from "@/config/config"
import { ConfigPaths } from "@/config/paths"
import { FrontmatterError } from "@opencode-ai/core/v1/config/error"
import { ConfigMarkdown } from "@/config/markdown"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Glob } from "@opencode-ai/core/util/glob"
import { Discovery } from "./discovery"
import { isRecord } from "@/util/record"
import { escapeHtml } from "@/util/html"
import { JolliSkills } from "@opencode-ai/core/jolli/skills"
import { JolliSession } from "@opencode-ai/core/jolli/session"

const CLAUDE_EXTERNAL_DIR = ".claude"
const AGENTS_EXTERNAL_DIR = ".agents"
const EXTERNAL_SKILL_PATTERN = "skills/**/SKILL.md"
const JOLLICODE_SKILL_PATTERN = "{skill,skills}/**/SKILL.md"
const SKILL_PATTERN = "**/SKILL.md"

// Built-in skill that ships with Jolli Code. The model's intuition for what a
// jollicode.json should look like is often wrong, and Jolli Code hard-fails on
// invalid config, so users hit cryptic startup errors. Loading this skill
// when the model is asked to touch Jolli Code's own config files gives it the
// actual schemas instead of guesses.
const CUSTOMIZE_JOLLICODE_SKILL_NAME = SkillPlugin.CustomizeJollicodeName
const CUSTOMIZE_JOLLICODE_SKILL_DESCRIPTION = SkillPlugin.CustomizeJollicodeDescription
const CUSTOMIZE_JOLLICODE_SKILL_BODY = SkillPlugin.CustomizeJollicodeContent

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  location: Schema.String,
  content: Schema.String,
})
export type Info = Schema.Schema.Type<typeof Info>

const Issue = Schema.StructWithRest(
  Schema.Struct({
    message: Schema.String,
    path: Schema.Array(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

function isSkillFrontmatter(data: unknown): data is { name: string; description?: string } {
  return (
    isRecord(data) &&
    typeof data.name === "string" &&
    (data.description === undefined || typeof data.description === "string")
  )
}

export class InvalidError extends Schema.TaggedErrorClass<InvalidError>()("SkillInvalidError", {
  path: Schema.String,
  message: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.Array(Issue)),
}) {}

export class NameMismatchError extends Schema.TaggedErrorClass<NameMismatchError>()("SkillNameMismatchError", {
  path: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Skill.NotFoundError", {
  name: Schema.String,
  available: Schema.Array(Schema.String),
}) {
  override get message() {
    return `Skill "${this.name}" not found. Available skills: ${this.available.join(", ") || "none"}`
  }
}

type State = {
  skills: Record<string, Info>
  dirs: Set<string>
}

type DiscoveryState = {
  matches: string[]
  project: Set<string>
  downloaded: Set<string>
  dirs: string[]
}

type ScanState = {
  matches: Set<string>
  /** The ones of `matches` that the project brings, rather than the user. */
  project: Set<string>
  /** The ones of `matches` that came from a URL in the settings, so that somebody else can change them at any time. */
  downloaded: Set<string>
  dirs: Set<string>
}

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly require: (name: string) => Effect.Effect<Info, NotFoundError>
  readonly all: () => Effect.Effect<Info[]>
  readonly dirs: () => Effect.Effect<string[]>
  /** Whether the opened project brings the skill at this location, rather than the user. */
  readonly fromProject: (location: string) => Effect.Effect<boolean>
  /** Whether the skill at this location was downloaded from a URL in the settings. */
  readonly downloaded: (location: string) => Effect.Effect<boolean>
  readonly available: (agent?: Agent.Info, session?: JolliSkills.Session, refresh?: boolean) => Effect.Effect<Info[]>
}

const add = Effect.fnUntraced(function* (state: State, match: string, events: EventV2Bridge.Service["Service"]) {
  const md = yield* Effect.tryPromise({
    try: () => ConfigMarkdown.parse(match),
    catch: (err) => err,
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (err) {
        const message = FrontmatterError.isInstance(err) ? err.data.message : `Failed to parse skill ${match}`
        const { Session } = yield* Effect.promise(() => import("@/session/session"))
        yield* events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        yield* Effect.logError("failed to load skill", { skill: match, error: err })
        return undefined
      }),
    ),
  )

  if (!md) return

  if (!isSkillFrontmatter(md.data)) return
  if (CourseSkillName.isCourse(md.data.name)) return

  if (state.skills[md.data.name]) {
    yield* Effect.logWarning("duplicate skill name", {
      name: md.data.name,
      existing: state.skills[md.data.name].location,
      duplicate: match,
    })
  }

  state.dirs.add(path.dirname(match))
  state.skills[md.data.name] = {
    name: md.data.name,
    description: md.data.description,
    location: match,
    content: md.content,
  }
})

const scan = Effect.fnUntraced(function* (
  state: ScanState,
  root: string,
  pattern: string,
  opts?: {
    dot?: boolean
    scope?: string
    project?: boolean
    downloaded?: boolean
    resolveProjectPath?: (entry: string) => Effect.Effect<string | undefined>
  },
) {
  const cwd = opts?.resolveProjectPath ? yield* opts.resolveProjectPath(root) : root
  if (!cwd) return
  const matches = yield* Effect.tryPromise({
    try: () =>
      Glob.scan(pattern, {
        cwd,
        absolute: true,
        include: "file",
        symlink: true,
        dot: opts?.dot,
      }),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) => {
      if (!opts?.scope) return Effect.die(error)
      return Effect.logError(`failed to scan ${opts.scope} skills`, { dir: root, error: error }).pipe(
        Effect.as([] as string[]),
      )
    }),
  )

  for (const match of matches) {
    const file = opts?.resolveProjectPath ? yield* opts.resolveProjectPath(match) : match
    if (!file) continue
    if (opts?.project && !state.matches.has(file)) state.project.add(file)
    if (opts?.downloaded) state.downloaded.add(file)
    state.matches.add(file)
    state.dirs.add(path.dirname(file))
  }
})

const discoverSkills = Effect.fnUntraced(function* (
  config: Config.Interface,
  discovery: Discovery.Interface,
  fsys: FSUtil.Interface,
  global: Global.Interface,
  disableExternalSkills: boolean,
  disableClaudeCodeSkills: boolean,
  directory: string,
  worktree: string,
) {
  const state: ScanState = { matches: new Set(), project: new Set(), downloaded: new Set(), dirs: new Set() }
  // Reading the config settles whether the project is trusted, so it comes first.
  const cfg = yield* config.get()
  const additions = yield* config.projectAdditions()
  const root = ConfigPaths.projectRoot({ directory, worktree })
  const projectRoot =
    Flag.JOLLICODE_MANAGED_CLI || Confinement.confines(directory) ? yield* fsys.resolve(root) : undefined
  const resolveProjectPath = projectRoot
    ? (entry: string) => ConfigPaths.resolveProjectPath(fsys, projectRoot, entry)
    : undefined

  const externalDirs: string[] = []
  if (!disableExternalSkills) {
    if (!disableClaudeCodeSkills) externalDirs.push(CLAUDE_EXTERNAL_DIR)
    externalDirs.push(AGENTS_EXTERNAL_DIR)

    for (const dir of externalDirs) {
      const root = path.join(global.home, dir)
      if (!(yield* fsys.isDir(root))) continue
      yield* scan(state, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "global" })
    }

    const upDirs = yield* fsys
      .up({ targets: externalDirs, start: directory, stop: projectRoot ?? worktree })
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))

    const own = yield* Effect.promise(() => ProjectTrustContent.userDirectories(global))
    for (const dir of upDirs) {
      const project = !own.has(yield* fsys.resolve(dir))
      yield* scan(state, dir, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "project", project, resolveProjectPath })
    }
  }

  const configDirs = yield* config.directories()
  const projectDirs = yield* config.projectDirectories()
  for (const dir of configDirs) {
    const local = projectRoot && FSUtil.contains(projectRoot, dir)
    yield* scan(state, dir, JOLLICODE_SKILL_PATTERN, {
      project: projectDirs.includes(dir),
      resolveProjectPath: local ? resolveProjectPath : undefined,
    })
  }

  for (const item of cfg.skills?.paths ?? []) {
    const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
    const dir = path.isAbsolute(expanded) ? expanded : path.join(directory, expanded)
    if (!(yield* fsys.isDir(dir))) {
      yield* Effect.logWarning("skill path not found", { path: dir })
      continue
    }

    yield* scan(state, dir, SKILL_PATTERN, {
      project: additions.skills.has(item) || FSUtil.contains(root, dir),
      resolveProjectPath: path.isAbsolute(expanded) ? undefined : resolveProjectPath,
    })
  }

  if (resolveProjectPath) {
    for (const item of cfg.project_skill_paths ?? []) {
      const dir = yield* resolveProjectPath(path.resolve(directory, item))
      if (dir && (yield* fsys.isDir(dir))) {
        yield* scan(state, dir, SKILL_PATTERN, { project: true, resolveProjectPath })
      }
    }
  }

  for (const url of cfg.skills?.urls ?? []) {
    const pulledDirs = yield* discovery.pull(url)
    for (const dir of pulledDirs) {
      yield* scan(state, dir, SKILL_PATTERN, { project: additions.skills.has(url), downloaded: true })
    }
  }

  return {
    matches: Array.from(state.matches),
    project: state.project,
    downloaded: state.downloaded,
    dirs: Array.from(state.dirs),
  }
})

const loadSkills = Effect.fnUntraced(function* (
  state: State,
  discovered: DiscoveryState,
  events: EventV2Bridge.Service["Service"],
) {
  yield* Effect.forEach(discovered.matches, (match) => add(state, match, events), {
    concurrency: "unbounded",
    discard: true,
  })

  yield* Effect.logInfo("init", { count: Object.keys(state.skills).length })
})

export class Service extends Context.Service<Service, Interface>()("@opencode/Skill") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const discovery = yield* Discovery.Service
    const config = yield* Config.Service
    const events = yield* EventV2Bridge.Service
    const fsys = yield* FSUtil.Service
    const global = yield* Global.Service
    const flags = yield* RuntimeFlags.Service
    const jolli = yield* JolliSession.Service
    const discovered = yield* InstanceTrust.follow(
      Effect.fn("Skill.discovery")(function* (ctx) {
        return yield* discoverSkills(
          config,
          discovery,
          fsys,
          global,
          flags.disableExternalSkills,
          flags.disableClaudeCodeSkills,
          ctx.directory,
          ctx.worktree,
        )
      }),
    )
    const state = yield* InstanceTrust.follow(
      Effect.fn("Skill.state")(function* () {
        const s: State = { skills: {}, dirs: new Set() }
        // Register the built-in skill BEFORE disk discovery so a user-disk
        // skill with the same name can override it.
        s.skills[CUSTOMIZE_JOLLICODE_SKILL_NAME] = {
          name: CUSTOMIZE_JOLLICODE_SKILL_NAME,
          description: CUSTOMIZE_JOLLICODE_SKILL_DESCRIPTION,
          location: "<built-in>",
          content: CUSTOMIZE_JOLLICODE_SKILL_BODY,
        }
        yield* loadSkills(s, yield* discovered, events)
        return s
      }),
    )

    const get = Effect.fn("Skill.get")(function* (name: string) {
      const s = yield* state
      return s.skills[name]
    })

    const require = Effect.fn("Skill.require")(function* (name: string) {
      const s = yield* state
      const info = s.skills[name]
      if (info) return info
      return yield* new NotFoundError({ name, available: Object.keys(s.skills).toSorted() })
    })

    const all = Effect.fn("Skill.all")(function* () {
      const s = yield* state
      return Object.values(s.skills)
    })

    const dirs = Effect.fn("Skill.dirs")(function* () {
      return (yield* discovered).dirs
    })

    const fromProject = Effect.fn("Skill.fromProject")(function* (location: string) {
      return (yield* discovered).project.has(location)
    })

    const downloaded = Effect.fn("Skill.downloaded")(function* (location: string) {
      return (yield* discovered).downloaded.has(location)
    })

    const available = Effect.fn("Skill.available")(function* (
      agent?: Agent.Info,
      session?: JolliSkills.Session,
      refresh = false,
    ) {
      const s = yield* state
      // Shared catalog loading retains this account's warm metadata on transient failures.
      const course = yield* JolliSkills.list(jolli, session, refresh).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Jolli: course skill guidance unavailable", { sessionID: session?.id, error }).pipe(
            Effect.as([]),
          ),
        ),
      )
      const list = [
        ...Object.values(s.skills),
        ...course.map((skill) => ({
          name: skill.toolName,
          description: skill.description || skill.name,
          location: "<course>",
          content: "",
        })),
      ].toSorted((a, b) => a.name.localeCompare(b.name))
      if (!agent) return list
      return list.filter((skill) => Permission.evaluate("skill", skill.name, agent.permission).action !== "deny")
    })

    return Service.of({ get, require, all, dirs, fromProject, downloaded, available })
  }),
)

export function fmt(list: Info[], opts: { verbose: boolean }) {
  const described = list.filter((skill) => skill.description !== undefined)
  if (described.length === 0) return "No skills are currently available."
  if (opts.verbose) {
    return [
      "<available_skills>",
      ...described
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .flatMap((skill) => [
          "  <skill>",
          `    <name>${escapeHtml(skill.name)}</name>`,
          `    <description>${escapeHtml(skill.description!)}</description>`,
          ...(skill.location === "<course>" ? [] : [`    <location>${escapeHtml(skill.location)}</location>`]),
          "  </skill>",
        ]),
      "</available_skills>",
    ].join("\n")
  }

  return [
    "## Available Skills",
    ...described
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((skill) => `- **${skill.name}**: ${skill.description}`),
  ].join("\n")
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    InstanceTrust.node,
    Discovery.node,
    Config.node,
    EventV2Bridge.node,
    FSUtil.node,
    Global.node,
    RuntimeFlags.node,
    JolliSession.node,
  ],
})

export * as Skill from "."
