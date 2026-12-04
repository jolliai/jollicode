// The course line beside the prompt and the assistant's brief on the home screen.
import { useTerminalDimensions } from "@opentui/solid"
import { Show } from "solid-js"
import { Spinner } from "../../component/spinner"
import { useTheme } from "../../context/theme"
import { Locale } from "../../util/locale"
import type { CourseStore } from "./course-store"

/** The course and assistant the next message goes to, or progress while a chat is being opened. */
export function CourseStatus(props: { readonly courses: CourseStore; readonly starting: () => boolean }) {
  const theme = useTheme()
  const label = () => {
    const course = props.courses.course()
    if (!course) return undefined
    const assistant = props.courses.assistant()
    return Locale.truncate(assistant ? `${course.code} · ${assistant.name}` : course.code, 32)
  }
  return (
    <Show
      when={!props.starting()}
      fallback={
        <box flexShrink={0}>
          <Spinner>
            {props.courses.assistant()?.opensConversation ? "The agent is writing…" : "Starting the chat…"}
          </Spinner>
        </box>
      }
    >
      <Show when={label()}>{(text) => <text fg={theme.text.muted}>{text()}</text>}</Show>
    </Show>
  )
}

/** One line of the assistant's brief, so a student sees what this assistant is for before writing. */
export function briefPreview(brief: string | undefined, width: number) {
  const text = brief?.replace(/\s+/g, " ").trim()
  if (!text) return undefined
  return Locale.truncate(`Brief: ${text}`, Math.max(20, width))
}

export function HomeBrief(props: { readonly courses: CourseStore }) {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const brief = () => briefPreview(props.courses.assistant()?.brief, dimensions().width - 4)
  return (
    <Show when={brief()}>
      {(text) => (
        <box paddingLeft={2} paddingRight={2} flexShrink={0}>
          <text fg={theme.text.muted}>{text()}</text>
        </box>
      )}
    </Show>
  )
}
