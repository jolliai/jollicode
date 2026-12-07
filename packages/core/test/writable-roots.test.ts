import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import path from "node:path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedPaths } from "@opencode/core/isolation/paths"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/schema/session"
import { SessionTable } from "@opencode/core/session/sql"
import { WritableRoots } from "@opencode/core/writable-roots"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const fixture = Effect.fnUntraced(function* () {
  const temporary = yield* tmpdirScoped()
  const project = path.join(temporary.path, "project")
  const globals = {
    home: path.join(temporary.path, "home"),
    data: path.join(temporary.path, "data"),
    config: path.join(temporary.path, "config"),
    state: path.join(temporary.path, "state"),
    cache: path.join(temporary.path, "cache"),
    tmp: path.join(temporary.path, "tmp"),
  }
  const context = yield* Layer.build(
    AppNodeBuilder.build(
      LayerNode.group([FSUtil.node, Database.node, Global.node, ProtectedPaths.node, Isolation.node]),
      [
        Global.node.replace(Global.layerWith(globals)),
        Database.node.replace(Database.layer({ path: ":memory:" }).pipe(Layer.provide(Global.layerWith(globals)))),
        Isolation.node.replace(Isolation.testLayer(true)),
      ],
    ),
  )
  const fs = Context.get(context, FSUtil.Service)
  const database = Context.get(context, Database.Service)
  const persisted = yield* WritableRoots.persistence.pipe(Effect.provide(context))
  yield* fs.makeDirectory(path.join(project, ".git"), { recursive: true })
  yield* fs.makeDirectory(path.join(project, "sub"))
  const projectID = Project.ID.make("roots-project")
  yield* database.db
    .insert(ProjectTable)
    .values({ id: projectID, worktree: AbsolutePath.make(project), sandboxes: [] })
    .run()
  const load = (directory = path.join(project, "sub"), reportedRoot = "/incorrect/git/top-level") =>
    Layer.build(
      AppNodeBuilder.build(WritableRoots.node, [
        Database.node.replace(Layer.succeed(Database.Service, database)),
        Global.node.replace(Global.layerWith(globals)),
        Isolation.node.replace(Isolation.testLayer(true)),
        Location.node.replace(
          Layer.succeed(Location.Service, {
            directory: AbsolutePath.make(directory),
            project: {
              id: projectID,
              directory: AbsolutePath.make(reportedRoot),
              canonical: AbsolutePath.make(reportedRoot),
            },
          }),
        ),
      ]).pipe(Layer.fresh),
    ).pipe(Effect.map((context) => Context.get(context, WritableRoots.Service)))
  return { project, globals, fs, database, projectID, load, persisted }
})

it.live("pins the filesystem marker parent across reloads and ignores reported git top levels", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const roots = yield* input.load()
    expect(yield* roots.contains(path.join(input.project, "new.txt"))).toBe(true)
    expect(yield* roots.contains(path.join(input.globals.home, "new.txt"))).toBe(false)
    yield* input.fs.remove(path.join(input.project, ".git"), { recursive: true })
    const reloaded = yield* input.load()
    expect(yield* reloaded.roots()).toContain(input.project)
    expect(yield* reloaded.contains(path.join(input.project, "new.txt"))).toBe(true)
  }),
)

it.live("persists a denied Location root when the Git marker cannot be read", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const common = path.join(input.project, ".git", "commondir")
    yield* input.fs.makeDirectory(common)
    expect(yield* (yield* input.load()).contains(path.join(input.project, "file"))).toBe(false)
    yield* input.fs.remove(common, { recursive: true })
    expect(yield* (yield* input.load()).contains(path.join(input.project, "file"))).toBe(false)
  }),
)

it.live("does not adopt gitdir files, external commondir markers or dangerous home roots", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    yield* input.fs.remove(path.join(input.project, ".git"), { recursive: true })
    yield* input.fs.writeFileString(path.join(input.project, ".git"), "gitdir: ../../elsewhere\n")
    expect(yield* (yield* input.load()).contains(path.join(input.project, "file"))).toBe(false)
    const other = path.join(input.project, "other")
    yield* input.fs.makeDirectory(path.join(other, ".git"), { recursive: true })
    yield* input.fs.writeFileString(path.join(other, ".git", "commondir"), "../../../elsewhere\n")
    expect(yield* (yield* input.load(other)).contains(path.join(other, "file"))).toBe(false)
    const home = yield* input.load(input.globals.home)
    expect(yield* home.contains(path.join(input.globals.home, "file"))).toBe(false)
    yield* input.fs.makeDirectory(path.join(input.globals.home, ".local"), { recursive: true })
    const hidden = yield* input.load(path.join(input.globals.home, ".local"))
    expect(yield* hidden.contains(path.join(input.globals.home, ".local", "file"))).toBe(false)
    const application = path.join(input.globals.data, "worktree")
    yield* input.fs.makeDirectory(application, { recursive: true })
    const applicationRoots = yield* input.load(application)
    expect(yield* applicationRoots.contains(path.join(application, "file"))).toBe(false)
  }),
)

it.live("uses the opened directory when the nearest repository is a dotfiles checkout at home", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const opened = path.join(input.globals.home, "projects", "notes")
    yield* input.fs.makeDirectory(path.join(input.globals.home, ".git"), { recursive: true })
    yield* input.fs.makeDirectory(opened, { recursive: true })
    const roots = yield* input.load(opened)
    expect(yield* roots.contains(path.join(opened, "file"))).toBe(true)
    expect(yield* roots.contains(path.join(input.globals.home, "projects", "file"))).toBe(false)
    expect(yield* (yield* input.load(input.globals.home)).contains(path.join(input.globals.home, "file"))).toBe(false)
  }),
)

it.live("keeps a session's original roots after moving and passes them to children and forks", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const sessionID = Session.ID.make("ses_roots_original")
    const childID = Session.ID.make("ses_roots_child")
    const forkID = Session.ID.make("ses_roots_fork")
    yield* input.database.db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: input.projectID,
        directory: AbsolutePath.make(input.project),
        slug: "original",
        version: "test",
      })
      .run()
    const original = yield* input.load()
    yield* input.persisted.created(sessionID, yield* input.persisted.prepare(sessionID, input.project, input.projectID))
    yield* original.pin(sessionID)
    const moved = path.join(input.globals.home, "another-project")
    yield* input.fs.makeDirectory(path.join(moved, ".git"), { recursive: true })
    yield* input.database.db
      .update(SessionTable)
      .set({ directory: AbsolutePath.make(moved) })
      .where(eq(SessionTable.id, sessionID))
      .run()
    yield* input.database.db
      .insert(SessionTable)
      .values([
        {
          id: childID,
          parent_id: sessionID,
          project_id: input.projectID,
          directory: AbsolutePath.make(moved),
          slug: "child",
          version: "test",
        },
        {
          id: forkID,
          source_session_id: sessionID,
          project_id: input.projectID,
          directory: AbsolutePath.make(moved),
          slug: "fork",
          version: "test",
        },
      ])
      .run()
    yield* input.persisted.created(childID)
    yield* input.persisted.created(forkID)
    // SQLite clears the verified source link when the source is deleted; the eager private copy survives.
    yield* input.database.db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run()
    const destination = yield* input.load(moved)
    expect(yield* destination.contains(path.join(moved, "file"))).toBe(true)
    for (const id of [childID, forkID]) {
      expect(yield* destination.contains(path.join(input.project, "file"), id)).toBe(true)
      expect(yield* destination.contains(path.join(moved, "file"), id)).toBe(false)
    }
    const legacyID = Session.ID.make("ses_roots_legacy")
    yield* input.database.db
      .insert(SessionTable)
      .values({
        id: legacyID,
        project_id: input.projectID,
        directory: AbsolutePath.make(moved),
        slug: "legacy",
        version: "test",
      })
      .run()
    expect(yield* destination.contains(path.join(moved, "file"), legacyID)).toBe(false)
  }),
)

it.live("keeps an unresolvable initial boundary ungranted after the directory is repaired", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const sessionID = Session.ID.make("ses_roots_unavailable")
    yield* input.database.db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: input.projectID,
        directory: AbsolutePath.make(input.project),
        slug: "unavailable",
        version: "test",
      })
      .run()
    yield* input.fs.makeDirectory(path.join(input.project, ".git", "commondir"))
    yield* input.persisted.created(sessionID, yield* input.persisted.prepare(sessionID, input.project, input.projectID))
    expect(yield* input.persisted.get(sessionID)).toEqual({ root: null, projectID: input.projectID })
    yield* input.fs.remove(path.join(input.project, ".git", "commondir"), { recursive: true })
    const roots = yield* input.load()
    expect(yield* roots.contains(path.join(input.project, "file"))).toBe(true)
    expect(yield* roots.contains(path.join(input.project, "file"), sessionID)).toBe(false)
  }),
)

it.live("grants only worktrees registered after application creation", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const roots = yield* input.load()
    const created = path.join(input.globals.data, "worktree", "roots", "created")
    const discovered = path.join(input.globals.data, "worktree", "roots", "discovered")
    yield* input.fs.makeDirectory(created, { recursive: true })
    yield* input.fs.makeDirectory(discovered, { recursive: true })
    expect(yield* roots.contains(path.join(created, "file"))).toBe(false)
    yield* WritableRoots.registerWorktree(input.project, created, input.projectID).pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([Database.node, Global.node, Isolation.node, FSUtil.node, ProtectedPaths.node]),
          [
            Database.node.replace(Layer.succeed(Database.Service, input.database)),
            Global.node.replace(Global.layerWith(input.globals)),
            Isolation.node.replace(Isolation.testLayer(true)),
          ],
        ),
      ),
    )
    expect(yield* roots.contains(path.join(created, "file"))).toBe(true)
    expect(yield* roots.contains(path.join(discovered, "file"))).toBe(false)
    yield* WritableRoots.forgetWorktree(input.database, created)
    expect(yield* roots.contains(path.join(created, "file"))).toBe(false)
  }),
)

it.live("replaces the records of a worktree deleted outside the application when its path is reused", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const other = path.join(path.dirname(input.project), "other")
    const reused = path.join(input.globals.data, "worktree", "roots", "reused")
    yield* input.fs.makeDirectory(path.join(other, ".git"), { recursive: true })
    yield* input.fs.makeDirectory(reused, { recursive: true })
    const register = (source: string) =>
      WritableRoots.registerWorktree(source, reused, input.projectID).pipe(
        Effect.provide(
          AppNodeBuilder.build(
            LayerNode.group([Database.node, Global.node, Isolation.node, FSUtil.node, ProtectedPaths.node]),
            [
              Database.node.replace(Layer.succeed(Database.Service, input.database)),
              Global.node.replace(Global.layerWith(input.globals)),
              Isolation.node.replace(Isolation.testLayer(true)),
            ],
          ),
        ),
      )
    yield* register(input.project)
    expect(yield* (yield* input.load()).contains(path.join(reused, "file"))).toBe(true)
    // The first worktree is deleted outside the application, then another source creates one at the same path.
    yield* register(other)
    expect(yield* (yield* input.load()).contains(path.join(reused, "file"))).toBe(false)
    const inside = yield* input.load(reused)
    expect(yield* inside.contains(path.join(other, "file"))).toBe(true)
    expect(yield* inside.contains(path.join(input.project, "file"))).toBe(false)
  }),
)

if (process.platform !== "win32")
  it.live("follows existing and dangling symlinks and never binds a redirected root", () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const roots = yield* input.load()
      yield* input.fs.symlink(path.join(input.globals.home, "missing"), path.join(input.project, "link"))
      expect(yield* roots.contains(path.join(input.project, "link"))).toBe(false)
      expect(yield* roots.contains(path.join(input.project, "link", "file"))).toBe(false)
      yield* input.fs.rename(input.project, `${input.project}-moved`)
      yield* input.fs.symlink(input.globals.home, input.project)
      expect(yield* roots.roots()).not.toContain(input.project)
      expect(yield* roots.contains(path.join(input.project, "file"))).toBe(false)
    }),
  )
