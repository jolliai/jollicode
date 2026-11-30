import { afterAll } from "bun:test"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { ProjectV2 } from "@opencode-ai/core/project"
import { MessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { Effect, ManagedRuntime } from "effect"
import { Session } from "@/session/session"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { MessageID, SessionID } from "@/session/schema"

export async function admissionFixture() {
  const runtime = ManagedRuntime.make(
    LayerNode.compile(LayerNode.group([Database.node, Session.node]), [
      [Database.node, Database.layerFromPath(":memory:")],
    ]),
  )
  afterAll(() => runtime.dispose())
  const { db } = await runtime.runPromise(Database.Service)
  const sessions = await runtime.runPromise(Session.Service)
  const admissions = await runtime.runPromise(sessions.admissions)
  const project = ProjectV2.ID.make("global")
  await Effect.runPromise(
    db
      .insert(ProjectTable)
      .values({ id: project, worktree: AbsolutePath.make("/"), sandboxes: [] })
      .run(),
  )

  const session = (id: SessionID, parentID?: SessionID) =>
    db
      .insert(SessionTable)
      .values({ id, project_id: project, parent_id: parentID, directory: "/", title: id, slug: id, version: "test" })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  const message = (sessionID: SessionID, id: MessageID) =>
    session(sessionID).pipe(
      Effect.andThen(
        db
          .insert(MessageTable)
          .values({
            id,
            session_id: sessionID,
            data: {
              role: "user",
              agent: "build",
              time: { created: 1 },
            },
          })
          .run(),
      ),
      Effect.orDie,
    )
  const admit = (sessionID: SessionID, id: MessageID, origin: MessageID) =>
    message(sessionID, id).pipe(Effect.andThen(admissions.record(sessionID, id, origin)))
  return { sessions, admissions, db, session, message, admit }
}
