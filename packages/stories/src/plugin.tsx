import { createResource, Show, type JSX, type ParentProps } from "solid-js"
import { Dynamic } from "solid-js/web"
import type { Entry } from "@opencode/plugin/gui/host"

const definitions = import.meta.glob<Entry>("../../gui-plugins/src/*/index.ts", { import: "default" })
const styles = import.meta.glob<string>("../../gui-plugins/src/*/*.css", { query: "?inline", import: "default" })

/** Load only the selected plugin; non-plugin stories never import the plugin host's UI graph. */
export async function loadPluginStory(file: string) {
  const id = file.match(/gui-plugins\/src\/([^/]+)\//)?.[1]
  const load = id ? definitions[`../../gui-plugins/src/${id}/index.ts`] : undefined
  if (!id || !load) return
  const [definition, sheets, { PluginContextStory }] = await Promise.all([
    load(),
    Promise.all(
      Object.entries(styles)
        .filter(([file]) => file.startsWith(`../../gui-plugins/src/${id}/`))
        .map(([, load]) => load()),
    ),
    import("./plugin-context"),
  ])
  return (props: ParentProps) => (
    <PluginContextStory id={id} definition={definition} styles={sheets}>
      {props.children}
    </PluginContextStory>
  )
}

/** The standalone Lab also switches plugin contexts without booting the async application host. */
export function PluginStory(props: { file: unknown; children: JSX.Element }) {
  const file = props.file
  if (typeof file !== "string" || !file.includes("gui-plugins/src/")) return props.children
  const [loaded] = createResource(async () => ({ component: await loadPluginStory(file) }))
  return (
    <Show when={loaded()}>
      {(entry) => (
        <Show when={entry().component} fallback={props.children}>
          {(component) => <Dynamic component={component()}>{props.children}</Dynamic>}
        </Show>
      )}
    </Show>
  )
}
