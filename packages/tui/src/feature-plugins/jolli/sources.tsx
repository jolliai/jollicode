// The course materials, assignment work and web pages an answer drew on, under the answer; ported from v1
// `routes/session/turn-sources.tsx`. Core chooses the sources after the answer settles and announces it.
import type { LocationRef, OpenCodeClient } from "@opencode/client"
import { JolliSources } from "@opencode/jolli/sources"
import { Schema } from "effect"
import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { useTheme } from "../../context/theme"
import { Link } from "../../ui/link"

export const SOURCES_RPC = "jolli.course-sources"
export const SETTLED_EVENT = `rpc.${SOURCES_RPC}.settled`
const PLUGIN_UPDATED = "plugin.updated"
/** Matches Core's `MAX_ANSWERS`: one call reads at most this many footers. */
export const ANSWERS_PER_CALL = 100

const answers = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      messageID: Schema.String,
      answer: Schema.NullOr(Schema.Struct({ sources: Schema.Array(JolliSources.AnswerSource) })),
    }),
  ),
)
const settled = Schema.decodeUnknownOption(Schema.Struct({ sessionID: Schema.String, messageID: Schema.String }))

export type AnswerSources = {
  readonly materials: readonly { readonly title: string; readonly url?: string }[]
  readonly work: readonly { readonly title: string; readonly category: string; readonly url?: string }[]
  readonly web: readonly { readonly title: string; readonly url: string }[]
}

/**
 * What the client knows of one footer: `pending` while no selection has finished for the turn (Core answered
 * null), `ready` once it has (with `sources` undefined when the turn drew on nothing), `failed` when the read did.
 */
export type AnswerState =
  | { readonly status: "loading" | "pending" | "failed" }
  | { readonly status: "ready"; readonly sources?: AnswerSources }

const WORK_CATEGORY: Record<string, string> = {
  record: "Assignment record",
  submission: "Submitted work",
  reflection: "Reflection",
  feedback: "Teacher feedback",
}

/** Reads the sources Core stored for a Session's turns, asked with each turn's terminal message. */
export async function readAnswerSources(input: {
  readonly api: OpenCodeClient
  readonly sessionID: string
  readonly messageIDs: readonly string[]
  readonly location: LocationRef
}): Promise<Map<string, AnswerState>> {
  const response = await input.api.rpc.call({
    rpcID: SOURCES_RPC,
    method: "answers",
    input: { sessionID: input.sessionID, messageIDs: [...input.messageIDs] },
    location: input.location,
  })
  const decoded = answers(response?.output)
  if (decoded._tag === "None") throw new Error("Unexpected course sources reply")
  return new Map(
    decoded.value.map((entry) => [
      entry.messageID,
      entry.answer ? { status: "ready", sources: grouped(entry.answer.sources) } : { status: "pending" },
    ]),
  )
}

function grouped(sources: readonly JolliSources.AnswerSource[]) {
  if (sources.length === 0) return undefined
  return {
    materials: sources.flatMap((source) =>
      source.kind === "material" ? [{ title: source.title, url: source.url }] : [],
    ),
    work: sources.flatMap((source) =>
      source.kind === "student_work"
        ? [{ title: source.title, category: WORK_CATEGORY[source.category] ?? source.category, url: source.url }]
        : [],
    ),
    web: sources.flatMap((source) => (source.kind === "web" ? [{ title: source.title, url: source.url }] : [])),
  }
}

/**
 * The answer footers on screen, read together: footers that mount in the same tick share one `answers` call per
 * Session, and one subscription serves them all. A footer reads again when its own turn settles; a failed read
 * when the plugins change (a cold Location may not have loaded Core's Jolli plugin yet, AGENTS.md "Plugin
 * Loading"); and any not yet settled after a reconnect, since a `settled` sent meanwhile was missed.
 */
export function createAnswerSources(input: {
  readonly api: () => OpenCodeClient
  readonly location: () => LocationRef
  /** Subscribes to every published event; returns the unsubscribe function. */
  readonly listen: (handler: (type: string, data: unknown) => void) => () => void
  readonly connected: () => boolean
}) {
  const [state, setState] = createStore<Record<string, AnswerState>>({})
  const watchers = new Map<string, { readonly sessionID: string; readonly messageID: string; count: number }>()
  // Only the latest read of a footer may land, so a slow early answer cannot overwrite a newer one.
  const asked = new Map<string, number>()
  let tickets = 0
  const queued = new Map<string, Set<string>>()
  let scheduled = false
  const keyOf = (sessionID: string, messageID: string) => JSON.stringify([sessionID, messageID])

  const read = (sessionID: string, messageID: string) => {
    const key = keyOf(sessionID, messageID)
    asked.set(key, ++tickets)
    queued.set(sessionID, (queued.get(sessionID) ?? new Set()).add(messageID))
    if (scheduled) return
    scheduled = true
    queueMicrotask(flush)
  }
  const flush = () => {
    scheduled = false
    const location = input.location()
    const batches = [...queued].flatMap(([sessionID, messages]) => {
      const ids = [...messages]
      return Array.from({ length: Math.ceil(ids.length / ANSWERS_PER_CALL) }, (_, index) => ({
        sessionID,
        messageIDs: ids.slice(index * ANSWERS_PER_CALL, (index + 1) * ANSWERS_PER_CALL),
      }))
    })
    queued.clear()
    batches.forEach((batch) => {
      const held = batch.messageIDs.map((messageID) => {
        const key = keyOf(batch.sessionID, messageID)
        return { messageID, key, ticket: asked.get(key) }
      })
      const land = (answer: (messageID: string, previous: AnswerState | undefined) => AnswerState) =>
        setState(
          produce((draft) => {
            held.forEach((entry) => {
              if (watchers.has(entry.key) && asked.get(entry.key) === entry.ticket)
                draft[entry.key] = answer(entry.messageID, draft[entry.key])
            })
          }),
        )
      void readAnswerSources({ api: input.api(), ...batch, location }).then(
        (result) => land((messageID) => result.get(messageID) ?? { status: "pending" }),
        // A failed re-read keeps sources already shown; a later settlement reads again.
        () => land((_, previous) => (previous?.status === "ready" ? previous : { status: "failed" })),
      )
    })
  }
  const rereadWhere = (matches: (entry: AnswerState) => boolean) =>
    [...watchers].forEach(([key, footer]) => {
      const entry = state[key]
      if (entry && matches(entry)) read(footer.sessionID, footer.messageID)
    })

  onCleanup(
    input.listen((type, data) => {
      if (type === PLUGIN_UPDATED) return rereadWhere((entry) => entry.status === "failed")
      if (type !== SETTLED_EVENT) return
      const event = settled(data)
      if (event._tag === "None" || !watchers.has(keyOf(event.value.sessionID, event.value.messageID))) return
      read(event.value.sessionID, event.value.messageID)
    }),
  )
  createEffect(
    on(input.connected, (connected, was) => {
      // Everything not yet settled, including a read still in flight across the drop.
      if (connected && was === false) rereadWhere((entry) => entry.status !== "ready")
    }),
  )
  // The footers ask the current Location; another one may answer differently.
  const location = createMemo(() => JSON.stringify([input.location().directory, input.location().workspaceID]))
  createEffect(on(location, () => rereadWhere(() => true), { defer: true }))

  return {
    /** Registers a footer and reads it; returns the release function. */
    watch(sessionID: string, messageID: string) {
      const key = keyOf(sessionID, messageID)
      const footer = watchers.get(key)
      if (footer) footer.count++
      if (!footer) {
        watchers.set(key, { sessionID, messageID, count: 1 })
        setState(key, { status: "loading" })
        read(sessionID, messageID)
      }
      return () => {
        const current = watchers.get(key)
        if (current && --current.count > 0) return
        watchers.delete(key)
        asked.delete(key)
        setState(produce((draft) => void delete draft[key]))
      }
    },
    get: (sessionID: string, messageID: string): AnswerState | undefined => state[keyOf(sessionID, messageID)],
  }
}

export type AnswerSourcesStore = ReturnType<typeof createAnswerSources>

export function Sources(props: {
  readonly sessionID: string
  readonly messageID: string
  readonly sources: AnswerSourcesStore
}) {
  const theme = useTheme()
  createEffect(() => onCleanup(props.sources.watch(props.sessionID, props.messageID)))
  const turn = () => {
    const entry = props.sources.get(props.sessionID, props.messageID)
    return entry?.status === "ready" ? entry.sources : undefined
  }

  return (
    <Show when={turn()}>
      {(turn) => (
        <box paddingLeft={3} marginTop={1} flexDirection="column">
          <Show when={turn().materials.length > 0}>
            <text fg={theme.text.muted}>
              Course materials:{" "}
              <span style={{ fg: theme.text.base }}>
                {turn()
                  .materials.map((item) => item.title)
                  .join(" · ")}
              </span>
            </text>
            <For each={turn().materials}>
              {(material) => (
                <Show when={material.url}>
                  {(url) => (
                    <box paddingLeft={2}>
                      <Link href={url()} fg={theme.text.base} />
                    </box>
                  )}
                </Show>
              )}
            </For>
          </Show>
          <Show when={turn().work.length > 0}>
            <text fg={theme.text.muted}>Assignments:</text>
            <For each={turn().work}>
              {(source) => (
                <box paddingLeft={2} flexDirection="column">
                  <text fg={theme.text.base}>
                    {source.title} · {source.category}
                  </text>
                  <Show when={source.url}>{(url) => <Link href={url()} fg={theme.text.base} />}</Show>
                </box>
              )}
            </For>
          </Show>
          <Show when={turn().web.length > 0}>
            <text fg={theme.text.muted}>Web pages:</text>
            <For each={turn().web}>
              {(page) => (
                <box paddingLeft={2}>
                  <Link href={page.url} fg={theme.text.base} />
                </box>
              )}
            </For>
          </Show>
        </box>
      )}
    </Show>
  )
}
