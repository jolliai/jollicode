import { createLatest } from "@opencode/plugin/gui"
import { createSignal, For, onCleanup, Show } from "solid-js"
import type { GroupApi, GroupContext } from "./types"

export default function People(props: {
  readonly ctx: GroupContext
  readonly api: GroupApi
  readonly courses?: readonly { readonly id: string; readonly title: string; readonly code: string }[]
  readonly course: string
  readonly existing?: readonly number[]
  readonly save: (courseId: string, ids: number[], title: string | undefined, signal: AbortSignal) => Promise<boolean>
  readonly close: () => void
}) {
  const t = props.ctx.t
  const abort = new AbortController()
  onCleanup(() => abort.abort())

  const editing = props.courses === undefined

  const [course, setCourse] = createSignal(
    editing || props.courses?.some((item) => item.id === props.course) ? props.course : (props.courses?.[0]?.id ?? ""),
  )

  const [name, setName] = createSignal("")
  const [search, setSearch] = createSignal("")
  const [selected, setSelected] = createSignal<readonly number[]>([])
  const [pending, setPending] = createSignal(false)
  const [failed, setFailed] = createSignal(false)

  const people = createLatest(course, (courseId, signal) =>
    props.api
      .people({ courseId }, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
      .then((answer) => ({ courseId, answer })),
  )

  const choices = () => {
    const latest = people.latest
    const query = search().toLowerCase().trim()

    if (latest?.courseId !== course() || latest.answer.status !== "ok") return []

    return (latest.answer.people ?? []).filter(
      (person) => !props.existing?.includes(person.userId) && person.name.toLowerCase().includes(query),
    )
  }

  const save = async () => {
    if (pending() || !selected().length || !course()) return
    setPending(true)
    setFailed(false)

    const done = await props
      .save(course(), [...selected()], name().trim() || undefined, abort.signal)
      .catch(() => false)

    if (!abort.signal.aborted) {
      setPending(false)
      setFailed(!done)
    }
  }

  return (
    <form
      class="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <h2 class="text-16-medium">{t(editing ? "groupChat.addPeople" : "groupChat.create")}</h2>
      <fieldset disabled={pending()} class="flex min-w-0 flex-col gap-2">
        <Show when={props.courses}>
          <label class="flex flex-col gap-1">
            {t("groupChat.course")}
            <select
              class="rounded border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-2"
              value={course()}
              onChange={(event) => {
                setSelected([])
                setSearch("")
                setCourse(event.currentTarget.value)
              }}
            >
              <For each={props.courses}>
                {(item) => (
                  <option value={item.id}>
                    {item.code} · {item.title}
                  </option>
                )}
              </For>
            </select>
          </label>
          <label class="flex flex-col gap-1">
            {t("groupChat.name")}
            <input
              class="rounded border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-2"
              value={name()}
              maxLength={200}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </label>
        </Show>
        <label class="flex flex-col gap-1">
          {t("groupChat.findPeople")}
          <input
            class="rounded border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-2"
            value={search()}
            onInput={(event) => setSearch(event.currentTarget.value)}
          />
        </label>
        <div class="max-h-64 overflow-y-auto">
          <For
            each={choices()}
            fallback={
              <p role="status">
                {people.loading
                  ? t("groupChat.loading")
                  : people.error || people.latest?.answer.status !== "ok"
                    ? t("groupChat.listFailed")
                    : t("groupChat.noPeople")}
              </p>
            }
          >
            {(person) => (
              <label class="flex items-center gap-2 p-1">
                <input
                  type="checkbox"
                  checked={selected().includes(person.userId)}
                  onChange={(event) =>
                    setSelected((previous) =>
                      event.currentTarget.checked
                        ? [...previous, person.userId]
                        : previous.filter((id) => id !== person.userId),
                    )
                  }
                />
                {person.name}
              </label>
            )}
          </For>
        </div>
      </fieldset>
      <Show when={failed()}>
        <p role="alert">{t("groupChat.changeFailed")}</p>
      </Show>
      <div class="flex gap-2">
        <props.ctx.ui.Button type="submit" disabled={pending() || !selected().length}>
          {t(editing ? "groupChat.addPeople" : "groupChat.create")}
        </props.ctx.ui.Button>
        <props.ctx.ui.Button type="button" variant="ghost-muted" onClick={props.close}>
          {t("groupChat.close")}
        </props.ctx.ui.Button>
      </div>
    </form>
  )
}
