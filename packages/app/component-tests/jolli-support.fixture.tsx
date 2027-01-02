import { render } from "solid-js/web"
import { LanguageProvider } from "@/runtime/i18n/language"
import { PlatformProvider, type Platform } from "@/runtime/platform/platform"
import { ErrorPage } from "../src/shell/errors/error"

export function mountSupport() {
  const opened: string[] = []

  const platform: Platform = {
    platform: "web",
    openExternal: (url) => void opened.push(url),
    restart: async () => undefined,
    notify: async () => undefined,
  }

  const container = document.createElement("div")
  document.body.appendChild(container)

  const dispose = render(
    () => (
      <PlatformProvider value={platform}>
        <LanguageProvider locale="en">
          <ErrorPage error={new Error("Unable to connect to the fixture server")} />
        </LanguageProvider>
      </PlatformProvider>
    ),
    container,
  )

  return {
    opened,
    unmount() {
      dispose()
      container.remove()
    },
  }
}
