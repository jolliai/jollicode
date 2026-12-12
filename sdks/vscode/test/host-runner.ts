import JSZip from "jszip"
import { runTests } from "@vscode/test-electron"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const root = await mkdtemp(path.join(tmpdir(), "jolli-extension-host-"))
try {
  const build = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "host.ts")],
    target: "node",
    format: "cjs",
    external: ["vscode"],
    outdir: path.join(import.meta.dir, "../out"),
    naming: "host.cjs",
  })
  if (!build.success) throw new AggregateError(build.logs, "Could not build Extension Host tests")
  await Bun.write(
    path.join(root, "workspace", "file with spaces.ts"),
    "const value = 1\nconst second = 2\nconst third = 3\n",
  )
  const binary = path.join(root, "bin", "jollicode")
  await Bun.write(
    binary,
    "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'jollicode v0.1.0'; exit 0; fi\nread -r ignored\n",
  )
  await chmod(binary, 0o755)
  const vsix = path.join(import.meta.dir, "../dist/jollicode.vsix")
  if (!(await Bun.file(vsix).exists())) throw new Error("Run bun run package:vsix before the Extension Host test")
  const extracted = path.join(root, "vsix")
  const archive = await JSZip.loadAsync(await Bun.file(vsix).arrayBuffer())
  await Promise.all(
    Object.entries(archive.files)
      .filter(([, entry]) => !entry.dir)
      .map(async ([name, entry]) => {
        await Bun.write(path.join(extracted, name), await entry.async("uint8array"))
      }),
  )
  await runTests({
    extensionDevelopmentPath: path.join(extracted, "extension"),
    extensionTestsPath: path.join(import.meta.dir, "../out/host.cjs"),
    cachePath: path.join(import.meta.dir, "../.vscode-test"),
    extensionTestsEnv: { PATH: path.join(root, "bin") + path.delimiter + process.env.PATH },
    launchArgs: [
      path.join(root, "workspace"),
      "--no-sandbox",
      "--disable-gpu",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-workspace-trust",
      "--user-data-dir",
      path.join(root, "profile"),
    ],
  })
} finally {
  await rm(root, { recursive: true, force: true })
}
