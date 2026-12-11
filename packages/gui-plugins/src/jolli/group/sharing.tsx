import { createLatest } from "@opencode/plugin/gui"
import { Option, Schema } from "effect"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import type { GroupApi, GroupChat, GroupContext, GroupResult } from "./types"

const Snapshot = Schema.decodeUnknownOption(
  Schema.Struct({
    role: Schema.String,
    visibility: Schema.Struct({
      shares: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            subjectIsClass: Schema.Boolean,
            subjectUserId: Schema.optionalKey(Schema.Int),
            groupId: Schema.optionalKey(Schema.Int),
            groupName: Schema.optionalKey(Schema.String),
            name: Schema.optionalKey(Schema.String),
            canRevoke: Schema.optionalKey(Schema.Boolean),
          }),
        ),
      ),
    }),
    members: Schema.Array(
      Schema.Struct({
        userId: Schema.Int,
        userName: Schema.NullOr(Schema.String),
        userEmail: Schema.String,
        role: Schema.String,
      }),
    ),
    board: Schema.Struct({ groups: Schema.Array(Schema.Struct({ id: Schema.Int, name: Schema.String })) }),
  }),
)

export default function GroupSharing(props: {
  readonly ctx: GroupContext
  readonly api: GroupApi
  readonly chat: () => GroupChat | undefined
  readonly close: () => void
  readonly accept: (result: GroupResult, id: string) => boolean
}) {
  const staffRoles = new Set(["space-owner", "space-manager", "course-instructor"])
  const t = props.ctx.t
  const id = props.chat()?.id ?? ""
  const abort = new AbortController()
  onCleanup(() => abort.abort())
  const [tick, setTick] = createSignal(0)
  const [search, setSearch] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)

  const snapshot = createLatest(tick, async (_, signal) => {
    const response = await props.api.share.get(
      { chatID: id },
      { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
    )

    if (signal.aborted || !props.accept(response, id)) return

    return Option.getOrUndefined(Snapshot(response.resource))
  })

  const refresh = () => setTick((value) => value + 1)
  const available = () => !snapshot.error && snapshot.latest
  const shares = () => (available() ? (snapshot.latest?.visibility.shares ?? []) : [])
  const staff = () => snapshot.latest?.role === "staff"

  const rows = createMemo(() => {
    const term = search().trim().toLowerCase()

    const taken = new Set([
      ...(props.chat()?.group.participants.map((person) => person.userId) ?? []),
      ...shares().flatMap((share) => (share.subjectUserId === undefined ? [] : [share.subjectUserId])),
    ])

    return (snapshot.latest?.members ?? [])
      .filter(
        (person) =>
          !taken.has(person.userId) &&
          (staff() || staffRoles.has(person.role)) &&
          (person.userName ?? person.userEmail).toLowerCase().includes(term),
      )
      .slice(0, 40)
  })

  const groups = () =>
    (snapshot.latest?.board.groups ?? []).filter((group) => !shares().some((share) => share.groupId === group.id))

  const write = async (request: (signal: AbortSignal) => Promise<GroupResult>) => {
    if (busy()) return
    setBusy(true)
    const answer = await request(AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)])).catch(() => undefined)

    if (abort.signal.aborted) return
    setFailed(!answer || !props.accept(answer, id))
    setBusy(false)
    refresh()
  }

  return (
    <section
      class="flex max-h-[45%] flex-col gap-2 overflow-y-auto border-b border-v2-border-border-muted p-4"
      aria-label={t("groupChat.share")}
    >
      <div class="flex items-center justify-between gap-2">
        <h3 class="text-14-medium">{t("groupChat.share")}</h3>
        <props.ctx.ui.Button size="small" variant="ghost-muted" onClick={props.close}>
          {t("groupChat.close")}
        </props.ctx.ui.Button>
      </div>
      <Show
        when={available()}
        fallback={<p role="status">{snapshot.loading ? t("groupChat.loading") : t("groupChat.listFailed")}</p>}
      >
        <For each={shares()}>
          {(share) => {
            const remove = (signal: AbortSignal) =>
              share.groupId !== undefined
                ? props.api.share.removeGroup({ chatID: id, groupId: String(share.groupId) }, { signal })
                : props.api.share.remove(
                    { chatID: id, subject: share.subjectIsClass ? "everyone" : String(share.subjectUserId) },
                    { signal },
                  )

            return (
              <div class="flex items-center justify-between gap-2">
                <span>{share.subjectIsClass ? t("groupChat.class") : (share.groupName ?? share.name)}</span>
                <Show
                  when={
                    share.canRevoke &&
                    (share.subjectIsClass || share.subjectUserId !== undefined || share.groupId !== undefined)
                  }
                >
                  <props.ctx.ui.Button
                    size="small"
                    variant="ghost-muted"
                    disabled={busy()}
                    onClick={() => void write(remove)}
                  >
                    {t("groupChat.remove")}
                  </props.ctx.ui.Button>
                </Show>
              </div>
            )
          }}
        </For>
        <Show when={staff()}>
          <Show when={!shares().some((share) => share.subjectIsClass)}>
            <props.ctx.ui.Button
              size="small"
              variant="ghost-muted"
              disabled={busy()}
              onClick={() =>
                void write((signal) => props.api.share.add({ chatID: id, subject: "everyone" }, { signal }))
              }
            >
              {t("groupChat.shareClass")}
            </props.ctx.ui.Button>
          </Show>
          <For each={groups()}>
            {(group) => (
              <props.ctx.ui.Button
                size="small"
                variant="ghost-muted"
                disabled={busy()}
                onClick={() =>
                  void write((signal) =>
                    props.api.share.add({ chatID: id, subject: { groupId: group.id } }, { signal }),
                  )
                }
              >
                {t("groupChat.shareWith", { name: group.name })}
              </props.ctx.ui.Button>
            )}
          </For>
        </Show>
        <input
          type="search"
          aria-label={t("groupChat.findPeople")}
          placeholder={t("groupChat.findPeople")}
          class="rounded border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-2"
          value={search()}
          onInput={(event) => setSearch(event.currentTarget.value)}
        />
        <For each={rows()}>
          {(person) => (
            <props.ctx.ui.Button
              size="small"
              variant="ghost-muted"
              disabled={busy()}
              onClick={() =>
                void write((signal) => props.api.share.add({ chatID: id, subject: person.userId }, { signal }))
              }
            >
              {t("groupChat.shareWith", { name: person.userName ?? person.userEmail })}
            </props.ctx.ui.Button>
          )}
        </For>
      </Show>
      <Show when={failed()}>
        <p role="alert">{t("groupChat.changeFailed")}</p>
      </Show>
    </section>
  )
}
