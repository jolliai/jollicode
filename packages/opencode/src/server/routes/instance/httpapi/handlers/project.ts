import * as InstanceState from "@/effect/instance-state"
import { Project } from "@/project/project"
import { InstanceStore } from "@/project/instance-store"
import { InstanceTrust } from "@/project/instance-trust"
import { TrustEvents } from "@/project/trust-events"
import { TrustInfo } from "@/project/trust-info"
import { SessionRunState } from "@/session/run-state"
import { Flag } from "@opencode-ai/core/flag/flag"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { Effect, Scope } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { ForbiddenError, ProjectNotFoundError, ProjectTrustChangedError, UnknownError } from "../errors"
import { markInstanceForReload } from "../lifecycle"

export const projectHandlers = HttpApiBuilder.group(InstanceHttpApi, "project", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* Project.Service
    const project = yield* ProjectV2.Service
    const store = yield* InstanceStore.Service
    const sessions = yield* SessionRunState.Service
    const trust = yield* ProjectTrust.Service
    const instances = yield* InstanceTrust.Service
    const scope = yield* Scope.Scope

    const list = Effect.fn("ProjectHttpApi.list")(function* () {
      return yield* svc.list()
    })

    const current = Effect.fn("ProjectHttpApi.current")(function* () {
      return (yield* InstanceState.context).project
    })

    const initGit = Effect.fn("ProjectHttpApi.initGit")(function* () {
      const ctx = yield* InstanceState.context
      const next = yield* svc.initGit({ directory: ctx.directory, project: ctx.project })
      if (next.id === ctx.project.id && next.vcs === ctx.project.vcs && next.worktree === ctx.project.worktree)
        return next
      yield* markInstanceForReload(ctx, {
        directory: ctx.directory,
        worktree: ctx.directory,
        project: next,
      })
      return next
    })

    const update = Effect.fn("ProjectHttpApi.update")(function* (ctx: {
      params: { projectID: ProjectV2.ID }
      payload: Project.UpdatePayload
    }) {
      return yield* svc.update({ ...ctx.payload, projectID: ctx.params.projectID }).pipe(
        Effect.catchTag("Project.NotFoundError", (error) =>
          Effect.fail(
            new ProjectNotFoundError({
              projectID: error.projectID,
              message: `Project not found: ${error.projectID}`,
            }),
          ),
        ),
      )
    })

    const directories = Effect.fn("ProjectHttpApi.directories")((ctx: { params: { projectID: ProjectV2.ID } }) =>
      project.directories({ projectID: ctx.params.projectID }),
    )

    const trustInfo = Effect.fn("ProjectHttpApi.trust")(function* () {
      if (Flag.JOLLICODE_MANAGED_CLI) return TrustInfo.managed
      const guard = yield* instances.get()
      const report = yield* trust.inspect(yield* InstanceState.context)
      return TrustInfo.make(guard.state(), report)
    })

    const available = Effect.suspend(() =>
      Flag.JOLLICODE_MANAGED_CLI
        ? Effect.fail(new ForbiddenError({ message: "Projects cannot be trusted in managed mode." }))
        : Effect.void,
    )

    const decideTrust = Effect.fn("ProjectHttpApi.decideTrust")(function* (input: {
      payload: { fingerprint: string; decision: ProjectTrust.Decision }
    }) {
      yield* available
      const ctx = yield* InstanceState.context
      const guard = yield* instances.get()
      const before = yield* trust.inspect(ctx)
      // There is nothing to remember about a project that needs no trust, but one opened as restricted can be reopened.
      const report =
        before.state === "plain" && before.fingerprint === input.payload.fingerprint
          ? before
          : yield* trust.decide({ directory: ctx.directory, worktree: ctx.worktree, ...input.payload }).pipe(
              Effect.catchTags({
                "ProjectTrust.ChangedError": () =>
                  Effect.gen(function* () {
                    return yield* new ProjectTrustChangedError({
                      message: "The project changed while you were deciding.",
                      trust: TrustInfo.make(guard.state(), yield* trust.inspect(ctx)),
                    })
                  }),
                "ProjectTrust.StoreError": () =>
                  Effect.fail(new UnknownError({ message: "Could not save the decision." })),
              }),
            )
      if (input.payload.decision === "declined") yield* guard.check
      const outdated =
        guard.state() !== report.state ||
        (report.state === "trusted" && guard.report().fingerprint !== report.fingerprint)
      if (input.payload.decision === "trusted" && outdated) {
        yield* sessions.quiet(store.reopen(ctx)).pipe(
          Effect.catchCause((cause) => Effect.logWarning("cannot open the project again", { cause })),
          Effect.forkIn(scope),
        )
      }
      yield* TrustEvents.updated(ctx.directory)
      return TrustInfo.make(guard.state(), report)
    })

    const revokeTrust = Effect.fn("ProjectHttpApi.revokeTrust")(function* () {
      yield* available
      const ctx = yield* InstanceState.context
      const guard = yield* instances.get()
      yield* trust
        .revoke(ctx, { decline: true })
        .pipe(
          Effect.catchTag("ProjectTrust.StoreError", () =>
            Effect.fail(new UnknownError({ message: "Could not remove the saved decision." })),
          ),
        )
      yield* TrustEvents.updated(ctx.directory)
      return TrustInfo.make(guard.state(), yield* trust.inspect(ctx))
    })

    return handlers
      .handle("list", list)
      .handle("current", current)
      .handle("initGit", initGit)
      .handle("trust", trustInfo)
      .handle("decideTrust", decideTrust)
      .handle("revokeTrust", revokeTrust)
      .handle("update", update)
      .handle("directories", directories)
  }),
)
