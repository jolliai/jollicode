#!/usr/bin/env bun

// Reuse the isolated OAuth, HTTPS gateway and compiled standalone-service harness.
const child = Bun.spawn(
  [process.execPath, "run", `${import.meta.dir}/jolli-auth-smoke.ts`, "--course-mcp", ...process.argv.slice(2)],
  {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  },
)
process.exit(await child.exited)
