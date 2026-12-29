import { expect, test } from "bun:test"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

// The fixture stands in for wsl.exe using an executable POSIX shell script in a temporary System32.
test.skipIf(process.platform === "win32" || !Bun.which("bash")).each([
  { status: 401, error: undefined },
  { status: 200, error: "error.serverMissingAuthentication" },
  { status: 403, error: "error.serverUnexpectedAnonymousStatus" },
])(
  "WSL readiness handles anonymous status $status",
  async (input) => {
    const home = await mkdtemp(path.join(tmpdir(), "jolli-wsl-sidecar-"))
    const fixture = path.join(import.meta.dir, "sidecar.fixture.ts")
    const wsl = path.join(home, "System32", "wsl.exe")
    const cli = path.join(home, ".jollicode/bin/jollicode")

    try {
      await Promise.all([
        Bun.write(
          wsl,
          `#!/bin/sh
shift 3
if [ "$1" = sh ] && [ "$2" = -lc ]; then exec sh -c "$3"; fi
exec "$@"
`,
        ),
        Bun.write(
          cli,
          `#!/bin/sh
exec "$WSL_FIXTURE_BUN" "$WSL_FIXTURE" serve "$@"
`,
        ),
      ])
      await Promise.all([chmod(wsl, 0o700), chmod(cli, 0o700)])

      const child = Bun.spawn([process.execPath, fixture], {
        env: {
          HOME: home,
          SystemRoot: home,
          PATH: process.env.PATH,
          WSL_FIXTURE: fixture,
          WSL_FIXTURE_BUN: process.execPath,
          WSL_FIXTURE_PORT: path.join(home, "port"),
          WSL_FIXTURE_STATUS: String(input.status),
          WSL_FIXTURE_ERROR: input.error,
          JOLLICODE_PASSWORD: "",
          JOLLICODE_SERVER_PASSWORD: "inherited-jolli",
          OPENCODE_PASSWORD: "inherited-upstream",
          OPENCODE_SERVER_PASSWORD: "inherited-upstream",
        },
        stdout: "ignore",
        stderr: "pipe",
      })

      // Leave headroom after the fixture's startup deadline for process cleanup and assertions.
      const watchdog = setTimeout(() => child.kill(), 12_000)

      const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]).finally(() =>
        clearTimeout(watchdog),
      )

      expect(stderr).toBe("")
      expect(exitCode).toBe(0)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  },
  15_000,
)
