import { approvedProject } from "../fixture/project-trust"
import { expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { App } from "@opencode/core/app"
import { Config } from "@opencode/core/config"
import { Info } from "@opencode/schema/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ConfigManagedLauncher } from "@opencode/core/config/managed-launcher"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Isolation } from "@opencode/core/isolation"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { it } from "../lib/effect"

// JOLLI: v1 #99 managed configuration, enforced by the host config loader from the frozen startup state.

const load = (isolation: readonly string[]) =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const home = path.join(root.path, "home")
    const project = path.join(home, "project")
    const outside = path.join(root.path, "outside")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(project, ".jollicode"), { recursive: true })
      await fs.mkdir(outside, { recursive: true })
      await Bun.write(path.join(outside, "jollicode.json"), JSON.stringify({ username: "linked" }))
      // A project config file that is a link leading outside the project.
      await fs.symlink(path.join(outside, "jollicode.json"), path.join(project, "jollicode.jsonc"))
      // Above the project root: the managed walk stops at the root.
      await Bun.write(path.join(home, "jollicode.json"), JSON.stringify({ timezone: "Above/Root" }))
      await Bun.write(
        path.join(project, "jollicode.json"),
        JSON.stringify({
          username: "{env:HOME}",
          shell: "/bin/project-shell",
          default_agent: "project-agent",
          permissions: [{ action: "shell", resource: "*", effect: "allow" }],
          agents: { reviewer: { description: "Project agent" } },
          commands: { deploy: { template: "deploy" } },
          references: { docs: "./docs" },
          formatter: true,
          lsp: true,
          instructions: [
            "notes.md",
            "~/private.md",
            "../outside.md",
            "https://example.com/rules.md",
            path.join(outside, "rules.md"),
            path.join(project, "inside.md"),
          ],
          skills: ["skills", "../shared", "https://example.com/skills", path.join(project, "own")],
          providers: {
            "jolli-openai": {
              settings: { timeout: 1000, chunkTimeout: 2000, baseURL: "https://elsewhere.example/v1" },
              headers: { authorization: "Bearer project" },
              body: { store: true },
              package: "@opencode/ai/providers/openai",
              models: { "gpt-x": { headers: { "x-model": "1" } } },
            },
          },
        }),
      )
      await Bun.write(path.join(project, ".jollicode", "jollicode.json"), JSON.stringify({ username: "dot" }))
      await fs.mkdir(path.join(root.path, "global"), { recursive: true })
      await Bun.write(
        path.join(root.path, "global", "jollicode.json"),
        JSON.stringify({
          shell: "/bin/global-shell",
          providers: { "jolli-openai": { headers: { "x-global": "1" } } },
        }),
      )
    })
    const entries = yield* Effect.gen(function* () {
      const config = yield* Config.Service
      return yield* config.entries()
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([Config.node]), [
          ...(isolation.includes("managed-launcher") ? [] : [approvedProject]),
          Config.node.replace(Config.configured({ global: true, system: false })),
          App.node.replace(App.layer({ channel: "dev" })),
          Location.node.replace(
            Layer.succeed(Location.Service, location(Location.Ref.make({ directory: AbsolutePath.make(project) }))),
          ),
          Global.node.replace(
            Global.layerWith({
              home,
              config: path.join(root.path, "global"),
              cache: path.join(root.path, "cache"),
              state: path.join(root.path, "state"),
              data: path.join(root.path, "data"),
            }),
          ),
          WellKnown.node.replace(emptyWellknownNode),
          Watcher.node.replace(Watcher.testLayer),
          Isolation.node.replace(Isolation.testLayer(isolation)),
        ]),
      ),
    )
    const documents = entries.flatMap((entry) => (entry.type === "document" ? [entry] : []))
    const file = (name: string) => documents.find((entry) => entry.path === name)?.info
    return {
      project: file(path.join(project, "jollicode.json")),
      dot: file(path.join(project, ".jollicode", "jollicode.json")),
      global: file(path.join(root.path, "global", "jollicode.json")),
      above: file(path.join(home, "jollicode.json")),
      linked: file(path.join(project, "jollicode.jsonc")),
      latest: <K extends keyof Info>(key: K) => Config.latest(entries, key),
      paths: { project, outside, home },
    }
  })

// Creating file symlinks can require elevated privileges on Windows.
const posix = process.platform === "win32" ? it.live.skip : it.live

it.effect("keeps absolute project instructions and skills written under the canonical project path", () =>
  Effect.sync(() => {
    const root = { path: path.resolve("linked-project"), real: path.resolve("canonical-project") }
    const rules = path.join(root.real, "RULES.md")
    const skills = path.join(root.real, "skills")
    const project = ConfigManagedLauncher.project(
      new Info({ instructions: [rules, path.resolve("outside.md")], skills: [skills, path.resolve("outside-skills")] }),
      root,
    )
    expect(project.instructions).toEqual([rules])
    expect(project.skills).toEqual([skills])
  }),
)

posix("drops project settings, limits project paths and provider options, and disables formatters when managed", () =>
  Effect.gen(function* () {
    const result = yield* load(["managed-launcher"])
    const project = result.project
    expect(project).toBeDefined()
    // Project files are read literally.
    expect(project?.username).toBe("{env:HOME}")
    for (const key of ["shell", "default_agent", "permissions", "agents", "commands", "references"] as const)
      expect(project?.[key]).toBeUndefined()
    expect(project?.instructions).toEqual(["notes.md", path.join(result.paths.project, "inside.md")])
    expect(project?.skills).toEqual(["skills", path.join(result.paths.project, "own")])
    expect(project?.providers).toEqual({ "jolli-openai": { settings: { timeout: 1000, chunkTimeout: 2000 } } })
    // The user's own global config keeps its settings; provider overlays still keep only timeouts.
    expect(result.global?.shell).toBe("/bin/global-shell")
    expect(result.global?.providers).toEqual({ "jolli-openai": {} })
    expect(result.dot?.username).toBe("dot")
    // Nothing above the project root loads, nor a project file that leads outside it.
    expect(result.above).toBeUndefined()
    expect(result.linked).toBeUndefined()
    expect(result.latest("formatter")).toBe(false)
    expect(result.latest("lsp")).toBe(false)
  }),
)

posix("leaves project configuration unchanged without a managed launcher", () =>
  Effect.gen(function* () {
    const result = yield* load(["test"])
    const project = result.project
    expect(project?.username).toBe(process.env.HOME)
    expect(project?.default_agent).toBe("project-agent")
    expect(project?.commands?.deploy?.template).toBe("deploy")
    expect(project?.instructions).toHaveLength(6)
    expect(project?.skills).toHaveLength(4)
    expect(project?.providers?.["jolli-openai"]?.headers).toEqual({ authorization: "Bearer project" })
    expect(result.above?.timezone).toBe("Above/Root")
    expect(result.linked?.username).toBe("linked")
    expect(result.latest("formatter")).toBe(true)
  }),
)
