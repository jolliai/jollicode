// Course, assistant, gate and sign-out dialogs, ported from v1 `component/dialog-*.tsx`.
import { Lookup } from "@opencode/jolli/lookup"
import { TOOL_ACTIVITY_ACCOUNT_NOTE } from "@opencode/jolli/tool-activity-event"
import { Brand } from "@opencode/util/brand"
import { createEffect, createMemo, on } from "solid-js"
import { useTheme } from "../../context/theme"
import { DialogConfirm } from "../../ui/dialog-confirm"
import { DialogSelect } from "../../ui/dialog-select"
import { useDialog } from "../../ui/dialog"
import { useToast } from "../../ui/toast"
import type { CourseStore } from "./course-store"

export function DialogCourse(props: { readonly courses: CourseStore; readonly signedIn: () => boolean }) {
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")

  createEffect(() => {
    if (!props.signedIn()) dialog.clear()
  })

  // Opened at home, the picker closes once a session or a binding takes over; opened inside a session it
  // stays as a read-only view of that session's course.
  const openedUnlocked = !props.courses.locked()
  const openedUnbound = !props.courses.current()
  if (openedUnlocked) props.courses.recheck()
  createEffect(
    on(
      () => props.courses.locked() || (openedUnbound && !!props.courses.current()),
      (settled) => openedUnlocked && settled && dialog.clear(),
      { defer: true },
    ),
  )

  const options = createMemo(() => {
    if (props.courses.locked()) {
      const course = props.courses.course()
      return course ? [{ value: course.id, title: course.code, description: course.title }] : []
    }
    return Lookup.orgGroups(props.courses.courses()).flatMap((group) =>
      group.rows.map((course) => ({
        value: course.id,
        title: course.code,
        description: course.title,
        category: group.label,
      })),
    )
  })

  return (
    <DialogSelect
      title={props.courses.locked() ? "Course (fixed for this session)" : "Select course"}
      locked={props.courses.locked()}
      current={props.courses.course()?.id}
      options={options()}
      emptyView={
        <box paddingLeft={4} paddingRight={4}>
          <text fg={theme.text.muted}>
            {props.courses.locked()
              ? "This session has no course."
              : props.courses.noOpenAssistants()
                ? "No assistant in your courses is open right now."
                : props.courses.loaded()
                  ? "You are not enrolled in any Jolli Code course yet."
                  : "Loading your courses…"}
          </text>
        </box>
      }
      onSelect={(option) => {
        if (props.courses.locked()) return
        if (!props.courses.canStart(option.value)) {
          toast.show({ message: "That course is no longer open.", variant: "warning", duration: 5000 })
          return
        }
        props.courses.draft.setCourse(option.value)
        dialog.clear()
      }}
    />
  )
}

export function DialogAssistant(props: { readonly courses: CourseStore }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")

  const openedUnlocked = !props.courses.locked()
  if (openedUnlocked) props.courses.recheck()
  createEffect(on(props.courses.locked, (locked) => openedUnlocked && locked && dialog.clear(), { defer: true }))

  const options = createMemo(() => {
    if (props.courses.locked()) {
      const assistant = props.courses.assistant()
      return assistant ? [{ value: assistant.id, title: assistant.name, description: assistant.blurb }] : []
    }
    return props.courses.assistantsFor(props.courses.course()?.id).map((assistant) => ({
      value: assistant.id,
      title: assistant.name,
      description: assistant.blurb,
    }))
  })

  return (
    <DialogSelect
      title={props.courses.locked() ? "Assistant (fixed for this session)" : "Select assistant"}
      locked={props.courses.locked()}
      current={props.courses.assistant()?.id}
      options={options()}
      emptyView={
        <box paddingLeft={4} paddingRight={4}>
          <text fg={theme.text.muted}>
            {props.courses.locked()
              ? "This session has no assistant."
              : props.courses.course()
                ? `${props.courses.course()?.code} has no assistants yet — your instructor sets these up.`
                : "Choose a course first."}
          </text>
        </box>
      }
      onSelect={(option) => {
        if (props.courses.locked()) return
        props.courses.draft.setAssistant(option.value)
        dialog.clear()
      }}
    />
  )
}

/** Shown when a signed-in student has no course to start, or the catalogue could not be read. */
export function DialogCourseGate(props: {
  readonly courses: CourseStore
  /** Signs out, then offers the sign-in again. */
  readonly switchAccount: () => void
  readonly chooseCourse: () => void
}) {
  const dialog = useDialog()
  const toast = useToast()
  const unreachable = createMemo(() => props.courses.unreachable())

  createEffect(() => {
    if (props.courses.noCourses() || unreachable()) return
    // The picker's own auto-open skips while this dialog is up, so a real choice is handed over here.
    if (props.courses.needsChoice()) return props.chooseCourse()
    dialog.clear()
  })
  const title = createMemo(() => {
    if (unreachable()) return `Couldn't reach ${Brand.platform}`
    if (props.courses.noOpenAssistants()) return "No assistants open right now"
    return props.courses.enrolled() ? "No courses open yet" : "No Jolli Code courses"
  })
  const body = createMemo(() => {
    if (unreachable()) return `${Brand.name} couldn't load your courses. Check your connection, then try again.`
    if (props.courses.noOpenAssistants())
      return "Your courses have assistants, but none is open right now. Once one opens, check again."
    return props.courses.enrolled()
      ? `None of your courses are open in ${Brand.name} right now. Once your instructor publishes one, check again.`
      : `None of your courses use ${Brand.name} yet. Once your instructor sets one up, check again.`
  })

  return (
    <DialogSelect
      title={title()}
      renderFilter={false}
      options={[
        { value: "retry" as const, title: "Check again", description: `Ask ${Brand.platform} for your courses again` },
        {
          value: "switch" as const,
          title: "Use a different account",
          description: "Sign out, then sign in as somebody else",
        },
      ]}
      footer={<text>{body()}</text>}
      onSelect={(option) => {
        if (option.value === "switch") return props.switchAccount()
        // The gate closes by itself once there is a course to start; an answer that changes nothing must still say so.
        void props.courses.refresh().then(() => {
          if (props.courses.unreachable())
            return toast.show({ message: `Still couldn't reach ${Brand.platform}.`, variant: "warning" })
          if (props.courses.noCourses()) toast.show({ message: "Still no course to start.", variant: "info" })
        })
      }}
    />
  )
}

// The TUI has no account menu: as in v1, the sign-out dialog is where the account says what its courses may report.
export function DialogLogout(props: { readonly signOut: () => Promise<unknown> }) {
  return (
    <DialogConfirm
      title={`Sign out of ${Brand.platform}`}
      message={`This removes your credential and your cached course list from this machine.\n\n${TOOL_ACTIVITY_ACCOUNT_NOTE}`}
      initial="cancel"
      label={{ confirm: "Sign out", cancel: "Stay signed in" }}
      onConfirm={() => void props.signOut()}
    />
  )
}
