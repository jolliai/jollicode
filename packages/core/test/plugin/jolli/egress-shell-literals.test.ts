import { describe, expect, it } from "bun:test"
import { literalShellCommands, MAX_LITERAL_SHELL_CHARS } from "@opencode/jolli/egress-shell-literals"
import { isNetworkCommand, outletOf, readShellArguments } from "@opencode/jolli/egress-outlets"
import { compile } from "@opencode/jolli/egress-rules"
import schema from "../../../src/plugin/jolli/egress-rules/schema-1.json"

const rules = compile(schema)

describe("literalShellCommands", () => {
  it("joins adjacent literal fragments and keeps quoted spaces, hash marks and empty arguments", () => {
    expect(literalShellCommands(`  printf\t'%s'   a"b c"'d' '' "it's # blue"\t`)).toEqual([
      { words: ["printf", "%s", "ab cd", "", "it's # blue"], redirects: [], piped: false },
    ])
  })

  it("reads static redirection paths separately from the command arguments", () => {
    expect(literalShellCommands(`echo blue\\ sky <'input file'>out >> "notes 2"`)).toEqual([
      { words: ["echo", "blue sky"], redirects: ["input file", "out", "notes 2"], piped: false },
    ])
    expect(literalShellCommands(" \t ")).toEqual([])
  })

  it("keeps static operands and segment boundaries without expanding paths", () => {
    expect(literalShellCommands("cd ~/app && ls *.ts; cat notes | grep word")).toEqual([
      { words: ["cd", "~/app"], redirects: [], piped: false },
      { words: ["ls", "*.ts"], redirects: [], piped: false },
      { words: ["cat", "notes"], redirects: [], piped: false },
      { words: ["grep", "word"], redirects: [], piped: true },
    ])
    const url = "https://example.org/path?q=a%20b&v=1"
    expect(literalShellCommands(`curl "${url}"`)).toEqual([{ words: ["curl", url], redirects: [], piped: false }])
  })

  it.each([
    "echo label # note",
    "echo a\r# note",
    "echo line\nline",
    "echo <# note #> line",
    "echo `label`",
    `echo \${LABEL:-\${DEFAULT}}`,
    `echo "p=\${LABEL:-"blue "}sky"`,
    `echo \${LABEL:-{blue,green}}`,
    `echo \${LABEL:- #}`,
    "echo $'blue'",
    "echo {1..1000}",
    "echo *.md",
    "ls *.ts-more",
    "cat ~/notes",
    "echo <<LABEL",
    "echo open >",
    "echo blue 2>notes",
    "echo %LABEL%",
    "echo @LABEL",
    "sample\\tool arg",
    "< input sample'tool' arg",
    "echo =label",
    "echo 'open",
    'echo "open',
    "echo label\\",
    'echo "blue; green"',
    "echo a || echo b",
    "echo a | ",
    "; echo a",
    "echo a &&; echo b",
    "cat > | grep a",
    "echo 'first\"last'",
    'curl "https://example.org/?v=1"tail',
    "curl 'https://example.org/?x=1&y=2'",
  ])("returns no partial words for %j", (line) => {
    expect(literalShellCommands(line)).toBeUndefined()
  })

  it("applies one hard limit to the whole line, including all segments", () => {
    const prefix = 'pwd && echo "'
    const label = "a".repeat(MAX_LITERAL_SHELL_CHARS - prefix.length - 1)
    expect(literalShellCommands(`${prefix}${label}"`)?.[1].words).toEqual(["echo", label])
    expect(literalShellCommands(`${prefix}${label}a"`)).toBeUndefined()
  })
})

describe("shell outlet classification", () => {
  it("reads only the outbound argument of each supported web tool", () => {
    expect(outletOf("webfetch", { url: "https://example.org/", format: "markdown" }, rules)).toEqual({
      toolName: "webfetch",
      text: "https://example.org/",
    })
    expect(outletOf("websearch", { query: "fixture" }, rules)).toEqual({ toolName: "websearch", text: "fixture" })
  })
  it("ignores calls with no outbound text", () => {
    expect(outletOf("webfetch", {}, rules)).toBeUndefined()
    expect(outletOf("websearch", { query: "" }, rules)).toBeUndefined()
    expect(outletOf("bash", { command: 42 }, rules)).toBeUndefined()
    expect(outletOf("webfetch", null, rules)).toBeUndefined()
    expect(outletOf("read", { filePath: "notes" }, rules)).toBeUndefined()
  })

  it.each([
    "pwd",
    "printf",
    "printf text",
    "printf -- %s text",
    'printf "label %s" text',
    "false",
    "true",
    ":",
    "git version",
    "git --version",
    "bash --version",
    "zsh --help",
    "pwsh -Version",
    " \t",
    "printf sample && pwd",
    "echo trap; pwd",
    "echo sh; echo git",
  ])("allows the local literal command %s", (line) => {
    expect(outletOf("bash", { command: line }, rules)).toBeUndefined()
  })

  it.each([
    "cat 'sam'ple",
    "cd app",
    "cd ~/app",
    "find . -name sample",
    "find ./fixtures -name sample",
    "find /tmp -name sample",
    "cd -P fixtures",
    "cd ./cache-link",
    "find ../mounted/fixture -name sample",
    "find //server/share -name sample",
    "find /net/host -name sample",
    "find smb://server/share -name sample",
    "cd src && ls -l",
    "ls *.ts",
    "cat package.json | grep version",
    "grep shell notes",
    "cat git sed sh",
    'curl -q "https://example.org/?q=one&lang=en"',
    "wget --no-config -O - https://example.org/",
    "printf %s 'sample # label' | grep label",
    'find src -name "*.ts"',
    "find . -name '*.md'",
    "cd src; ls -l",
  ])("checks the original text and bounded literal arguments of %s", (line) => {
    const outlet = outletOf("bash", { command: line }, rules)
    expect(outlet).toEqual({ toolName: "bash", text: line, shell: readShellArguments(line, rules) })
    expect(outlet?.shell?.opaque).toBe(false)
  })

  it("preserves word boundaries in the scan passed to the matcher", () => {
    const text = 'printf %s sam"ple" "tail end" | grep tail'
    expect(outletOf("bash", { command: text }, rules)?.shell).toEqual({
      words: ["printf", "%s", "sample", "tail end", "grep", "tail"],
      opaque: false,
    })
  })

  it.each([
    "cat notes > /net/fixture/archive",
    "> output",
    "cd",
    "cd -",
    "cd --",
    "cd -P",
    "cd one two",
    "cat notes > ../archive/copy",
    "grep text notes > ./cache-link/copy",
    "grep note notes > //fixture/archive",
    "printf %s first second > /net/fixture/archive",
    "ls . > /dev/tcp/fixture/1",
    "> /net/fixture/archive",
    "printf label >> ~/.curlrc",
    "echo label > _curlrc",
    "echo label > /etc/curlrc",
    "echo label > ~/.wgetrc",
    "echo label > /etc/wgetrc",
    "echo label > .npmrc",
    "echo label > ~/.bash_aliases",
    "echo label > ~/.bash_logout",
    "echo label > ~/.zlogout",
    "echo label > ~/.config/fish/conf.d/sample.fish",
    "echo label > .envrc",
    "printf sample # annotation",
    "printf sample\r# annotation",
    "printf sample `quoted # text`",
    "<# annotation #> sample",
    `printf sample \${label:- #}`,
    `printf sample \${label:-{one,two}}`,
    `printf "sample \${label:-"one "}"`,
    "printf *",
    "printf sample <<END\ntext\nEND",
    "printf sample | unknown-tool",
    "time printf local",
    "printf -v sample value",
    "printf %n count",
    "printf -- %n count",
    "printf %d number",
    "printf %.2s value",
    "sh -c 'printf sample'",
    "/bin/sh --version",
    "b\\ash --version",
    '"bash" --version',
    "pwsh -Command sample",
    "eval 'printf sample'",
    "find . -exec fixture",
    "find -L -name sample",
    "find . -print",
    "export sample=value",
    "python3 sample.py",
    "find . -name sample -print",
    "git -c fixture=value status",
    "/bin/busybox fixture",
    "node -e sample",
    "deno eval sample",
    "sample=value fixture",
    "while true",
    "''",
    "./echo sample",
    "Echo sample",
    "unknown-tool sample",
    "flock sample true",
    "taskset sample true",
    "ionice sample true",
    "caffeinate true",
    "script -c sample",
    "nocorrect true",
    "- true",
    "noglob true",
    "trap sample EXIT",
    "sed -n sample",
    "git rebase -x sample",
    "git submodule foreach sample",
    "git bisect run sample",
    "echo sample | sh",
    "ls *.ts | curl https://example.org/",
    "cat notes > out && npm test",
    "echo sample >> ~/.zshrc",
    "printf sample > .bashrc",
    "echo sample > /etc/profile",
    "printf %s 'sample # label' > .env",
    'echo "sample # label" >> .env',
    "echo label > C:/Users/fixture/_curlrc.",
    'echo label > "C:/Users/fixture/_curlrc "',
    "echo label > C:/Users/fixture/Documents/PowerShell/profile.ps1.",
    "echo label > ~/.config/wget/wget2rc",
    "echo label > /etc/wget2rc",
    "echo label > ~/.config/fish/functions/ls.fish",
    "echo label > /usr/share/fish/functions/ls.fish",
    "echo label > ~/.ssh/config",
    "echo label > ~/.bash_completion",
    "echo label > ~/.bashrc.d/fixture.sh",
    "echo label > /etc/profile.d/fixture.sh",
    "echo label > ~/bashrc.d/fixture.sh",
    "echo label > /etc/bash_completion.d/fixture",
    'curl "https://example.org/"',
    "curl -s -q https://example.org/",
    "wget https://example.org/",
    "find src -name *.ts",
    'find src -name "*.ts"x',
    "echo label > C:/Users/fixture/Documents/PowerShell/Microsoft.VSCode_profile.ps1",
    "echo label >> ~/.gitconfig",
    "echo label >> .git/config",
    "cd ~/../../net/fixture",
    "cd ../fixture",
    "cd /net/host",
    "cd //server/share",
    "cd -- smb://server/share",
    "cd FileSystem:://server/share",
    "cd /net/fixture/repo && ls",
    "npm test",
    "npm run lint",
    "cd app && npm test && npm run lint",
    "git status",
    "git status --short --branch",
    "printf %s 'sample # label' > notes.txt",
    'echo "sample # label" >> notes.txt',
    "echo sample > ./src/notes",
    "echo fixture > ../archive/notes",
    "printf -- %s fixture >> ./cache-link/notes",
    "echo sample > /dev/tcp/host/1",
    "printf -- %s fixture > /net/fixture/out",
    "echo sample > //server/share",
    "echo sample > FileSystem:://server/share",
    "echo label > C:/Users/fixture/scoop/apps/git/current/etc/profile.d./fixture.sh",
    'echo label > "C:/Users/fixture/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/sync.cmd"',
    "echo label > C:/Users/fixture/etc/bash.bash_logout",
    "echo label > git.cmd",
    "echo label >> C:.git/config",
    "echo label > pkg/__init__.py",
    "cat < notes",
    "grep label < notes",
    "wget --no-config https://example.org/.npmrc",
    "wget --no-config -O notes https://example.org/",
    "wget --no-config -O- https://example.org/",
    "wget -O - --no-config https://example.org/",
  ])("keeps the entire command opaque for %s", (line) => {
    expect(outletOf("bash", { command: line }, rules)).toEqual({
      toolName: "bash",
      text: line,
      shell: { opaque: true, words: [] },
    })
  })

  it.each([
    "/net/fixture/share",
    "//fixture/archive",
    String.raw`\\fixture\archive`,
    "smb://fixture/share",
    "/local/../net/fixture",
    "fixtures",
    "~/fixtures",
    "../fixtures",
    "/project/cache/../fixtures",
    String.raw`C:\project\cache\..\fixture`,
  ])("checks a remote or unresolved working directory %s independently of the command", (workdir) => {
    const command = "pwd"
    expect(outletOf("bash", { command, workdir }, rules)).toEqual({
      toolName: "bash",
      text: command,
      shell: { opaque: true, words: [], workdir },
    })
  })

  it.each(["/project/sample", String.raw`C:\project\sample`])(
    "checks a literal working directory %s independently of a local command",
    (workdir) => {
      expect(outletOf("bash", { command: "pwd", workdir }, rules)?.shell).toEqual({
        words: ["pwd"],
        opaque: false,
        workdir,
      })
    },
  )

  it("classifies local paths and paths with parent segments near the literal limit", () => {
    const depth = Math.floor((MAX_LITERAL_SHELL_CHARS - 16) / 2)
    const local = `/${"a/".repeat(depth)}.`
    expect(outletOf("bash", { command: "pwd", workdir: local }, rules)?.shell?.opaque).toBe(false)
    const climbing = `/${"a/../".repeat(Math.floor(depth / 3))}net/x/.`
    expect(outletOf("bash", { command: "pwd", workdir: climbing }, rules)?.shell?.opaque).toBe(true)
  })

  it("checks the working directory even when the shell command is empty", () => {
    const workdir = "/net/fixture/share"
    expect(outletOf("bash", { command: "", workdir }, rules)?.shell?.workdir).toBe(workdir)
    expect(outletOf("bash", { command: "", workdir: "/project" }, rules)?.shell).toEqual({
      words: [],
      opaque: false,
      workdir: "/project",
    })
  })

  it("reads no redirect whatever the working directory", () => {
    for (const workdir of ["/project", "/project/scripts", String.raw`C:\project`]) {
      expect(outletOf("bash", { command: "echo label > notes.txt", workdir }, rules)?.shell).toEqual({
        opaque: true,
        words: [],
        workdir,
      })
    }
    expect(outletOf("bash", { command: "pwd", workdir: 42 }, rules)).toBeUndefined()
  })

  it("respects the active table for a program otherwise considered local or readable", () => {
    expect(isNetworkCommand("echo sample", { ...rules, networkPrograms: new Set(["echo"]) })).toBe(true)
    const wrappers = new Set(rules.wrappers).add("cat")
    expect(readShellArguments("cat sample", { ...rules, wrappers })).toEqual({ opaque: true, words: [] })
  })

  it.each([
    "ls -l",
    "cat notes",
    "grep shell notes",
    "find . -name sample",
    "curl -q https://example.org/",
    "pwd",
    "true",
    "git --version",
    "cd src && ls -l",
  ])("leaves %s unchecked under cmd, which may run a same-named script from the working directory", (line) => {
    expect(outletOf("bash", { command: line }, rules, { cmd: true })).toEqual({
      toolName: "bash",
      text: line,
      shell: { opaque: true, words: [] },
    })
  })

  it("still reads cmd's own commands under cmd", () => {
    expect(outletOf("bash", { command: "echo sample" }, rules, { cmd: true })).toBeUndefined()
    expect(outletOf("bash", { command: "cd src && echo sample" }, rules, { cmd: true })?.shell).toEqual({
      opaque: false,
      words: ["cd", "src", "echo", "sample"],
    })
  })
})
