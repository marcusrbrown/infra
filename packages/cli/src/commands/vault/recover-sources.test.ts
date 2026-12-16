import {Buffer} from 'node:buffer'
import {chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {answerScript} from './__fixtures__/recover-host'
import {
  APP_ROOT,
  buildReadScript,
  filesForApp,
  INPUT_RECOVERIES,
  NOT_RECOVERABLE,
  parseLangfuseBasic,
  parseOverride,
  parseRawEnv,
  parseReadOutput,
  readsForApp,
  RECOVER_APPS,
  scopesForApps,
  unescapeComposeDollar,
} from './recover-sources'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..', '..')
const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64')
const hex = (text: string): string =>
  `${[...Buffer.from(text, 'utf8')].map(byte => ` ${byte.toString(16).padStart(2, '0')}`).join('')}`

describe('parseRawEnv', () => {
  it('keeps everything after the first `=` byte for byte: no quote, comment or escape handling', () => {
    const env = parseRawEnv('A=1\nB={"x":"y # z","q":"$$5"}\nC=\nD=a=b=c\nlower=nope\n')
    expect(env.get('A')).toBe('1')
    expect(env.get('B')).toBe('{"x":"y # z","q":"$$5"}')
    expect(env.get('C')).toBe('')
    expect(env.get('D')).toBe('a=b=c')
    expect(env.has('lower')).toBe(false)
  })

  it('marks a key that appears twice as ambiguous', () => {
    expect(parseRawEnv('A=1\nA=2\n').get('A')).toBeNull()
  })
})

describe('unescapeComposeDollar', () => {
  it('turns each `$$` back into `$`, left to right', () => {
    expect(unescapeComposeDollar('a$$b')).toBe('a$b')
    expect(unescapeComposeDollar('$$$$')).toBe('$$')
    expect(unescapeComposeDollar('no dollars')).toBe('no dollars')
    expect(unescapeComposeDollar('$$KEY and $$$$5')).toBe('$KEY and $$5')
  })

  it('undoes what the deploy does: `replaceAll("$", "$$$$")`', () => {
    for (const original of ['$X', '$$X', 'cost $$5 $', '{"a":"$HOME/$$"}', '']) {
      expect(unescapeComposeDollar(original.replaceAll('$', '$$$$'))).toBe(original)
    }
  })
})

describe('parseOverride', () => {
  const text = [
    'services:',
    '  gateway:',
    '    environment:',
    '      GATEWAY_OPERATOR_BIND_HOST: 172.21.0.10',
    '      GATEWAY_OPERATOR_TRUSTED_PROXIES: 10.116.0.2',
    '    ports:',
    "      - '10.116.0.3:9300:9300'",
    '  caddy:',
    '    ports:',
    "      - '80:80'",
    "      - '443:443'",
  ].join('\n')

  it('reads environment lines as literals and the one published-port address', () => {
    const parsed = parseOverride(text)
    expect(parsed.env.get('GATEWAY_OPERATOR_BIND_HOST')).toBe('172.21.0.10')
    expect(parsed.env.get('GATEWAY_OPERATOR_TRUSTED_PROXIES')).toBe('10.116.0.2')
    expect(parsed.ports).toEqual(['10.116.0.3'])
  })

  it('ignores a port line whose two ports differ', () => {
    expect(parseOverride("      - '10.0.0.1:9300:80'").ports).toEqual([])
  })
})

describe('parseLangfuseBasic', () => {
  it('splits a public:secret pair', () => {
    expect(parseLangfuseBasic(b64('pk-lf-abcdefgh:sk-lf-ijklmnop'))).toEqual({
      kind: 'pair',
      publicKey: 'pk-lf-abcdefgh',
      secretKey: 'sk-lf-ijklmnop',
    })
  })

  it('treats the placeholder the deploy writes before a key exists as unset', () => {
    expect(parseLangfuseBasic(b64('pk-lf-unset:sk-lf-unset'))).toEqual({kind: 'unset'})
  })

  it('refuses anything else', () => {
    for (const text of [
      'not base64 !!',
      b64('no-colon-here-at-all'),
      b64('a:b'),
      b64('pk-lf-abcdefgh:sk:extra-colon'),
    ]) {
      expect(parseLangfuseBasic(text).kind, text).toBe('malformed')
    }
  })
})

describe('the read script', () => {
  const reads = readsForApp('gateway')
  const script = buildReadScript(reads)

  it('has no redirect, pipe, substitution, /dev path or write command', () => {
    expect(script).not.toMatch(/[<>|&`]/)
    expect(script).not.toContain('$(')
    expect(script).not.toContain('/dev')
    expect(script).not.toMatch(/\b(rm|mv|cp|chmod|tee|dd|touch|mkdir|sed|awk|curl)\b/)
  })

  it('names only paths under the app root', () => {
    for (const read of reads) {
      expect(read.path.startsWith(`${APP_ROOT.gateway}/`)).toBe(true)
      expect(script).toContain(`rd ${read.id} ${read.dir} ${read.path}`)
    }
  })

  it('refuses a path it would have to quote', () => {
    expect(() => buildReadScript([{id: 'f0', dir: '/opt/x', path: '/opt/x/a b'}])).toThrow()
    expect(() => buildReadScript([{id: 'f0', dir: '/opt/x', path: '/opt/x/$(id)'}])).toThrow()
    expect(() => buildReadScript([{id: 'f0', dir: '/opt/x', path: 'relative'}])).toThrow()
  })

  it('answers, when run by a real shell over a directory, with the bytes exactly: a PEM tail, an empty file, a missing file, a missing directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'recover-script-'))
    try {
      mkdirSync(join(dir, 'secrets'))
      const pem = '-----BEGIN KEY-----\nAAAA\n-----END KEY-----\n'
      writeFileSync(join(dir, 'secrets', 'pem'), pem)
      writeFileSync(join(dir, 'secrets', 'bare'), 'no newline at the end')
      writeFileSync(join(dir, 'secrets', 'empty'), '')
      writeFileSync(join(dir, 'secrets', 'long'), 'x'.repeat(5000))
      const local = [
        {id: 'f0', dir: join(dir, 'secrets'), path: join(dir, 'secrets', 'pem')},
        {id: 'f1', dir: join(dir, 'secrets'), path: join(dir, 'secrets', 'bare')},
        {id: 'f2', dir: join(dir, 'secrets'), path: join(dir, 'secrets', 'empty')},
        {id: 'f3', dir: join(dir, 'secrets'), path: join(dir, 'secrets', 'absent')},
        {id: 'f4', dir: join(dir, 'nowhere'), path: join(dir, 'nowhere', 'file')},
        {id: 'f5', dir: join(dir, 'secrets'), path: join(dir, 'secrets', 'long')},
        {id: 'f6', dir: join(dir, 'secrets'), path: join(dir, 'secrets')},
      ]
      const child = Bun.spawn(['/bin/sh', '-c', buildReadScript(local)], {
        env: {PATH: process.env.PATH ?? '/usr/bin:/bin'},
        stdout: 'pipe',
        stderr: 'ignore',
      })
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      expect(code).toBe(0)
      const parsed = parseReadOutput(
        output,
        local.map(read => read.id),
      )
      expect(parsed.get('f0')).toEqual({kind: 'content', text: pem})
      expect(parsed.get('f1')).toEqual({kind: 'content', text: 'no newline at the end'})
      expect(parsed.get('f2')).toEqual({kind: 'content', text: ''})
      expect(parsed.get('f3')).toEqual({kind: 'missing'})
      expect(parsed.get('f4')).toEqual({kind: 'no-directory'})
      expect(parsed.get('f5')).toEqual({kind: 'content', text: 'x'.repeat(5000)})
      // A directory is there and is not a file that can be read.
      expect(parsed.get('f6')).toEqual({kind: 'unreadable'})
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe('the read script: what it cannot see is not absent', () => {
  async function run(local: {id: string; dir: string; path: string}[]) {
    const child = Bun.spawn(['/bin/sh', '-c', buildReadScript(local)], {
      env: {PATH: process.env.PATH ?? '/usr/bin:/bin'},
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    expect(code).toBe(0)
    return parseReadOutput(
      output,
      local.map(read => read.id),
    )
  }

  it('a dangling symlink is unreadable, not missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'recover-link-'))
    try {
      symlinkSync(join(dir, 'gone'), join(dir, 'dangling'))
      writeFileSync(join(dir, 'real'), 'ok')
      symlinkSync(join(dir, 'real'), join(dir, 'link-to-real'))
      const parsed = await run([
        {id: 'f0', dir, path: join(dir, 'dangling')},
        {id: 'f1', dir, path: join(dir, 'nothing')},
        {id: 'f2', dir, path: join(dir, 'link-to-real')},
      ])
      expect(parsed.get('f0')).toEqual({kind: 'unreadable'})
      expect(parsed.get('f1')).toEqual({kind: 'missing'})
      expect(parsed.get('f2')).toEqual({kind: 'content', text: 'ok'})
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  // As root every directory is searchable, so the case cannot be made.
  it.skipIf(process.getuid?.() === 0)(
    'an unsearchable directory is unreadable for every file in it, whether or not the file is there',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'recover-perm-'))
      const locked = join(dir, 'locked')
      try {
        mkdirSync(locked)
        writeFileSync(join(locked, 'present'), 'secret')
        chmodSync(locked, 0o000)
        const parsed = await run([
          {id: 'f0', dir: locked, path: join(locked, 'present')},
          {id: 'f1', dir: locked, path: join(locked, 'absent')},
        ])
        expect(parsed.get('f0')).toEqual({kind: 'unreadable'})
        expect(parsed.get('f1')).toEqual({kind: 'unreadable'})
      } finally {
        chmodSync(locked, 0o755)
        rmSync(dir, {recursive: true, force: true})
      }
    },
  )

  it('has no `&`, `|`, redirect or substitution in the new tests either', () => {
    const script = buildReadScript([{id: 'f0', dir: '/opt/a', path: '/opt/a/b'}])
    expect(script).not.toMatch(/[<>|&`]/)
    expect(script).not.toContain('$(')
  })
})

describe('parseRawEnv: records are split on LF only', () => {
  it('keeps U+2028, U+2029 and a carriage return inside a value', () => {
    const env = parseRawEnv('A=one\u2028two\nB=x\u2029y\nC=z\r\nD=tail')
    expect(env.get('A')).toBe('one\u2028two')
    expect(env.get('B')).toBe('x\u2029y')
    expect(env.get('C')).toBe('z\r')
    expect(env.get('D')).toBe('tail')
  })

  it('takes the key up to the first `=` and refuses a key that is not a name', () => {
    const env = parseRawEnv('GOOD=a=b\n=nokey\nlower=x\n9BAD=y\n NAME=z\nPLAIN')
    expect([...env.keys()]).toEqual(['GOOD'])
    expect(env.get('GOOD')).toBe('a=b')
  })

  it('reads an override line with U+2028 in its value whole', () => {
    expect(
      parseOverride('      GATEWAY_OPERATOR_PUBLIC_ORIGIN: a\u2028b').env.get('GATEWAY_OPERATOR_PUBLIC_ORIGIN'),
    ).toBe('a\u2028b')
  })
})

describe('parseReadOutput', () => {
  const ids = ['f0', 'f1']

  it('reads the bytes a host sent, including a value that looks like a marker', () => {
    const tricky = 'FILE f1\nEND f0\n'
    const output = `FILE f0\n${hex(tricky)}\nEND f0\nMISSING f1\n`
    const parsed = parseReadOutput(output, ids)
    expect(parsed.get('f0')).toEqual({kind: 'content', text: tricky})
    expect(parsed.get('f1')).toEqual({kind: 'missing'})
  })

  it('treats a file with no answer as unreadable', () => {
    expect(parseReadOutput('', ids).get('f0')).toEqual({kind: 'unreadable'})
    expect(parseReadOutput('nothing we know\n', ids).get('f1')).toEqual({kind: 'unreadable'})
  })

  it('treats a cut-off block as unreadable', () => {
    const parsed = parseReadOutput(`FILE f0\n${hex('abc')}\n`, ids)
    expect(parsed.get('f0')).toEqual({kind: 'unreadable'})
  })

  it('treats a block that is not hex, is not whole bytes, or whose bytes are not UTF-8, as unreadable', () => {
    expect(parseReadOutput('FILE f0\nnot hex at all!\nEND f0\n', ids).get('f0')).toEqual({kind: 'unreadable'})
    expect(parseReadOutput('FILE f0\n 61 6\nEND f0\n', ids).get('f0')).toEqual({kind: 'unreadable'})
    expect(parseReadOutput('FILE f0\n ff fe fd\nEND f0\n', ids).get('f0')).toEqual({kind: 'unreadable'})
  })

  it('treats a FAIL after the body as unreadable and a repeated marker as unreadable', () => {
    expect(parseReadOutput(`FILE f0\n${hex('abc')}\nFAIL f0\n`, ids).get('f0')).toEqual({kind: 'unreadable'})
    expect(parseReadOutput('MISSING f0\nMISSING f0\n', ids).get('f0')).toEqual({kind: 'unreadable'})
  })

  it('ignores a marker for an id nobody asked for, and lines outside a block (a banner)', () => {
    const parsed = parseReadOutput(`Welcome\nMISSING f9\nMISSING f0\nMISSING f1\n`, ids)
    expect(parsed.size).toBe(2)
    expect(parsed.get('f0')).toEqual({kind: 'missing'})
  })

  it('round-trips the fixture protocol, with a body over several lines', () => {
    const files = new Map([['/opt/a/one', 'x'.repeat(500)]])
    const output = answerScript('rd f0 /opt/a /opt/a/one\nrd f1 /opt/a /opt/a/two\nrd f2 /opt/b /opt/b/three\n', {
      files,
    })
    const parsed = parseReadOutput(output, ['f0', 'f1', 'f2'])
    expect(parsed.get('f0')).toEqual({kind: 'content', text: 'x'.repeat(500)})
    expect(parsed.get('f1')).toEqual({kind: 'missing'})
    expect(parsed.get('f2')).toEqual({kind: 'no-directory'})
  })
})

describe('the source table', () => {
  it('has one entry per input name and every entry has a source', () => {
    const names = INPUT_RECOVERIES.map(input => input.name)
    expect(new Set(names).size).toBe(names.length)
    for (const input of INPUT_RECOVERIES) expect(input.sources.length, input.name).toBeGreaterThan(0)
  })

  it('does not list an input as both recoverable and not recoverable', () => {
    for (const name of Object.keys(NOT_RECOVERABLE)) {
      expect(
        INPUT_RECOVERIES.some(input => input.name === name),
        name,
      ).toBe(false)
    }
  })

  it('asks each host for every file once, in a stable order', () => {
    for (const app of RECOVER_APPS) {
      const files = filesForApp(app)
      expect(new Set(files).size).toBe(files.length)
      expect(files).toEqual(files.toSorted())
    }
    expect(filesForApp('gateway')).toContain('.env')
    expect(filesForApp('gateway')).toContain('compose.override.yaml')
    expect(filesForApp('dashboard')).toEqual(['.env', 'config/fro-bot-app.pem', 'config/github-app.pem'])
    expect(filesForApp('traces')).toEqual([
      '.env',
      'secrets/collector/langfuse-basic',
      'secrets/grafana/admin-password',
      'secrets/grafana/secret-key',
    ])
  })

  it('reads GitHub for an app only when the app is in scope', () => {
    expect(scopesForApps(['dashboard'])).toEqual(['dashboard'])
    expect(scopesForApps(['gateway'])).toEqual(['gateway'])
    // The traces deploy reads its variable from the repository, and no Environment variable.
    expect(scopesForApps(['traces'])).toEqual(['repository'])
    expect(scopesForApps(['gateway', 'dashboard', 'traces'])).toEqual(['dashboard', 'gateway', 'repository'])
  })

  // The CLI cannot import app code at runtime, so the names it holds are pinned to the deploy sources here.
  describe('is pinned to the deploys that write the files', () => {
    const read = (path: string): Promise<string> => Bun.file(resolve(REPO_ROOT, path)).text()

    it('names each gateway secret file as the deploy writes it', async () => {
      const source = await read('apps/gateway/src/deploy.ts')
      for (const input of INPUT_RECOVERIES) {
        for (const src of input.sources) {
          if (src.kind === 'file' && src.app === 'gateway') {
            const name = src.path.replace('secrets/', '')
            expect(source, `${input.name}: ${name}`).toContain(`'${name}'`)
          }
        }
      }
      expect(source).toContain("const REMOTE_DIR = '/opt/gateway'")
      expect(source).toMatch(/const DEPLOY_DIR = `\$\{REMOTE_DIR\}\/deploy`/)
      expect(source).toContain('compose.override.yaml')
    })

    it('names each dashboard file and `.env` key as the deploy writes it', async () => {
      const deploy = await read('apps/dashboard/src/deploy.ts')
      const remote = await read('apps/dashboard/src/remote-deploy.ts')
      expect(remote).toContain('/opt/dashboard/.env')
      expect(remote).toContain('/opt/dashboard/config/github-app.pem')
      expect(remote).toContain('/opt/dashboard/config/fro-bot-app.pem')
      for (const input of INPUT_RECOVERIES) {
        for (const src of input.sources) {
          if (src.kind === 'env-line' && src.app === 'dashboard') expect(deploy, src.key).toContain(`\`${src.key}=`)
        }
      }
    })

    it('names each traces `.env` key and secret file as the deploy writes it', async () => {
      const deploy = await read('apps/traces/src/deploy.ts')
      const host = await read('apps/traces/src/host.ts')
      expect(host).toContain("export const TRACES_VOLUME_MOUNT = '/mnt/traces'")
      expect(host).toMatch(/export const TRACES_APP_DIR = `\$\{TRACES_VOLUME_MOUNT\}\/app`/)
      for (const input of INPUT_RECOVERIES) {
        for (const src of input.sources) {
          if (src.kind === 'env-line' && src.app === 'traces') expect(deploy, src.key).toContain(`\`${src.key}=`)
          if (src.kind === 'file' && src.app === 'traces') expect(deploy, src.path).toContain(`'${src.path}'`)
        }
      }
      expect(deploy).toContain("'secrets/collector/langfuse-basic'")
      expect(deploy).toContain("'pk-lf-unset:sk-lf-unset'")
    })

    it('reads the same GitHub variables the workflows read from `vars.`, until a deploy moves to the store', async () => {
      const gateway = await read('.github/workflows/deploy-gateway.yaml')
      const dashboard = await read('.github/workflows/deploy-dashboard.yaml')
      const traces = await read('.github/workflows/deploy-traces.yaml')
      // `TRACES_INGEST_OPEN` stays a repository variable after the traces deploy reads it from the store: the monitor reads it.
      const repository = await read('.github/workflows/traces-monitor.yaml')
      const workflows = {gateway, dashboard, traces, repository}
      for (const input of INPUT_RECOVERIES) {
        for (const src of input.sources) {
          if (src.kind !== 'variable') continue
          // A deploy that runs `ci exec` reads the name from the store: the GitHub variable is then the one-time source
          // `vault inputs recover` imports from, and the workflow no longer passes it.
          if (/\bci exec --app\b/.test(workflows[src.scope])) continue
          expect(workflows[src.scope], `${input.name} is not a vars. input of its workflow`).toContain(
            `vars.${src.name}`,
          )
        }
      }
    })
  })
})
