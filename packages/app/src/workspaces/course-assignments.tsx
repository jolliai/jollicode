import { For, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Schema } from "effect"
import { Session } from "@opencode/schema/session"
import { Jolli } from "@opencode/schema/jolli"
import { retry } from "@opencode/util/retry"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { useDialog } from "@opencode/ui/context/dialog"
import type { ServerApi } from "@/runtime/server/api"
import { useLanguage } from "@/runtime/i18n/language"
import { transitionCourseAssignments, type CourseAssignmentsState } from "./course-assignments-machine"

const error = Schema.Struct({ error: Schema.String })

const list = Schema.decodeUnknownSync(
  Schema.Union([Schema.Struct({ assignments: Schema.Array(Jolli.CourseAssignmentChoice) }), error]),
)

const details = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({
      tasks: Schema.Array(Jolli.CourseTaskChoice),
      group: Schema.optionalKey(Jolli.CourseAssignmentGroup),
      turnIn: Jolli.CourseTurnInStatus,
    }),
    error,
  ]),
)

const answer = Schema.decodeUnknownSync(Jolli.CourseTurnInAnswer)

const opened = Schema.decodeUnknownSync(Schema.Union([Schema.Struct({ sessionID: Session.ID }), error]))

export function CourseAssignmentsDialog(props: {
  api: ServerApi
  open(sessionID: string): void
  location?: Parameters<ServerApi["rpc"]["call"]>[0]["location"]
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const abort = new AbortController()
  const [state, setState] = createStore<{ value: CourseAssignmentsState }>({ value: { type: "loading" } })
  const retries = new Map<string, Session.ID>()
  onCleanup(() => abort.abort())

  function dispatch(event: Parameters<typeof transitionCourseAssignments>[1]) {
    if (abort.signal.aborted) return
    setState("value", reconcile(transitionCourseAssignments(state.value, event)))
  }

  const call = async (method: Jolli.CourseTaskMethod, input: Parameters<ServerApi["rpc"]["call"]>[0]["input"]) =>
    (
      await props.api.rpc.call(
        { rpcID: "jolli.course-task", method, location: props.location, input },
        { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]) },
      )
    ).output

  function failure(cause: unknown) {
    dispatch({ type: "failed", message: cause instanceof Error ? cause.message : language.t("common.requestFailed") })
  }

  function loadList() {
    void retry(() => call("list", {}), {
      retryIf: (cause) =>
        !abort.signal.aborted && cause instanceof Error && cause.message === "RPC is unavailable: jolli.course-task",
    })
      .then((output) => {
        const items = list(output)

        if ("error" in items) throw new Error(items.error)
        dispatch({ type: "loaded", items: items.assignments })
      })
      .catch(failure)
  }

  onMount(loadList)

  function retryFailed() {
    const current = state.value

    if (current.type !== "error") return
    dispatch({ type: "retry" })

    if (current.item) return void load(current.item)
    loadList()
  }

  function select(item: typeof Jolli.CourseAssignmentChoice.Type) {
    if (state.value.type !== "list") return
    dispatch({ type: "selected", item })
    void load(item)
  }

  async function load(item: typeof Jolli.CourseAssignmentChoice.Type) {
    try {
      const view = details(await call("tasks", { courseId: item.courseId, assignmentId: item.id }))

      if ("error" in view) throw new Error(view.error)
      dispatch({ type: "details", view })
    } catch (cause) {
      failure(cause)
    }
  }

  async function start(task: typeof Jolli.CourseTaskChoice.Type) {
    const current = state.value

    if (current.type !== "details") return

    if (task.sessionID) {
      dialog.close()
      props.open(task.sessionID)

      return
    }

    const groupID = current.view.group?.id
    const key = JSON.stringify([current.item.id, task.partId, groupID])
    const sessionID = retries.get(key) ?? Session.ID.create()
    retries.set(key, sessionID)
    dispatch({ type: "starting" })

    try {
      const request = {
        sessionID,
        courseId: current.item.courseId,
        assignmentId: current.item.id,
        assistantId: task.assistantId,
        partId: task.partId,
        model: task.model,
      }

      const result = opened(await call("start", groupID === undefined ? request : { ...request, groupID }))

      if ("error" in result) throw new Error(result.error)

      if (abort.signal.aborted) return
      dialog.close()
      props.open(result.sessionID)
    } catch (cause) {
      failure(cause)
    }
  }

  async function decide(decision: "confirm" | "reject") {
    const current = state.value

    if (current.type !== "preview") return
    dispatch({ type: "answering" })

    try {
      const receipt = answer(
        await call("turnIn", {
          courseId: current.item.courseId,
          assignmentId: current.item.id,
          confirmationID: current.preview.confirmationID,
          decision,
        }),
      )

      if (receipt.status === "submitted") {
        dispatch({ type: "receipt", receipt })

        return
      }

      dispatch(receipt.status === "blocked" ? { type: "refresh", message: receipt.message } : { type: "refresh" })
      await load(current.item)
    } catch (cause) {
      failure(cause)
    }
  }

  const choosing = () => {
    const value = state.value

    return value.type === "list" ? value : undefined
  }

  const selected = () => {
    const value = state.value

    return value.type === "details" ? value : undefined
  }

  const preview = () => {
    const value = state.value

    return value.type === "preview" ? value : undefined
  }

  const failed = () => {
    const value = state.value

    return value.type === "error" ? value : undefined
  }

  return (
    <Dialog size="tall" fit preventBackdropDismiss={!!preview()}>
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitleGroup
          title={preview() ? language.t("course.assignments.turnIn") : language.t("course.assignments.title")}
        />
      </DialogHeader>
      <DialogBody class="min-h-0 overflow-y-auto flex flex-col gap-3">
        <Switch fallback={<Loader role="status" aria-label={language.t("common.loading")} />}>
          <Match when={choosing()} keyed>
            {(value) => (
              <For each={value.items} fallback={<span>{language.t("course.assignments.empty")}</span>}>
                {(item) => (
                  <Button variant="ghost" onClick={() => select(item)}>
                    {item.title} · {item.courseCode}
                    {item.turnedInAt ? ` · ${language.t("course.assignments.receipt")}` : ""}
                  </Button>
                )}
              </For>
            )}
          </Match>
          <Match when={selected()} keyed>
            {(value) => (
              <>
                <h3>{value.item.title}</h3>
                <For each={value.view.group?.lines}>{(line) => <p>{line}</p>}</For>
                <For each={value.view.group?.submitted}>{(line) => <p>{line}</p>}</For>
                <For each={value.view.tasks}>
                  {(task) => (
                    <Button variant="neutral" onClick={() => void start(task)}>
                      {task.title}
                    </Button>
                  )}
                </For>
                <Show when={value.message}>{(message) => <p role="status">{message()}</p>}</Show>
                <Switch>
                  <Match when={value.view.turnIn.status === "ready"}>
                    <Button variant="submit" onClick={() => dispatch({ type: "preview" })}>
                      {language.t("course.assignments.turnIn")}
                    </Button>
                  </Match>
                  <Match when={value.view.turnIn.status === "blocked" && value.view.turnIn.message}>
                    {(message) => <p>{message()}</p>}
                  </Match>
                  <Match when={value.view.turnIn.status === "submitted" && value.view.turnIn.turnedInAt}>
                    {(at) => (
                      <p role="status">
                        {language.t("course.assignments.receipt")} · {new Date(at()).toLocaleString()}
                        {value.view.turnIn.status === "submitted" && value.view.turnIn.groupName
                          ? ` · ${value.view.turnIn.groupName}`
                          : ""}
                      </p>
                    )}
                  </Match>
                </Switch>
              </>
            )}
          </Match>
          <Match when={preview()} keyed>
            {(value) => <For each={value.preview.lines}>{(line) => <p class="break-words">{line}</p>}</For>}
          </Match>
          <Match when={failed()}>{(value) => <p role="alert">{value().message}</p>}</Match>
        </Switch>
      </DialogBody>
      <Show when={preview()}>
        <DialogFooter>
          <Button
            variant="neutral"
            autofocus
            onClick={(event: MouseEvent) => {
              if (event.isTrusted) void decide("reject")
            }}
          >
            {language.t("common.cancel")}
          </Button>
          <Button
            variant="submit"
            onClick={(event: MouseEvent) => {
              if (event.isTrusted) void decide("confirm")
            }}
          >
            {language.t("course.assignments.turnIn")}
          </Button>
        </DialogFooter>
      </Show>
      <Show when={failed()}>
        {(value) => (
          <DialogFooter>
            <Show when={value().items}>
              <Button variant="ghost" onClick={() => dispatch({ type: "back" })}>
                {language.t("course.assignments.title")}
              </Button>
            </Show>
            <Button variant="neutral" autofocus onClick={retryFailed}>
              {language.t("common.retry")}
            </Button>
          </DialogFooter>
        )}
      </Show>
      <Show when={selected()}>
        <DialogFooter>
          <Button variant="ghost" onClick={() => dispatch({ type: "back" })}>
            {language.t("course.assignments.title")}
          </Button>
        </DialogFooter>
      </Show>
    </Dialog>
  )
}
