import { Option, Schema } from "effect"
import type { ServerRef } from "@opencode/plugin/gui"
import type { GroupChat } from "./types"

const Connected = Schema.decodeUnknownOption(Schema.Struct({ stream: Schema.String }))

const events = [
  "jolli.groupChat.changed",
  "jolli.groupChat.listChanged",
  "jolli.groupChat.revoked",
  "jolli.groupChat.reset",
  "jolli.groupChat.answer",
  "jolli.groupChat.mention",
] as const

type Input = {
  readonly client: ServerRef["client"]
  readonly signal: AbortSignal
  readonly current: () => string | undefined
  readonly selectWatch: (select: () => void) => void
  readonly list: () => void
  readonly refresh: () => void
  readonly reset: () => void
  readonly revoked: (id: string) => void
  readonly connection: (live: boolean) => void
  /** A watch of this chat went out, and how it answered: `ok` when the chat's live updates are followed. */
  readonly watching: (id: string) => void
  readonly watched: (id: string, ok: boolean) => void
  readonly answer: (part: { readonly chatID: string; readonly content?: string; readonly reset?: boolean }) => void
}

/** The shared client stream has one Jolli lease. Serialize changes even across page disposal and remount. */
export function createGroupFeedQueue() {
  let pending = Promise.resolve()

  const enqueue = (work: () => Promise<void>) => {
    pending = pending.then(work).catch(() => undefined)

    return pending
  }

  return async (input: Input) => {
    const api = input.client.experimental.jolli.groupChat
    let close: (() => void) | undefined

    const dispose = () => {
      const release = close

      close = undefined
      release?.()
    }

    input.signal.addEventListener("abort", dispose, { once: true })

    try {
      for await (const event of input.client.event.subscribe({ types: events, signal: input.signal })) {
        if (input.signal.aborted) return

        if (event.type === "server.connected") {
          const stream = Option.getOrUndefined(Connected(event.data))?.stream

          if (!stream) continue
          dispose()
          let attempted = false
          let subscribed = false
          let watching: string | undefined
          close = () => {
            input.connection(false)
            void enqueue(async () => {
              if (attempted) await api.unsubscribe({ stream }, { signal: AbortSignal.timeout(5000) })
            })
          }

          const watch = () => {
            void enqueue(async () => {
              if (input.signal.aborted || !subscribed) return
              const id = input.current()

              if (watching === id) return

              const previous = watching
              watching = undefined

              if (previous)
                await api
                  .watch({ chatID: previous, stream, active: false }, { signal: input.signal })
                  .catch(() => undefined)

              if (input.signal.aborted) return

              if (id) {
                input.watching(id)

                const reply = await api
                  .watch({ chatID: id, stream, active: true }, { signal: input.signal })
                  .catch(() => undefined)

                if (input.signal.aborted) return

                if (reply?.status === "ok") watching = id
                input.watched(id, reply?.status === "ok")
              }

              if (!input.signal.aborted && id === input.current()) input.refresh()
            })
          }

          await enqueue(async () => {
            if (input.signal.aborted) return
            // Let subscription settle before cleanup even if the page closes in flight.
            attempted = true
            const reply = await api.subscribe({ stream }, { signal: AbortSignal.timeout(5000) }).catch(() => undefined)
            subscribed = reply?.status === "ok"

            if (input.signal.aborted) return

            // Nothing is watched on a stream the server did not subscribe: the follow subscribes again.
            if (!subscribed) {
              const id = input.current()

              if (id) input.watched(id, false)

              return
            }

            input.selectWatch(watch)
            input.connection(true)
            input.list()
            watch()
          })
          continue
        }

        if (event.type === "jolli.groupChat.reset") {
          if (!event.data.sameAccount) input.reset()
          input.list()
          input.refresh()
          continue
        }

        if (event.type === "jolli.groupChat.revoked") {
          input.revoked(event.data.chatID)
          input.list()
          continue
        }

        if (event.type === "jolli.groupChat.answer") {
          if (event.data.chatID === input.current()) input.answer(event.data)

          if (!event.data.content || event.data.reset) input.refresh()
          continue
        }

        input.list()

        if (!event.data.chatID || event.data.chatID === input.current()) input.refresh()
      }
    } catch {
      // The host reconnects the event stream. Snapshots remain readable while it is down.
    } finally {
      input.signal.removeEventListener("abort", dispose)
      dispose()
    }
  }
}

/** Whether this snapshot reached the latest message the server knows this viewer has read. */
export function unreadSequence(chat: GroupChat) {
  const latest = chat.messages.at(-1)?.seq ?? 0

  return latest > (chat.group.lastReadSeq ?? 0) && chat.access !== "reader" ? latest : undefined
}
