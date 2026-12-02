/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { Logo } from "../../src/component/logo"
import { ConfigProvider } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test.each([
  { width: 22, line: "█▀▀█" },
  { width: 23, line: "█▀▀█" },
  { width: 24, line: "  ▀█ █▀▀█ █    █    ▀█▀" },
  { width: 44, line: "  ▀█ █▀▀█ █    █    ▀█▀  █▀▀▀ █▀▀█ █▀▀█ █▀▀█" },
])("renders the logo without clipping at $width columns", async ({ width, line }) => {
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Logo />
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width, height: 12 },
  )

  try {
    await app.renderOnce()
    expect(
      app
        .captureCharFrame()
        .split("\n")
        .map((row) => row.trimEnd()),
    ).toContain(line)
  } finally {
    app.renderer.destroy()
  }
})
