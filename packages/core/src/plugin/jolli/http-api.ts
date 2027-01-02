export * as JolliApi from "./http-api.js"

import { projectCatalog, today } from "@opencode/jolli/catalog"
import { viewerFromToken } from "@opencode/jolli/identity"
import { orgScopedId, parseCourseBinding } from "@opencode/jolli/org-scoped-id"
import { windowPhase } from "@opencode/jolli/lookup"
import { classSizeOf, projectMembers, projectReaders, refusalOf, WRITABLE_ACCESS } from "@opencode/jolli/share"
import { Jolli } from "@opencode/schema/jolli"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, Data, Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Credential } from "../../credential.js"
import { Isolation } from "../../isolation.js"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { KV } from "../../kv.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { Session } from "../../session.js"
import { SessionStore } from "../../session/store.js"
import { InvalidListCursorError } from "../../session/error.js"
import { Database } from "../../database/database.js"
import { JolliCourseSessions } from "./course-sessions.js"
import { JolliAccountMemory } from "./account-memory.js"
import {
  fetchConversationShares,
  fetchConversationVisibility,
  fetchCourseMembers,
  failureOf,
  JolliApiError,
  openConversation,
  shareConversation,
  unshareConversation,
} from "./api.js"
import type { ConversationVisibility } from "@opencode/jolli/gateway-wire"
import { JolliAuth } from "./auth.js"
import { JolliCourseOwner } from "./course-owner.js"
import { JolliCourseRequest } from "./course-request.js"
import { JolliCourseSessionClaim } from "./course-session-claim.js"
import { JolliCredentialIdentity } from "./credential-identity.js"
import { developerCredential } from "./environment.js"
import { JolliHost } from "./host.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliSessionOpen } from "./session-open.js"

export class InvalidRequest extends Data.TaggedError("JolliApi.InvalidRequest")<{
  readonly message: string
}> {}

export type StartInput = Omit<Jolli.StartPayload, "location"> & { readonly location: Location.Ref }
export type ShareInput = {
  readonly sessionID: Session.ID
  readonly operation: "get" | "readers" | "add" | "remove"
  readonly subject?: Jolli.ShareSubject
}

export class Service extends Context.Service<
  Service,
  {
    readonly catalog: (input?: { readonly fresh?: boolean }) => Effect.Effect<Jolli.Catalog>
    readonly start: (input: StartInput) => Effect.Effect<Jolli.StartResult, InvalidRequest>
    readonly state: (sessionID: Session.ID) => Effect.Effect<Jolli.SessionState>
    readonly share: (input: ShareInput) => Effect.Effect<Jolli.SessionShare>
    /** One course's root sessions, newest first; see `JolliCourseSessions.list`. */
    readonly sessions: (
      input: JolliCourseSessions.Input,
    ) => Effect.Effect<{ readonly data: Session.Info[]; readonly next?: string }, InvalidListCursorError>
  }
>()("@opencode/JolliApi") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* JolliAuth.Service
    const host = yield* JolliHost.Service
    const memory = yield* JolliAccountMemory.Service
    const credentials = yield* Credential.Service
    const isolation = yield* Isolation.Service
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const database = yield* Database.Service
    const owners = yield* JolliCourseOwner.Service
    const kv = yield* KV.Service
    const http = yield* HttpClient.HttpClient
    const locks = yield* KeyedMutex.make<Session.ID>()
    const gateway = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      effect.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      )
    const display = Effect.gen(function* () {
      const identity = yield* auth.current()
      if (!identity) return undefined
      const credential =
        identity.connection.type === "credential" ? yield* credentials.get(identity.connection.id) : undefined
      const metadata = JolliCredentialIdentity.metadata(credential?.value)
      const token =
        credential?.value.type === "oauth" ? credential.value.access : developerCredential(process.env)?.token
      return {
        identity,
        viewer: token ? viewerFromToken(token) : undefined,
        account: metadata?.subject ?? metadata?.email,
      }
    })
    const shareAnswer = (status: Jolli.ShareStatus): Jolli.SessionShare => ({
      status,
      courseId: null,
      courseCode: null,
      readers: [],
      members: [],
      classSize: 0,
      roster: "unavailable",
    })

    return Service.of({
      catalog: Effect.fn("JolliApi.catalog")(function* (input) {
        const current = yield* display
        const empty: Jolli.Catalog = { status: "unreachable", courses: [], assistants: [], modelTiers: {} }
        if (!current) return empty
        const identity = {
          ...(current.viewer ? { viewer: current.viewer } : {}),
          ...(current.account ? { account: current.account } : {}),
        }
        return yield* Effect.gen(function* () {
          const loaded = yield* host.load(input)
          yield* auth.assertCurrent(current.identity)
          if (!loaded?.catalog) return { ...empty, ...identity }
          return {
            ...memory.closedAssistants.apply(
              projectCatalog(loaded.catalog, today(new Date(yield* Clock.currentTimeMillis))),
            ),
            ...identity,
          }
        }).pipe(
          Effect.catch(() =>
            auth.assertCurrent(current.identity).pipe(
              Effect.as({ ...empty, ...identity }),
              Effect.orElseSucceed(() => empty),
            ),
          ),
        )
      }),
      state: Effect.fn("JolliApi.state")(function* (id) {
        const session = yield* store.get(id)
        if (!session) return { opened: false }
        const record = yield* JolliSessionOpen.read(kv, session)
        if (record === undefined) return { opened: false }
        const owner = yield* kv.get(JolliCourseOwner.key(id))
        if (owner !== undefined) {
          const identity = yield* auth.current()
          if (!identity || owner !== JolliCourseOwner.fingerprint(identity)) return { opened: false }
        }
        return { opened: true, ...(record.text === undefined ? {} : { opener: record.text }) }
      }),
      start: Effect.fn("JolliApi.start")(function* (input) {
        if (!isolation.active()) {
          yield* isolation.requireOnRestart
          return yield* new InvalidRequest({ message: Isolation.restartMessage })
        }
        const target = parseCourseBinding(input)
        if (!target) return yield* new InvalidRequest({ message: "Invalid Jolli course or assistant ID" })
        const id = input.id ?? Session.ID.create()
        return yield* locks.withLock(id)(
          Effect.gen(function* () {
            const existing = yield* store.get(id)
            const binding = existing ? yield* JolliSessionBinding.read(store, id) : undefined
            const location = LocationServiceMap.canonical(input.location)
            if (
              existing &&
              (existing.parentID !== undefined ||
                existing.fork !== undefined ||
                binding?.type !== "course" ||
                binding.selection.courseId !== input.courseId ||
                binding.selection.assistantId !== input.assistantId ||
                existing.location.directory !== location.directory ||
                existing.location.workspaceID !== location.workspaceID)
            )
              return yield* new InvalidRequest({
                message: "The Session ID belongs to a different Jolli session or Location",
              })
            const previous = existing ? yield* JolliSessionOpen.read(kv, existing) : undefined
            if (existing && previous === undefined && (yield* store.messages({ sessionID: id, limit: 1 })).length > 0)
              return yield* new InvalidRequest({
                message: "An existing conversation cannot be started as a Jolli session",
              })
            const account = yield* auth.request(target.org)
            if (!account) return { status: "unreachable" as const }
            const owner = existing ? yield* kv.get(JolliCourseOwner.key(id)) : undefined
            // Do not send an open request for another account's previously claimed local Session.
            if (existing && owner !== undefined && !(yield* owners.allows(id, account.identity)))
              return { status: "refused" as const }
            // An opened legacy Session without a local owner must prove its account at the gateway before claiming it.
            if (existing && previous !== undefined && owner !== undefined) {
              yield* auth.assertCurrent(account.identity)
              return { status: "started" as const, session: existing, opener: !!previous.text }
            }
            if (previous === undefined) {
              const snapshot = yield* host.load()
              yield* auth.assertCurrent(account.identity)
              if (!snapshot?.catalog || snapshot.identity.cacheIdentity !== account.identity.cacheIdentity)
                return { status: "unreachable" as const }
              const now = new Date(yield* Clock.currentTimeMillis)
              const catalog = memory.closedAssistants.apply(projectCatalog(snapshot.catalog, today(now)))
              const course = catalog.courses.find((course) => course.id === input.courseId)
              if (!course || !course.assistantIds.includes(input.assistantId))
                return { status: "refused" as const, code: "assistant_not_found" }
              const assistant = catalog.assistants.find((assistant) => assistant.id === input.assistantId)
              if (assistant && !course.isStaff && windowPhase(assistant, now) === "after")
                return { status: "refused" as const, code: "assistant_closed" }
              if (
                input.model &&
                !(yield* JolliCourseRequest.grant({ type: "course", selection: input, target }, input.model, {
                  host,
                  identity: account.identity,
                }).pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                ))
              )
                return { status: "refused" as const }
            }
            const opened = yield* gateway(
              openConversation(account.request, {
                spaceId: target.courseId,
                courseAssistantId: target.assistantId,
                publicSessionId: id,
              }),
            ).pipe(Effect.catch((error) => Effect.succeed(error)))
            yield* auth.assertCurrent(account.identity)
            if (opened instanceof JolliApiError) {
              if (opened.status === 401) {
                yield* auth.refused({ identity: account.identity, token: account.request.token }).pipe(Effect.ignore)
                return { status: "unreachable" as const }
              }
              if (failureOf(opened) !== "refused") return { status: "unreachable" as const }
              const code = opened.code ?? (opened.status === 404 ? "assistant_not_found" : undefined)
              if (code === "assistant_closed") memory.closedAssistants.record(input.assistantId)
              return { status: "refused" as const, ...(code === undefined ? {} : { code }) }
            }
            const session =
              existing ??
              (yield* sessions.create({
                id,
                location,
                title: input.title,
                agent: input.agent,
                model: input.model,
                metadata: { jolli: { courseId: input.courseId, assistantId: input.assistantId } },
              }))
            const claimed = yield* JolliCourseSessionClaim.claim({ store, owners, auth }, session, {
              binding: { courseId: input.courseId, assistantId: input.assistantId },
              location,
              identity: account.identity,
            })
            if (claimed === "mismatch") return { status: "unreachable" as const }
            if (claimed === "owned") return { status: "refused" as const }
            const record = previous ?? (yield* JolliSessionOpen.write(kv, id, opened.opener))
            return { status: "started" as const, session, opener: record.text !== undefined }
          }).pipe(
            Effect.catch((error) =>
              error instanceof InvalidRequest ? Effect.fail(error) : Effect.succeed({ status: "unreachable" as const }),
            ),
          ),
        )
      }),
      share: Effect.fn("JolliApi.share")(function* (input) {
        if (
          (input.operation === "add" || input.operation === "remove") &&
          (input.subject === undefined ||
            (input.subject !== Jolli.EVERYONE && (!Number.isSafeInteger(input.subject) || input.subject <= 0)))
        )
          return { ...shareAnswer("refused"), refusal: "unknown" as const }
        return yield* Effect.gen(function* () {
          const binding = yield* JolliSessionBinding.read(store, input.sessionID)
          if (binding.type !== "course") return shareAnswer("refused")
          const account = yield* auth.request(binding.target.org)
          if (!account) return shareAnswer("unreachable")
          const answered = (
            visibility: ConversationVisibility,
            roster?: Jolli.ShareMember[],
            count?: number,
          ): Jolli.SessionShare => ({
            status: "ok",
            courseId: visibility.courseId === null ? null : orgScopedId(binding.target.org, visibility.courseId),
            courseCode: visibility.courseCode,
            readers: projectReaders(visibility),
            members: roster ?? [],
            classSize: count ?? 0,
            roster: roster ? "ok" : "unavailable",
          })
          const visibility = yield* gateway(
            input.operation === "get"
              ? fetchConversationVisibility(account.request, input.sessionID)
              : input.operation === "readers"
                ? fetchConversationShares(account.request, input.sessionID)
                : input.operation === "add"
                  ? shareConversation(account.request, input.sessionID, input.subject!, WRITABLE_ACCESS)
                  : unshareConversation(account.request, input.sessionID, input.subject!),
          ).pipe(Effect.catch((error) => Effect.succeed(error)))
          yield* auth.assertCurrent(account.identity)
          if (visibility instanceof JolliApiError) {
            if (visibility.status === 401)
              yield* auth.refused({ identity: account.identity, token: account.request.token }).pipe(Effect.ignore)
            if (visibility.status === 404) return shareAnswer("unsynced")
            if (visibility.status === 400) return { ...shareAnswer("refused"), refusal: refusalOf(visibility.code) }
            return shareAnswer("unreachable")
          }
          if (input.operation !== "get" || visibility.courseId === null) return answered(visibility)
          const roster = yield* gateway(fetchCourseMembers(account.request, visibility.courseId)).pipe(
            Effect.orElseSucceed(() => undefined),
          )
          yield* auth.assertCurrent(account.identity)
          if (!roster) return answered(visibility)
          const current = yield* display
          yield* auth.assertCurrent(account.identity)
          return answered(visibility, projectMembers(roster, current?.viewer?.email), classSizeOf(roster))
        }).pipe(Effect.orElseSucceed(() => shareAnswer("unreachable")))
      }),
      sessions: Effect.fn("JolliApi.sessions")(function* (input) {
        const identity = yield* auth.current()
        const result = yield* JolliCourseSessions.list(
          database.db,
          input,
          identity && JolliCourseOwner.fingerprint(identity),
        )
        if (!identity) return result
        return yield* auth.assertCurrent(identity).pipe(
          Effect.as(result),
          Effect.orElseSucceed(() => ({ data: [], next: undefined })),
        )
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    JolliAuth.node,
    JolliHost.node,
    JolliAccountMemory.node,
    JolliCourseOwner.node,
    Credential.node,
    Isolation.node,
    KV.node,
    Session.node,
    SessionStore.node,
    Database.node,
    httpClient,
  ],
})
