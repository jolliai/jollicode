// JOLLI: the upstream logo slots, drawn with the Jolli artwork from `jolli-brand.tsx`. The names and props stay
// upstream's, so the startup splash, the error page and the empty-state watermarks rebrand without being visited.
// `Mark` and `Splash` are the same drawing: the Jolli mark is one piece of artwork that scales, and every call site
// sizes it with a class. The logotype follows `currentColor`, which suits the watermarks these render as.
import { type ComponentProps } from "solid-js"
import { JolliLogo, JolliMark } from "./jolli-brand"

export const Mark = (props: { class?: string }) => <JolliMark class={props.class} />

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => (
  <JolliMark ref={props.ref} class={props.class} />
)

export const Logo = (props: { class?: string }) => <JolliLogo class={props.class} />
