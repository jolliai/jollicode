// The side panel's Share tab: who can read a course session on Jolli, and sharing it with people in its course. Loaded
// when the tab first shows. Ported from v1 `components/session/session-share-panel.tsx`.
import { createLatest, type MountedSession, type Plugin } from "@opencode/plugin/gui"
import { Jolli } from "@opencode/schema/jolli"
import { TextInput } from "@opencode/ui/text-input"
import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from "solid-js"
import { READ_TIMEOUT_MS, type CourseStore } from "./course-store"
import type definition from "./index"
import { shareKey, type Shares } from "./share"
import { matchCandidates, pickerState, RENDER_CAP, shareCandidates, writeRefusal } from "./share-rules"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

export default function SharePanel(props: {
  readonly ctx: Ctx
  readonly session: MountedSession
  readonly shares: Shares
  /** The signed-in account, which keys every answer. */
  readonly account: string | undefined
  readonly courses: CourseStore
}) {
  const ctx = props.ctx
  const key = () => shareKey(props.session.key, props.account)
  const [tick, setTick] = createSignal(0)
  const [busy, setBusy] = createSignal(false)
  const [refusal, setRefusal] = createSignal<Jolli.ShareRefusal>()
  const [search, setSearch] = createSignal("")
  const api = () => props.session.server.client.experimental.jolli.share

  // The panel asks again each time it opens: a grant withdrawn on the web must not linger where the student acts.
  const read = createLatest(
    () => props.session.server.connected && JSON.stringify([key(), tick()]),
    async (_, signal) => {
      const current = key()

      props.shares.read(
        current,
        await api().get(
          { sessionID: props.session.id },
          { signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) },
        ),
      )
    },
  )

  const answer = () => props.shares.full(key())
  const unsynced = () => answer()?.status === "unsynced"
  const readers = () => (unsynced() ? [] : (answer()?.readers ?? []))
  const candidates = createMemo(() => shareCandidates(answer()?.members ?? [], readers()))
  const matched = createMemo(() => matchCandidates(candidates(), search()))
  const staff = () => matched().filter((member) => member.kind === "staff")
  const students = () => matched().filter((member) => member.kind === "student")
  const classShared = () => readers().some((reader) => reader.kind === "class")

  // The gateway's course code first, then the catalog's code or title, then "this course".
  const code = () => {
    const share = answer()
    const course = props.courses.course(share?.courseId ?? undefined)

    return share?.courseCode || course?.code || course?.title || ctx.t("share.thisCourse")
  }

  /** Runs one write at a time; each write's answer lands as it comes, so a run refused halfway shows what did land. */
  const run = (task: () => Promise<Jolli.SessionShare | undefined>) => {
    if (busy() || unsynced()) return
    setBusy(true)
    setRefusal(undefined)
    void task()
      .then(
        (result) => setRefusal(result && writeRefusal(result)),
        () => setRefusal("unknown"),
      )
      .finally(() => setBusy(false))
  }

  // The session a gesture writes to, taken when it starts: the panel follows the routed session without remounting, so
  // a write lands, and a run of them goes on, under the session it began for, as `read` does.
  const target = () => ({ sessionID: props.session.id, key: key() })

  const add = (subject: Jolli.ShareSubject, to = target()) =>
    api()
      .add({ sessionID: to.sessionID, subject }, { signal: ctx.signal })
      .then((write) => {
        props.shares.wrote(to.key, write)

        return write
      })

  // Names several people in one gesture, in turn, stopping at the first write that does not land.
  const addEach = async (
    [first, ...rest]: readonly number[],
    to = target(),
  ): Promise<Jolli.SessionShare | undefined> => {
    if (first === undefined) return undefined
    const result = await add(first, to)

    if (result.status !== "ok" || rest.length === 0) return result

    return addEach(rest, to)
  }

  // `remove` answers 200 with the refusal in its body's status.
  const remove = (subject: Jolli.ShareSubject) =>
    run(() => {
      const to = target()

      return api()
        .remove({ sessionID: to.sessionID, subject: String(subject) }, { signal: ctx.signal })
        .then((write) => {
          props.shares.wrote(to.key, write)

          return write
        })
    })

  const refusalText = (code: Jolli.ShareRefusal) => {
    if (code === "subject_not_in_course") return ctx.t("share.refusal.subjectNotInCourse")

    if (code === "subject_is_owner") return ctx.t("share.refusal.subjectIsOwner")

    if (code === "conversation_has_no_course") return ctx.t("share.refusal.noCourse")

    if (code === "access_not_writable") return ctx.t("share.refusal.accessNotWritable")

    return ctx.t("share.refusal.unknown")
  }

  const retry = () => setTick((value) => value + 1)

  const people = (
    <section class="flex flex-col gap-1">
      <h4 class="text-12 text-v2-text-text-tertiary">{ctx.t("share.peopleWithAccess")}</h4>
      <Row title={ctx.t("share.you")} detail={ctx.t("share.owner")} />
      <For each={readers()}>
        {(reader) => (
          <Row
            title={reader.kind === "person" ? reader.name : ctx.t("share.classRow", { code: code() })}
            detail={
              reader.kind === "person"
                ? [reader.detail, ctx.t(`share.access.${reader.access}`)].filter(Boolean).join(" · ")
                : ctx.plural("share.classSize", reader.classSize)
            }
            action={
              <ctx.ui.Button
                size="small"
                variant="ghost-muted"
                disabled={busy()}
                onClick={() => remove(reader.kind === "person" ? reader.userId : Jolli.EVERYONE)}
              >
                {ctx.t("share.remove")}
              </ctx.ui.Button>
            }
          />
        )}
      </For>
      <Show when={refusal()}>
        {(code) => (
          <p role="alert" class="text-12">
            {refusalText(code())}
          </p>
        )}
      </Show>
    </section>
  )

  const group = (label: string, members: readonly Jolli.ShareMember[], bulk?: { label: string; run: () => void }) => (
    <Show when={members.length > 0}>
      <section class="flex flex-col gap-1">
        <div class="flex items-center justify-between">
          <h4 class="text-12 text-v2-text-text-tertiary">{label}</h4>
          <Show when={bulk}>
            {(action) => (
              <ctx.ui.Button size="small" variant="ghost-muted" disabled={busy()} onClick={action().run}>
                {action().label}
              </ctx.ui.Button>
            )}
          </Show>
        </div>
        <For each={members.slice(0, RENDER_CAP)}>
          {(member) => (
            <Row
              title={member.name}
              detail={member.detail}
              action={
                <ctx.ui.Button
                  size="small"
                  variant="ghost-muted"
                  disabled={busy()}
                  aria-label={ctx.t("share.shareWith", { name: member.name })}
                  onClick={() => run(() => add(member.userId))}
                >
                  {ctx.t("share.action")}
                </ctx.ui.Button>
              }
            />
          )}
        </For>
        <Show when={members.length > RENDER_CAP}>
          <p class="text-12 text-v2-text-text-tertiary">{ctx.plural("share.more", members.length - RENDER_CAP)}</p>
        </Show>
      </section>
    </Show>
  )

  return (
    <div class="flex min-h-0 flex-col gap-4 overflow-y-auto p-3 text-13-regular" data-component="jolli-share">
      <div class="flex flex-col gap-1 text-12 text-v2-text-text-tertiary">
        <p>{ctx.t("share.help.private")}</p>
        <p>{ctx.t("share.help.live")}</p>
        <p>{ctx.t("share.help.onlyThisCourse", { code: code() })}</p>
      </div>
      <Switch>
        <Match when={!answer() && !read.error}>
          <p class="text-v2-text-text-tertiary">{ctx.t("dialog.loading")}</p>
        </Match>
        <Match when={(!answer() && read.error) || answer()?.status === "unreachable"}>
          <p>{ctx.t("share.unreachable")}</p>
          <ctx.ui.Button size="small" variant="ghost-muted" onClick={retry}>
            {ctx.t("dialog.retry")}
          </ctx.ui.Button>
        </Match>
        {/* A session the gateway has not seen yet, and one in no course, have nothing to share yet. */}
        <Match when={unsynced()}>
          <p>{ctx.t("share.unsynced")}</p>
          {people}
        </Match>
        <Match when={answer()?.courseId === null}>
          <p>{ctx.t("share.noCourse")}</p>
          {people}
        </Match>
        <Match when={answer()}>
          {(share) => (
            <>
              {people}
              <Switch>
                <Match when={pickerState(share(), candidates()) === "roster-unavailable"}>
                  <p>{ctx.t("share.rosterUnavailable", { code: code() })}</p>
                  <ctx.ui.Button size="small" variant="ghost-muted" onClick={retry}>
                    {ctx.t("dialog.retry")}
                  </ctx.ui.Button>
                </Match>
                <Match when={pickerState(share(), candidates()) === "nobody-else"}>
                  <p>{ctx.t("share.nobodyElse", { code: code() })}</p>
                </Match>
                <Match when={pickerState(share(), candidates()) === "exhausted"}>
                  <p>{ctx.t("share.exhausted")}</p>
                </Match>
                <Match when={true}>
                  <TextInput
                    appearance="large"
                    role="searchbox"
                    aria-label={ctx.t("share.addPeople", { code: code() })}
                    placeholder={ctx.t("share.addPeople", { code: code() })}
                    autocomplete="off"
                    spellcheck={false}
                    value={search()}
                    onInput={(event) => setSearch(event.currentTarget.value)}
                  />
                  <Show
                    when={matched().length > 0}
                    fallback={<p class="text-12">{ctx.t("share.noMatch", { code: code() })}</p>}
                  >
                    {/* Staff lead: a student scanning the list is usually after the one name they are sure of. */}
                    {/* "All staff" names everyone it adds, so it stays away while a search narrows the list: it
                        would add only the staff shown. */}
                    {group(
                      ctx.t("share.staff"),
                      staff(),
                      search().trim()
                        ? undefined
                        : {
                            label: ctx.t("share.allStaff"),
                            run: () => run(() => addEach(staff().map((member) => member.userId))),
                          },
                    )}
                    {/* "All N students" writes the class-wide grant, which admits whoever joins later. */}
                    {group(
                      ctx.t("share.students"),
                      students(),
                      classShared()
                        ? undefined
                        : {
                            label: ctx.plural("share.allStudents", share().classSize),
                            run: () => run(() => add(Jolli.EVERYONE)),
                          },
                    )}
                  </Show>
                </Match>
              </Switch>
            </>
          )}
        </Match>
      </Switch>
    </div>
  )
}

function Row(props: { readonly title: string; readonly detail?: string; readonly action?: JSX.Element }) {
  return (
    <div class="flex min-w-0 items-center gap-2">
      <div class="flex min-w-0 flex-1 flex-col">
        <span class="truncate">{props.title}</span>
        <Show when={props.detail}>
          <span class="truncate text-12 text-v2-text-text-tertiary">{props.detail}</span>
        </Show>
      </div>
      {props.action}
    </div>
  )
}
