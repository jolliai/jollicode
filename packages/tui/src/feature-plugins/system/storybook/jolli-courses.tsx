import type { Plugin } from "@opencode/plugin/tui"
import type { Jolli } from "@opencode/schema/jolli"
import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { CourseStatus, HomeBrief } from "../../jolli/course-status"
import { createCourseStore, type RememberedCourses } from "../../jolli/course-store"
import { DialogAssistant, DialogCourse, DialogCourseGate, DialogLogout } from "../../jolli/dialogs"
import type { Story } from "./index"
import { StoryFooter } from "./footer"

type Catalog = "several" | "one" | "none" | "unreachable"
const CATALOGS: readonly Catalog[] = ["several", "one", "none", "unreachable"]

const course = (id: string, code: string, title: string, assistantIds: string[], org?: string): Jolli.Course => ({
  id,
  code,
  title,
  kind: "code",
  accent: 1,
  assistantIds,
  status: "published",
  entryState: "open",
  endsOn: null,
  ...(org ? { org: { institutionName: "Fixture University", orgName: org } } : {}),
})

const assistant = (id: string, courseId: string, name: string, brief?: string): Jolli.Assistant => ({
  id,
  courseId,
  name,
  kind: "code",
  blurb: `${name} for ${courseId}`,
  icon: "Sparkles",
  accent: 1,
  isDefault: true,
  instructions: "",
  allowedModelIds: [],
  guardrails: { neverGiveDirectAnswers: false, restrictToMaterials: false, showCitations: true, weeklyTokenCap: 0 },
  coaching: { coachTheQuestion: true, coachTheProcess: true, coachTheModelChoice: true, instructions: "" },
  skills: [],
  status: "live",
  ...(brief ? { brief } : {}),
})

function catalog(kind: Catalog): Jolli.Catalog {
  const empty = { courses: [], assistants: [], modelTiers: {}, account: "fixture-student" }
  if (kind === "unreachable") return { status: "unreachable", ...empty }
  if (kind === "none") return { status: "ok", ...empty }
  const courses = [
    course("101", "CS 101", "Introduction to Programming", ["1", "2"], "Computer Science"),
    course("303", "ART 303", "Generative Art", ["3"], "Fine Arts"),
  ]
  const assistants = [
    assistant("1", "101", "Tutor", "Practice writing small programs and explain each step."),
    assistant("2", "101", "Reviewer"),
    assistant("3", "303", "Studio", "Sketch ideas with code and talk about composition."),
  ]
  return kind === "one"
    ? { status: "ok", ...empty, courses: courses.slice(0, 1), assistants: assistants.slice(0, 2) }
    : { status: "ok", ...empty, courses, assistants }
}

function JolliCoursesStory(props: { context: Plugin.Context }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme
  const [kind, setKind] = createSignal<Catalog>("several")
  const [signedIn, setSignedIn] = createSignal(true)
  const [message, setMessage] = createSignal("Choose a course to stage the next chat")
  const [memory, setMemory] = createStore<RememberedCourses>({ accounts: {} })
  const courses = createCourseStore({
    load: async () => catalog(kind()),
    enabled: () => true,
    signedIn,
    session: () => undefined,
    remembered: [memory, (mutation) => setMemory(produce(mutation))],
  })
  const dialog = props.context.ui.dialog
  const signOut = async () => {
    setSignedIn(false)
    setMessage("Signed out")
  }
  const cycle = () => {
    setKind(CATALOGS[(CATALOGS.indexOf(kind()) + 1) % CATALOGS.length] ?? "several")
    courses.refresh()
    setMessage(`Catalogue: ${kind()}`)
  }
  const reset = () => {
    dialog.clear()
    setMemory("accounts", {})
    setKind("several")
    setSignedIn(true)
    courses.refresh()
    setMessage("Reset")
  }

  props.context.keymap.layer(() => ({
    commands: [
      {
        bind: "escape",
        title: "Back to storybook",
        group: "Storybook",
        run: () => props.context.ui.router.navigate({ type: "plugin", name: "storybook" }),
      },
      {
        bind: "c",
        title: "Course picker",
        group: "Storybook",
        run: () => dialog.show(() => <DialogCourse courses={courses} signedIn={signedIn} />),
      },
      {
        bind: "a",
        title: "Assistant picker",
        group: "Storybook",
        run: () => dialog.show(() => <DialogAssistant courses={courses} />),
      },
      {
        bind: "g",
        title: "Course gate",
        group: "Storybook",
        run: () =>
          dialog.show(() => (
            <DialogCourseGate
              courses={courses}
              switchAccount={() => void signOut()}
              chooseCourse={() => dialog.show(() => <DialogCourse courses={courses} signedIn={signedIn} />)}
            />
          )),
      },
      {
        bind: "o",
        title: "Sign out",
        group: "Storybook",
        run: () => dialog.show(() => <DialogLogout signOut={signOut} />),
      },
      { bind: "s", title: "Toggle sign-in", group: "Storybook", run: () => setSignedIn((value) => !value) },
      { bind: "k", title: "Cycle catalogue", group: "Storybook", run: cycle },
      { bind: "r", title: "Reset", group: "Storybook", run: reset },
    ],
  }))

  return (
    <box width={dimensions().width} height={dimensions().height} backgroundColor={theme.background.raised.base}>
      <box paddingLeft={2} paddingRight={2} paddingTop={1} flexGrow={1} gap={1}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          Jolli courses
        </text>
        <text fg={theme.text.muted}>
          {`Catalogue ${kind()} · ${signedIn() ? "signed in" : "signed out"} · ${courses.blocked() ?? "ready to send"}`}
        </text>
        <box flexGrow={1} />
        <CourseStatus courses={courses} starting={() => false} />
        <HomeBrief courses={courses} />
      </box>
      <StoryFooter
        context={props.context}
        title="storybook / jolli courses"
        status={message()}
        controls={[
          { shortcut: "c", label: "course" },
          { shortcut: "a", label: "assistant" },
          { shortcut: "g", label: "gate" },
          { shortcut: "o", label: "sign out" },
          { shortcut: "s", label: "sign in/out" },
          { shortcut: "k", label: "catalogue" },
          { shortcut: "r", label: "reset" },
          { shortcut: "esc", label: "back" },
        ]}
      />
    </box>
  )
}

export const jolliCoursesStory: Story = {
  id: "jolli-courses",
  title: "Jolli courses",
  render: (context) => <JolliCoursesStory context={context} />,
}
