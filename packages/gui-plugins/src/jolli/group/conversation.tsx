import { Option, Schema } from "effect"
import { isForbiddenError, isUnauthorizedError } from "@opencode/client"
import { createKeyed, createLatest, type ServerRef } from "@opencode/plugin/gui"
import { builtinContext } from "@opencode/plugin/gui/builtin"
import { executableChatFile, replaceAliases, safeChatFilename } from "@opencode/jolli/group-chat-rules"
import { parseGroupChatID } from "@opencode/jolli/org-scoped-id"
import { Jolli } from "@opencode/schema/jolli"
import { uuid } from "@opencode/util/uuid"
import { batch, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { unreadSequence } from "./feed"
import { createGroupReadMarker } from "./read-marker"
import { groupPath, uploadAttachment } from "./files"
import People from "./people"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { MIN_REFERENCE_WIDTH, ReferenceDock } from "./reference-dock"
import { closeReferenceTab, openReferenceTab, type ReferenceTab, type ReferenceTabs } from "./reference-tabs"
import { GroupMarkdown } from "./markdown"
import { answerSources, confirmExternal, externalReference, messageResources, referenceSource } from "./references"
import { cardWithdrawable, sessionCardOf, type SessionCard } from "./cards"
import { SessionCardView } from "./session-card"
import SharedSessionDialog from "./shared-session"
import GroupSharing from "./sharing"
import { readOnlyNotice } from "./task-chat"
import type { GroupChat, GroupContext, GroupResult } from "./types"
import { createGroupVoice } from "./voice"

const Features = Schema.decodeUnknownOption(Jolli.GroupChatFeatures)

const Materials = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Array(Schema.Struct({ id: Schema.Int, title: Schema.String })),
    Schema.Struct({ readings: Schema.Array(Schema.Struct({ id: Schema.Int, title: Schema.String })) }),
    Schema.Struct({ materials: Schema.Array(Schema.Struct({ id: Schema.Int, title: Schema.String })) }),
  ]),
)

type Chip = { readonly key: string; readonly name: string; readonly id?: number; readonly failed?: boolean }

export default function Conversation(props: {
  readonly ctx: GroupContext
  readonly server: ServerRef
  readonly room: () => GroupChat | undefined
  readonly online: () => boolean
  readonly partial: () => string
  readonly update: () => void
  readonly refresh: () => void
  readonly accept: (result: GroupResult, id: string) => boolean
  /** The reader withdrew their own card of this session. */
  readonly withdrew?: (sessionID: string) => void
}) {
  const ctx = props.ctx
  const t = ctx.t
  const id = props.room()?.id ?? ""
  const targetID = Option.getOrUndefined(Schema.decodeUnknownOption(Jolli.GroupChatID)(id))
  const scope = new AbortController()

  const request = (suffix: string, init?: RequestInit) =>
    builtinContext(ctx).serverFetch(props.server.id, `${groupPath(id)}${suffix}`, init)

  const api = () => props.server.client.experimental.jolli.groupChat
  const [draft, setDraft] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal<"send" | "action" | "voice" | "attachment">()
  const [people, setPeople] = createSignal(false)
  const [share, setShare] = createSignal(false)
  const [attachments, setAttachments] = createSignal<readonly Chip[]>([])
  const [materialIDs, setMaterialIDs] = createSignal<readonly number[]>([])
  const [materialPicker, setMaterialPicker] = createSignal(false)
  const [mentioned, setMentioned] = createSignal<readonly number[]>([])
  const [mentionAll, setMentionAll] = createSignal(false)
  const [model, setModel] = createSignal("")
  const [target, setTarget] = createSignal<number | null>()
  const [downloading, setDownloading] = createSignal<number>()
  // The writer's own card being withdrawn, by its message's id: one at a time.
  const [withdrawing, setWithdrawing] = createSignal<number>()
  const pendingUploads = new Map<string, AbortController>()
  let retry: { readonly key: string; readonly id: string } | undefined
  let timeline: HTMLDivElement | undefined
  let following = true
  let lastTop = 0
  const [referenceTabs, setReferenceTabs] = createSignal<ReferenceTabs>({ tabs: [], generation: 0 })
  const [referenceWidth, setReferenceWidth] = createSignal(480)
  const [workspaceWidth, setWorkspaceWidth] = createSignal(800)
  const [expanded, setExpanded] = createSignal(false)
  const openers = new Map<string, WeakRef<HTMLElement>>()

  onCleanup(() => scope.abort())

  const bounded = () => AbortSignal.any([scope.signal, AbortSignal.timeout(30_000)])

  const notice = createMemo(() => {
    const room = props.room()

    return room && readOnlyNotice(room)
  })

  const writable = () => props.online() && !!props.room() && !notice()

  const noticeText = () => {
    const value = notice()

    if (!value) return t("groupChat.readOnly")

    return "key" in value ? t(value.key) : value.message
  }

  const staff = () =>
    props
      .room()
      ?.group.participants.some((person) => person.userId === props.room()?.viewerId && person.role === "staff") ??
    false

  const owner = () => writable() && props.room()?.access === "owner"

  const features = createLatest(
    () => (props.online() ? props.room()?.id : undefined),
    async (id, signal) => {
      const answer = await api().features(
        { chatID: id },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
      )

      if (signal.aborted || !props.accept(answer, id)) return

      return Option.getOrUndefined(Features(answer.resource))
    },
  )

  const materialResult = createLatest(
    () => (materialPicker() && writable() ? props.room()?.courseId : undefined),
    async (courseId, signal) => {
      const answer = await api().materials(
        { courseId },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
      )

      if (signal.aborted || !props.accept(answer, id)) return []
      const data = Option.getOrUndefined(Materials(answer.resource))

      if (!data) return []

      return "readings" in data ? data.readings : "materials" in data ? data.materials : data
    },
  )

  const voice = createGroupVoice({
    request: (suffix, init) => request(`/voice${suffix}`, init),
    locale: ctx.locale.locale,
    canDictate: writable,
    append: (text) => setDraft((value) => (value ? `${value} ${text}` : text)),
    onFailure: () => setFailed("voice"),
  })

  createKeyed(() => !props.online(), voice.stop)
  const [visible, setVisible] = createSignal(document.visibilityState === "visible")
  const visibilityChanged = () => setVisible(document.visibilityState === "visible")

  document.addEventListener("visibilitychange", visibilityChanged)
  onCleanup(() => document.removeEventListener("visibilitychange", visibilityChanged))

  const markRead = createGroupReadMarker(async (latest) => {
    const answer = await api().read({ chatID: id, seq: latest }, { signal: bounded() })

    return !scope.signal.aborted && props.accept(answer, id)
  }, props.update)

  // A new snapshot or reconnect can retry a failed acknowledgement at the same message sequence.
  createKeyed(
    () => {
      const room = props.room()

      const latest = room && unreadSequence(room)

      if (visible() && props.online() && latest) return { room, latest }
    },
    (snapshot) => void markRead(snapshot.latest).catch(() => undefined),
    { equals: (previous, next) => previous.room === next.room && previous.latest === next.latest },
  )

  const sources = createMemo(() => answerSources(props.room()?.messages ?? []))

  const names = createMemo(
    () =>
      new Map(
        [...(props.room()?.group.formerPeople ?? []), ...(props.room()?.group.participants ?? [])].map((person) => [
          person.userId,
          person.name,
        ]),
      ),
  )

  const assistants = () => props.room()?.group.mentionable ?? []

  const assistant = () => {
    const selected = target()

    return (selected === undefined ? props.room()?.group.composerTargetAssistantId : selected) ?? undefined
  }

  const models = () => {
    const choices = features.latest?.composer
    const allowed = choices?.assistants.find((item) => item.id === assistant())?.allowedModelIds

    return choices?.models.filter((item) => allowed?.includes(item.id)) ?? []
  }

  const activeReference = () => referenceTabs().tabs.find((tab) => tab.key === referenceTabs().active)
  const narrow = () => workspaceWidth() < 640

  const maxReferenceWidth = () =>
    Math.max(MIN_REFERENCE_WIDTH, Math.min(workspaceWidth() - 280, Math.round(workspaceWidth() * 0.7)))

  const referenceSize = () => Math.min(referenceWidth(), maxReferenceWidth())
  const fullReference = () => Boolean(activeReference()) && (expanded() || narrow())

  const resizeReference = (width: number) =>
    setReferenceWidth(Math.min(maxReferenceWidth(), Math.max(MIN_REFERENCE_WIDTH, width)))

  const selectReference = (tab: ReferenceTab) => setReferenceTabs((state) => openReferenceTab(state, tab))

  const openReference = (reference: Jolli.Reference, title: string) => {
    if (!targetID || !props.online()) return
    const key = JSON.stringify(reference)

    if (document.activeElement instanceof HTMLElement) openers.set(key, new WeakRef(document.activeElement))

    selectReference({ key, reference, title })
  }

  const closeReference = (key: string) => {
    const focused = referenceTabs().active === key
    const origin = openers.get(key)?.deref()

    openers.delete(key)
    batch(() => {
      setReferenceTabs((state) => closeReferenceTab(state, key))

      if (!activeReference()) setExpanded(false)
    })

    if (focused && !activeReference()) queueMicrotask(() => origin?.focus())
  }

  const write = async (call: (signal: AbortSignal) => Promise<GroupResult>, failure: "send" | "action" = "action") => {
    if (busy() || !writable()) return
    setBusy(true)
    setFailed(undefined)
    const response = await Promise.try(() => call(bounded())).catch(() => undefined)

    if (scope.signal.aborted) return
    setBusy(false)
    props.update()

    if (!response || !props.accept(response, id)) setFailed(failure)

    return response
  }

  const send = async () => {
    const all = attachments()
    const message = draft().trim()

    if (!message || all.some((chip) => !chip.id) || busy()) return

    const payload = {
      chatID: id,
      message,
      mentionedAssistantId: assistant(),
      mentionedUserIds: mentioned(),
      mentionsAll: mentionAll(),
      attachmentIds: all.flatMap((chip) => (chip.id ? [chip.id] : [])),
      pinnedMaterialIds: materialIDs(),
      modelId: models().some((choice) => choice.id === model()) ? model() : undefined,
    }

    const key = JSON.stringify(payload)
    const requestID = retry?.key === key ? retry.id : uuid()

    retry = { key, id: requestID }
    const response = await write((signal) => api().post({ ...payload, clientRequestId: requestID }, { signal }), "send")

    if (scope.signal.aborted || !response) return

    if (response.status !== "unreachable") retry = undefined

    if (response.status !== "ok") return
    setDraft("")
    setAttachments([])
    setMaterialIDs([])
    setMentioned([])
    setMentionAll(false)
  }

  /** A card's session, read only, in a dialog; its read-only page on the web as the way out of it. */
  const openCard = (card: SessionCard, authorId: number | undefined) => {
    const sessionID = card.sessionID
    const base = props.room()?.webBaseUrl
    const ownerId = card.ownerId ?? authorId

    if (!sessionID || !targetID) return
    ctx.dialogs.open(() => (
      <SharedSessionDialog
        ctx={ctx}
        api={api()}
        chatID={targetID}
        sessionID={sessionID}
        ownerName={ownerId === undefined ? undefined : names().get(ownerId)}
        webUrl={
          base &&
          `${base}/chat/${encodeURIComponent(sessionID)}?${new URLSearchParams({ from: parseGroupChatID(targetID).publicId })}`
        }
        frozenAt={card.frozenAt}
        // Only a lost sign-in matters here: Core answers a card the reader can't read as refused, never revoked.
        accept={(answer) => void (answer.status === "signed-out" && props.accept(answer, id))}
      />
    ))
  }

  /**
   * Withdraws the reader's own card. It can't be undone, so it is confirmed first; the confirmation says that another
   * card of the same session keeps it readable, as the chat on screen may not hold every card. Whether the chat takes
   * messages does not matter: the gateway takes a withdrawal after the due date too, and decides whether it may.
   */
  const withdraw = async (messageId: number, sessionID: string | undefined) => {
    if (withdrawing() !== undefined || !props.online()) return

    const allow = await ctx.dialogs.confirm({
      title: t("groupChat.card.withdrawTitle"),
      description: t("groupChat.card.withdrawDetail"),
      confirm: t("groupChat.card.withdraw"),
      danger: true,
    })

    if (!allow || scope.signal.aborted || withdrawing() !== undefined) return
    setWithdrawing(messageId)
    setFailed(undefined)

    const response = await api()
      .card.withdraw({ chatID: id, messageId: String(messageId) }, { signal: bounded() })
      .catch(() => undefined)

    if (scope.signal.aborted) return
    setWithdrawing(undefined)
    // The read after it shows whether a withdrawal with no answer went through.
    props.update()

    if (response && props.accept(response, id)) return void (sessionID && props.withdrew?.(sessionID))

    if (response?.status === "refused" && response.code === "card_not_withdrawable")
      return void ctx.toast.show({ variant: "error", title: t("groupChat.refusal.cardNotWithdrawable") })

    if (response?.status === "refused" && response.message)
      return void ctx.toast.show({ variant: "error", title: response.message })

    if (response?.status !== "signed-out" && response?.status !== "revoked") setFailed("action")
  }

  const upload = async (file: File) => {
    if (!file.size || !writable() || attachments().length >= 10) {
      setFailed("attachment")

      return
    }

    const key = uuid()
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, scope.signal])

    pendingUploads.set(key, controller)
    setAttachments((current) => [...current, { key, name: file.name }])

    const attached = await uploadAttachment({
      file,
      signal,
      upload: (body, filename, signal) =>
        request("/attachment", {
          method: "POST",
          body,
          headers: {
            "Content-Type": file.type || "application/octet-stream",
            "X-Filename": encodeURIComponent(filename.toWellFormed()),
            "X-File-Size": String(file.size),
          },
          signal,
        }),
      status: async (attachment, signal) => {
        const response = await api()
          .attachment.status({ chatID: id, attachmentId: String(attachment) }, { signal })
          .catch((error): GroupResult | undefined => {
            if (isUnauthorizedError(error)) return { status: "signed-out" }

            if (isForbiddenError(error)) return { status: "refused" }
          })

        if (!response || response.status === "unreachable" || signal.aborted) return

        return props.accept(response, id) ? (response.resource ?? null) : null
      },
    }).catch(() => undefined)

    pendingUploads.delete(key)

    if (signal.aborted) return
    setAttachments((current) =>
      current.map((chip) => (chip.key === key ? { ...chip, id: attached?.id, failed: !attached } : chip)),
    )
  }

  const download = async (attachmentId: number, filename: string, mimeType = "") => {
    if (!props.online() || downloading() !== undefined) return
    setDownloading(attachmentId)
    const name = safeChatFilename(filename)

    if (executableChatFile(filename, mimeType)) {
      const allow = await ctx.dialogs.confirm({
        title: t("groupChat.downloadActive", { name }),
        confirm: t("groupChat.download"),
        cancel: t("groupChat.close"),
      })

      if (scope.signal.aborted) return

      if (!allow || !props.online()) {
        setDownloading(undefined)

        return
      }
    }

    const response = await request(
      `/attachment/${attachmentId}/content?filename=${encodeURIComponent(name.toWellFormed())}`,
      {
        signal: AbortSignal.any([scope.signal, AbortSignal.timeout(120_000)]),
      },
    ).catch(() => undefined)

    const blob = response?.ok ? await response.blob().catch(() => undefined) : undefined

    if (scope.signal.aborted) return
    setDownloading(undefined)

    if (!blob) {
      void response?.body?.cancel().catch(() => undefined)
      setFailed("attachment")

      return
    }

    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")

    link.href = url
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const rename = async () => {
    const title = await ctx.dialogs.prompt({ title: t("groupChat.rename"), placeholder: props.room()?.title })

    if (!scope.signal.aborted && title?.trim())
      await write((signal) => api().rename({ chatID: id, title: title.trim() }, { signal }))
  }

  return (
    <div
      ref={(element) => createResizeObserver(element, ({ width }) => setWorkspaceWidth(width))}
      class="flex min-h-0 min-w-0 flex-1 gap-2"
    >
      <div
        class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-v2-border-border-muted"
        classList={{ hidden: fullReference() }}
      >
        <header class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-v2-border-border-muted px-4 py-3">
          <div class="min-w-0">
            <Show when={props.room()?.courseId}>
              <p class="text-12-regular text-v2-text-text-muted">{t("groupChat.title")}</p>
            </Show>
            <h1 class="break-words text-16-medium">{props.room()?.title}</h1>
            <Show when={!writable()}>
              <p class="break-words text-12-regular text-v2-text-text-muted">{noticeText()}</p>
            </Show>
          </div>
          <div class="flex flex-wrap items-center gap-1">
            <ctx.ui.IconButton icon="reset" label={t("groupChat.refresh")} onClick={props.refresh} />
            <Show when={owner()}>
              <ctx.ui.Button size="small" variant="ghost-muted" disabled={busy()} onClick={() => void rename()}>
                {t("groupChat.rename")}
              </ctx.ui.Button>
            </Show>
            <Show when={owner() && props.room()?.group.assignmentGroupId === undefined}>
              <ctx.ui.Button size="small" variant="ghost-muted" onClick={() => setPeople(!people())}>
                {t("groupChat.people")}
              </ctx.ui.Button>
            </Show>
            <Show
              when={writable() && !props.room()?.shareBlocked && props.room()?.group.assignmentGroupId === undefined}
            >
              <ctx.ui.Button size="small" variant="ghost-muted" onClick={() => setShare(!share())}>
                {t("groupChat.share")}
              </ctx.ui.Button>
            </Show>
            <Show when={writable() && props.room()?.processing}>
              <ctx.ui.Button
                size="small"
                variant="ghost-muted"
                disabled={busy()}
                onClick={() => void write((signal) => api().cancel({ chatID: id }, { signal }))}
              >
                {t("groupChat.stopAnswer")}
              </ctx.ui.Button>
            </Show>
          </div>
        </header>
        <Show when={people() && owner()}>
          <div class="max-h-[50%] overflow-auto border-b border-v2-border-border-muted">
            <div class="flex flex-wrap gap-2 px-4 pt-2">
              <For each={props.room()?.group.participants}>
                {(person) => (
                  <span class="flex items-center gap-1">
                    {person.name}
                    <Show when={!person.creator && person.userId !== props.room()?.viewerId}>
                      <ctx.ui.Button
                        size="small"
                        variant="ghost-muted"
                        disabled={busy()}
                        onClick={async () => {
                          const allow = await ctx.dialogs.confirm({
                            title: t("groupChat.removePerson", { name: person.name }),
                            danger: true,
                          })

                          if (allow && !scope.signal.aborted)
                            await write((signal) =>
                              api().removePerson({ chatID: id, userId: String(person.userId) }, { signal }),
                            )
                        }}
                      >
                        {t("groupChat.remove")}
                      </ctx.ui.Button>
                    </Show>
                  </span>
                )}
              </For>
            </div>
            <People
              ctx={ctx}
              api={api()}
              course={props.room()?.courseId ?? ""}
              existing={props.room()?.group.participants.map((person) => person.userId)}
              close={() => setPeople(false)}
              save={async (_, userIds) => {
                const response = await write((signal) => api().addPeople({ chatID: id, userIds }, { signal }))

                if (response?.status !== "ok") return false
                setPeople(false)

                return true
              }}
            />
          </div>
        </Show>
        <Show when={share() && writable()}>
          <GroupSharing
            ctx={ctx}
            api={api()}
            chat={() => props.room()}
            close={() => setShare(false)}
            accept={props.accept}
          />
        </Show>
        <div
          ref={timeline}
          onScroll={(event) => {
            const el = event.currentTarget

            if (el.scrollTop < lastTop || !following) following = el.scrollHeight - el.scrollTop - el.clientHeight < 48
            lastTop = el.scrollTop
          }}
          class="min-h-0 flex-1 overflow-y-auto p-4"
          role="log"
          aria-label={t("groupChat.messages")}
        >
          <div
            ref={(element) =>
              createResizeObserver(element, () => {
                // Streaming text, Markdown and voice controls can grow after the message arrives.
                if (!following || !timeline) return
                timeline.scrollTop = timeline.scrollHeight
                lastTop = timeline.scrollTop
              })
            }
          >
            <For
              each={props.room()?.messages}
              fallback={<p class="text-v2-text-text-muted">{t("groupChat.noMessages")}</p>}
            >
              {(message) => {
                const files = () => messageResources(message)
                const card = () => (message.role === "user" ? sessionCardOf(message) : undefined)

                return (
                  <article class="mx-auto mb-5 flex max-w-3xl flex-col gap-1">
                    <h3 class="text-13-medium">
                      {message.role === "assistant"
                        ? t("groupChat.assistant")
                        : message.authorId === undefined
                          ? t("groupChat.unknownPerson")
                          : (names().get(message.authorId) ?? t("groupChat.unknownPerson"))}
                    </h3>
                    <GroupMarkdown
                      ctx={ctx}
                      text={replaceAliases(message.content, props.room()?.group.aliases ?? [], names())}
                    />
                    <Show when={card()}>
                      {(value) => (
                        <SessionCardView
                          ctx={ctx}
                          card={value()}
                          withdrawable={
                            !!props.room() &&
                            cardWithdrawable({
                              own: message.authorId !== undefined && message.authorId === props.room()?.viewerId,
                              card: value(),
                              chat: props.room() ?? { access: "reader" },
                              online: props.online(),
                            })
                          }
                          withdrawing={withdrawing() === message.id}
                          onOpen={() => openCard(value(), message.authorId)}
                          onWithdraw={() => void withdraw(message.id, value().sessionID)}
                        />
                      )}
                    </Show>
                    <div class="flex flex-wrap items-center gap-2">
                      <For each={sources().get(message.id)}>
                        {(source) => {
                          const href = () =>
                            externalReference(
                              source.kind === "web"
                                ? source.url
                                : source.kind === "material" && !source.unavailable
                                  ? source.sourceUrl
                                  : undefined,
                            )

                          const ref = () => referenceSource(source, staff())

                          return (
                            <ctx.ui.Button
                              size="small"
                              variant="ghost-muted"
                              disabled={!href() && (!ref() || !props.online())}
                              onClick={() => {
                                const url = href()
                                const reference = ref()

                                if (url) return void confirmExternal(ctx, url)

                                if (reference) openReference(reference, source.title)
                              }}
                            >
                              {source.title}
                            </ctx.ui.Button>
                          )
                        }}
                      </For>
                      <For each={files().attachments}>
                        {(file) => (
                          <ctx.ui.Button
                            size="small"
                            variant="ghost-muted"
                            disabled={!props.online() || downloading() !== undefined}
                            onClick={() => void download(file.attachmentId, file.filename, file.mimeType)}
                          >
                            {file.filename}
                          </ctx.ui.Button>
                        )}
                      </For>
                      <For each={files().materials}>
                        {(item) => (
                          <ctx.ui.Button
                            size="small"
                            variant="ghost-muted"
                            disabled={!props.online()}
                            onClick={() => openReference({ kind: "material", materialId: item.materialId }, item.title)}
                          >
                            {item.title}
                          </ctx.ui.Button>
                        )}
                      </For>
                      <Show when={files().artifact}>
                        {(item) => (
                          <ctx.ui.Button
                            size="small"
                            variant="ghost-muted"
                            disabled={!props.online()}
                            onClick={() =>
                              openReference(
                                { kind: "artifact", artifactId: item().id },
                                item().title ?? t("groupChat.artifact"),
                              )
                            }
                          >
                            {item().title ?? t("groupChat.artifact")}
                          </ctx.ui.Button>
                        )}
                      </Show>
                      <Show
                        when={
                          props.online() &&
                          features.latest?.readAloud &&
                          message.role === "assistant" &&
                          !message.incomplete &&
                          message.content.trim()
                        }
                      >
                        <ctx.ui.Button
                          size="small"
                          variant="ghost-muted"
                          onClick={() => (voice.playing() === message.id ? voice.stop() : void voice.play(message.id))}
                        >
                          {t(voice.playing() === message.id ? "groupChat.stopAudio" : "groupChat.readAloud")}
                        </ctx.ui.Button>
                      </Show>
                    </div>
                  </article>
                )
              }}
            </For>
            <Show when={props.room()?.processing}>
              <p class="mx-auto max-w-3xl whitespace-pre-wrap break-words text-v2-text-text-muted">
                {props.partial() || t("groupChat.answering")}
              </p>
            </Show>
          </div>
        </div>
        <Show when={failed()}>
          {(reason) => (
            <p role="alert" class="px-4 text-13-regular">
              {t(`groupChat.failure.${reason()}`)}
            </p>
          )}
        </Show>
        {/* Outside the composer, so a transcript still on its way shows, and can be cancelled, once the chat is read only. */}
        <Show when={voice.mode() === "recording" || voice.mode() === "transcribing"}>
          <div
            role="status"
            class="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2 px-4 pb-2 text-13-regular"
          >
            <span class="min-w-0 flex-1 break-words">
              {t(voice.mode() === "recording" ? "groupChat.recording" : "groupChat.transcribing")}
            </span>
            <ctx.ui.Button
              type="button"
              size="small"
              variant="ghost-muted"
              onClick={() => (voice.mode() === "recording" ? void voice.finish() : voice.stop())}
            >
              {t(voice.mode() === "recording" ? "groupChat.transcribe" : "dialog.cancel")}
            </ctx.ui.Button>
          </div>
        </Show>
        <Show when={writable()}>
          <form
            class="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pb-4"
            onSubmit={(event) => {
              event.preventDefault()
              void send()
            }}
          >
            <textarea
              aria-label={t("groupChat.compose")}
              class="min-h-16 w-full resize-y rounded border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-2"
              placeholder={t("groupChat.compose")}
              value={draft()}
              onInput={(event) => setDraft(event.currentTarget.value)}
              disabled={busy()}
            />
            <div class="flex flex-wrap items-center gap-2">
              <Show when={assistants().length}>
                <label class="flex items-center gap-1 text-12-regular">
                  {t("groupChat.assistant")}
                  <select
                    class="max-w-44 rounded border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-1"
                    value={String(assistant() ?? "")}
                    disabled={busy()}
                    onChange={async (event) => {
                      const value = Number(event.currentTarget.value) || undefined

                      setTarget(value ?? null)
                      setModel("")

                      const reply = await write((signal) =>
                        api().target({ chatID: id, assistantId: value }, { signal }),
                      )

                      if (!scope.signal.aborted && reply?.status !== "ok") setTarget(undefined)
                    }}
                  >
                    <option value="">{t("groupChat.wholeGroup")}</option>
                    <For each={assistants()}>
                      {(choice) => <option value={String(choice.id)}>{choice.name}</option>}
                    </For>
                  </select>
                </label>
              </Show>
              <Show when={models().length}>
                <label class="flex items-center gap-1 text-12-regular">
                  {t("groupChat.model")}
                  <select
                    class="max-w-44 rounded border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-1"
                    disabled={busy()}
                    value={model()}
                    onChange={(event) => setModel(event.currentTarget.value)}
                  >
                    <option value="">{t("groupChat.defaultModel")}</option>
                    <For each={models()}>{(choice) => <option value={choice.id}>{choice.name}</option>}</For>
                  </select>
                </label>
              </Show>
              <details class="text-12-regular">
                <summary>{t("groupChat.mention")}</summary>
                <label class="flex items-center gap-1">
                  <input
                    type="checkbox"
                    disabled={busy()}
                    checked={mentionAll()}
                    onChange={(event) => setMentionAll(event.currentTarget.checked)}
                  />
                  {t("groupChat.everyone")}
                </label>
                <For
                  each={props.room()?.group.participants.filter((person) => person.userId !== props.room()?.viewerId)}
                >
                  {(person) => (
                    <label class="flex items-center gap-1">
                      <input
                        type="checkbox"
                        disabled={busy()}
                        checked={mentioned().includes(person.userId)}
                        onChange={(event) =>
                          setMentioned((current) =>
                            event.currentTarget.checked
                              ? [...current, person.userId]
                              : current.filter((id) => id !== person.userId),
                          )
                        }
                      />
                      {person.name}
                    </label>
                  )}
                </For>
              </details>
              <label class="cursor-pointer rounded px-2 py-1 text-12-regular hover:bg-v2-overlay-simple-overlay-hover">
                {t("groupChat.attach")}
                <input
                  type="file"
                  class="sr-only"
                  aria-label={t("groupChat.attach")}
                  disabled={busy()}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]

                    event.currentTarget.value = ""

                    if (file) void upload(file)
                  }}
                />
              </label>
              <ctx.ui.Button
                type="button"
                size="small"
                variant="ghost-muted"
                onClick={() => setMaterialPicker(!materialPicker())}
                disabled={busy()}
              >
                {t("groupChat.materials")}
              </ctx.ui.Button>
              <Show when={features.latest?.input && typeof AudioContext !== "undefined"}>
                <ctx.ui.Button
                  type="button"
                  size="small"
                  variant="ghost-muted"
                  disabled={
                    busy() ||
                    voice.mode() === "requesting" ||
                    voice.mode() === "recording" ||
                    voice.mode() === "transcribing"
                  }
                  onClick={() => {
                    setFailed(undefined)
                    void voice.record()
                  }}
                >
                  {t("groupChat.record")}
                </ctx.ui.Button>
              </Show>
              <ctx.ui.Button
                type="submit"
                size="small"
                disabled={!draft().trim() || busy() || attachments().some((chip) => !chip.id)}
              >
                {t("groupChat.send")}
              </ctx.ui.Button>
            </div>
            <Show when={materialPicker()}>
              <div class="flex max-h-28 flex-wrap gap-2 overflow-y-auto">
                <For
                  each={materialResult.latest}
                  fallback={
                    <p class="text-12-regular">
                      {t(materialResult.loading ? "groupChat.loading" : "groupChat.noMaterials")}
                    </p>
                  }
                >
                  {(item) => (
                    <label class="flex items-center gap-1 text-12-regular">
                      <input
                        type="checkbox"
                        disabled={busy()}
                        checked={materialIDs().includes(item.id)}
                        onChange={(event) =>
                          setMaterialIDs((current) =>
                            event.currentTarget.checked
                              ? [...current, item.id]
                              : current.filter((id) => id !== item.id),
                          )
                        }
                      />
                      {item.title}
                    </label>
                  )}
                </For>
              </div>
            </Show>
            <Show when={attachments().length}>
              <div class="flex max-h-20 flex-wrap gap-2 overflow-y-auto">
                <For each={attachments()}>
                  {(chip) => (
                    <span class="flex items-center gap-1 text-12-regular">
                      {chip.name}
                      <span>
                        {chip.failed ? t("groupChat.failure.attachment") : chip.id ? "" : t("groupChat.processing")}
                      </span>
                      <ctx.ui.Button
                        type="button"
                        size="small"
                        variant="ghost-muted"
                        disabled={busy()}
                        onClick={() => {
                          pendingUploads.get(chip.key)?.abort()
                          setAttachments((current) => current.filter((entry) => entry.key !== chip.key))
                        }}
                      >
                        {t("groupChat.remove")}
                      </ctx.ui.Button>
                    </span>
                  )}
                </For>
              </div>
            </Show>
          </form>
        </Show>
      </div>
      <Show when={targetID}>
        {(chatID) => (
          <Show when={activeReference()}>
            {(reference) => (
              <ReferenceDock
                ctx={ctx}
                server={props.server}
                target={{ kind: "group", chatID: chatID() }}
                state={referenceTabs()}
                active={reference()}
                width={referenceSize()}
                maxWidth={maxReferenceWidth()}
                expanded={fullReference()}
                narrow={narrow()}
                resize={resizeReference}
                expand={() => setExpanded((value) => !value)}
                select={selectReference}
                close={closeReference}
                accept={(answer) => props.accept(answer, id)}
              />
            )}
          </Show>
        )}
      </Show>
    </div>
  )
}
