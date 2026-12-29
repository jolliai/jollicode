export * as FileWrite from "./file-write.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { FileDiff } from "@opencode/schema/file-diff"
import { Bom } from "@opencode/util/bom"
import { Context, Effect, Layer } from "effect"
import { Environment } from "./environment/index.js"
import { FileAccess } from "./file-access.js"
import { FileMutation } from "./file-mutation.js"
import { Formatter } from "./formatter.js"
import { Permission } from "./permission.js"
import { ProtectedPaths } from "./isolation/paths.js"
import { ProtectedFile } from "./isolation/file.js"
import type { SessionErrors } from "./session/error.js"
import { fileDiff } from "./tool/plugin/file-diff.js"

export interface WriteInput {
  readonly path: string
  readonly content: string
}

export interface Written extends FileMutation.TextWriteResult {
  /** The file text after a formatter ran on it. */
  readonly formatted?: string
}

export interface Interface {
  /** Pin a target before approval, refusing subsequent changes to its canonical path. */
  readonly check: (target: FileAccess.Target) => Effect.Effect<string, Environment.Failed>
  /** Bind content I/O to prepared targets. Path-based removal and rename still require a fresh check. */
  readonly withBoundary: (
    targets: readonly FileAccess.Target[],
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Environment.Failed, R>
  /** Resolve a file to write and obtain external-directory approval. */
  readonly target: (
    file: string,
    context: FileAccess.Invocation,
  ) => Effect.Effect<FileAccess.Target, Environment.Failed | Permission.Error | SessionErrors.NotFoundError>
  /** Request edit approval for a resolved target, showing the change when it is known. */
  readonly authorize: (
    target: FileAccess.Target,
    context: FileAccess.Invocation,
    preview?: FileDiff.Info,
  ) => Effect.Effect<void, Environment.Failed | Permission.Error | SessionErrors.NotFoundError>
  /** Write approved text, keeping an existing UTF-8 BOM, then format the file. */
  readonly commit: (
    target: FileAccess.Target,
    content: string,
  ) => Effect.Effect<Written, Environment.NotFound | Environment.WrongKind | Environment.Failed>
  /** Resolve, approve, write and format a whole file. */
  readonly write: (
    input: WriteInput,
    context: FileAccess.Invocation,
  ) => Effect.Effect<
    Written,
    Environment.NotFound | Environment.WrongKind | Environment.Failed | Permission.Error | SessionErrors.NotFoundError
  >
}

export class Service extends Context.Service<Service, Interface>()("@opencode/FileWrite") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
    const fileMutation = yield* FileMutation.Service
    const formatter = yield* Formatter.Service
    const permission = yield* Permission.Service
    const paths = yield* ProtectedPaths.Service
    const pinned = new WeakMap<FileAccess.Target, string>()
    const check = Effect.fn("FileWrite.check")(function* (target: FileAccess.Target) {
      if (!target.environment.local) return target.absolute
      yield* paths
        .assert(target.absolute, "write")
        .pipe(Effect.mapError((cause) => new Environment.Failed({ path: target.absolute, cause })))
      const canonical = yield* paths
        .canonical(target.absolute, "write")
        .pipe(Effect.mapError((cause) => new Environment.Failed({ path: target.absolute, cause })))
      const previous = pinned.get(target) ?? target.disk?.absolute
      if (previous !== undefined && !(yield* ProtectedFile.sameDestination(previous, canonical)))
        return yield* new Environment.Failed({
          path: target.absolute,
          cause: new Error("The write target changed after it was prepared."),
        })
      if (previous === undefined) pinned.set(target, canonical)
      return previous ?? canonical
    })
    const withBoundary: Interface["withBoundary"] = (targets) => (effect) =>
      Effect.gen(function* () {
        if (!paths.active()) return yield* effect
        const expected = new Map(yield* ProtectedFile.Expected)
        for (const target of targets) {
          if (!target.environment.local) continue
          const canonical = yield* check(target)
          const previous = expected.get(target.absolute)
          if (previous !== undefined && previous !== canonical)
            return yield* new Environment.Failed({
              path: target.absolute,
              cause: new Error("The write target conflicts with an existing boundary."),
            })
          expected.set(target.absolute, canonical)
        }
        return yield* effect.pipe(Effect.provideService(ProtectedFile.Expected, expected))
      })

    const target = Effect.fn("FileWrite.target")(function* (file: string, context: FileAccess.Invocation) {
      const target = yield* access.resolve({ path: file, kind: "file" }, "write")
      yield* check(target)
      yield* access.authorizeExternal([target], context).pipe(withBoundary([target]))
      return target
    })

    const authorize = Effect.fn("FileWrite.authorize")(function* (
      target: FileAccess.Target,
      context: FileAccess.Invocation,
      preview?: FileDiff.Info,
    ) {
      return yield* Effect.gen(function* () {
        const canonical = yield* check(target)
        yield* permission.assert({
          action: "edit",
          resources: FileAccess.editResources(target),
          paths: target.environment.local ? [canonical] : undefined,
          save: [FileAccess.always(target)],
          metadata: preview ? { files: [preview] } : undefined,
          ...Permission.invocation(context),
        })
      }).pipe(withBoundary([target]))
    })

    const commit = Effect.fn("FileWrite.commit")(function* (target: FileAccess.Target, content: string) {
      return yield* Effect.gen(function* () {
        if (!paths.active()) yield* check(target)
        const written = yield* fileMutation.writeTextPreservingBom({ target, content })
        if (!(yield* formatter.file(target))) return written
        return {
          ...written,
          formatted: yield* FileMutation.syncTextBom(target.environment.files, target.absolute, written.bom),
        } satisfies Written
      }).pipe(withBoundary([target]))
    })

    const write = Effect.fn("FileWrite.write")(function* (input: WriteInput, context: FileAccess.Invocation) {
      const resolved = yield* target(input.path, context)
      return yield* Effect.gen(function* () {
        const current = yield* FileMutation.readOptionalText(resolved.environment.files, resolved.absolute)
        yield* authorize(
          resolved,
          context,
          fileDiff(
            resolved.resource,
            current?.text ?? "",
            Bom.split(input.content).text,
            current ? "modified" : "added",
          ),
        )
        return yield* commit(resolved, input.content)
      }).pipe(withBoundary([resolved]))
    })

    return Service.of({ check, withBoundary, target, authorize, commit, write })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FileAccess.node, FileMutation.node, Formatter.node, Permission.node, ProtectedPaths.node],
})
