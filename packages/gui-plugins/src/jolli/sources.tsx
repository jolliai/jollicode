// The course materials, assignment work and web pages each answer of a course session drew on, in a side panel tab.
// v1 showed them under each answer; the app's timeline takes no plugin content in its rows (gui-plugins README), so the
// tab lists them per answer instead. Core chooses an answer's sources after it settles and announces each choice.
import { JolliSources } from "@opencode/jolli/sources"
import { createKeyed, type MountedSession, type Plugin } from "@opencode/plugin/gui"
import { Option, Schema } from "effect"
import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { READ_TIMEOUT_MS } from "./course-store"
import type definition from "./index"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

const SOURCES_RPC = "jolli.course-sources"

const SETTLED_EVENT = `rpc.${SOURCES_RPC}.settled`

/** Matches Core's `MAX_ANSWERS`: one call reads at most this many answers. */
const ANSWERS_PER_CALL = 100

// The events after which an answer that failed or was still pending may read differently: Core's Jolli plugin
// loading on a cold location (AGENTS.md "Plugin Loading").
const RETRY_EVENTS = ["plugin.updated"] as const

const decodeAnswers = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      messageID: Schema.String,
      answer: Schema.NullOr(Schema.Struct({ sources: Schema.Array(JolliSources.AnswerSource) })),
    }),
  ),
)

const settled = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal(SETTLED_EVENT),
    data: Schema.Struct({ sessionID: Schema.String, messageID: Schema.String }),
  }),
)

const WORK_CATEGORIES = ["record", "submission", "reflection", "feedback"] as const

/** One turn: the prompt that opened it, and the turn's terminal message, which Core keys its sources by. */
type Turn = { readonly prompt: string; readonly terminal: string }

export default function AnswerSources(props: { readonly ctx: Ctx; readonly session: MountedSession }) {
  const ctx = props.ctx
  const abort = new AbortController()
  onCleanup(() => abort.abort())

  // What Core answered per terminal message: the sources, or null while it has not chosen them yet.
  const [answers, setAnswers] = createStore<Record<string, readonly JolliSources.AnswerSource[] | null>>({})
  const [failed, setFailed] = createSignal(false)

  // Each turn and its terminal message, in one pass: a user prompt opens a turn, and its last assistant message ends it.
  // A shell command closes the turn before it. Turns with no answer yet are left out.
  const turns = createMemo(() => {
    const messages = props.session.server.data.session.message.list(props.session.id) ?? []

    // Where each turn opens: a user prompt, or a shell command, which opens a turn with no prompt.
    const opens = messages.flatMap((message, index) =>
      message.type === "user" || message.type === "shell" ? [index] : [],
    )

    return opens.flatMap((start, turn): Turn[] => {
      const opener = messages[start]

      if (opener?.type !== "user") return []

      const terminal = messages
        .slice(start + 1, opens[turn + 1] ?? messages.length)
        .findLast((message) => message.type === "assistant")

      // The prompt's first line that says something names the turn.
      const prompt = opener.text.split("\n").find((line) => line.trim()) ?? ctx.t("sources.prompt")

      return terminal ? [{ prompt, terminal: terminal.id }] : []
    })
  })

  // The turns that ended: the last one runs while the session does, and Core chooses its sources once it settles.
  const settledTerminals = createMemo(() => {
    const running = props.session.server.data.session.status(props.session.id) !== "idle"
    const list = turns().map((turn) => turn.terminal)

    return running ? list.slice(0, -1) : list
  })

  const read = async (ids: readonly string[]) => {
    const batches = await Promise.all(
      Array.from({ length: Math.ceil(ids.length / ANSWERS_PER_CALL) }, (_, index) =>
        props.session.server.client.rpc
          .call(
            {
              rpcID: SOURCES_RPC,
              method: "answers",
              input: {
                sessionID: props.session.id,
                messageIDs: ids.slice(index * ANSWERS_PER_CALL, (index + 1) * ANSWERS_PER_CALL),
              },
              location: props.session.location,
            },
            { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) },
          )
          .then((response) =>
            Option.getOrThrowWith(decodeAnswers(response.output), () => new Error("Unreadable sources")),
          ),
      ),
    ).catch(() => undefined)

    if (abort.signal.aborted) return

    if (!batches) return void setFailed(true)
    setFailed(false)
    setAnswers(
      produce((draft) => batches.flat().forEach((entry) => (draft[entry.messageID] = entry.answer?.sources ?? null))),
    )
  }

  // Turns that ended and were never read.
  const unread = () => settledTerminals().filter((id) => answers[id] === undefined)

  // Turns read before Core chose their sources: its settled event reads each again once it has.
  const pending = () => settledTerminals().filter((id) => answers[id] === null)

  // Reads each turn once, as it ends (synchronizes with Core over its RPC).
  createKeyed(
    () => props.session.server.connected && unread().join(" "),
    () => void read(untrack(unread)),
  )

  // A connection that dropped may have missed settled events: the turns still pending read again when it returns.
  createKeyed(
    () => props.session.server.connected,
    () => {
      const ids = untrack(pending)

      if (ids.length > 0) void read(ids)
    },
  )

  // Keyed by the server's data controller, which a restarted server replaces.
  createKeyed(
    () => props.session.server.data,
    (data) =>
      onCleanup(
        data.listen(({ details }) => {
          // Core's Jolli plugin may load late on a cold location (AGENTS.md "Plugin Loading"): ask again for what failed.
          if (RETRY_EVENTS.some((type) => type === details.type))
            return void (failed() && read([...unread(), ...pending()]))
          const event = settled(details)

          if (Option.isSome(event) && event.value.data.sessionID === props.session.id)
            void read([event.value.data.messageID])
        }),
      ),
  )

  const label = (category: string) => {
    const known = WORK_CATEGORIES.find((item) => item === category)

    return known ? ctx.t(`sources.work.${known}`) : category
  }

  return (
    <div class="flex min-h-0 flex-col gap-4 overflow-y-auto p-3 text-13-regular">
      <For
        each={turns().filter((turn) => turn.prompt && turn.terminal)}
        fallback={<p class="text-v2-text-text-tertiary">{ctx.t("sources.empty")}</p>}
      >
        {(turn) => {
          const answer = () => answers[turn.terminal]

          const group = (kind: JolliSources.AnswerSource["kind"]) =>
            (answer() ?? []).filter((source) => source.kind === kind)

          return (
            <section class="flex flex-col gap-1">
              <h4 class="truncate font-medium">{turn.prompt}</h4>
              <Show
                when={answer()}
                fallback={
                  <p class="text-12 text-v2-text-text-tertiary">
                    {failed() && answer() === undefined ? ctx.t("sources.failed") : ctx.t("sources.pending")}
                  </p>
                }
              >
                {(list) => (
                  <Show
                    when={list().length > 0}
                    fallback={<p class="text-12 text-v2-text-text-tertiary">{ctx.t("sources.none")}</p>}
                  >
                    <Group ctx={ctx} title={ctx.t("sources.materials")} items={group("material")} />
                    <Group ctx={ctx} title={ctx.t("sources.work")} items={group("student_work")} category={label} />
                    <Group ctx={ctx} title={ctx.t("sources.web")} items={group("web")} />
                  </Show>
                )}
              </Show>
            </section>
          )
        }}
      </For>
    </div>
  )
}

function Group(props: {
  readonly ctx: Ctx
  readonly title: string
  readonly items: readonly JolliSources.AnswerSource[]
  readonly category?: (category: string) => string
}) {
  return (
    <Show when={props.items.length > 0}>
      <p class="text-12 text-v2-text-text-tertiary">{props.title}</p>
      <ul class="flex flex-col gap-0.5">
        <For each={props.items}>
          {(source) => (
            <li class="truncate">
              <Show when={source.url} fallback={source.title}>
                {(url) => (
                  <a
                    href={url()}
                    class="underline"
                    onClick={(event) => {
                      event.preventDefault()
                      void props.ctx.system.openExternal(url())
                    }}
                  >
                    {source.title}
                  </a>
                )}
              </Show>
              <Show when={source.kind === "student_work" && source.category}>
                {(category) => (
                  <span class="text-v2-text-text-tertiary"> · {props.category?.(category()) ?? category()}</span>
                )}
              </Show>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}
