// The bottom of the vertical sidebar, as v1 drew it (`app-sidebar.tsx`, `app-sidebar-account.tsx`): the projects, and
// the account row whose menu holds the person's name and email, Settings, Help and Sign out. Pinned below the open tabs,
// so who is signed in never scrolls away with a list.
import type { Plugin } from "@opencode/plugin/gui"
import type { BuiltinProject } from "@opencode/plugin/gui/builtin"
import { Menu } from "@opencode/ui/menu"
import { For, Show } from "solid-js"
import type { CourseStore } from "./course-store"
import type definition from "./index"
import { Section } from "./sidebar"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

export function JolliSidebarFooter(props: {
  readonly ctx: Ctx
  readonly courses: CourseStore
  /** The projects the person opened, as Home lists them. */
  readonly projects: () => readonly BuiltinProject[]
  /** Shows Home with the project's sessions. */
  readonly openProject: (directory: string) => void
  /** Opens a folder picker that adds a project. */
  readonly addProject: () => void
  readonly settings: () => void
  readonly help: () => void
  readonly signOut: () => void
}) {
  const ctx = props.ctx
  const viewer = () => props.courses.catalog.viewer
  const label = () => viewer()?.name ?? viewer()?.email ?? ctx.t("account.menu")

  // The name a project shows: the person's own name for it, else its folder's.
  const projectName = (project: BuiltinProject) =>
    project.name || project.worktree.split(/[\\/]/).filter(Boolean).at(-1) || project.worktree

  return (
    <div data-slot="jolli-sidebar-footer" class="flex flex-col gap-1 pb-2">
      <Section
        ctx={ctx}
        id="projects"
        label={ctx.t("sidebar.projects")}
        actions={
          <ctx.ui.IconButton icon="folder-add-left" label={ctx.t("sidebar.addProject")} onClick={props.addProject} />
        }
      >
        <div class="flex max-h-40 flex-col overflow-y-auto">
          <For each={props.projects()}>
            {(project) => (
              <button
                type="button"
                title={project.worktree}
                class="flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-start text-13 hover:bg-v2-overlay-simple-overlay-hover"
                onClick={() => props.openProject(project.worktree)}
              >
                {/* The project's initial in a tile, as v1 and Home mark a project. */}
                <span
                  aria-hidden="true"
                  class="flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-v2-text-text-secondary text-[10px] font-medium leading-none text-v2-background-bg-base"
                >
                  {projectName(project).slice(0, 1).toUpperCase()}
                </span>
                <span class="min-w-0 flex-1 truncate">{projectName(project)}</span>
              </button>
            )}
          </For>
        </div>
      </Section>
      <Menu gutter={4} modal={false} placement="top-start">
        <Menu.Trigger
          as="button"
          type="button"
          aria-label={ctx.t("account.menu")}
          class="mx-1 flex h-8 items-center gap-2 rounded-md px-1.5 text-start text-13 hover:bg-v2-overlay-simple-overlay-hover"
        >
          <span
            aria-hidden="true"
            class="flex size-5 shrink-0 items-center justify-center rounded-full bg-v2-overlay-simple-overlay-hover text-11 text-v2-text-text-secondary"
          >
            {label().slice(0, 1).toUpperCase()}
          </span>
          <span class="min-w-0 flex-1 truncate">{label()}</span>
          <ctx.ui.Icon name="outline-dots" size="small" class="shrink-0 text-v2-icon-icon-muted" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content class="min-w-[220px]">
            <Show when={viewer()?.name || viewer()?.email}>
              <div class="flex flex-col px-2 py-1.5 text-12 leading-4">
                <Show when={viewer()?.name}>
                  {(name) => <span class="truncate font-medium text-v2-text-text-base">{name()}</span>}
                </Show>
                <Show when={viewer()?.email}>
                  {(email) => <span class="truncate text-v2-text-text-secondary">{email()}</span>}
                </Show>
              </div>
              <Menu.Separator />
            </Show>
            <Menu.Item onSelect={props.settings}>{ctx.t("account.settings")}</Menu.Item>
            <Menu.Item onSelect={props.help}>{ctx.t("account.help")}</Menu.Item>
            <Menu.Separator />
            <Menu.Item onSelect={props.signOut}>{ctx.t("account.signOut")}</Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu>
    </div>
  )
}
