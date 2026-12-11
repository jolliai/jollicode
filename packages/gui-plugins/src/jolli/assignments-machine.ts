// The assignments dialog's steps: the list, one assignment's tasks, starting a task, and turning the assignment in.
import type { Jolli } from "@opencode/schema/jolli"

type Choice = typeof Jolli.CourseAssignmentChoice.Type

type Receipt = typeof Jolli.CourseTurnInReceipt.Type

type Preview = Extract<typeof Jolli.CourseTurnInStatus.Type, { status: "ready" }>

type Details = {
  readonly assignment?: Choice
  readonly tasks: ReadonlyArray<typeof Jolli.CourseTaskChoice.Type>
  /** Tasks listed for their standing only, which cannot be started here. */
  readonly unavailable?: ReadonlyArray<typeof Jolli.CourseTaskListing.Type>
  readonly group?: typeof Jolli.CourseAssignmentGroup.Type
  readonly turnIn: typeof Jolli.CourseTurnInStatus.Type
}

type List = { readonly items: ReadonlyArray<Choice> }

type Selection = List & { readonly item: Choice; readonly message?: string }

export type AssignmentsState =
  | { type: "loading" }
  | ({ type: "list" } & List)
  | ({ type: "loading-details" | "answering" } & Selection)
  | ({ type: "details" | "starting" } & Selection & { readonly view: Details })
  | ({ type: "preview"; readonly preview: Preview } & Selection)
  /** Keeps the list and the assignment it failed on, so the dialog can go back or try the same step again. */
  | { type: "error"; message: string; items?: List["items"]; item?: Choice }

type Event =
  | { type: "loaded"; items: List["items"] }
  | { type: "selected"; item: Choice }
  | { type: "details"; view: Details }
  | { type: "receipt"; receipt: Receipt }
  | { type: "refresh"; message?: string }
  | { type: "back" | "preview" | "starting" | "answering" | "retry" }
  | { type: "failed"; message: string }

export function transitionAssignments(state: AssignmentsState, event: Event): AssignmentsState {
  if (event.type === "failed") {
    if (state.type === "starting") return { ...state, type: "details", message: event.message }

    if (state.type === "loading-details" || state.type === "answering")
      return { type: "error", message: event.message, items: state.items, item: state.item }

    return { type: "error", message: event.message }
  }

  if (event.type === "retry" && state.type === "error")
    return state.items && state.item
      ? { type: "loading-details", items: state.items, item: state.item }
      : { type: "loading" }

  if (event.type === "loaded" && state.type === "loading") return { type: "list", items: event.items }

  if (event.type === "selected" && state.type === "list") return { ...state, type: "loading-details", item: event.item }

  if (event.type === "details" && state.type === "loading-details")
    return { ...state, type: "details", view: event.view }

  if (event.type === "starting" && state.type === "details") return { ...state, type: "starting" }

  if (event.type === "preview" && state.type === "details" && state.view.turnIn.status === "ready")
    return { ...state, type: "preview", preview: state.view.turnIn }

  if (event.type === "answering" && state.type === "preview") return { ...state, type: "answering" }

  if (event.type === "refresh" && state.type === "answering") {
    const next: AssignmentsState = {
      type: "loading-details",
      items: state.items,
      item: state.item,
    }

    return event.message ? { ...next, message: event.message } : next
  }

  if (event.type === "receipt" && state.type === "answering")
    return {
      type: "details",
      item: state.item,
      items: state.items.map((item) =>
        item.courseId === state.item.courseId && item.id === state.item.id
          ? { ...item, turnedInAt: event.receipt.turnedInAt }
          : item,
      ),
      view: { tasks: [], turnIn: event.receipt },
    }

  if (event.type === "back" && state.type === "details") return { type: "list", items: state.items }

  if (event.type === "back" && state.type === "error" && state.items) return { type: "list", items: state.items }

  return state
}
