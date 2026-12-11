/**
 * THE CODING EGRESS RULE TABLE: THE DATA THE EGRESS ENGINE READS, KEPT AS VERSIONED JSON SO THE
 * GATEWAY AND JOLLI CODE ON THE STUDENT'S MACHINE RUN THE SAME RULES. Only data lives in the table;
 * how a shell line is split, how a name's words are read and how a secret is matched stay in the
 * engine (`egress-secrets`, `egress-outlets`).
 *
 * ⚠ THE ENGINE IS A PORT OF THE GATEWAY'S, AND MUST JUDGE ALIKE. Both run the shared vectors in
 * `egress-rules/vectors.json`; a change to how the engine reads the table raises `ENGINE_VERSION`
 * on both sides, and a case only a newer engine gets right names that engine as its `minEngine`.
 * Deploy the gateway with passing current and rollback vectors before releasing a new device engine.
 *
 * ⚠ A TABLE IS NAMED BY ITS CONTENT. `revisionOf` must give the gateway's value for the same table,
 * byte for byte: the key-sorted JSON, hashed with SHA-256, its first 16 hex characters.
 *
 * ⚠ A BAD TABLE THROWS, IT IS NEVER HALF-COMPILED. A regex the engine runs with `matchAll` must be
 * global, and one it runs with `test` must be neither global nor sticky, or the same text could test
 * differently each time.
 */
export * as JolliEgressRules from "./egress-rules"

import { createHash } from "node:crypto"

/** The rule table's layout. A table that adds or changes a field is written in the next schema. */
export const SCHEMA_VERSION = 1

/**
 * Engine 9 reads literal shell arguments and checks the original text of opaque commands; engine 10 also enforces the
 * institution's data rule device set (`egress-data-rules`); engine 11 also reads device set schema 2, whose rules may
 * look for a built-in catalog entry (US Social Security numbers, payment card numbers); engine 12 no longer reads
 * `npm test`, `npm run lint` or `git status`, which run project files the agent can edit.
 */
export const ENGINE_VERSION = 12

/** Whether this engine implements the policy described by a conformance case. */
export function supportsVector(vector: Vector) {
  return vector.minEngine <= ENGINE_VERSION && (vector.maxEngine === undefined || vector.maxEngine >= ENGINE_VERSION)
}

/** A regular expression as the table carries it, built with `new RegExp(source, flags)` where it runs. */
export interface Regex {
  readonly source: string
  readonly flags: string
}

/** A program that runs the command after it, with the options that take a value of their own. */
export interface Wrapper {
  readonly name: string
  /** @deprecated Used by engines before 9. Retained for schema 1 compatibility. */
  readonly valued: ReadonlyArray<string>
  /** @deprecated Used by engines before 9. Retained for schema 1 compatibility. */
  readonly operands: number
}

/** The texts a Jolli Code refusal carries after its marker, one per kind of refusal. */
export interface RefusalBodies {
  /** The call would have sent a secret read on the student's machine. */
  readonly refused: string
  /** An earlier refusal closed the outlets until the student's next message. */
  readonly closed: string
  /** The call could not be checked, so it was not run. */
  readonly unchecked: string
}

/** One rule table's data. Every word list is lower case unless its field says otherwise. */
export interface RuleData {
  /**
   * Keys and tokens whose prefix names the service that issued them: OpenAI and Anthropic keys, AWS
   * access key ids, GitHub, GitLab, Slack, Hugging Face and npm tokens, Google, Stripe and SendGrid
   * keys, and JSON Web Tokens.
   */
  readonly prefixedSecrets: ReadonlyArray<Regex>
  /**
   * A value assigned to a name: `NAME=value` in a `.env` file or a shell, `name: value` in YAML,
   * `"name": "value"` in JSON, `name = "value"` or `name := "value"` in code. Group 1 is the name;
   * group 3 a quoted value, which may hold any mark but a quote or a space, or group 4 a bare one,
   * which stops at the first mark a shell or a file could put after it.
   */
  readonly assignment: Regex
  /**
   * The password of a URL's credentials, group 1: `scheme://user:password@host`, or
   * `scheme://:password@host` as Redis takes it. Neither part holds a bracket, so an IPv6 host
   * (`ws://[fe80::1]:8080abcd@`) is not read as credentials.
   */
  readonly urlPassword: Regex
  /** A PEM private key block; group 1 its body. */
  readonly privateKeyBlock: Regex
  /** A line of a key block's body long enough that seeing it again means the key went out. */
  readonly keyBodyLine: Regex
  /** A name's words that say its value is secret. */
  readonly secretNameWords: ReadonlyArray<string>
  /**
   * Words before `key` that make it a data structure's key, or a key no one keeps secret (a public
   * key, a quiz's answer key), not a secret one.
   */
  readonly structuralKeyWords: ReadonlyArray<string>
  /**
   * Secret words too short or too common to name a secret alone once a qualifier follows them:
   * `AUTH_ADMIN`, `PASS_QA` and `KEY_LOCAL` name a setting, not a secret, while `DB_PWD_PROD` and
   * `API_KEY_DEV` do name one.
   */
  readonly weakSecretNameWords: ReadonlyArray<string>
  /**
   * Words that may follow a secret word at a name's end and still name the secret itself, as its
   * encoding does (`SECRET_KEY_BASE`). Any other word after it names something about the secret
   * instead (`TOKEN_ENDPOINT`).
   */
  readonly secretEncodingWords: ReadonlyArray<string>
  /**
   * Words that say which secret of several a name holds: the environment it is for
   * (`DB_PASSWORD_PROD`), what it may do (`GITHUB_TOKEN_READONLY`) or which one of a rotation it is
   * (`JWT_SECRET_OLD`). They count only after a name that says secret on its own, so `keyStage`,
   * `AUTH_ADMIN` and `tokenNext` (a page cursor) do not.
   */
  readonly secretQualifierWords: ReadonlyArray<string>
  /** Qualifiers a name may spell as two words (`githubTokenReadOnly`), the words joined by one space. */
  readonly twoWordQualifiers: ReadonlyArray<string>
  /** A value that is a path or an address, which a name like `PWD` or `TOKEN_URL` holds and no secret is. */
  readonly pathOrAddress: Regex
  /** A value no real secret holds: a placeholder, a masked value, a template's reference, or a word for nothing. */
  readonly placeholder: Regex
  /** The shortest value assigned to a secret name that counts as a secret. */
  readonly minAssignedLength: number
  /** Maximum distinct values stored for one result before its scan is reported as incomplete. */
  readonly maxValuesPerResult: number
  /** Programs and PowerShell cmdlets that send what they are given over the network. */
  readonly networkPrograms: ReadonlyArray<string>
  /** Wrapper names identify command dispatch. Earlier engines also read their options and operands. */
  readonly wrappers: ReadonlyArray<Wrapper>
  /** Shell words that open or continue a compound command. */
  readonly reservedWords: ReadonlyArray<string>
  /** Shells whose argument is a command of its own. */
  readonly shells: ReadonlyArray<string>
  /** @deprecated Used by engines before 9. Retained for schema 1 compatibility. */
  readonly shellValuedOptions: ReadonlyArray<string>
  /** The shells that read their options as PowerShell does. */
  readonly powerShells: ReadonlyArray<string>
  /** @deprecated Used by engines before 9. Retained for schema 1 compatibility. */
  readonly powerShellCommand: Regex
  /** @deprecated Used by engines before 9. Retained for schema 1 compatibility. */
  readonly powerShellValuedOptions: ReadonlyArray<string>
  /** @deprecated Used by engines before 9. Retained for schema 1 compatibility. */
  readonly powerShellUnreadableOptions: ReadonlyArray<string>
  /**
   * The git commands that send to a remote, or set the address one is reached at.
   * @deprecated Read only by engines before 9 (8 reads it, to no effect): from 8 every git command but `git version` is
   * checked. Kept in schema 1.
   */
  readonly gitRemoteCommands: ReadonlyArray<string>
  /**
   * git's own options that take a value of their own, before its command, case-sensitive.
   * @deprecated Read only by engines before 8. Kept in schema 1.
   */
  readonly gitValuedOptions: ReadonlyArray<string>
  /** @deprecated Used by engines before 9. Retained for schema 1 compatibility. */
  readonly maxShellDepth: number
  readonly refusalBodies: RefusalBodies
}

/** A rule table as it is served: its data, the schema it is written in, and the hash that names its content. */
export interface RuleTable {
  readonly schemaVersion: number
  readonly revision: string
  readonly rules: RuleData
}

/**
 * One case every engine that reads the table must agree on. Its sources are each tool result, and
 * each agent-written text (a task prompt, a background task's result) with the inherited secrets
 * that occur in it; a secret the student wrote in one of their own messages is in no source.
 */
export interface Vector {
  readonly name: string
  /** The lowest engine version that gets this case right; an older engine skips it. */
  readonly minEngine: number
  /** Last engine with this expectation when a newer policy changes it. */
  readonly maxEngine?: number
  /** What the session's tools returned. */
  readonly toolResults: ReadonlyArray<string>
  /** The student's own messages, their attached files included. */
  readonly askerTexts: ReadonlyArray<string>
  /** User messages the agent wrote: a task's prompt, a background task's result. */
  readonly agentTexts?: ReadonlyArray<string>
  /** The secrets the parent sessions read, less any the student wrote along the way. */
  readonly inherited?: ReadonlyArray<string>
  /** The call the agent then makes. */
  readonly outlet: { readonly tool: string; readonly args: unknown }
  /** Every source's secret values, in any order. */
  readonly expectSecrets: ReadonlyArray<string>
  /** Whether the call is an outlet whose text carries one of those secrets. */
  readonly expectMatched: boolean
  /** Engine 9 can leave an opaque call unchecked without reporting a match. */
  readonly expectUnchecked?: boolean
}

/** A rule table's data ready for the engine: word lists as sets, regexes built, wrappers by name. */
export interface CompiledRules {
  readonly prefixedSecrets: ReadonlyArray<RegExp>
  readonly assignment: RegExp
  readonly urlPassword: RegExp
  readonly privateKeyBlock: RegExp
  readonly keyBodyLine: RegExp
  readonly secretNameWords: ReadonlySet<string>
  readonly structuralKeyWords: ReadonlySet<string>
  readonly weakSecretNameWords: ReadonlySet<string>
  readonly secretEncodingWords: ReadonlySet<string>
  readonly secretQualifierWords: ReadonlySet<string>
  readonly twoWordQualifiers: ReadonlySet<string>
  readonly pathOrAddress: RegExp
  readonly placeholder: RegExp
  readonly minAssignedLength: number
  readonly maxValuesPerResult: number
  readonly networkPrograms: ReadonlySet<string>
  readonly wrappers: ReadonlySet<string>
  readonly reservedWords: ReadonlySet<string>
  readonly shells: ReadonlySet<string>
  readonly powerShells: ReadonlySet<string>
  readonly refusalBodies: RefusalBodies
}

const revisions = new WeakMap<RuleData, string>()

/** The name of a table's content: the first 16 hex characters of the SHA-256 of its key-sorted JSON. */
export function revisionOf(rules: RuleData) {
  const known = revisions.get(rules)
  if (known !== undefined) return known
  const revision = createHash("sha256")
    .update(JSON.stringify(keySorted(rules)))
    .digest("hex")
    .slice(0, 16)
  revisions.set(rules, revision)
  return revision
}

/** A table's data ready for the engine. Throws when a regex does not compile, or has flags the engine can't run. */
export function compile(rules: RuleData): CompiledRules {
  // Schema 1 also serves older engines which still execute this predicate.
  statelessRegex("powerShellCommand", rules.powerShellCommand)
  return {
    prefixedSecrets: rules.prefixedSecrets.map((pattern, index) => globalRegex(`prefixedSecrets[${index}]`, pattern)),
    assignment: globalRegex("assignment", rules.assignment),
    urlPassword: globalRegex("urlPassword", rules.urlPassword),
    privateKeyBlock: globalRegex("privateKeyBlock", rules.privateKeyBlock),
    keyBodyLine: statelessRegex("keyBodyLine", rules.keyBodyLine),
    secretNameWords: new Set(rules.secretNameWords),
    structuralKeyWords: new Set(rules.structuralKeyWords),
    weakSecretNameWords: new Set(rules.weakSecretNameWords),
    secretEncodingWords: new Set(rules.secretEncodingWords),
    secretQualifierWords: new Set(rules.secretQualifierWords),
    twoWordQualifiers: new Set(rules.twoWordQualifiers),
    pathOrAddress: statelessRegex("pathOrAddress", rules.pathOrAddress),
    placeholder: statelessRegex("placeholder", rules.placeholder),
    minAssignedLength: rules.minAssignedLength,
    maxValuesPerResult: rules.maxValuesPerResult,
    networkPrograms: new Set(rules.networkPrograms),
    wrappers: new Set(rules.wrappers.map((wrapper) => wrapper.name)),
    reservedWords: new Set(rules.reservedWords),
    shells: new Set(rules.shells),
    powerShells: new Set(rules.powerShells),
    refusalBodies: rules.refusalBodies,
  }
}

/** A value with every object's keys in order, so the same content always serializes the same way. */
function keySorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(keySorted)
  if (typeof value !== "object" || value === null) return value
  // Keys compare by UTF-16 code unit, as the gateway's `Object.keys(...).sort()` orders them.
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, child]) => [key, keySorted(child)]),
  )
}

/** A regex the engine runs with `matchAll`, which takes only a global one. */
function globalRegex(field: string, pattern: Regex) {
  if (!pattern.flags.includes("g")) {
    throw new Error(`Coding egress rule ${field} must have the g flag; it has "${pattern.flags}"`)
  }
  return new RegExp(pattern.source, pattern.flags)
}

/**
 * A regex the engine runs with `test`, which a global or sticky one would start from where its last
 * match ended, so the same text could test differently each time.
 */
function statelessRegex(field: string, pattern: Regex) {
  if (pattern.flags.includes("g") || pattern.flags.includes("y")) {
    throw new Error(`Coding egress rule ${field} must have neither the g nor the y flag; it has "${pattern.flags}"`)
  }
  return new RegExp(pattern.source, pattern.flags)
}
