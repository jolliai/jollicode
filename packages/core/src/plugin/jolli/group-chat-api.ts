export * as JolliGroupChatApi from "./group-chat-api.js"

import { Hash } from "@opencode/util/hash"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Jolli } from "@opencode/schema/jolli"
import { addressOf } from "@opencode/jolli/catalog"
import {
  groupChatWebUrl,
  orgScopedId,
  parseGroupChatID,
  parseOrgScopedId,
  sameOrg,
} from "@opencode/jolli/org-scoped-id"
import { Context, Effect, Layer, Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import { JolliAuth } from "./auth.js"
import { JolliApiError } from "./api.js"
import { JolliCredentialLifecycle } from "./credential-lifecycle.js"
import { JolliGroupChatFeed } from "./group-chat-feed.js"
import { JolliGroupChatCache, canReadOffline, offlineCredentialFailure } from "./group-chat-cache.js"
import { JolliHost } from "./host.js"
import { groupChatFailure, sharedSessionFailure } from "./group-chat.js"
import type { AccountIdentity } from "./gateway-auth.js"
import type { CatalogSnapshot } from "./cache.js"

export const make = Effect.fn("JolliGroupChatApi.make")(function* () {
  const feed = yield* JolliGroupChatFeed.Service
  const cache = yield* JolliGroupChatCache.Service
  const auth = yield* JolliAuth.Service
  const host = yield* JolliHost.Service
  const scope = yield* Effect.scope
  const context = yield* Effect.context<never>()
  const run = Effect.runPromiseWith(context)
  const owner = (identity: AccountIdentity) =>
    Hash.sha256(JSON.stringify([identity.source, identity.deployment, identity.tenant, identity.cacheIdentity]))
  const current = (identity: AccountIdentity) =>
    auth.assertCurrent(identity).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
  const belongs = (identity: AccountIdentity) =>
    current(identity).pipe(Effect.map((valid) => (valid ? { owner: owner(identity) } : {})))
  const recover = (error: unknown) =>
    offlineCredentialFailure(error) || (error instanceof JolliApiError && canReadOffline(error.status))
  const quiet = <A>(effect: Effect.Effect<A, unknown>) => effect.pipe(Effect.orElseSucceed(() => undefined))
  const cacheFailure = (cause: unknown) =>
    run(Effect.logWarning("Jolli: the group chat offline copy could not be updated", { cause }))
  const refreshing = new Set<string>()
  const refreshed: { identity?: AccountIdentity; catalog?: ReturnType<typeof listCatalog> } = {}
  const refresh = Effect.fn("JolliGroupChatApi.refreshCatalog")(function* (
    identity: AccountIdentity,
    previous: CatalogSnapshot | undefined,
  ) {
    const key = JSON.stringify([JolliCredentialLifecycle.key(identity), owner(identity)])
    if (refreshing.has(key)) return
    refreshing.add(key)
    yield* Effect.gen(function* () {
      if (!JolliCredentialLifecycle.matches(yield* auth.current(), identity)) return
      const loaded = yield* host.load({ wait: true })
      if (
        !loaded ||
        !JolliCredentialLifecycle.matches(loaded.identity, identity) ||
        !JolliCredentialLifecycle.matches(yield* auth.current(), identity)
      )
        return
      const before = JolliCredentialLifecycle.matches(refreshed.identity, identity)
        ? refreshed.catalog
        : listCatalog(previous)
      const after = listCatalog(loaded.catalog)
      refreshed.identity = identity
      refreshed.catalog = before
      if (!isDeepStrictEqual(before, after)) yield* feed.refreshList(identity)
      refreshed.catalog = after
    }).pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => refreshing.delete(key))))
  })
  const call = (operation: Effect.Effect<Jolli.GroupChatAnswer, unknown>, opened?: Jolli.GroupChatID) =>
    operation.pipe(Effect.catch((error) => Effect.succeed(groupChatFailure(error, opened))))
  const resource = (operation: Parameters<typeof feed.authorized<unknown>>[0]) =>
    call(
      feed
        .authorized(operation)
        .pipe(Effect.map((value) => ({ status: "ok", resource: Schema.decodeUnknownSync(Schema.Json)(value) }))),
    )
  const cachedList = Effect.fn(function* (
    identity: AccountIdentity,
    courses: readonly Pick<Jolli.Course, "id" | "code">[],
    courseId?: string,
  ): Effect.fn.Return<Jolli.GroupChatAnswer, unknown> {
    if (!(yield* current(identity))) return { status: "unreachable" }
    const entries = yield* Effect.tryPromise({ try: () => cache.list(identity.cacheIdentity), catch: (cause) => cause })
    if (!(yield* current(identity))) return { status: "unreachable" }
    return {
      status: "ok",
      source: "cache",
      complete: false,
      enabledCourseIds: [],
      owner: owner(identity),
      chats: entries
        .filter((entry) => !courseId || entry.chat.courseId === courseId)
        .map((entry) => ({
          id: entry.chat.id,
          title: entry.chat.title,
          courseId: entry.chat.courseId,
          courseCode: courses.find((course) => course.id === entry.chat.courseId)?.code ?? "",
          updatedAt: entry.chat.messages.at(-1)?.timestamp ?? new Date(entry.validatedAt).toISOString(),
          participantCount: entry.chat.group.participants.length,
          unreadCount: 0,
          processing: false,
          ownership: entry.chat.access === "reader" ? "shared" : "owned",
        })),
    }
  })
  const cachedGet = Effect.fn(function* (
    identity: AccountIdentity,
    id: Jolli.GroupChatID,
  ): Effect.fn.Return<Jolli.GroupChatAnswer, unknown> {
    const saved = yield* Effect.tryPromise({
      try: () => cache.get(identity.cacheIdentity, id),
      catch: (cause) => cause,
    })
    if (!saved || !(yield* current(identity))) return { status: "unreachable" }
    return { status: "ok", ...saved, source: "cache", owner: owner(identity) }
  })
  return {
    list: (courseId?: string) =>
      call(
        Effect.gen(function* (): Effect.fn.Return<Jolli.GroupChatAnswer, unknown> {
          const identity = yield* auth.current()
          if (!identity) return { status: "signed-out" }
          const snapshot = yield* quiet(host.cached())
          const catalog =
            snapshot && JolliCredentialLifecycle.matches(snapshot.identity, identity) ? snapshot.catalog : undefined
          yield* refresh(identity, catalog).pipe(Effect.forkIn(scope))
          const courses = listCatalog(catalog)?.courses
          return yield* feed
            .authorized(async (request, chat) => {
              const result = await run(chat.listChats(request, courses, courseId))
              await cache
                .reconcile(
                  request.identity,
                  result.chats.map((item) => item.id),
                  result.complete,
                  courseId,
                )
                .catch(cacheFailure)
              return { status: "ok" as const, ...result, ...(await run(belongs(identity))) }
            }, identity)
            .pipe(
              Effect.catch((error) =>
                recover(error) ? cachedList(identity, courses ?? [], courseId) : Effect.fail(error),
              ),
            )
        }),
      ),
    get: (id: Jolli.GroupChatID) =>
      call(
        Effect.gen(function* (): Effect.fn.Return<Jolli.GroupChatAnswer, unknown> {
          const identity = yield* auth.current()
          if (!identity) return { status: "signed-out" }
          const open = () =>
            feed.authorized(async (request, chat) => {
              const version = cache.version(request.identity, id)
              const opened = await run(chat.openChat(request, id, undefined, version))
              const home = await chat.knownGroupHome(request)
              // An unknown home can leave a home course temporarily org-scoped; keep the canonical offline copy.
              const scopedHomeCourse =
                home === undefined ||
                (sameOrg(parseGroupChatID(opened.id).scope, home) &&
                  parseOrgScopedId(opened.courseId)?.org !== undefined)
              if (!scopedHomeCourse && opened.viewerId !== null)
                await cache.put(request.identity, opened, version).catch(cacheFailure)
              if (cache.version(request.identity, id) !== version) return undefined
              await run(feed.access(opened.id, opened.access))
              return {
                status: "ok" as const,
                chat: opened,
                source: "server" as const,
                ...(await run(belongs(identity))),
              }
            }, identity)
          return yield* Effect.gen(function* () {
            const first = yield* open()
            return first ?? (yield* open()) ?? { status: "unreachable" as const }
          }).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (groupChatFailure(error, id).status === "revoked")
                  yield* quiet(
                    Effect.tryPromise({ try: () => cache.remove(identity.cacheIdentity, id), catch: (cause) => cause }),
                  )
                if (recover(error)) return yield* cachedGet(identity, id)
                return yield* Effect.fail(error)
              }),
            ),
          )
        }),
        id,
      ),
    create: (input: Jolli.GroupChatCreate) =>
      call(
        feed.authorized(async (request, chat) => ({
          status: "ok",
          createdId: await run(chat.createChat(request, input)),
        })),
      ),
    /**
     * The group's task chat at a Jolli Code task, made the first time a member opens it, with its page on the gateway.
     * The assignment and task are named as the course-task picker names them, in the course's own org.
     */
    openTask: (courseId: string, assignmentId: string, partId: string) => {
      const course = parseOrgScopedId(courseId)
      const assignment = parseOrgScopedId(assignmentId)
      const part = parseOrgScopedId(partId)
      if (!course || !assignment || !part || !sameOrg(assignment.org, course.org) || !sameOrg(part.org, course.org))
        return Effect.succeed<Jolli.GroupChatAnswer>({ status: "refused", httpStatus: 400, code: "invalid_request" })
      return call(
        feed.authorized(async (request, chat) => {
          const createdId = await run(chat.openTaskChat(request, courseId, assignment.id, part.id))
          return { status: "ok", createdId, createdUrl: groupChatWebUrl(request.origin, createdId) }
        }),
      )
    },
    /**
     * A classmate's session read through a card in a chat, read only and never kept. Not through `call`: a card's
     * session the reader can't read says nothing about the chat itself, so no answer here is `revoked`.
     */
    sharedSession: (id: Jolli.GroupChatID, sharedSessionID: Jolli.SharedSessionID) =>
      feed
        .authorized(async (request, chat) => ({
          status: "ok" as const,
          sharedSession: await run(chat.readSharedSession(request, id, sharedSessionID)),
        }))
        .pipe(Effect.catch((error) => Effect.succeed<Jolli.GroupChatAnswer>(sharedSessionFailure(error)))),
    people: (courseId: string) =>
      call(
        feed.authorized(async (request, chat) => ({ status: "ok", people: await run(chat.people(request, courseId)) })),
      ),
    action: (id: Jolli.GroupChatID, action: Jolli.GroupChatAction) =>
      call(
        feed.authorized(async (request, chat) => {
          await run(chat.performAction(request, id, action))
          return { status: "ok" }
        }),
      ),
    post: (id: Jolli.GroupChatID, body: Jolli.GroupChatPost) =>
      call(feed.sendMessage(id, body).pipe(Effect.as({ status: "ok" }))),
    reference: (body: Jolli.ReferenceRequest) =>
      call(
        feed
          .readReference(body)
          .pipe(Effect.map((value) => ({ status: "ok", resource: Schema.decodeUnknownSync(Schema.Json)(value) }))),
      ),
    features: (id: Jolli.GroupChatID) => resource((request, _chat, resources) => resources.chatFeatures(request, id)),
    materials: (courseId: string) =>
      resource((request, _chat, resources) => resources.chatMaterials(request, courseId)),
    shares: (id: Jolli.GroupChatID) => resource((request, _chat, resources) => resources.chatShares(request, id)),
    changeShare: (id: Jolli.GroupChatID, subject: number | "everyone" | { groupId: number }, remove: boolean) =>
      resource((request, _chat, resources) => resources.changeChatShare(request, id, subject, remove)),
    attachmentStatus: (id: Jolli.GroupChatID, attachmentId: number) =>
      resource((request, _chat, resources) => resources.chatAttachmentStatus(request, id, attachmentId)),
    upload: (id: Jolli.GroupChatID, incoming: Request) =>
      feed.uploadAttachment(id, incoming).pipe(Effect.map((value) => Response.json(value))),
    download: (id: Jolli.GroupChatID, attachmentId: number, filename: string, signal: AbortSignal) =>
      feed.authorized((request, _chat, resources) =>
        resources.downloadChatAttachment(request, id, attachmentId, filename, signal),
      ),
    voice: (
      id: Jolli.GroupChatID,
      incoming: Request,
      operation: "transcription" | "poll" | "read-aloud" | "release",
      requestId?: string,
    ) =>
      Effect.acquireUseRelease(
        Effect.sync(() => incoming.clone()),
        (retry) =>
          Effect.gen(function* () {
            const initial = yield* feed.request()
            // Pin both attempts to the recording's account. Only the request body is replayed; the feed owns renewal.
            const body = { used: false }
            return yield* feed.authorized(async (request, _chat, resources) => {
              const web = body.used ? retry : incoming
              body.used = true
              const response = await resources.voiceRequest(request, id, web, operation, requestId)
              if (response.status !== 401) return response
              await response.body?.cancel()
              throw new JolliApiError({ path: "voice", status: 401, message: "Voice authentication failed" })
            }, initial.identity)
          }),
        (retry) =>
          Effect.sync(() => {
            // A tee's cancellation can wait for its other branch; never hold the response or interruption open.
            void retry.body?.cancel().catch(() => undefined)
          }),
      ).pipe(
        Effect.mapError((error) =>
          Schema.isSchemaError(error) || error instanceof SyntaxError
            ? new JolliApiError({ path: "voice", status: 400, message: "Invalid voice request" })
            : error,
        ),
      ),
  }
})

export type Interface = Effect.Success<ReturnType<typeof make>>
export class Service extends Context.Service<Service, Interface>()("@opencode/JolliGroupChatApi") {}
export const node = makeGlobalNode({
  service: Service,
  layer: Layer.effect(Service, make()),
  deps: [JolliGroupChatFeed.node, JolliGroupChatCache.node, JolliAuth.node, JolliHost.node],
})

function listCatalog(catalog: CatalogSnapshot | undefined) {
  if (!catalog) return undefined
  return {
    home: catalog.home,
    courses: catalog.courses
      .map((item) => ({ id: orgScopedId(addressOf(item, catalog.home), item.id), code: item.code }))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  }
}
