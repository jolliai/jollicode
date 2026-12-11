// Above a new-session draft's composer: the course and assistant the draft starts in, the assistant's brief, and the
// Start button of an assistant that speaks first. Its state follows the draft's id, so two open drafts stay apart.
import type { Plugin, ServerRef, UiMenuEntry } from "@opencode/plugin/gui"
import { createKeyed } from "@opencode/plugin/gui"
import type { BuiltinDraftSlotInput } from "@opencode/plugin/gui/builtin"
import { Match, Show, Switch } from "solid-js"
import type { CourseStore } from "./course-store"
import type { GateReason } from "./gate"
import type definition from "./index"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

// Gates the person can act on here: look again, or sign in as someone else.
const RECHECK: readonly GateReason[] = [
  "gate.unreachable",
  "gate.noCourses",
  "gate.noOpenAssistants",
  "gate.noneStartable",
]

export function DraftCourse(props: {
  readonly ctx: Ctx
  readonly input: BuiltinDraftSlotInput
  readonly server: ServerRef
  readonly courses: CourseStore
  /** Course sessions are on for the draft's directory. */
  readonly sessions: (directory: string | undefined) => boolean
  readonly trusted: boolean
  readonly signIn: () => void
  readonly switchAccount: () => void
  readonly starting: () => boolean
  readonly start: (directory: string) => void
}) {
  const ctx = props.ctx
  const courses = props.courses
  const draftID = props.input.draftID
  const binding = () => courses.draft.binding(draftID)
  const course = () => courses.course(binding()?.courseId)
  const assistant = () => courses.assistant(binding()?.assistantId)

  // The draft's directory, or the project a new worktree is made from, whose settings stand for it until it exists.
  const settings = () => props.input.directory ?? props.input.project

  // The draft's directory supplies its course flags and providers, including after a worktree is created.
  createKeyed(
    () => ({ directory: settings(), data: props.server.data }),
    (key) => {
      const location = { directory: key.directory }

      void Promise.allSettled([key.data.location.flags.sync(location), key.data.location.provider.sync(location)])
    },
    { equals: (previous, next) => previous.directory === next.directory && previous.data === next.data },
  )

  // Once the courses are known, a draft with no course picks one by itself, once: a later choice in another draft must
  // not move it. Keyed by whether there are courses to pick, not by the list, which a refresh or an availability window
  // rebuilds; it runs again only after the catalogue was lost, as on signing in again.
  createKeyed(
    () => courses.catalog.loaded && courses.signedIn() && courses.courses().length > 0,
    () => courses.draft.choose(draftID),
  )

  const courseItems = (): UiMenuEntry[] =>
    courses.groups().flatMap((group): UiMenuEntry[] => {
      const items = group.rows.map((row) => ({
        label: `${row.code} · ${row.title}`,
        onSelect: () => courses.draft.setCourse(draftID, row.id),
      }))

      return group.label ? [{ type: "group", label: group.label, items }] : items
    })

  const assistantItems = (): UiMenuEntry[] =>
    courses.assistantsFor(binding()?.courseId).map((item) => ({
      label: item.name,
      onSelect: () => courses.draft.setAssistant(draftID, item.id),
    }))

  const gate = () => courses.gate()

  return (
    <Show when={props.sessions(settings())}>
      <div data-slot="jolli-draft-course" class="flex flex-col gap-1 px-1 text-13 text-v2-text-text-secondary">
        <Switch>
          <Match when={!props.trusted}>
            <p>{ctx.t("block.untrusted")}</p>
          </Match>
          <Match when={!courses.signedIn()}>
            <div class="flex items-center gap-2">
              <p>{ctx.t("gate.signedOut")}</p>
              <ctx.ui.Button size="small" variant="contrast" onClick={props.signIn}>
                {ctx.t("account.signIn")}
              </ctx.ui.Button>
            </div>
          </Match>
          <Match when={gate()}>
            {(reason) => (
              <div class="flex flex-wrap items-center gap-2">
                <p>{ctx.t(reason())}</p>
                <Show when={RECHECK.includes(reason())}>
                  <ctx.ui.Button size="small" onClick={() => void courses.refresh()}>
                    {ctx.t("course.checkAgain")}
                  </ctx.ui.Button>
                </Show>
                <Show when={reason() === "gate.noCourses"}>
                  <ctx.ui.Button size="small" variant="ghost" onClick={props.switchAccount}>
                    {ctx.t("account.switch")}
                  </ctx.ui.Button>
                </Show>
              </div>
            )}
          </Match>
          <Match when={true}>
            <div class="flex flex-wrap items-center gap-2">
              <ctx.ui.Menu
                trigger="button"
                label={course() ? `${course()!.code} · ${course()!.title}` : ctx.t("course.choose")}
                placement="bottom-start"
                items={courseItems()}
              />
              <Show when={course()}>
                <ctx.ui.Menu
                  trigger="button"
                  label={assistant()?.name ?? ctx.t("course.assistant")}
                  placement="bottom-start"
                  items={assistantItems()}
                />
              </Show>
              <Show when={assistant()?.opensConversation}>
                <Show when={props.input.directory} fallback={<p>{ctx.t("block.startNeedsFolder")}</p>}>
                  {(directory) => (
                    <ctx.ui.Button
                      size="small"
                      variant="contrast"
                      busy={props.starting()}
                      onClick={() => props.start(directory())}
                    >
                      {props.starting() ? ctx.t("course.starting") : ctx.t("course.start")}
                    </ctx.ui.Button>
                  )}
                </Show>
              </Show>
            </div>
            <Show when={assistant()?.brief}>
              {(brief) => (
                <p class="line-clamp-2">
                  {ctx.t("course.brief")}: {brief()}
                </p>
              )}
            </Show>
          </Match>
        </Switch>
      </div>
    </Show>
  )
}
