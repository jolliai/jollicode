import { safeChatFilename } from "@opencode/jolli/group-chat-rules"
import { Clock, Duration, Effect, Option, Schema } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
import { Jolli } from "@opencode/schema/jolli"
import { fetchAssistantChoices, fetchModelIndex, JolliApiError, scopedRequest, type GatewayRequest } from "./api.js"
import { JolliGroupChat, groupJson, requestHeaders, STREAM_IDLE_MS } from "./group-chat.js"
import { parseOrgScopedId } from "@opencode/jolli/org-scoped-id"

const VOICE_IDLE_NANOS = 15_000_000_000n

export const make = Effect.fn("JolliGroupChatResources.make")(function* (options: {
  readonly chat: JolliGroupChat.Interface
  readonly send: typeof fetch
}) {
  const context = yield* Effect.context<HttpClient.HttpClient>()
  const clock = yield* Clock.Clock
  const run = Effect.runPromiseWith(context)
  // Retain the API decoders while sending composer reads through the same account-bound transport as chat reads.
  const outbound = HttpClient.make((request) =>
    Effect.tryPromise({
      try: (signal) =>
        options.send(request.url, { method: request.method, headers: request.headers, signal, redirect: "error" }),
      catch: (cause) =>
        new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) }),
    }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
  )
  /** Node requires duplex for streamed request bodies; Bun accepts the same option. */
  function streamed(init: RequestInit): RequestInit {
    return Object.assign(init, { duplex: "half" })
  }

  async function json(
    request: GatewayRequest,
    path: string,
    method = "GET",
    body?: object,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return groupJson(await options.chat.fetchGroupResource(request, path, method, body, signal), path)
  }

  async function chatMaterials(request: GatewayRequest, courseId: string) {
    const course = parseOrgScopedId(courseId)
    if (!course) throw new JolliApiError({ path: "materials", status: 400, message: "Invalid course ID" })
    return json(scopedRequest(request, course.org), `/api/courses/${course.id}/readings?includeFolders=true`)
  }

  async function chatFeatures(request: GatewayRequest, id: Jolli.GroupChatID) {
    const target = options.chat.chatRequest(request, id)
    const [config, composer] = await Promise.all([
      json(target.request, "/api/auth/session-config").then(
        Schema.decodeUnknownSync(
          Schema.Struct({
            voice: Schema.Struct({ input: Schema.Boolean, readAloud: Schema.Boolean }).pipe(Schema.optional),
          }),
        ),
      ),
      composerChoices(request, id),
    ])
    return {
      input: config.voice?.input === true,
      readAloud: config.voice?.readAloud === true,
      ...(composer ? { composer } : {}),
    } satisfies Jolli.GroupChatFeatures
  }

  /**
   * The models each mentionable agent may answer with. A reader has no composer. A list that cannot be
   * read leaves it empty and marks the composer `unavailable`, which never blocks asking: the ask goes
   * without a model and the server uses the agent's default.
   */
  async function composerChoices(request: GatewayRequest, id: Jolli.GroupChatID) {
    // The whole chat, for its access, course and mentionable agents: jolliedu answers them nowhere lighter. A
    // page that opens the chat at the same moment shares this read.
    const opened = await options.chat.readChatOpen(request, id).catch(() => undefined)
    if (opened?.access === "reader") return undefined
    const target = options.chat.chatRequest(request, id)
    const spaceId = opened?.detail.spaceId
    const [models, assistants] = await Promise.all([
      run(fetchModelIndex(target.request).pipe(Effect.provideService(HttpClient.HttpClient, outbound))).catch(
        () => undefined,
      ),
      spaceId === undefined || spaceId === null
        ? undefined
        : run(
            fetchAssistantChoices(target.request, spaceId).pipe(Effect.provideService(HttpClient.HttpClient, outbound)),
          ).catch(() => undefined),
    ])
    return {
      models: models ? Array.from(models.values(), (model) => ({ id: model.id, name: model.name })) : [],
      assistants: (assistants ?? [])
        .filter((assistant) => opened?.detail.group.mentionable?.some((agent) => agent.id === assistant.id))
        .map((assistant) => ({
          id: assistant.id,
          modelId: assistant.modelId,
          allowedModelIds: assistant.allowedModelIds,
        })),
      ...(models && assistants ? {} : { unavailable: true }),
    }
  }

  async function chatShares(request: GatewayRequest, id: Jolli.GroupChatID, subject?: string | null) {
    // The whole chat, for its access, assignment group, course and participants' roles: jolliedu answers them
    // nowhere lighter. An open read of the same chat under way is shared.
    const opened = await options.chat.readChatOpen(request, id)
    if (opened.access === "reader" || opened.detail.group.assignmentGroupId !== undefined)
      throw new JolliApiError({
        path: "shares",
        status: 403,
        code: "not_allowed",
        message: "This chat cannot be shared",
      })
    const spaceId = opened.detail.spaceId
    if (spaceId === undefined || spaceId === null)
      throw new JolliApiError({ path: "shares", status: 404, message: "Course not found" })
    const viewerId = await options.chat.groupViewer(request, subject)
    const staff = opened.detail.group.participants.some(
      (person) => person.userId === viewerId && person.role === "staff",
    )
    const [visibility, members, board] = await Promise.all([
      json(opened.target.request, `${opened.target.path}/shares`),
      json(opened.target.request, `/api/spaces/${spaceId}/members`),
      staff ? json(opened.target.request, `/api/courses/${spaceId}/groups`) : Promise.resolve({ groups: [] }),
    ])
    return { visibility, members, board, role: staff ? "staff" : "student" }
  }

  async function changeChatShare(
    request: GatewayRequest,
    id: Jolli.GroupChatID,
    subject: number | "everyone" | { groupId: number },
    remove: boolean,
  ) {
    const target = options.chat.chatRequest(request, id)
    if (remove) {
      const path = typeof subject === "object" ? `/shares/groups/${subject.groupId}` : `/shares/${subject}`
      return json(target.request, target.path + path, "DELETE")
    }
    return json(target.request, `${target.path}/shares`, "POST", {
      ...(typeof subject === "object" ? { subjectGroupId: subject.groupId } : { subjectUserId: subject }),
      access: "view",
    })
  }

  async function attachmentUrls(request: GatewayRequest, id: Jolli.GroupChatID, attachmentIds: readonly number[]) {
    const target = options.chat.chatRequest(request, id)
    return json(target.request, `${target.path}/attachment-urls`, "POST", { attachmentIds })
  }

  async function chatAttachmentStatus(request: GatewayRequest, id: Jolli.GroupChatID, attachmentId: number) {
    const target = options.chat.chatRequest(request, id)
    return json(target.request, `/api/attachments/${attachmentId}`)
  }

  /**
   * Transfer bytes to the upload ticket's signed target, never to a caller-selected destination.
   *
   * `authorized` runs each gateway call, renewing the credential on a refusal. It wraps the calls one
   * by one rather than the whole upload: the incoming body can be read only once, so a refusal after
   * the bytes went out (a token that expired during a long upload) must retry the registration alone.
   */
  async function uploadChatAttachment(
    authorized: <A>(run: (request: GatewayRequest) => Promise<A>) => Promise<A>,
    id: Jolli.GroupChatID,
    incoming: Request,
  ) {
    const call = async (path: string, body: object) =>
      authorized((request) => json(options.chat.chatRequest(request, id).request, path, "POST", body))
    const filename = safeChatFilename(headerFilename(incoming.headers.get("x-filename") ?? "attachment"))
    const sizeBytes = Number(incoming.headers.get("x-file-size"))
    const contentType = incoming.headers.get("content-type") ?? "application/octet-stream"
    const source = incoming.body
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || !source)
      throw new JolliApiError({ path: "attachment", status: 400, message: "A file and its size are required" })
    const decodeTicket = Schema.decodeUnknownSync(
      Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("upload"),
          ticket: Schema.Struct({
            url: Schema.String,
            objectKey: Schema.String,
            requiredHeaders: Schema.Record(Schema.String, Schema.String),
            attachmentId: Schema.Int,
          }),
        }),
        Schema.Struct({ kind: Schema.Literal("reused"), attachment: Schema.Json }),
      ]),
    )
    const ticket = await call("/api/attachments/upload-ticket", { filename, sizeBytes, contentType })
      .then(decodeTicket)
      .catch((cause: unknown) => {
        cancelBody(source)
        throw cause
      })
    if (ticket.kind === "reused") {
      cancelBody(source)
      return ticket.attachment
    }
    const url = attachmentTarget(ticket.ticket.url)
    if (!url) {
      cancelBody(source)
      throw new JolliApiError({
        path: "/api/attachments/upload-ticket",
        status: 502,
        code: "invalid_upload_target",
        message: "Invalid attachment upload target",
      })
    }
    // The ticket signs the declared length, and storage refuses a chunked upload: the body is sent with
    // that length and stopped as soon as it proves to be any other.
    let received = 0
    let mismatch = false
    const body = source.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength
          mismatch = received > sizeBytes
          if (mismatch) {
            controller.error(sizeMismatch())
            return
          }
          controller.enqueue(chunk)
        },
        flush(controller) {
          mismatch = received !== sizeBytes
          if (mismatch) controller.error(sizeMismatch())
        },
      }),
    )
    const uploaded = await options
      .send(
        url,
        streamed({
          method: "PUT",
          headers: { ...ticket.ticket.requiredHeaders, "Content-Length": String(sizeBytes) },
          body,
          signal: incoming.signal,
          redirect: "error",
        }),
      )
      .catch((cause) => {
        cancelBody(body, cause)
        throw mismatch ? sizeMismatch() : cause
      })
    await uploaded.body?.cancel()
    if (!uploaded.ok) {
      cancelBody(body)
      throw new Error("Attachment upload failed")
    }
    const attachment = await call(`/api/attachments/${ticket.ticket.attachmentId}/register`, {
      objectKey: ticket.ticket.objectKey,
    })
    const facts = Schema.decodeUnknownSync(
      Schema.Struct({ index: Schema.Struct({ status: Schema.String }).pipe(Schema.optional) }),
    )(attachment)
    if (facts.index?.status === "queued") {
      await call(`/api/attachments/${ticket.ticket.attachmentId}/prepare`, {}).catch(() => undefined)
    }
    return attachment
  }

  function sizeMismatch() {
    return new JolliApiError({
      path: "attachment",
      status: 400,
      code: "size_mismatch",
      message: "The file is not the size it was declared to be",
    })
  }

  /** A percent-encoded header that does not decode is used as written; it is sanitized either way. */
  function headerFilename(value: string) {
    return Option.getOrElse(Option.liftThrowable(decodeURIComponent)(value), () => value)
  }

  /** Only the caller's explicit action downloads a peer's file. No file is executed or opened. */
  async function downloadChatAttachment(
    request: GatewayRequest,
    id: Jolli.GroupChatID,
    attachmentId: number,
    filename: string,
    signal?: AbortSignal,
    idle = STREAM_IDLE_MS,
  ) {
    const batch = Schema.decodeUnknownSync(Schema.Struct({ urls: Schema.Record(Schema.String, Schema.String) }))(
      await attachmentUrls(request, id, [attachmentId]),
    )
    const target = batch.urls[String(attachmentId)]
    if (!target) throw new Error("Attachment download URL is missing")
    const url = attachmentTarget(target)
    if (!url)
      throw new JolliApiError({
        path: "attachment",
        status: 502,
        code: "invalid_download_target",
        message: "Invalid attachment download target",
      })
    // No size cap of our own: the backend signs this URL for a file its upload policy already capped (the
    // upload ticket signs the declared length). The bytes pass straight through to the caller, who saves
    // them, and `signal` ends the transfer with the caller's request. A source that stops sending, before
    // its headers or between chunks, ends it too, so a download never waits forever.
    const stalled = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const wait = () => {
      clearTimeout(timer)
      timer = setTimeout(() => stalled.abort(new DOMException("The attachment download stalled", "TimeoutError")), idle)
      timer.unref?.()
    }
    wait()
    const response = await options
      .send(url, {
        redirect: "error",
        signal: AbortSignal.any([...(signal ? [signal] : []), stalled.signal]),
      })
      .catch((cause: unknown) => {
        clearTimeout(timer)
        throw cause
      })
    if (!response.ok || !response.body) {
      clearTimeout(timer)
      await response.body?.cancel()
      throw new Error("Attachment download failed")
    }
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          wait()
          controller.enqueue(chunk)
        },
        flush() {
          clearTimeout(timer)
        },
      }),
    )
    return new Response(body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(safeChatFilename(filename))}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  }

  async function voiceRequest(
    request: GatewayRequest,
    id: Jolli.GroupChatID,
    incoming: {
      readonly headers: Pick<Headers, "get">
      readonly body: Request["body"]
      readonly signal: AbortSignal
    },
    operation: "transcription" | "poll" | "read-aloud" | "release",
    requestId?: string,
  ) {
    const target = options.chat.chatRequest(request, id)
    const headers = new Headers(requestHeaders(target.request))
    for (const name of ["x-request-id", "x-voice-session", "x-voice-locale", "content-type"]) {
      const value = incoming.headers.get(name)
      if (value) headers.set(name, value)
    }
    const conversationId = target.path.split("/").at(-1)!
    headers.set("x-conversation-id", conversationId)
    const suffix =
      operation === "transcription"
        ? "/transcriptions"
        : operation === "poll"
          ? `/transcriptions/${encodeURIComponent(requestId ?? "")}`
          : operation === "release"
            ? "/session"
            : "/read-aloud"
    const path = `/api/voice${suffix}`
    incoming.signal.throwIfAborted()
    const narration = operation === "read-aloud" ? await narrationPayload(incoming, path, conversationId) : undefined
    const transfer = new AbortController()
    const signal = AbortSignal.any([incoming.signal, transfer.signal])
    const recording =
      operation === "transcription" && incoming.body
        ? voiceBody(incoming.body, path, signal, (cause) => transfer.abort(cause))
        : undefined
    // Synthesis can take the backend's full TTS budget before headers arrive. Only body reads
    // have an idle deadline; the caller still cancels an upload or a wait for headers.
    const response = await options
      .send(
        new URL(path, request.origin),
        streamed({
          method: operation === "poll" ? "GET" : operation === "release" ? "DELETE" : "POST",
          headers,
          body: recording ?? narration,
          signal,
          redirect: "error",
        }),
      )
      .catch((cause: unknown) => {
        if (recording) cancelBody(recording, cause)
        incoming.signal.throwIfAborted()
        if (transfer.signal.reason instanceof JolliApiError) throw transfer.signal.reason
        if (cause instanceof JolliApiError) throw cause
        throw new JolliApiError({ path, status: 502, message: "Voice service could not be reached", cause })
      })
    const output = new Headers()
    for (const name of ["content-type", "x-voice-narration-version", "x-voice-segment-count", "retry-after"]) {
      const value = response.headers.get(name)
      if (value) output.set(name, value)
    }
    output.set("Access-Control-Expose-Headers", "X-Voice-Narration-Version, X-Voice-Segment-Count, Retry-After")
    output.set("cache-control", "no-store")
    const body = response.body && voiceBody(response.body, path, incoming.signal)
    return new Response(body, { status: response.status, headers: output })
  }

  async function narrationPayload(incoming: Pick<Request, "body" | "signal">, path: string, conversationId: string) {
    try {
      const body = incoming.body && voiceBody(incoming.body, path, incoming.signal)
      const payload = Schema.decodeUnknownSync(
        Schema.Struct({
          messageId: Schema.Int,
          segment: Schema.Int,
          narrationVersion: Schema.String.pipe(Schema.optional),
        }),
      )(await new Response(body).json())
      return JSON.stringify({ ...payload, conversationId })
    } catch (cause) {
      incoming.signal.throwIfAborted()
      if (cause instanceof JolliApiError) throw cause
      throw new JolliApiError({ path, status: 400, message: "Invalid voice request", cause })
    }
  }

  function voiceBody(
    source: ReadableStream<Uint8Array>,
    path: string,
    signal: AbortSignal,
    failed?: (cause: unknown) => void,
  ) {
    const reader = source.getReader()
    const timer = new AbortController()
    let finished = false
    let waiting = false
    let started = false
    let deadline = 0n
    return new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const stop = () => {
            if (finished) return
            finished = true
            timer.abort()
            cancelBody(reader, signal.reason)
            reader.releaseLock()
            controller.error(signal.reason)
          }
          signal.addEventListener("abort", stop, { once: true, signal: timer.signal })
          if (signal.aborted) stop()
        },
        async pull(controller) {
          waiting = true
          deadline = clock.monotonicTimeNanosUnsafe() + VOICE_IDLE_NANOS
          if (!started) {
            started = true
            // One monitor owns the stream's timer. Chunks move its deadline without allocating
            // another fiber or abort signal, and backpressure is never treated as a stalled source.
            void run(
              Effect.gen(function* () {
                while (!finished) {
                  const remaining = deadline - clock.monotonicTimeNanosUnsafe()
                  yield* Effect.sleep(Duration.nanos(remaining > 0n ? remaining : VOICE_IDLE_NANOS))
                  if (!waiting || clock.monotonicTimeNanosUnsafe() < deadline) continue
                  const cause = new JolliApiError({ path, status: 504, message: "Voice request timed out" })
                  finished = true
                  timer.abort()
                  cancelBody(reader, cause)
                  reader.releaseLock()
                  controller.error(cause)
                  failed?.(cause)
                }
              }),
              { signal: timer.signal },
            ).catch(() => undefined)
          }
          try {
            const chunk = await reader.read()
            if (finished) return
            if (chunk.done) {
              finished = true
              timer.abort()
              reader.releaseLock()
              controller.close()
            } else {
              controller.enqueue(chunk.value)
            }
          } catch (cause) {
            if (finished) return
            finished = true
            timer.abort()
            cancelBody(reader, cause)
            reader.releaseLock()
            controller.error(cause)
            failed?.(cause)
          } finally {
            waiting = false
          }
        },
        cancel(reason: unknown) {
          finished = true
          timer.abort()
          cancelBody(reader, reason)
          reader.releaseLock()
        },
      },
      { highWaterMark: 0 },
    )
  }

  return {
    chatMaterials,
    chatFeatures,
    chatShares,
    changeChatShare,
    attachmentUrls,
    chatAttachmentStatus,
    uploadChatAttachment,
    downloadChatAttachment,
    voiceRequest,
  }
})

export type Interface = Effect.Success<ReturnType<typeof make>>
export * as JolliGroupChatResources from "./group-chat-resources.js"

// Cancellation can wait for the source or another tee branch. The caller's result must not wait for it.
function cancelBody(body: Pick<ReadableStream, "cancel">, reason?: unknown) {
  void body.cancel(reason).catch(() => undefined)
}

function attachmentTarget(value: string) {
  const url = URL.parse(value)
  if (url?.protocol === "https:") return url
  if (url?.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return url
}
