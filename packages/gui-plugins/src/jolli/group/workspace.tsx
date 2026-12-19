import { createKeyed, type ServerRef } from "@opencode/plugin/gui"
import { onCleanup, Show } from "solid-js"
import type { GroupChats } from "./chats"
import Conversation from "./conversation"
import People from "./people"
import type { GroupContext } from "./types"

export default function GroupWorkspace(props: {
  readonly ctx: GroupContext
  readonly server: ServerRef
  readonly groups: GroupChats
  readonly item: string | undefined
  readonly course: string | undefined
  readonly open: (id: string) => void
  readonly close: () => void
  /** The reader withdrew their own card of a session. */
  readonly withdrew?: (sessionID: string) => void
}) {
  const t = props.ctx.t
  const groups = props.groups

  createKeyed(
    () => ({ item: props.item }),
    ({ item }) => groups.select(item),
  )
  onCleanup(() => groups.select(undefined))

  return (
    <main class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-2 text-14-regular">
      <Show
        when={props.item !== undefined}
        fallback={
          <Show
            when={groups.enabledCourses().length > 0}
            fallback={
              <p role="status" class="p-4">
                {t("groupChat.unavailable")}
              </p>
            }
          >
            <People
              ctx={props.ctx}
              api={groups.api()}
              courses={groups.enabledCourses()}
              course={props.course ?? ""}
              close={props.close}
              save={async (courseId, people, title, signal) => {
                const response = await groups.api().create({ courseId, participantIds: people, title }, { signal })

                if (signal.aborted || !groups.accept(response) || !response.createdId) return false
                groups.update()
                props.open(response.createdId)

                return true
              }}
            />
          </Show>
        }
      >
        <Show
          when={groups.room()?.chat?.id}
          keyed
          fallback={
            <div class="flex flex-wrap items-center gap-2 p-4">
              <p role="status">{t(groups.opened.loading ? "groupChat.loading" : "groupChat.unavailable")}</p>
              {/* The follow reads again on its own; this tries at once. */}
              <Show when={!groups.opened.loading}>
                <props.ctx.ui.Button size="small" variant="ghost-muted" onClick={groups.retry}>
                  {t("groupChat.refresh")}
                </props.ctx.ui.Button>
              </Show>
            </div>
          }
        >
          {(_id) => (
            <Conversation
              ctx={props.ctx}
              server={props.server}
              room={() => groups.room()?.chat}
              online={() => groups.room()?.source === "server"}
              partial={groups.partial}
              update={groups.update}
              accept={groups.accept}
              refresh={groups.retry}
              withdrew={props.withdrew}
            />
          )}
        </Show>
      </Show>
    </main>
  )
}
