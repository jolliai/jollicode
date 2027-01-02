import { expect } from "bun:test"
import fs from "node:fs/promises"
import { Bus } from "@opencode/core/bus"
import { LocationEvent } from "@opencode/schema/location-event"
import path from "node:path"
import { Context, Effect, Layer, Stream } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Isolation } from "@opencode/core/isolation"
import { Location } from "@opencode/core/location"
import { ProjectTrustTable } from "@opencode/core/project/sql"
import { ProjectTrust } from "@opencode/core/project/trust"
import { AbsolutePath } from "@opencode/core/schema"
import { git, initGit } from "./fixture/git"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const fixture = Effect.fnUntraced(function* () {
  const tmp = yield* tmpdirScoped()
  const directory = AbsolutePath.make(path.join(tmp.path, "project"))
  const file = path.join(directory, "jollicode.json")
  const write = (value: string) => Effect.promise(() => Bun.write(file, value))
  yield* write("{}")
  const context = yield* Layer.build(AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node])))
  const db = Context.get(context, Database.Service)
  const bus = Context.get(context, Bus.Service)
  const events: string[] = []
  yield* bus.subscribe(LocationEvent.ProjectTrustUpdated).pipe(
    Stream.runForEach((event) => Effect.sync(() => events.push(event.type))),
    Effect.forkScoped({ startImmediately: true }),
  )
  const open = (managed = false) =>
    Layer.build(
      AppNodeBuilder.build(LayerNode.group([ProjectTrust.node]), [
        Location.node.replace(Layer.succeed(Location.Service, location({ directory }))),
        Bus.node.replace(Layer.succeed(Bus.Service, bus)),
        Database.node.replace(Layer.succeed(Database.Service, db)),
        Isolation.node.replace(Isolation.testLayer(managed ? ["managed-launcher"] : false)),
        Global.node.replace(Global.layerWith({ home: tmp.path, config: path.join(tmp.path, "config") })),
      ]),
    ).pipe(Effect.map((context) => Context.get(context, ProjectTrust.Service)))
  return { db: db.db, open, write, directory, events, parent: path.join(tmp.path, "jollicode.json") }
})

// Fixed fingerprints from the v1 ProjectTrustContent reader at 584faa86d1, independent of v2's encoder.
const commands = '{"commands":{"check":{"template":"ok"}}}'
const legacy = "d7a66921caba6a1c815a9a7dcc19609f8a3e2ece3bc19cda8ffab5250fe88576"

it.live("an unchanged v1 approval survives restart but cannot override a pin, a v2 decline or revocation", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    yield* project.write(commands)
    const first = yield* project.open()
    const root = yield* first.root
    yield* project.db.insert(ProjectTrustTable).values({ root, fingerprint: legacy, decision: "trusted" }).run()
    const saved = yield* first.inspect
    expect(saved.active).toBe("trusted")
    expect(saved.fingerprint).toStartWith("v2:")
    if (!saved.fingerprint) throw new Error("missing fingerprint")
    const pinned = yield* project.open()
    yield* pinned.load(
      { direct: [], project: [], claude: [], agents: [] },
      {
        projectApproval: { directory: project.directory, fingerprint: legacy },
      },
    )
    expect((yield* pinned.inspect).state).toBe("restricted")
    const managed = yield* project.open(true)
    expect((yield* managed.inspect).active).toBe("restricted")
    const next = yield* project.open()
    expect((yield* next.inspect).active).toBe("trusted")
    yield* next.decide(saved.fingerprint, "declined")
    expect(yield* first.inspect).toMatchObject({ active: "restricted", declined: true })
    yield* next.revoke
    const reopened = yield* project.open()
    expect(yield* reopened.inspect).toMatchObject({ active: "restricted", declined: false })
  }),
)

it.live("a v1 single-file plugin approval stays scoped to its root and does not write a second grant", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    yield* Effect.promise(() => fs.unlink(path.join(project.directory, "jollicode.json")))
    const plugin = path.join(project.directory, ".jollicode/plugins/a.ts")
    yield* Effect.promise(() => Bun.write(plugin, "export default async () => ({})"))
    const first = yield* project.open()
    const root = yield* first.root
    const other = AbsolutePath.make(path.dirname(root))
    const fingerprint = "24a9c12b3350fc4af21b3b158eff9f528e2457f752fb74451116191a33e9a029"
    const approve = (root: AbsolutePath) =>
      project.db.insert(ProjectTrustTable).values({ root, fingerprint, decision: "trusted" }).run()
    yield* approve(other)
    expect((yield* first.inspect).state).toBe("restricted")
    yield* approve(root)
    const next = yield* project.open()
    expect((yield* next.inspect).active).toBe("trusted")
    const rows = yield* project.db.select().from(ProjectTrustTable).all()
    expect(rows.filter((row) => row.root === root).map((row) => row.fingerprint)).toEqual([fingerprint])
    yield* Effect.promise(() => Bun.write(plugin, "export default async () => ({ changed: true })"))
    expect((yield* next.inspect).active).toBe("restricted")
  }),
)

it.live("a v1 dismissal applies to exactly its reviewed content and can be replaced in v2", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    yield* project.write(commands)
    const trust = yield* project.open()
    const root = yield* trust.root
    yield* project.db.insert(ProjectTrustTable).values({ root, fingerprint: legacy, decision: "declined" }).run()
    const report = yield* trust.inspect
    expect(report).toMatchObject({ active: "restricted", declined: true })
    yield* project.write(commands + " ")
    expect(yield* trust.inspect).toMatchObject({ state: "restricted", declined: false })
    yield* project.write(commands)
    if (!report.fingerprint) throw new Error("missing fingerprint")
    yield* trust.decide(report.fingerprint, "trusted")
    const reopened = yield* project.open()
    expect(yield* reopened.inspect).toMatchObject({ active: "trusted", declined: false })
  }),
)

it.live("v1 never authorized a new plugin directory entry point or an unreviewed import", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const trust = yield* project.open()
    const root = yield* trust.root
    const save = (fingerprint: string) =>
      project.db.insert(ProjectTrustTable).values({ root, fingerprint, decision: "trusted" }).run()
    const nested = path.join(project.directory, ".jollicode/plugins/sample/index.ts")
    yield* project.write(commands)
    yield* Effect.promise(() => Bun.write(nested, "export default async () => ({})"))
    yield* save("c50551615a5e8252b5ca2f089d1ce5849b2fd2248b55e738ab99d09a272d6853")
    const expanded = yield* trust.inspect
    expect(expanded.items.some((item) => item.kind === "plugin")).toBe(true)
    expect(expanded.state).toBe("restricted")
    yield* Effect.promise(() => fs.unlink(nested))
    yield* project.write('{"plugins":["./entry.ts"]}')
    yield* Effect.promise(() => Bun.write(path.join(project.directory, "entry.ts"), 'import "./extra.ts"'))
    yield* Effect.promise(() => Bun.write(path.join(project.directory, "extra.ts"), "export {}"))
    yield* save("5a648eca0b69b2f933c43d4761d15cd27824be5bbe96b0e01c04f3c59b5a1ef1")
    expect((yield* trust.inspect).state).toBe("restricted")
  }),
)

it.live("new content needs a decision, stale decisions fail and revoked instances stop running project code", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const first = yield* project.open()
    expect((yield* first.inspect).active).toBe("plain")
    const config = JSON.stringify({ plugins: ["./entry.ts"] })
    yield* project.write(config)
    const changed = yield* first.inspect
    expect(changed.active).toBe("restricted")
    if (!changed.fingerprint) throw new Error("missing project fingerprint")
    yield* project.write(config + " ")
    expect((yield* Effect.flip(first.decide(changed.fingerprint, "trusted")))._tag).toBe("ProjectTrust.Changed")
    const fresh = yield* first.inspect
    if (!fresh.fingerprint) throw new Error("missing project fingerprint")
    yield* first.decide(fresh.fingerprint, "trusted")
    expect((yield* first.inspect).active).toBe("restricted")
    const second = yield* project.open()
    expect((yield* second.inspect).active).toBe("trusted")
    yield* project.write(config)
    expect(yield* second.restricted).toBe(true)
    yield* second.decide(changed.fingerprint, "trusted")
    const third = yield* project.open()
    expect(yield* third.restricted).toBe(false)
    yield* second.revoke
    expect(yield* third.restricted).toBe(true)
    yield* project.write(config + " ")
    expect((yield* third.inspect).state).toBe("restricted")
  }),
)

it.live("a decision restarts what runs unapproved project code or can load more, and nothing else", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const large = path.join(project.directory, ".jollicode", "large")
    const config = (plugin: string) => JSON.stringify({ plugins: [`./${plugin}.ts`] })
    const revoke = Effect.flatMap(project.open(), (other) => other.revoke)
    const decide = Effect.fnUntraced(function* (decision: "trusted" | "declined") {
      const other = yield* project.open()
      yield* other.decide((yield* other.inspect).fingerprint ?? "", decision)
    })
    const loaded = {
      plain: project.write("{}"),
      restricted: project.write(config("first")),
      trusted: project.write(config("first")).pipe(Effect.andThen(decide("trusted"))),
    }
    const changes = {
      nothing: () => Effect.void,
      changed: () => project.write(config("second")),
      "changed and approved": () => project.write(config("second")).pipe(Effect.andThen(decide("trusted"))),
      "changed and changed back": (trust: ProjectTrust.Interface, state: keyof typeof loaded) =>
        project
          .write(config("second"))
          .pipe(
            Effect.andThen(trust.inspect),
            Effect.andThen(project.write(state === "plain" ? "{}" : config("first"))),
          ),
      declined: () => decide("declined"),
      revoked: () => revoke,
      emptied: () => project.write("{}"),
      unreadable: () =>
        Effect.promise(async () => {
          await Bun.write(large, "")
          await fs.truncate(large, 21 * 1024 * 1024)
        }),
      "revoked while unreadable": () => revoke.pipe(Effect.andThen(changes.unreadable())),
    }
    const restarts = {
      plain: ["changed and approved", "changed and changed back"],
      restricted: ["changed and approved", "emptied"],
      trusted: Object.keys(changes).filter((change) => change !== "nothing"),
    }
    for (const state of ["plain", "restricted", "trusted"] as const) {
      const found: string[] = []
      for (const [name, change] of Object.entries(changes)) {
        yield* Effect.promise(() => fs.rm(large, { force: true }))
        yield* revoke
        yield* loaded[state]
        const trust = yield* project.open()
        expect((yield* trust.inspect).active, `${state}, ${name}`).toBe(state)
        yield* change(trust, state)
        if (yield* trust.outdated) found.push(name)
      }
      expect(found, state).toEqual(restarts[state])
    }
  }),
)

it.live("running what was approved keeps the approval when it builds files that Git ignores", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const write = (files: Record<string, string>) =>
      Effect.promise(() =>
        Promise.all(Object.entries(files).map(([file, text]) => Bun.write(path.join(project.directory, file), text))),
      )
    const output = ["dist/x.js", "dist/y.js", "dist/logged.js", "dist/worker.js", "dist/late.js", "dist/app/index.js"]
    const built = (text: string) => write(Object.fromEntries(output.map((file) => [file, text])))
    yield* Effect.promise(() => initGit(project.directory))
    yield* write({
      ".gitignore": "dist/\n",
      ".jollicode/plugins/demo.ts": [
        'import "../../dist/static.js"',
        'execSync("tsc -p .")',
        'execSync("node ./dist/x.js")',
        'spawn("node", ["./dist/y.js"])',
        'exec("mkdir -p logs && node ./dist/logged.js")',
        'new Worker("./dist/worker.js")',
        'await import("../../dist/late.js")',
        'spawn("node", ["./dist/app"])',
        'spawn("node", ["./scripts/run.js"])',
        'spawn("node", ["./dist/kept.js"])',
      ].join("\n"),
      "scripts/run.js": "export {}",
      "dist/kept.js": "export {}",
      "dist/static.js": "export {}",
    })
    yield* Effect.promise(() => git(project.directory, "add", "-f", "dist/kept.js"))
    const first = yield* project.open()
    const report = yield* first.inspect
    if (!report.fingerprint) throw new Error("missing fingerprint")
    yield* first.decide(report.fingerprint, "trusted")
    const trusted = yield* project.open()
    expect(yield* trusted.restricted).toBe(false)

    yield* write({ "dist/app/package.json": '{"main":"index.js"}' })
    yield* built('import "../scripts/other.js"')
    expect(yield* trusted.restricted).toBe(false)
    yield* built("export const next = 1")
    expect((yield* trusted.inspect).fingerprint).toBe(report.fingerprint)

    // What the repository brings still counts, also in the same folder, and so does what loads with the plugin.
    for (const file of ["scripts/run.js", "dist/kept.js", "dist/static.js"]) {
      yield* write({ [file]: "export const changed = 1" })
      expect((yield* first.inspect).fingerprint, file).not.toBe(report.fingerprint)
      yield* write({ [file]: "export {}" })
      expect((yield* first.inspect).fingerprint, file).toBe(report.fingerprint)
    }
    // Where names ignore case, a pull that brings one of these overwrites the file that was built here.
    const blob = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    for (const file of ["dist/x.js", "Dist/x.js", "di\u017ft/x.js", "dist/x\u200d.js", "dist./x.js", "DIST~1/x.js"]) {
      yield* Effect.promise(() =>
        git(project.directory, "update-index", "--add", "--cacheinfo", `100644,${blob},${file}`),
      )
      expect((yield* first.inspect).fingerprint, file).not.toBe(report.fingerprint)
      yield* Effect.promise(() => git(project.directory, "update-index", "--force-remove", file))
      expect((yield* first.inspect).fingerprint, file).toBe(report.fingerprint)
    }
  }),
)

it.live("a submodule's files count without counting what a build writes next to it", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const write = (file: string, text: string) =>
      Effect.promise(() => Bun.write(path.join(project.directory, file), text))
    yield* Effect.promise(() => initGit(project.directory))
    yield* write(".gitignore", "dist/\n")
    yield* write(".jollicode/plugins/demo.ts", 'execSync("node ./dist/x.js"); execSync("node ./vendor/sub/dist/y.js")')
    yield* write("vendor/sub/dist/y.js", "export {}")
    yield* Effect.promise(() =>
      git(project.directory, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/sub`),
    )
    const trust = yield* project.open()
    const before = (yield* trust.inspect).fingerprint
    yield* write("dist/x.js", "export {}")
    expect((yield* trust.inspect).fingerprint).toBe(before!)
    yield* write("vendor/sub/dist/y.js", "export const changed = 1")
    expect((yield* trust.inspect).fingerprint).not.toBe(before)
  }),
)

it.live("an import that a new process resolves to another file needs a new approval", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const write = (files: Record<string, string>) =>
      Effect.promise(() =>
        Promise.all(Object.entries(files).map(([file, text]) => Bun.write(path.join(project.directory, file), text))),
      )
    const paths = (folder: string) => JSON.stringify({ compilerOptions: { paths: { "@/*": ["./gen/*", folder] } } })
    yield* write({
      "tsconfig.json": '{"extends":"./base.json"}',
      "base.json": paths("./src/*"),
      ".jollicode/plugins/demo.ts": 'import "@/foo"; import "../../lib/dep"; import "lib/based"',
      "lib/tsconfig.json": "{}",
      "lib/dep.js": 'import "inner"',
      "src/foo.js": "export {}",
      "other/foo.js": "export {}",
    })
    const trust = yield* project.open()
    const seen = new Set([(yield* trust.inspect).fingerprint])
    // Each of these leaves every file that was approved as it is.
    for (const [file, text] of [
      ["src/foo.tsx", "export {}"],
      ["base.json", paths("./other/*")],
      ["gen/foo.js", "export {}"],
      ["lib/tsconfig.json", '{"compilerOptions":{"baseUrl":"./deep"}}'],
      ["lib/deep/inner.js", "export {}"],
      ["lib/dep.ts", "export {}"],
    ] as const) {
      yield* write({ [file]: text })
      const { fingerprint } = yield* trust.inspect
      expect((yield* trust.inspect).fingerprint, file).toBe(fingerprint!)
      // The new setting leads nowhere yet.
      expect(seen.has(fingerprint), file).toBe(file === "lib/tsconfig.json")
      seen.add(fingerprint)
    }
  }),
)

it.live("a startup fingerprint applies through a linked directory", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    yield* project.write('{"plugins":["./tools/plugin"]}')
    const { fingerprint } = yield* (yield* project.open()).inspect
    if (!fingerprint) throw new Error("missing fingerprint")
    const link = path.join(path.dirname(project.directory), "link")
    yield* Effect.promise(() => fs.symlink(project.directory, link, "junction"))
    const sources = { direct: [], project: [], claude: [], agents: [] }
    const pinned = yield* project.open()
    yield* pinned.load(sources, { projectApproval: { directory: link, fingerprint } })
    const discovered = yield* project.open()
    const stale = { projectApproval: { directory: link, fingerprint: "stale" } }
    yield* discovered.load(sources, stale)
    expect((yield* pinned.inspect).state).toBe("trusted")
    expect((yield* discovered.inspect).state).toBe("restricted")
  }),
)

it.live("failed scans block only the current operation unless the first load failed", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    yield* project.write('{"plugins":["./tools/plugin"]}')
    const first = yield* project.open()
    const report = yield* first.inspect
    if (!report.fingerprint) throw new Error("missing fingerprint")
    yield* first.decide(report.fingerprint, "trusted")
    const trusted = yield* project.open()
    expect(yield* trusted.restricted).toBe(false)
    const file = path.join(project.directory, ".jollicode", "large")
    yield* Effect.promise(async () => {
      await Bun.write(file, "")
      await fs.truncate(file, 21 * 1024 * 1024)
    })
    expect(yield* trusted.restricted).toBe(true)
    expect(yield* trusted.inspect).toMatchObject({ active: "trusted", problem: { reason: "too_large", path: file } })
    const failed = yield* project.open()
    expect(yield* failed.restricted).toBe(true)
    yield* Effect.promise(() => fs.rm(path.dirname(file), { recursive: true }))
    expect(yield* trusted.restricted).toBe(false)
    expect(yield* failed.inspect).toMatchObject({ state: "trusted", active: "restricted" })
  }),
)

it.live("a runtime guard publishes only changes to the open trust report", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const trust = yield* project.open()
    expect(yield* trust.restricted).toBe(false)
    yield* project.write('{"plugins":["./tools/plugin"]}')
    expect(yield* trust.restricted).toBe(true)
    expect(yield* trust.restricted).toBe(true)
    yield* Effect.promise(() => Bun.write(path.join(project.directory, "tools", "plugin", "index.js"), ""))
    expect(yield* trust.restricted).toBe(true)
    yield* trust.inspect
    expect(project.events).toHaveLength(2)
  }),
)

it.live("managed projects cannot acquire trust", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const service = yield* project.open(true)
    expect(yield* service.inspect).toMatchObject({ available: false, active: "restricted" })
    expect((yield* Effect.flip(service.decide("unused", "trusted")))._tag).toBe("ProjectTrust.Unavailable")
    expect((yield* Effect.flip(service.revoke))._tag).toBe("ProjectTrust.Unavailable")
  }),
)

it.live("includes provider packages discovered above the workspace in the approved fingerprint", () =>
  Effect.gen(function* () {
    const project = yield* fixture()
    const contents = JSON.stringify({ providers: { custom: { package: "provider-test" } } })
    yield* Effect.promise(() => Bun.write(project.parent, contents))
    const first = yield* project.open()
    const report = yield* first.inspect
    expect(report.active).toBe("restricted")
    expect(report.items.some((item) => item.detail === "providers")).toBe(true)
    if (!report.fingerprint) throw new Error("missing project fingerprint")
    yield* first.decide(report.fingerprint, "trusted")
    const next = yield* project.open()
    expect((yield* next.inspect).active).toBe("trusted")
    yield* Effect.promise(() => Bun.write(project.parent, contents + " "))
    expect(yield* next.restricted).toBe(true)
  }),
)
