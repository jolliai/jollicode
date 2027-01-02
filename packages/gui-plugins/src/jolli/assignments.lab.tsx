import { usePlugin } from "@opencode/plugin/gui"
import { Session } from "@opencode/schema/session"
import { DialogProvider, useDialog } from "@opencode/ui/context/dialog"
import { Toast } from "@opencode/ui/toast"
import { Schema } from "effect"
import { createSignal, For, onCleanup } from "solid-js"
import AssignmentsDialog from "./assignments"
import { createAssignmentStarts } from "./assignment-starts"
import type definition from "./index"
import type { CourseTaskInput, CourseTaskOutput } from "./task"

function HeldStarts(props: { practice: boolean; preview?: boolean }) {
  const ctx = usePlugin<typeof definition>()
  const dialog = useDialog()
  const starts = createAssignmentStarts(ctx.signal)
  const [requests, setRequests] = createSignal<{ id: Session.ID; result: PromiseWithResolvers<CourseTaskOutput> }[]>([])
  const [page, setPage] = createSignal("Another page")
  const [scope, setScope] = createSignal("student-a")
  const [refreshes, setRefreshes] = createSignal(0)
  const [closed, setClosed] = createSignal(0)

  const [listedSession, setListedSession] = createSignal<Session.ID | undefined>(
    props.practice ? Session.ID.create() : undefined,
  )

  const assignment = {
    id: "org:assignment:1",
    courseId: "org:course:1",
    courseCode: "LAB",
    title: "Held assignment",
    dueAt: null,
    stopAtDue: false,
    tasksHandedIn: 0,
    tasksTotal: 1,
  }

  const selection = {
    courseId: Schema.Literal(assignment.courseId),
    assignmentId: Schema.Literal(assignment.id),
  }

  const decodeStart = Schema.decodeUnknownSync(
    Schema.Struct({
      ...selection,
      sessionID: Session.ID,
      assistantId: Schema.Literal("org:assistant:1"),
      partId: Schema.Literal("org:part:1"),
    }),
  )

  const decodeDecision = Schema.decodeUnknownSync(
    Schema.Struct({
      ...selection,
      confirmationID: Schema.Literal("review"),
      decision: Schema.Literals(["confirm", "reject"]),
    }),
  )

  const [submissions, setSubmissions] = createSignal(0)
  const receipt = { status: "submitted" as const, turnedInAt: "2030-01-01T12:00:00Z" }

  const call = (method: string, input: CourseTaskInput, signal: AbortSignal): Promise<CourseTaskOutput> => {
    if (method === "list") return Promise.resolve({ assignments: [assignment] })

    if (method === "turnIn") {
      if (decodeDecision(input).decision === "reject") return Promise.resolve({ status: "rejected" })
      setSubmissions((count) => count + 1)

      return Promise.resolve(receipt)
    }

    if (method === "tasks") {
      Schema.decodeUnknownSync(Schema.Struct(selection))(input)

      if (submissions()) return Promise.resolve({ tasks: [], turnIn: receipt })
      const sessionID = listedSession()

      const task = {
        title: "Held task",
        assistantId: "org:assistant:1",
        partId: "org:part:1",
        model: { providerID: "fixture", id: "fixture" },
        restartable: props.practice,
      }

      return Promise.resolve({
        tasks: [sessionID ? { ...task, sessionID } : task],
        turnIn: props.preview
          ? {
              status: "ready",
              confirmationID: "review",
              lines: Array.from({ length: 40 }, (_, i) => [
                `Chat number ${i + 1}. A research discussion · 20 messages`,
                `Its project: github.com/class/advanced-coursework-${i + 1} · feature/calendar · 12 commits · PR #${i + 1}`,
              ]).flat(),
            }
          : { status: "blocked", message: "Complete the task first." },
      })
    }

    const request = { id: decodeStart(input).sessionID, result: Promise.withResolvers<CourseTaskOutput>() }
    const abort = () => request.result.reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    setRequests((items) => [...items, request])

    return request.result.promise.finally(() => signal.removeEventListener("abort", abort))
  }

  const open = () => {
    const startScope = scope()

    void dialog.show(() => {
      onCleanup(() => setClosed((value) => value + 1))

      return (
        <AssignmentsDialog
          dialog={{ close: () => dialog.close() }}
          call={call}
          starts={starts}
          startScope={startScope}
          initial={{ courseId: assignment.courseId, id: assignment.id }}
          changed={() => setRefreshes((value) => value + 1)}
          open={setPage}
        />
      )
    })
  }

  return (
    <>
      <div class="flex flex-wrap gap-2">
        <button onClick={open}>Open assignments</button>
        <button onClick={() => requests().at(-1)?.result.reject(new Error("Fixture start failed"))}>Fail start</button>
        <button
          onClick={() => requests().at(-1)?.result.reject(new DOMException("Fixture start timed out", "TimeoutError"))}
        >
          Time out start
        </button>
        <button
          onClick={() => {
            const request = requests().at(-1)

            if (!request) return
            setListedSession(request.id)
            request.result.resolve({ sessionID: request.id })
          }}
        >
          Complete start
        </button>
        <button onClick={() => setScope("student-b")}>Change student</button>
        <button onClick={() => setListedSession(undefined)}>Remove listed session</button>
        <button onClick={() => setListedSession(requests().at(-1)?.id)}>List pending session</button>
      </div>
      <output aria-label="Confirmed submissions">{submissions()}</output>
      <output aria-label="Current page">{page()}</output>
      <output aria-label="Start requests">{requests().length}</output>
      <output aria-label="Assignment refreshes">{refreshes()}</output>
      <output aria-label="Closed dialogs">{closed()}</output>
      <output aria-label="Listed session">{listedSession() ?? "none"}</output>
      <ol aria-label="Requested session IDs">
        <For each={requests()}>{(request) => <li>{request.id}</li>}</For>
      </ol>
      <Toast.Region />
    </>
  )
}

function Fixture(props: { practice: boolean; preview?: boolean }) {
  let container: HTMLDivElement | undefined

  return (
    <div class="flex gap-4">
      <div ref={container} class="flex-1" style={{ position: "relative", contain: "layout", "min-height": "760px" }} />
      <DialogProvider container={container}>
        <div class="w-60">
          <HeldStarts practice={props.practice} preview={props.preview} />
        </div>
      </DialogProvider>
    </div>
  )
}

export default { title: "Plugins/Jolli/Assignments", id: "jolli-assignments" }

/** The real dialog with held RPC replies; its plugin-owned start state survives closing and reopening. */
export const Held = { render: () => <Fixture practice={false} /> }

/** Each explicit restart of the newly listed session is a new practice, rather than a retry of the previous one. */
export const Practice = { render: () => <Fixture practice /> }

export const Review = { render: () => <Fixture practice={false} preview /> }
