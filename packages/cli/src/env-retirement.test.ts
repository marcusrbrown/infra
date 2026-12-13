import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, relative, resolve} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'bun:test'

import {UNDER_BUN_TEST_ENV} from './lib/auth/helper'
import {loadInputManifest} from './lib/vault/input-manifest'

/**
 * The deletion gate for the repo-root `.env` (plan Unit 10b, R20).
 *
 * Three claims, each checked here so the operator can delete `.env` and `.env.bak` without finding out later what needed
 * them:
 *
 * 1. Every name the manifest knows has exactly one place it comes from after 10b (the coverage record).
 * 2. No source file reads a repo `.env`. The one exception is `vault inputs import`, the command that reads it once to
 *    move it into the store, and that command is the thing the deletion retires.
 * 3. Real `infra` entrypoints, started the way the wrappers start them (`bun --env-file=/dev/null`), in a directory that
 *    holds a decoy `.env` and `.env.bak` with a decoy value for every name, never use a decoy: no ssh, scp, docker, gh or
 *    keychain tool runs, no request carries one, and no output shows one.
 *
 * The sweep is hermetic: a preload refuses every `fetch` and logs it, and `ssh`, `scp`, `docker`, `gh`, `security`,
 * `curl` and `op` on PATH are shims that log and exit nonzero. It never contacts a store, a host, Discord or GitHub, and
 * the Touch ID helper is refused by the test guard.
 */

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const CLI = resolve(import.meta.dir, 'cli.ts')
const manifest = loadInputManifest()

// ─── 1. The coverage record ───────────────────────────────────────────────────

type Source =
  | 'store'
  | 'store-configure'
  | 'offline-kit'
  | 'host-recover'
  | 'github-variable'
  | 'ci-only'
  | 'dropped-unread'
  | 'dropped-per-run'

/** Where a name comes from once `.env` is gone. */
function sourceOf(name: string): Source {
  const input = manifest.inputs[name]
  if (input !== undefined) {
    if (input.recovery === 'offline-kit') return 'offline-kit'
    if (input.recovery === 'ci-only') return 'ci-only'
    if (input.recovery === 'configure') return 'store-configure'
    if (input.recovery === 'host-file') return 'host-recover'
    if (input.recovery === 'github-variable') return 'github-variable'
    return 'store'
  }
  const skipped = manifest.skipped[name]
  if (skipped !== undefined) return skipped.reason === 'unread' ? 'dropped-unread' : 'dropped-per-run'
  throw new Error(`${name} is neither an input nor skipped`)
}

const ALL_NAMES = [...Object.keys(manifest.inputs), ...Object.keys(manifest.skipped)].toSorted()

describe('the coverage record: every name has one place it comes from after the .env is gone', () => {
  it('classifies every manifest and skipped name, once', () => {
    const duplicated = Object.keys(manifest.skipped).filter(name => name in manifest.inputs)
    expect(duplicated).toEqual([])
    const bySource = new Map<Source, string[]>()
    for (const name of ALL_NAMES) bySource.set(sourceOf(name), [...(bySource.get(sourceOf(name)) ?? []), name])
    // Nothing is classified as coming from `.env`: that source no longer exists.
    expect(
      Object.values(manifest.inputs).filter(input => (input.recovery as string) === 'dotenv'),
      'no input is recovered from the .env after 10b',
    ).toEqual([])
    expect(bySource.get('dropped-unread')?.toSorted()).toEqual([
      'AGENT_ACTION_REF',
      'BRAVE_API_KEY',
      'CONTEXT7_API_KEY',
      'EXA_API_KEY',
      'NPM_TOKEN',
      'TAVILY_API_KEY',
    ])
  })

  it('every input that has a store record is covered by a policy reader: the operator, and nobody else by default', () => {
    for (const input of Object.values(manifest.inputs)) {
      if (input.record === null) continue
      expect(manifest.records[input.record]?.readers, input.name).toContain('operator')
    }
  })

  it('the Discord MCP names are the dedicated credential, never the gateway bot’s', () => {
    expect(manifest.inputs.MCP_DISCORD_TOKEN?.record).toBe('mcp/discord')
    expect(manifest.inputs.MCP_DISCORD_GUILD_ID?.record).toBe('mcp/discord')
    expect(manifest.inputs.DISCORD_TOKEN?.record).not.toBe('mcp/discord')
    expect(manifest.records['mcp/discord']?.readers).toEqual(['operator', 'service:mcp-discord'])
  })
})

// ─── 2. No source reads a repo .env ───────────────────────────────────────────

const SOURCE_ROOTS = ['packages/cli/src', 'packages/cli/scripts', 'packages/shared', 'apps']
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.worktrees', '.context', '.cache', '__fixtures__'])

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
    else if (/\.(?:ts|mts|js|mjs|sh)$/.test(entry) && !/\.test\.ts$/.test(entry)) out.push(path)
  }
  return out
}

/** Source with comments and full-line doc text removed, so prose about `.env` is not a read of it. */
function code(path: string): string {
  return readFileSync(path, 'utf8')
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter(line => !/^\s*(?:\/\/|\*|#)/.test(line))
    .join('\n')
}

/** A loader, or a flag that loads an env file other than the empty one. */
const DOTENV_LOADER =
  /\bloadEnvFile\b|\bdotenv\b|--env-file=(?!\/dev\/null)|['"`]--env-file['"`]\s*,\s*['"`](?!\/dev\/null)/

/** Every string, template or backtick literal in the code, with what is between its quotes. Leftmost wins, so prose in one literal that quotes `.env` in another kind of quote is consumed whole. */
const LITERAL = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g

/**
 * A literal that IS a path to a `.env`: `'.env'`, `'./.env'`, `'../.env'`, `'/abs/.env.bak'`, `` `${root}/.env` ``. It has no
 * whitespace and ends in `.env` or `.env.<word>` after the start or a slash, so a sentence that mentions `.env` is not one.
 */
const DOTENV_PATH = /^(?:\S*\/)?\.env(?:\.[a-z]+)?$/

/** Whether source text (comments already removed) loads or opens a `.env`. */
export function readsDotenv(text: string): boolean {
  if (DOTENV_LOADER.test(text)) return true
  for (const match of text.matchAll(LITERAL)) {
    // A `${...}` placeholder can hold spaces and quotes: it is a path segment, whatever it computes.
    const body = (match[1] ?? match[2] ?? match[3] ?? '').replaceAll(/\$\{[^}]*\}/g, 'X')
    if (DOTENV_PATH.test(body)) return true
  }
  return false
}

/** The lines of comment-free source that load or open a `.env`, trimmed. One line is one occurrence. */
export function dotenvOccurrences(text: string): string[] {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && readsDotenv(line))
}

/** The occurrences a file has that the allowlist does not name, with how many times each is allowed. */
export function unallowedOccurrences(text: string, allowed: readonly string[] = []): string[] {
  const budget = new Map<string, number>()
  for (const line of allowed) budget.set(line, (budget.get(line) ?? 0) + 1)
  return dotenvOccurrences(text).filter(line => {
    const left = budget.get(line) ?? 0
    if (left === 0) return true
    budget.set(line, left - 1)
    return false
  })
}

/**
 * The `.env` occurrences that are allowed, by file and by EXACT line, and why. Every other match in these files is still an
 * offender: a file is never skipped, only the lines named here are.
 * - `vault inputs import`: the one line that reads the repo `.env`, once, by name, to move it into the store. The deletion
 *   retires it.
 * - The deploy scripts and `recover-sources.ts`: the path expressions for the `.env` a DEPLOY writes on a remote host
 *   (`/opt/<app>/.env`, or a bare name relative to the app directory over SSH, or a remote `mktemp` template), none of them a
 *   file in this checkout.
 */
/** A `${name}` placeholder as source text: the lint rule against it in a plain string is about code, not about this. */
const sub = (name: string): string => `\${${name}}`

const ALLOWED_OCCURRENCES: Record<string, readonly string[]> = {
  'packages/cli/src/commands/vault/inputs.ts': ["envPath = join((deps.repoRoot ?? findRepoRoot)(), '.env')"],
  'packages/cli/src/commands/vault/recover-sources.ts': ["const ENV_FILE = '.env'"],
  'apps/traces/src/deploy.ts': ["path: '.env',"],
  'apps/umami/src/deploy.ts': [`const REMOTE_ENV_PATH = \`${sub('REMOTE_DIR')}/.env\``],
  'apps/gateway/src/deploy.ts': [`const ENV_PATH = \`${sub('DEPLOY_DIR')}/.env\``],
  'apps/vault/src/stack.ts': [
    `{path: \`${sub('VAULT_APP_DIR')}/.env\`, mode: '0600', content: buildEnvFile(inputs), touches: 'compose'},`,
  ],
}

/** Test support that writes a `.env` on purpose, to prove nothing reads it. */
const isFixture = (path: string): boolean => /(?:^|[./-])fixture(?:\.|s\/)/.test(path)

describe('no source reads a repo .env', () => {
  it('has no .env path, loader or env-file flag beyond the exact allowlisted lines', () => {
    const offenders: string[] = []
    const seen = new Set<string>()
    for (const root of SOURCE_ROOTS) {
      for (const file of sourceFiles(join(REPO_ROOT, root))) {
        const rel = relative(REPO_ROOT, file)
        if (isFixture(rel)) continue
        seen.add(rel)
        // A shell script's own `.env` (the umami retention runner, the keeweb deploy) is host-side, not this repo's.
        for (const line of unallowedOccurrences(code(file), ALLOWED_OCCURRENCES[rel])) offenders.push(`${rel}: ${line}`)
      }
    }
    expect(offenders, 'a source file reads or loads a .env').toEqual([])
    // An allowlist entry that matches nothing is stale: the line moved or went, and the entry must go with it.
    for (const [rel, lines] of Object.entries(ALLOWED_OCCURRENCES)) {
      expect(seen.has(rel), `${rel} is allowlisted but is not scanned`).toBe(true)
      const occurrences = dotenvOccurrences(code(join(REPO_ROOT, rel)))
      for (const line of lines) expect(occurrences, `${rel}: stale allowlist entry ${line}`).toContain(line)
    }
  })

  it('an allowlisted file still has every other .env read flagged (negative control)', () => {
    const real = readFileSync(join(REPO_ROOT, 'apps/umami/src/deploy.ts'), 'utf8')
    const allowed = ALLOWED_OCCURRENCES['apps/umami/src/deploy.ts'] ?? []
    // The file as it is: clean.
    expect(unallowedOccurrences(code(join(REPO_ROOT, 'apps/umami/src/deploy.ts')), allowed)).toEqual([])
    // The same file with one more local read added: only that line is flagged.
    const dir = mkdtempSync(join(tmpdir(), 'env-allow-'))
    try {
      const extra = "const local = readFileSync('./.env', 'utf8')"
      writeFileSync(join(dir, 'deploy.ts'), `${real}\n${extra}\n`)
      expect(unallowedOccurrences(code(join(dir, 'deploy.ts')), allowed)).toEqual([extra])
      // A second copy of an allowed line is also flagged: the allowlist names occurrences, not patterns.
      const [first = ''] = allowed
      writeFileSync(join(dir, 'twice.ts'), `${real}\n${first}\n`)
      expect(unallowedOccurrences(code(join(dir, 'twice.ts')), allowed)).toEqual([first])
      // An env-file loader in an allowlisted file is flagged too.
      writeFileSync(join(dir, 'loader.ts'), `${real}\nBun.spawn(['bun', '--env-file=.env', 'x'])\n`)
      expect(unallowedOccurrences(code(join(dir, 'loader.ts')), allowed)).toHaveLength(1)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('flags every way of naming a .env path, and not a sentence about one (negative controls)', () => {
    const flagged = [
      "readFileSync('.env')",
      'readFileSync("./.env")',
      "readFileSync('../.env')",
      "readFileSync('../../.env.bak')",
      'readFileSync(`@{root}/.env`)',
      'readFileSync(`.env`)',
      "readFileSync(join(root, '.env.local'))",
      "Bun.file('/abs/checkout/.env')",
      "existsSync(`@{join(dir, 'sub')}/.env.bak`)",
      "import {config} from 'dotenv'",
      "process.loadEnvFile('x')",
      "spawn(['bun', '--env-file', '.env'])",
      "run('bun --env-file=.env x')",
    ]
    for (const text of flagged.map(entry => entry.replaceAll('@{', '${'))) expect(readsDotenv(text), text).toBe(true)
    const clean = [
      'const help = "Put it in `.env`, then run again."',
      "const note = 'reads the .env at the repo root'",
      'const text = `the .env is retired`',
      "readFileSync('.environment')",
      "readFileSync('.envrc')",
      "spawn(['bun', '--env-file=/dev/null', 'x'])",
      "spawn(['bun', '--env-file', '/dev/null'])",
      "const path = 'deploy/.environment/x'",
    ]
    for (const text of clean) expect(readsDotenv(text), text).toBe(false)
  })

  it('the scanner reads real files: a temp source file that opens ./.env or a template path is an offender', () => {
    const dir = mkdtempSync(join(tmpdir(), 'env-scan-'))
    try {
      const offenders: Record<string, string> = {
        'a.ts': "import {readFileSync} from 'node:fs'\nreadFileSync('./.env', 'utf8')\n",
        'b.ts': "import {readFileSync} from 'node:fs'\nreadFileSync(`@{process.cwd()}/../.env`, 'utf8')\n".replaceAll(
          '@{',
          '${',
        ),
        'c.ts': "Bun.file(join(import.meta.dir, '..', '.env.bak'))\n",
      }
      for (const [name, text] of Object.entries(offenders)) {
        writeFileSync(join(dir, name), text)
        expect(readsDotenv(code(join(dir, name))), name).toBe(true)
      }
      writeFileSync(join(dir, 'ok.ts'), "// reads .env\nconst help = 'see the `.env` file'\n")
      expect(readsDotenv(code(join(dir, 'ok.ts')))).toBe(false)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('`vault inputs import` has exactly the one allowlisted occurrence: the repo-root .env, once', () => {
    const rel = 'packages/cli/src/commands/vault/inputs.ts'
    const occurrences = dotenvOccurrences(code(join(REPO_ROOT, rel)))
    expect(occurrences).toEqual([...(ALLOWED_OCCURRENCES[rel] ?? [])])
    expect(unallowedOccurrences(code(join(REPO_ROOT, rel)), ALLOWED_OCCURRENCES[rel])).toEqual([])
  })

  it('every package script that starts the CLI or a provision script keeps the .env out', () => {
    const scripts = (
      JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {scripts: Record<string, string>}
    ).scripts
    const wrappers = Object.entries(scripts).filter(([name]) => /^(?:provision|deploy):/.test(name))
    expect(wrappers.length).toBeGreaterThan(10)
    for (const [name, command] of wrappers) {
      expect(command, name).toMatch(/bun --env-file=\/dev\/null packages\/cli\/src\/cli\.ts /)
    }
  })

  it('opencode.jsonc starts both local MCP servers with --no-env-file and sources no .env', () => {
    const stripped = readFileSync(join(REPO_ROOT, 'opencode.jsonc'), 'utf8')
      .split('\n')
      .map(line => (/^\s*\/\//.test(line) ? '' : line))
      .join('\n')
      .replaceAll(/,(\s*[}\]])/g, '$1')
    const mcp = (JSON.parse(stripped) as {mcp: Record<string, {command?: string[]}>}).mcp
    for (const name of ['infra', 'discord']) {
      const command = mcp[name]?.command ?? []
      expect(command.slice(0, 2), name).toEqual(['bun', '--no-env-file'])
      expect(command.join(' '), name).not.toMatch(/\.env|\bsh\b|source/)
    }
  })
})

// ─── 3. Real entrypoints with a decoy .env ────────────────────────────────────

const DECOY = 'decoy-from-dotenv-DO-NOT-USE'
const decoyFor = (name: string): string => `${DECOY}-${name.toLowerCase().replaceAll('_', '-')}`
const SHIMMED = ['ssh', 'scp', 'sftp', 'docker', 'gh', 'security', 'curl', 'op', 'aws', 'doctl']

let sandbox: string
let cwd: string
let home: string
let runLog: string
let fetchLog: string
let preload: string
let storageManifest: string

/** `.env` with a decoy for every name in the manifest and `skipped`, and the same in `.env.bak`. */
function decoyDotenv(): string {
  return `${ALL_NAMES.map(name => `${name}=${decoyFor(name)}`).join('\n')}\nUNRELATED_NAME=${DECOY}-unrelated\n`
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'env-retirement-'))
  cwd = join(sandbox, 'checkout')
  home = join(sandbox, 'home')
  const bin = join(sandbox, 'bin')
  for (const dir of [cwd, home, bin]) mkdirSync(dir, {recursive: true})
  runLog = join(sandbox, 'runs.log')
  fetchLog = join(sandbox, 'fetch.log')
  preload = join(sandbox, 'preload.ts')
  // A well-formed `agent storage` manifest, so the commands get as far as asking where their AWS inputs come from.
  storageManifest = join(sandbox, 'storage-manifest.json')
  writeFileSync(
    storageManifest,
    JSON.stringify({
      owner: 'owner',
      repo: 'repo',
      repository_id: '12345',
      repository_owner_id: '67890',
      bucket: 'fro-bot-agent-state',
      bucket_region: 'us-east-1',
      expected_bucket_owner: '111122223333',
      s3_prefix: 'fro-bot-state',
      session_prefix: 'fro-bot-state/github/owner-repo/storage/',
      lock_key: 'fro-bot-state/github/owner-repo/coordination/lock',
      role_name: 'fro-bot-agent-storage-owner-repo',
      role_arn: 'arn:aws:iam::111122223333:role/fro-bot-agent-storage-owner-repo',
      policy_name: 'fro-bot-agent-storage-owner-repo',
      action_ref_verified: true,
      key_layout_version: 'fro-bot-agent-s3-layout/1',
    }),
  )
  for (const name of ['.env', '.env.bak']) writeFileSync(join(cwd, name), decoyDotenv(), {mode: 0o600})
  for (const tool of SHIMMED) {
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh\nprintf '%s %s\\n' ${JSON.stringify(tool)} "$*" >> ${JSON.stringify(runLog)}\nexit 97\n`,
      {
        mode: 0o755,
      },
    )
  }
  writeFileSync(
    preload,
    String.raw`import {appendFileSync} from 'node:fs'
globalThis.fetch = Object.assign(
  async (input, init) => {
    const request = input instanceof Request ? input : undefined
    const url = String(request?.url ?? input)
    const headers = JSON.stringify([...new Headers(init?.headers ?? request?.headers).entries()])
    appendFileSync(${JSON.stringify(fetchLog)}, JSON.stringify({url, headers, body: String(init?.body ?? '')}) + '\n')
    throw new Error('blocked by the test preload')
  },
  {preconnect: () => {}},
)
`,
  )
})

afterAll(() => {
  rmSync(sandbox, {recursive: true, force: true})
})

interface Run {
  args: string[]
  code: number
  output: string
}

async function infra(args: string[]): Promise<Run> {
  const child = Bun.spawn([process.execPath, '--env-file=/dev/null', '--preload', preload, CLI, ...args], {
    cwd,
    // The parent environment is scrubbed on purpose: nothing from the developer's shell reaches the run, and PATH holds
    // the shims first, so a tool the command starts is logged and refused.
    env: {
      PATH: `${join(sandbox, 'bin')}:${join(process.execPath, '..')}:/usr/bin:/bin`,
      HOME: home,
      NO_COLOR: '1',
      VAULT_HOST: 'vault.example.test',
      [UNDER_BUN_TEST_ENV]: '1',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => child.kill(), 20_000)
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  clearTimeout(timer)
  return {args, code, output: `${stdout}\n${stderr}`}
}

/**
 * Entrypoints that used to read the shell or the `.env` for a host, a key or a token. Each stops at a missing host,
 * session, token or flag: what matters is what it never does on the way.
 */
const STORAGE_ARGS = (): string[] => [
  '--repo',
  'owner/repo',
  '--profile',
  'fro-bot-storage',
  '--manifest',
  storageManifest,
]

const SWEEP: (string[] | (() => string[]))[] = [
  ['status', '--json'],
  ['cliproxy', 'status'],
  ['cliproxy', 'models'],
  ['cliproxy', 'keys'],
  ['cliproxy', 'config'],
  ['cliproxy', 'monitor'],
  ['broker', 'status'],
  ['broker', 'logs'],
  ['gateway', 'status'],
  ['gateway', 'logs'],
  ['gateway', 'backup'],
  ['dashboard', 'status'],
  ['dashboard', 'logs'],
  ['umami', 'status'],
  ['umami', 'logs'],
  ['vpn', 'status'],
  ['vpn', 'logs'],
  ['vpn', 'client', 'list'],
  ['traces', 'status'],
  ['vault', 'status'],
  ['vault', 'inputs', 'status'],
  ['auth', 'status-token', 'list'],
  ['run', 'provision:umami'],
  ['run', 'provision:agent'],
  ['mcp-launch', 'discord'],
  // The AWS credentials and the provisioner's inputs come from the store: with no store reachable, both stop at that, before
  // a gh call, an aws call or a provisioner child, whatever the decoy `.env` holds.
  () => ['agent', 'storage', ...STORAGE_ARGS()],
  () => ['agent', 'storage', 'teardown', ...STORAGE_ARGS()],
]

describe('real entrypoints, with a decoy .env and .env.bak holding a value for every name', () => {
  it('has the decoy files where bun would load them if it were allowed to', () => {
    expect(existsSync(join(cwd, '.env'))).toBe(true)
    expect(existsSync(join(cwd, '.env.bak'))).toBe(true)
    expect(readFileSync(join(cwd, '.env'), 'utf8')).toContain(decoyFor('DIGITALOCEAN_ACCESS_TOKEN'))
  })

  it('never starts a remote or credential tool, sends a decoy, or prints one', async () => {
    const runs: Run[] = []
    for (const entry of SWEEP) runs.push(await infra(typeof entry === 'function' ? entry() : entry))

    const shown = runs.filter(run => run.output.includes(DECOY)).map(run => run.args.join(' '))
    expect(shown, 'a command printed a decoy value').toEqual([])

    // The one tool a sweep command may start is `gh api` for the KeeWeb deploy history, which authenticates with gh's own
    // login and takes no name from the manifest. Anything else (ssh, docker, a keychain tool) would have been driven by a
    // decoy host or key.
    const started = (existsSync(runLog) ? readFileSync(runLog, 'utf8') : '')
      .split('\n')
      .filter(
        line => line !== '' && !/^gh api \/repos\/marcusrbrown\/infra\/deployments\?environment=keeweb&/.test(line),
      )
    expect(started, 'a command started a tool the decoy names would have driven').toEqual([])

    const requests = existsSync(fetchLog) ? readFileSync(fetchLog, 'utf8') : ''
    expect(requests).not.toContain(DECOY)
    // Nothing under test is allowed to hang or crash without a message.
    for (const run of runs) {
      expect(run.output.trim(), run.args.join(' ')).not.toBe('')
    }
  }, 120_000)

  it('agent storage and its teardown stop at the store, with nothing started and no decoy used', async () => {
    for (const args of [
      ['agent', 'storage', ...STORAGE_ARGS()],
      ['agent', 'storage', 'teardown', ...STORAGE_ARGS()],
    ]) {
      const run = await infra(args)
      expect(run.code, args.join(' ')).not.toBe(0)
      expect(run.output, args.join(' ')).toMatch(/store|Touch ID|infra login/i)
      expect(run.output).not.toContain(DECOY)
      expect(run.output).not.toContain('Dedicated AWS credentials are required')
    }
    const started = (existsSync(runLog) ? readFileSync(runLog, 'utf8') : '')
      .split('\n')
      .filter(line => /^(?:aws|gh) /.test(line) && !/environment=keeweb/.test(line))
    expect(started).toEqual([])
  })

  it('an unset --key reads the environment only: gateway logs --key DASHBOARD_HOST starts no ssh and asks no store', async () => {
    const sshBefore = (existsSync(runLog) ? readFileSync(runLog, 'utf8') : '')
      .split('\n')
      .filter(line => line.startsWith('ssh '))
    const fetchesBefore = existsSync(fetchLog) ? readFileSync(fetchLog, 'utf8').split('\n').filter(Boolean).length : 0
    const run = await infra(['gateway', 'logs', '--key', 'DASHBOARD_HOST'])
    expect(run.code).not.toBe(0)
    expect(run.output).toContain('DASHBOARD_HOST')
    expect(run.output).toContain('environment only')
    expect(run.output).not.toContain(DECOY)
    const sshAfter = (existsSync(runLog) ? readFileSync(runLog, 'utf8') : '')
      .split('\n')
      .filter(line => line.startsWith('ssh '))
    expect(sshAfter).toEqual(sshBefore)
    const fetchesAfter = existsSync(fetchLog) ? readFileSync(fetchLog, 'utf8').split('\n').filter(Boolean).length : 0
    expect(fetchesAfter).toBe(fetchesBefore)
  })

  it('proves the sweep would notice: the same sweep WITHOUT --env-file=/dev/null sees the decoys in its environment', async () => {
    // Control. Bun loads a cwd `.env` unless told not to, so this is the exposure the wrappers and `opencode.jsonc` close.
    const child = Bun.spawn([process.execPath, '-e', 'console.log(process.env.DIGITALOCEAN_ACCESS_TOKEN ?? "unset")'], {
      cwd,
      env: {PATH: `${join(process.execPath, '..')}:/usr/bin:/bin`, HOME: home},
      stdout: 'pipe',
      stderr: 'ignore',
    })
    expect((await new Response(child.stdout).text()).trim()).toBe(decoyFor('DIGITALOCEAN_ACCESS_TOKEN'))
    const guarded = Bun.spawn(
      [process.execPath, '--env-file=/dev/null', '-e', 'console.log(process.env.DIGITALOCEAN_ACCESS_TOKEN ?? "unset")'],
      {
        cwd,
        env: {PATH: `${join(process.execPath, '..')}:/usr/bin:/bin`, HOME: home},
        stdout: 'pipe',
        stderr: 'ignore',
      },
    )
    expect((await new Response(guarded.stdout).text()).trim()).toBe('unset')
  })
})
