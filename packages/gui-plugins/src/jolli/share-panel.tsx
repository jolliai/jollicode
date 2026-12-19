// The side panel's Share tab: who can read a course session on Jolli, and sharing it with people in its course. Loaded
// when the tab first shows. Ported from v1 `components/session/session-share-panel.tsx`.
import { createKeyed, createLatest, type MountedSession, type Plugin } from "@opencode/plugin/gui"
import { Jolli } from "@opencode/schema/jolli"
import { TextInput } from "@opencode/ui/text-input"
import { Option, Schema } from "effect"
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch, type JSX } from "solid-js"
import { READ_TIMEOUT_MS, type CourseStore } from "./course-store"
import type { GroupChats } from "./group/chats"
import { taskChatFailure } from "./group/task-chat"
import type definition from "./index"
import { shareKey, type Shares } from "./share"
import { matchCandidates, pickerState, RENDER_CAP, shareCandidates, writeRefusal } from "./share-rules"
import {
  groupShareFailure,
  shareClosed,
  shareSessionToGroup,
  type GroupShareCard,
  type GroupShares,
} from "./share-to-group"
import { shortTime } from "./task-copy"
import type { TaskHeading } from "./task"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

/** What sharing a session into its group's task chat needs from the plugin. */
export type GroupShareSource = {
  readonly shares: GroupShares
  /** The group chats, while group chat is on. */
  readonly chats: () => GroupChats | undefined
  /** The session's task as last read, and that read's number. */
  readonly task: () => { readonly courseId: string; readonly heading: TaskHeading; readonly read: number } | undefined
  /** Reads the session's task again. */
  readonly refresh: () => void
  /** Shows a group chat on its page. */
  readonly open: (id: string) => void
}

const sharedSessionID = Schema.decodeUnknownOption(Jolli.SharedSessionID)

const groupChatID = Schema.decodeUnknownOption(Jolli.GroupChatID)

export default function SharePanel(props: {
  readonly ctx: Ctx
  readonly session: MountedSession
  readonly shares: Shares
  /** The signed-in account, which keys every answer. */
  readonly account: string | undefined
  readonly courses: CourseStore
  /** Sharing the session into its group's task chat, at a group's Jolli Code task. */
  readonly group?: GroupShareSource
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
      <Show when={props.group}>{(group) => <GroupShareBand ctx={ctx} session={props.session} group={group()} />}</Show>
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

/**
 * Sharing the session with its group: a card in the group's task chat at the task, which the group reads read only.
 * Offered only on a session at a group's Jolli Code task the group has not handed in, before a due date it stops at;
 * the gateway decides the rest and its refusal is told. Ported from v1 `GroupShareBand` and `useShareToGroup`.
 */
function GroupShareBand(props: {
  readonly ctx: Ctx
  readonly session: MountedSession
  readonly group: GroupShareSource
}) {
  const ctx = props.ctx
  const shares = props.group.shares
  // The clock the due date is read against: it moves at the due date where the assignment stops there, at every read
  // of the task, and when the window comes back (a timer is late after the machine sleeps).
  const [now, setNow] = createSignal(Date.now())
  const tick = () => setNow(Date.now())

  window.addEventListener("focus", tick)
  document.addEventListener("visibilitychange", tick)
  onCleanup(() => {
    window.removeEventListener("focus", tick)
    document.removeEventListener("visibilitychange", tick)
  })
  createKeyed(() => props.group.task(), tick)
  createKeyed(
    () => props.group.task()?.heading.share?.closesAt ?? undefined,
    (closesAt) => {
      const wait = Date.parse(closesAt) - Date.now()

      if (!(wait > 0)) return
      // A timer waits at most about 24.8 days; a later due date is waited for again from the next read.
      const timer = setTimeout(tick, Math.min(wait + 1000, 2 ** 31 - 1))

      onCleanup(() => clearTimeout(timer))
    },
  )

  const target = () => {
    const task = props.group.task()
    const share = task?.heading.share

    now()

    if (!share || !props.group.chats() || shareClosed(share)) return undefined
    // The local session's id is its conversation's public id on the gateway.
    const sessionID = Option.getOrUndefined(sharedSessionID(props.session.id))

    return sessionID && { ...share, courseId: task.courseId, sessionID, read: task.read }
  }

  const standing = () => {
    const value = target()

    return value && shares.standing(value.sessionID, value.card)
  }

  /** Whether the due date passed by the clock now; a click asks again rather than be refused after confirming. */
  const closed = (value: { readonly closesAt: string | null }) => {
    if (!shareClosed(value)) return false
    ctx.toast.show({ variant: "error", title: ctx.t("groupChat.refusal.stopped") })
    tick()

    return true
  }

  const share = async () => {
    const value = target()

    if (!value || !shares.ready() || shares.sharing() || standing()?.state === "live" || closed(value)) return

    const confirmed = await ctx.dialogs.confirm({
      title: ctx.t("groupShare.confirmTitle", { group: value.groupName }),
      description: ctx.t("groupShare.confirmDetail", { group: value.groupName, members: value.members.join(", ") }),
      confirm: ctx.t("groupShare.confirm"),
    })

    // Read again as it stands now: another click or window may have shared it while this was being confirmed, the
    // session or task on screen may have changed, or the task closed.
    const current = target()
    const chats = props.group.chats()

    if (
      !confirmed ||
      !chats ||
      shares.sharing() ||
      !current ||
      current.sessionID !== value.sessionID ||
      current.assignmentId !== value.assignmentId ||
      current.partId !== value.partId ||
      standing()?.state === "live" ||
      closed(current)
    )
      return

    shares.setSharing(true)

    const outcome = await shareSessionToGroup({
      groupChatID: current.groupChatID,
      requests: (chatID) => shares.requests({ server: props.session.server.id, chatID, sessionID: current.sessionID }),
      current: () => props.group.chats() === chats,
      open: () =>
        chats
          .openTask(
            { courseId: current.courseId, assignmentId: current.assignmentId, partId: current.partId },
            ctx.signal,
          )
          .catch(() => undefined),
      post: (chatID, clientRequestId) =>
        chats
          .api()
          .post(
            { chatID, message: "", clientRequestId, sharedSessionId: current.sessionID },
            { signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) },
          )
          .then((answer) => {
            chats.accept(answer, chatID)

            return answer
          })
          .catch(() => undefined),
    }).finally(() => shares.setSharing(false))

    if (outcome.kind === "stale") return

    if (outcome.kind === "open-failed") {
      const notice = taskChatFailure(outcome.answer)

      return void ctx.toast.show({ variant: "error", title: "key" in notice ? ctx.t(notice.key) : notice.message })
    }

    if (outcome.kind === "post-failed") {
      const notice = groupShareFailure(outcome.answer)

      return void ctx.toast.show({ variant: "error", title: "key" in notice ? ctx.t(notice.key) : notice.message })
    }

    // Shared from now, into the chat it was posted in, before a read of the task names it; that read confirms it.
    shares.markShared(current.sessionID, outcome.chatID, current.read)
    props.group.refresh()
    chats.update()
    ctx.toast.show({
      variant: "success",
      title: ctx.t("groupShare.done", { group: current.groupName }),
      actions: [{ label: ctx.t("groupShare.openChat"), run: () => props.group.open(outcome.chatID) }],
    })
  }

  /** Opens the task chat the session is shared in, where its card can be withdrawn. */
  const openChat = async () => {
    const value = target()
    const chats = props.group.chats()

    if (!value || !chats) return
    const known = Option.getOrUndefined(groupChatID(value.groupChatID)) ?? shares.postedChatID(value.sessionID)

    // A course in the student's own org names no chat in its task read (its id carries no org to name the chat in),
    // so the gateway is asked which chat the task has, as sharing does.
    const opened = known
      ? undefined
      : await chats
          .openTask({ courseId: value.courseId, assignmentId: value.assignmentId, partId: value.partId }, ctx.signal)
          .catch(() => undefined)

    const chatID = known ?? (opened?.status === "ok" ? Option.getOrUndefined(groupChatID(opened.createdId)) : undefined)

    if (chatID) return props.group.open(chatID)
    const notice = taskChatFailure(opened)

    ctx.toast.show({ variant: "error", title: "key" in notice ? ctx.t(notice.key) : notice.message })
  }

  // Where the session stands in the chat already, said in place of the members: they are the ones reading it.
  const standingText = (card: GroupShareCard) => {
    if (card.state === "live") return ctx.t("groupShare.shared")

    return card.frozenAt && !Number.isNaN(Date.parse(card.frozenAt))
      ? ctx.t("groupShare.sharedAsOf", { time: shortTime(card.frozenAt) })
      : ctx.t("groupShare.sharedFrozen")
  }

  return (
    <Show when={target()}>
      {(value) => (
        <section
          class="flex flex-col gap-1 border-b border-v2-border-border-muted pb-3"
          aria-label={ctx.t("groupShare.action")}
        >
          <h4 class="text-12 text-v2-text-text-tertiary">{ctx.t("groupShare.action")}</h4>
          <div class="flex min-w-0 items-center gap-2">
            <div class="flex min-w-0 flex-1 flex-col">
              <span class="truncate">{value().groupName}</span>
              {/* Where the session stands is a sentence, so it wraps; the members' names are one line. */}
              <Show
                when={standing()}
                fallback={<span class="truncate text-12 text-v2-text-text-tertiary">{value().members.join(", ")}</span>}
              >
                {(card) => <span class="break-words text-12 text-v2-text-text-tertiary">{standingText(card())}</span>}
              </Show>
            </div>
            <Show
              when={standing()?.state !== "live"}
              fallback={
                <ctx.ui.Button size="small" variant="ghost-muted" onClick={openChat}>
                  {ctx.t("groupShare.openChat")}
                </ctx.ui.Button>
              }
            >
              <ctx.ui.Button
                size="small"
                variant="ghost-muted"
                disabled={shares.sharing() || !shares.ready()}
                onClick={() => void share()}
              >
                {ctx.t(standing() ? "groupShare.again" : "groupShare.confirm")}
              </ctx.ui.Button>
            </Show>
          </div>
        </section>
      )}
    </Show>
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
