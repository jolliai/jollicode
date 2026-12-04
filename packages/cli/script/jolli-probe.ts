import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { isolatedEnv } from "../test/fixture/environment.js"
import { Script } from "@opencode/script"
import { Schema } from "effect"
import { embedOpencodePty, resolveOpencodePty } from "./opencode-pty"

const packages = path.resolve(import.meta.dir, "../..")
const domain = path.join(packages, "jolli")
const temporary = await mkdtemp(path.join(os.tmpdir(), "jolli-compiled-probe-"))
try {
  const manifest = Schema.decodeUnknownSync(Schema.Struct({ exports: Schema.Record(Schema.String, Schema.String) }))(
    await Bun.file(path.join(domain, "package.json")).json(),
  )
  const host = path.join(packages, "core/src/plugin/jolli")
  const adapters = [...new Bun.Glob("*.ts").scanSync({ cwd: host })].sort()
  const schemas = ["course-skill-name", "jolli", "jolli-group-chat", "jolli-group-chat-event"]
  const modules = [
    ...Object.values(manifest.exports).map((source) => path.resolve(domain, source)),
    ...adapters.map((file) => path.join(host, file)),
    ...schemas.map((name) => path.join(packages, "schema/src", `${name}.ts`)),
  ]
  const entry = path.join(temporary, "probe.ts")
  await Bun.write(
    entry,
    [
      `import { probe } from ${JSON.stringify(path.join(import.meta.dir, "jolli-probe-fixture.ts"))}`,
      ...modules.map((file, index) => `const module${index} = await import(${JSON.stringify(file)})`),
      `console.log("Loaded exports from ${modules.length} Jolli entry points:", [${modules.map((_, index) => `module${index}`).join(", ")}].flatMap(Object.keys).length)`,
      "await probe()",
    ].join("\n"),
  )
  const platform = process.platform === "win32" ? "windows" : process.platform
  if (!["windows", "darwin", "linux"].includes(platform) || !["arm64", "x64"].includes(process.arch)) {
    throw new Error(`Unsupported probe target: ${platform}-${process.arch}`)
  }
  const outfile = path.join(temporary, platform === "windows" ? "jolli-probe.exe" : "jolli-probe")
  const pty = await resolveOpencodePty({ platform: process.platform, arch: process.arch })
  const output = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    format: "esm",
    minify: true,
    bytecode: true,
    splitting: true,
    plugins: [embedOpencodePty(pty)],
    compile: {
      // SAFETY: The current platform and architecture were selected from Bun compile targets below.
      target: `bun-${platform}-${process.arch}` as Bun.Build.CompileTarget,
      outfile,
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadPackageJson: true,
      autoloadTsconfig: true,
      execArgv: [
        "--smol",
        `--user-agent=${Brand.userAgent(Script.channel, Script.version, "cli")}`,
        "--use-system-ca",
        "--no-warnings",
        "--",
      ],
    },
    define: {
      OPENCODE_VERSION: JSON.stringify(Script.version),
      OPENCODE_CLI_NAME: JSON.stringify(Brand.bin),
      OPENCODE_CHANNEL: JSON.stringify(Script.channel),
      OPENCODE_ARTIFACT: JSON.stringify("cli"),
      OPENCODE_LIBC: platform === "linux" ? JSON.stringify("glibc") : "undefined",
    },
  })
  if (!output.success) throw new AggregateError(output.logs, "Could not compile the Jolli probe")
  const child = Bun.spawn([outfile], {
    cwd: temporary,
    env: Object.fromEntries(
      Object.entries(
        isolatedEnv(temporary, {
          NO_PROXY: "localhost,127.0.0.1,::1",
          no_proxy: "localhost,127.0.0.1,::1",
        }),
      ).filter(([name]) => !BrandEnv.isSensitive(name)),
    ),
    stdout: "inherit",
    stderr: "inherit",
  })
  if ((await child.exited) !== 0) throw new Error("The compiled Jolli probe failed")
} finally {
  await rm(temporary, { force: true, recursive: true })
}
