export * as Ripgrep from "./ripgrep.js"

import { Context, Effect, Fiber, Layer, PlatformError, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { Entry, Match } from "@opencode/schema/filesystem"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { BrandEnv } from "@opencode/util/brand-env"
import { collectStream, waitForAbort } from "@opencode/util/process"
import { TextBoundary } from "@opencode/util/text-boundary"
import path from "path"
import type { Environment } from "./environment/index.js"
import { EnvironmentFiles } from "./environment/files.js"
import { ProtectedPaths } from "./isolation/paths.js"
import { NonNegativeInt, PositiveInt, RelativePath } from "./schema.js"
import { RipgrepBinary } from "./ripgrep/binary.js"

/**
 * Small core-owned ripgrep execution adapter. It deliberately exposes raw
 * process-oriented rows, not model text or permission behavior. Search maps
 * these rows into filesystem results; leaf tools own
 * presentation and permission prompts.
 */

const ERROR_BYTES = 8 * 1024
export const MAX_SUBMATCHES = 100
export const MAX_LINE_CHARS = 2_000

// rg reports data that is not valid UTF-8 as base64 `bytes` instead of `text`.
const RawData = Schema.Union([Schema.Struct({ text: Schema.String }), Schema.Struct({ bytes: Schema.String })])

const RawMatch = Schema.Struct({
  type: Schema.Literal("match"),
  data: Schema.Struct({
    path: RawData,
    lines: RawData,
    line_number: PositiveInt,
    absolute_offset: NonNegativeInt,
    submatches: Schema.Array(
      Schema.Struct({
        match: RawData,
        start: NonNegativeInt,
        end: NonNegativeInt,
      }),
    ),
  }),
})
const decodeJsonRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

const rawText = (data: typeof RawData.Type) =>
  "text" in data ? data.text : Buffer.from(data.bytes, "base64").toString("utf8")

// A long line shows the part around its first match, not its start, which may be far from the match.
const around = (text: string, at: number) => {
  const start = Math.max(0, Math.min(at - MAX_LINE_CHARS / 2, text.length - MAX_LINE_CHARS))
  const rest = TextBoundary.tail(text, text.length - start)
  return (
    (start > 0 ? "..." : "") + TextBoundary.head(rest, MAX_LINE_CHARS) + (rest.length > MAX_LINE_CHARS ? "..." : "")
  )
}

// rg reports a match's start as a byte offset into the line, which is also its index when the line is ASCII.
const preview = (data: typeof RawData.Type, match = 0) => {
  if ("text" in data)
    return data.text.length <= MAX_LINE_CHARS
      ? data.text
      : around(
          data.text,
          Buffer.byteLength(data.text) === data.text.length
            ? match
            : new TextEncoder().encodeInto(data.text, new Uint8Array(match)).read,
        )
  const bytes = Buffer.from(data.bytes, "base64")
  const text = bytes.toString("utf8")
  return text.length <= MAX_LINE_CHARS ? text : around(text, bytes.subarray(0, match).toString("utf8").length)
}

export class Error extends Schema.TaggedError<Error>()("Ripgrep.Error", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class InvalidGlobError extends Error {}

export class InvalidPatternError extends Schema.TaggedError<InvalidPatternError>()("Ripgrep.InvalidPatternError", {
  pattern: Schema.String,
  message: Schema.String,
}) {}

export interface FindInput {
  readonly environment: Environment.Interface
  readonly cwd: string
  readonly pattern: string
  readonly limit: number
  readonly exclude?: readonly string[]
  readonly hidden?: boolean
  readonly follow?: boolean
  readonly signal?: AbortSignal
  readonly onEntry?: (entry: Entry) => Effect.Effect<void>
}

export interface GlobInput {
  readonly environment: Environment.Interface
  readonly cwd: string
  readonly pattern: string
  readonly limit: number
  readonly hidden?: boolean
  readonly follow?: boolean
  readonly signal?: AbortSignal
}

export interface GrepInput {
  readonly environment: Environment.Interface
  readonly cwd: string
  readonly pattern: string
  readonly file?: string
  readonly include?: string
  readonly literal?: boolean
  readonly caseSensitive?: boolean
  readonly limit: number
  readonly signal?: AbortSignal
}

export interface Interface {
  readonly find: (input: FindInput) => Effect.Effect<readonly Entry[], Error>
  readonly glob: (input: GlobInput) => Effect.Effect<readonly Entry[], Error>
  readonly grep: (input: GrepInput) => Effect.Effect<readonly Match[], Error | InvalidPatternError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Ripgrep") {}

const failure = (message: string, cause?: unknown) => new Error({ message, cause })

const normalizePath = (value: string) =>
  value
    .replace(/^(?:\.[\\/])+/u, "")
    .replace(/^[\\/]+/u, "")
    .replaceAll("\\", "/")

const isInvalidPattern = (stderr: string) =>
  stderr.includes("regex parse error") || stderr.includes("error parsing regex")

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const binary = yield* RipgrepBinary.Service
    const paths = yield* ProtectedPaths.Service

    const execute = <A, B>(input: {
      readonly environment: Environment.Interface
      readonly cwd: string
      readonly args: string[]
      readonly limit: number
      readonly signal?: AbortSignal
      readonly parse: (line: string) => Effect.Effect<A | undefined, Error>
      readonly pattern?: string
      readonly file?: string
      // Content already flows through a verified handle stream, so its path needs no second policy pass.
      readonly stdin?: ReturnType<typeof EnvironmentFiles.stream>
      readonly path: (item: A) => string
      // Turns each surviving row into results lazily, so the result limit also stops the rows feeding it.
      readonly expand: <E>(rows: Stream.Stream<A, E>) => Stream.Stream<B, E | Error | InvalidPatternError>
      readonly onItem?: (item: B) => Effect.Effect<void>
    }) => {
      const protect = input.environment.local && !input.stdin
      const program = Effect.scoped(
        Effect.gen(function* () {
          if (protect) yield* paths.assert(path.resolve(input.cwd, input.file ?? "."), "read")
          const excludes = protect ? yield* paths.excludes(input.cwd) : []
          // Security excludes must follow positive includes and precede rg's positional arguments.
          const boundary = input.args.includes("--") ? input.args.indexOf("--") : input.args.length - 1
          const args = [
            ...input.args.slice(0, boundary),
            ...excludes.map((pattern) => `--glob=!${pattern}`),
            ...input.args.slice(boundary),
          ]
          const command = !input.environment.rg
            ? yield* failure(`Search is not available on ${input.environment.id} yet.`)
            : input.environment.local
              ? yield* binary.filepath
              : yield* input.environment.rg.pipe(
                  Effect.mapError((cause) => failure(`Unable to resolve ripgrep on ${input.environment.id}`, cause)),
                )
          const handle = yield* input.environment.spawner.spawn(
            ChildProcess.make(command, args, {
              cwd: input.cwd,
              env: input.environment.local ? BrandEnv.childEnv() : undefined,
              extendEnv: !input.environment.local,
              stdin: input.stdin ? "pipe" : "ignore",
            }),
          )
          const stderrFiber = yield* collectStream(handle.stderr, ERROR_BYTES).pipe(
            Effect.map((output) => output.buffer.toString("utf8")),
            Effect.forkScoped,
          )
          const stdinFiber = input.stdin
            ? yield* input.stdin.pipe(
                Stream.mapError((cause) => failure("Unable to read a search candidate", cause)),
                Stream.run(handle.stdin),
                // rg may reject a regex or stop on binary data before consuming stdin.
                Effect.catchIf(
                  (cause) =>
                    cause instanceof PlatformError.PlatformError &&
                    typeof cause.reason.cause === "object" &&
                    cause.reason.cause !== null &&
                    "code" in cause.reason.cause &&
                    cause.reason.cause.code === "EPIPE",
                  () => Effect.void,
                ),
                Effect.forkScoped,
              )
            : undefined
          const inputFailure = stdinFiber ? Fiber.join(stdinFiber).pipe(Effect.andThen(Effect.never)) : Effect.never
          let observed = 0
          const visible = Stream.decodeText(handle.stdout).pipe(
            Stream.splitLines,
            Stream.filter((line) => line.length > 0),
            Stream.mapEffect(input.parse),
            Stream.filter((row): row is A => row !== undefined),
            // Classify rows concurrently; the stream still emits them in rg's order.
            Stream.mapEffect(
              (row) =>
                protect
                  ? paths
                      .classify(path.resolve(input.cwd, input.path(row)))
                      .pipe(Effect.map((kind) => (kind === "secret" ? undefined : row)))
                  : Effect.succeed(row),
              { concurrency: 16 },
            ),
            Stream.filter((row): row is A => row !== undefined),
          )
          const rows = yield* input.expand(visible).pipe(
            Stream.tap((row) => {
              if (!input.onItem || observed++ >= input.limit) return Effect.void
              return input.onItem(row)
            }),
            Stream.take(input.limit + 1),
            Stream.runCollect,
            Effect.raceFirst(inputFailure),
          )
          const truncated = rows.length > input.limit
          if (truncated) return rows.slice(0, input.limit)

          const code = yield* handle.exitCode.pipe(Effect.raceFirst(inputFailure))
          const stderr = yield* Fiber.join(stderrFiber)
          if (stdinFiber) yield* Fiber.join(stdinFiber)
          if (code === 2) {
            // rg 13 omits the program name. Ignore-file diagnostics start with a path and line number.
            const prefix = /^(?:rg: )?error parsing glob /.exec(stderr)
            if (prefix) return yield* new InvalidGlobError({ message: stderr.slice(prefix[0].length).trimEnd() })
          }
          if (input.pattern && code === 2 && isInvalidPattern(stderr)) {
            return yield* new InvalidPatternError({ pattern: input.pattern, message: stderr.trim() })
          }
          if (code !== 0 && code !== 1 && code !== 2) {
            return yield* failure(stderr.trim() || `ripgrep failed with code ${code}`)
          }
          return code === 1 ? [] : rows
        }),
      )
      const abortable = input.signal ? program.pipe(Effect.raceFirst(waitForAbort(input.signal))) : program
      return abortable.pipe(
        Effect.mapError((cause) =>
          cause instanceof Error || cause instanceof InvalidPatternError
            ? cause
            : failure("ripgrep execution failed", cause),
        ),
      )
    }

    const run = <A>(input: Omit<Parameters<typeof execute<A, A>>[0], "expand">) =>
      execute({ ...input, expand: (rows) => rows })

    const parseMatch = (line: string, file?: string) =>
      decodeJsonRecord(line).pipe(
        Effect.mapError((cause) => failure("Invalid ripgrep JSON output", cause)),
        Effect.flatMap((json) => {
          if (!json || typeof json !== "object" || !("type" in json) || json.type !== "match") return Effect.undefined
          return Schema.decodeUnknownEffect(RawMatch)(json).pipe(
            Effect.map((match) => ({
              ...match.data,
              lines: { text: preview(match.data.lines, match.data.submatches[0]?.start) },
              path: { text: file ?? normalizePath(rawText(match.data.path)) },
              submatches: match.data.submatches.slice(0, MAX_SUBMATCHES).map((submatch) => ({
                ...submatch,
                match: { text: rawText(submatch.match) },
              })),
            })),
            Effect.mapError((cause) => failure("Invalid ripgrep match output", cause)),
          )
        }),
      )

    return Service.of({
      glob: (input) =>
        run<string>({
          environment: input.environment,
          cwd: input.cwd,
          limit: input.limit,
          signal: input.signal,
          args: [
            "--no-config",
            "--files",
            ...(input.hidden ? ["--hidden"] : []),
            ...(input.follow ? ["--follow"] : []),
            `--glob=${input.pattern}`,
            // Positive globs override rg's hidden-file filter; exclude before applying the result limit.
            ...(input.hidden ? [] : ["--glob=!**/.*"]),
            "--glob=!**/.git/**",
            ".",
          ],
          parse: (line) => Effect.succeed(normalizePath(line)),
          path: (row) => row,
        }).pipe(
          Effect.map((result) =>
            result.map((relative) =>
              Entry.make({
                path: RelativePath.make(relative),
                type: "file",
              }),
            ),
          ),
          Effect.catchTag("Ripgrep.InvalidPatternError", (cause) => Effect.fail(failure(cause.message, cause))),
        ),
      find: (input) =>
        run<Entry>({
          environment: input.environment,
          cwd: input.cwd,
          limit: input.limit,
          signal: input.signal,
          args: [
            "--no-config",
            "--files",
            ...(input.hidden ? ["--hidden"] : []),
            ...(input.follow ? ["--follow"] : []),
            ...(input.pattern === "*" ? [] : [`--glob=${input.pattern}`]),
            ...(input.exclude ?? []).map((pattern) => `--glob=!${pattern}`),
            "--glob=!**/.git/**",
            ".",
          ],
          parse: (line) => {
            const relative = normalizePath(line)
            return Effect.succeed(
              Entry.make({
                path: RelativePath.make(relative),
                type: "file",
              }),
            )
          },
          onItem: input.onEntry,
          path: (row) => row.path,
        }).pipe(Effect.catchTag("Ripgrep.InvalidPatternError", (cause) => Effect.fail(failure(cause.message, cause)))),
      grep: (input) => {
        const isolated = input.environment.local && paths.active()
        const search = (file?: string) =>
          run({
            ...input,
            file: isolated ? file : input.file,
            limit: isolated ? input.limit + 1 : input.limit,
            stdin: isolated
              ? file
                ? EnvironmentFiles.stream(
                    input.environment.files,
                    path.isAbsolute(file) ? file : `${input.cwd}${path.sep}${file}`,
                  ).pipe(
                    // Like rg's --no-messages, skip a candidate removed after listing or unreadable to this user.
                    // A failed identity or policy check still fails the whole search.
                    Stream.catchIf(
                      (error) =>
                        error._tag === "Environment.NotFound" ||
                        (error._tag === "Environment.Failed" &&
                          typeof error.cause === "object" &&
                          error.cause !== null &&
                          "code" in error.cause &&
                          (error.cause.code === "EACCES" || error.cause.code === "EPERM")),
                      () => Stream.empty,
                    ),
                  )
                : Stream.empty
              : undefined,
            args: [
              "--no-config",
              "--json",
              "--hidden",
              "--no-messages",
              ...(input.literal ? ["--fixed-strings"] : []),
              ...(input.caseSensitive === false ? ["--ignore-case"] : []),
              ...(!isolated && input.include ? [`--glob=${input.include}`] : []),
              "--glob=!**/.git/**",
              "--",
              input.pattern,
              isolated ? "-" : (input.file ?? "."),
            ],
            parse: (line) => parseMatch(line, isolated ? file : undefined),
            path: (row) => row.path.text,
          })
        const result = isolated
          ? Effect.gen(function* () {
              if (!input.environment.files.stream)
                return yield* failure("Verified file streaming is unavailable in this environment.")
              let listed = 0
              // rg only enumerates names. Every content read is owned by the environment's verified handle stream.
              // Names feed the searches as rg lists them, so reaching the limit stops the listing too.
              const matches = yield* execute({
                ...input,
                args: [
                  "--no-config",
                  "--files",
                  "--hidden",
                  "--no-messages",
                  ...(input.include ? [`--glob=${input.include}`] : []),
                  "--glob=!**/.git/**",
                  "--",
                  input.file ?? ".",
                ],
                parse: (line) =>
                  Effect.succeed(normalizePath(path.isAbsolute(line) ? path.relative(input.cwd, line) : line)),
                path: (file) => file,
                // One rg per verified stream; overlap them in listing order, opening at most `limit` ahead.
                expand: (files) =>
                  files.pipe(
                    Stream.tap(() => Effect.sync(() => listed++)),
                    Stream.mapEffect((file) => search(file), { concurrency: Math.max(1, Math.min(8, input.limit)) }),
                    Stream.flatMap((rows) => Stream.fromIterable(rows)),
                  ),
              })
              // Every per-file search already checked the regex; validate it once when no file was listed.
              if (listed === 0) return yield* search()
              return matches
            })
          : search()
        return result.pipe(
          Effect.map((result) =>
            result.map((match) =>
              Match.make({
                entry: Entry.make({
                  path: RelativePath.make(match.path.text),
                  type: "file",
                }),
                line: match.line_number,
                offset: match.absolute_offset,
                text: match.lines.text,
                submatches: match.submatches.map((submatch) => ({
                  text: submatch.match.text,
                  start: submatch.start,
                  end: submatch.end,
                })),
              }),
            ),
          ),
        )
      },
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [RipgrepBinary.node, ProtectedPaths.node] })
