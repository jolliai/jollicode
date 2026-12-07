// Across the top of Home while it lists one course's sessions: the course, a way back to every session, and a new
// session in the course.
import type { Plugin } from "@opencode/plugin/gui"
import { Show } from "solid-js"
import type { CourseStore } from "./course-store"
import type definition from "./index"
import type { CourseScope } from "./scope"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

export function HomeCourseHeader(props: {
  readonly ctx: Ctx
  readonly courses: CourseStore
  readonly scope: CourseScope
  readonly newDraft: (courseId: string) => void
}) {
  const ctx = props.ctx

  return (
    <Show when={props.courses.course(props.scope.selected())}>
      {(course) => (
        <div data-slot="jolli-home-course" class="flex items-center gap-2 px-4 pt-3 text-14">
          <h2 class="min-w-0 flex-1 truncate font-medium">
            {ctx.t("home.course", { course: course().code, title: course().title })}
          </h2>
          <ctx.ui.Button size="small" variant="ghost" onClick={props.scope.clear}>
            {ctx.t("home.allSessions")}
          </ctx.ui.Button>
          <ctx.ui.Button size="small" variant="contrast" icon="plus" onClick={() => props.newDraft(course().id)}>
            {ctx.t("home.newSession")}
          </ctx.ui.Button>
        </div>
      )}
    </Show>
  )
}
