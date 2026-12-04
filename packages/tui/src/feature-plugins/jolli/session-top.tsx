// The assistant's brief and its opening message, pinned above a course session's transcript. The opener is
// display-only: it was never typed by the student and is not part of what the model reads as student input.
import type { OpenCodeClient } from "@opencode/client"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createResource, on, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import { Locale } from "../../util/locale"
import type { CourseStore } from "./course-store"

/** Lines the pinned opener may take; the full text belongs to the conversation, not to a header. */
const OPENER_LINES = 2

export function SessionTop(props: {
  readonly sessionID: string
  readonly bound: boolean
  readonly courses: CourseStore
  readonly api: () => OpenCodeClient
  readonly connected: () => boolean
}) {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  // A read that failed, or was still in flight, while the connection dropped is asked again once it is back.
  let failed = false
  const [state, { refetch }] = createResource(
    () => (props.bound ? props.sessionID : undefined),
    (sessionID) =>
      props
        .api()
        .experimental.jolli.session.get({ sessionID })
        .then(
          (value) => {
            // A late answer for a session this view no longer shows says nothing about the current one.
            if (sessionID === props.sessionID) failed = false
            return value
          },
          () => {
            if (sessionID === props.sessionID) failed = true
            return undefined
          },
        ),
  )
  createEffect(
    on(props.connected, (connected, was) => {
      if (connected && was === false && (failed || state.loading)) void refetch()
    }),
  )
  const width = () => Math.max(20, dimensions().width - 8)
  const fold = (text: string | undefined) => text?.replace(/\s+/g, " ").trim() || undefined
  const brief = () => {
    const text = fold(props.courses.assistant()?.brief)
    return text && Locale.truncate(`Brief: ${text}`, width())
  }
  const opener = () => {
    const text = fold(state()?.opener)
    return text && Locale.truncate(text, width() * OPENER_LINES)
  }
  return (
    <Show when={props.bound && (brief() || opener())}>
      <box flexDirection="column" paddingLeft={3} paddingRight={3} paddingBottom={1} flexShrink={0}>
        <Show when={brief()}>{(text) => <text fg={theme.text.muted}>{text()}</text>}</Show>
        <Show when={opener()}>
          {(text) => (
            <text fg={theme.text.base} wrapMode="word">
              {text()}
            </text>
          )}
        </Show>
      </box>
    </Show>
  )
}
