import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import { RunCommand } from "./cmd/run"
import { GenerateCommand } from "./cmd/generate"
import { ProvidersCommand } from "./cmd/providers"
import { AgentCommand } from "./cmd/agent"
import { UpgradeCommand } from "./cmd/upgrade"
import { UninstallCommand } from "./cmd/uninstall"
import { ModelsCommand } from "./cmd/models"
import { UI } from "./ui"
import { Brand } from "@opencode-ai/core/brand"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Flag } from "@opencode-ai/core/flag/flag"
import { FormatError } from "./error"
import { ServeCommand } from "./cmd/serve"
import { DebugCommand } from "./cmd/debug"
import { StatsCommand } from "./cmd/stats"
import { McpCommand } from "./cmd/mcp"
import { GithubCommand } from "./cmd/github"
import { ExportCommand } from "./cmd/export"
import { ImportCommand } from "./cmd/import"
import { AttachCommand } from "./cmd/attach"
import { TuiThreadCommand } from "./cmd/tui"
import { AcpCommand } from "./cmd/acp"
import { EOL } from "os"
import { WebCommand } from "./cmd/web"
import { PrCommand } from "./cmd/pr"
import { SessionCommand } from "./cmd/session"
import { DbCommand } from "./cmd/db"
import { errorMessage } from "../util/error"
import { PluginCommand } from "./cmd/plug"
import { LicensesCommand } from "./cmd/licenses"
import { TrustCommand } from "./cmd/trust"
import { Heap } from "./heap"
import { JolliToolActivityExit } from "@opencode-ai/core/jolli/tool-activity-exit"

export async function main(input: { readonly lockdown: boolean }): Promise<void> {
  const args = hideBin(process.argv)

  function show(out: string) {
    const text = out.trimStart()
    if (!text.startsWith(Brand.bin + " ")) {
      process.stderr.write(UI.logo() + EOL + EOL)
      process.stderr.write(text + EOL)
      return
    }
    process.stderr.write(out)
  }

  const cli = yargs(args)
    .parserConfiguration({ "populate--": true })
    .scriptName(Brand.bin)
    .wrap(100)
    .help("help", "show help")
    .alias("help", "h")
    .version("version", "show version number", InstallationVersion)
    .alias("version", "v")
    .option("print-logs", {
      describe: "print logs to stderr",
      type: "boolean",
    })
    .option("log-level", {
      describe: "log level",
      type: "string",
      choices: ["DEBUG", "INFO", "WARN", "ERROR"],
    })
    .option("pure", {
      describe: "run without external plugins",
      type: "boolean",
    })
    .middleware(async (opts) => {
      if (opts.printLogs) process.env.JOLLICODE_PRINT_LOGS = "1"
      if (opts.logLevel) process.env.JOLLICODE_LOG_LEVEL = opts.logLevel
      if (opts.pure || Flag.JOLLICODE_MANAGED_CLI) {
        process.env.JOLLICODE_PURE = "1"
      }

      Heap.start()

      /**
       * ⚠ THIS IS WHERE "ONLY JOLLI" BECOMES TRUE, AND IT IS SET HERE RATHER THAN IN THE CONFIG
       * LOADER ON PURPOSE. The loader is a library shared with tests and other consumers; the
       * lockdown is a property of the shipped product, so the product's entry point declares it.
       * `config.ts` reads the flag and seeds the Jolli floor when it is set.
       */
      if (input.lockdown) process.env.JOLLICODE_LOCKDOWN = "1"

      process.env.AGENT = "1"
      process.env.JOLLICODE = "1"
      process.env.JOLLICODE_PID = String(process.pid)
      process.env.OPENCODE = "1" // deprecated alias
      process.env.OPENCODE_PID = String(process.pid) // deprecated alias
    })
    .usage("")
    .completion("completion", "generate shell completion script")
    .command(AcpCommand)
    .command(McpCommand)
    .command(TuiThreadCommand)
    .command(AttachCommand)
    .command(RunCommand)
    .command(GenerateCommand)
    .command(DebugCommand)
    .command(ProvidersCommand)
    .command(AgentCommand)
    .command(UpgradeCommand)
    .command(UninstallCommand)
    .command(ServeCommand)
    .command(WebCommand)
    .command(ModelsCommand)
    .command(StatsCommand)
    .command(ExportCommand)
    .command(ImportCommand)
    .command(GithubCommand)
    .command(PrCommand)
    .command(SessionCommand)
    .command(PluginCommand)
    .command(TrustCommand)
    .command(DbCommand)
    .command(LicensesCommand)
    .fail((msg, err) => {
      if (
        msg?.startsWith("Unknown argument") ||
        msg?.startsWith("Not enough non-option arguments") ||
        msg?.startsWith("Invalid values:")
      ) {
        if (err) throw err
        cli.showHelp(show)
      }
      if (err) throw err
      process.exit(1)
    })
    .strict()

  try {
    if (args.includes("-h") || args.includes("--help")) {
      await cli.parse(args, (err: Error | undefined, _argv: unknown, out: string) => {
        if (err) throw err
        if (!out) return
        show(out)
      })
    } else {
      await cli.parse()
    }
  } catch (e) {
    const formatted = FormatError(e)
    if (formatted) UI.error(formatted)
    if (formatted === undefined) {
      UI.error("Unexpected error" + EOL)
      process.stderr.write(errorMessage(e) + EOL)
    }
    process.exitCode = 1
  } finally {
    // Nothing closes the tool activity reporter before the exit below, so what it queued goes now, within its cap.
    await JolliToolActivityExit.flush()
    // Some subprocesses don't react properly to SIGTERM and similar signals.
    // Most notably, some docker-container-based MCP servers don't handle such signals unless
    // run using `docker run --init`.
    // Explicitly exit to avoid any hanging subprocesses.
    process.exit()
  }
}
