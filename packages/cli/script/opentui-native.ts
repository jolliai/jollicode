// JOLLI: guards a compiled CLI against shipping without OpenTUI's native library. A build that resolves
// `@opentui/core-<os>-<arch>` through its plain `import` entry instead of the `bun` one (which embeds the library) still
// succeeds, but the executable only points at a file that does not exist next to it, and the TUI exits at startup
// ("OpenTUI native library does not exist"). This happened to a Windows build made with hand-staged native packages.
import { readFile } from "node:fs/promises"

// Where Bun's standalone module graph keeps an embedded file, by target OS.
const EMBEDDED: Record<string, RegExp> = {
  win32: /B:\/~BUN\/root\/opentui-[a-z0-9]+\.dll/,
  linux: /\/\$bunfs\/root\/libopentui-[a-z0-9]+\.so/,
  darwin: /\/\$bunfs\/root\/libopentui-[a-z0-9]+\.dylib/,
}

export async function verifyOpenTuiNative(file: string, os: string) {
  const pattern = EMBEDDED[os]
  if (!pattern) throw new Error(`No embedded OpenTUI library pattern for ${os}`)
  if (!pattern.test((await readFile(file)).toString("latin1")))
    throw new Error(
      `${file} does not embed OpenTUI's native library for ${os}; install the platform package so it resolves by name`,
    )
}
