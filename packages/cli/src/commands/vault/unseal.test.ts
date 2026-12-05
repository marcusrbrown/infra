import type {FetchFn} from './status'
import type {UnsealDeps} from './unseal'

import {describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {vaultUnsealAction} from './unseal'

const SHARE = 'c2hhcmUtZm9yLXRlc3RzLW9ubHktMDAwMDAwMDAwMDAwMDAwMA=='

interface Seen {
  url: string
  method: string
  body: string | undefined
  headers: Headers
}

function harness(options: {
  reply?: () => Response
  promptAnswer?: string | undefined
  isTty?: boolean
  stdin?: string
  env?: Record<string, string>
  throws?: Error
}) {
  const seen: Seen[] = []
  const prompts: string[] = []
  let stdinReads = 0
  const fetch: FetchFn = async (url, init) => {
    seen.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers: new Headers(init?.headers),
    })
    if (options.throws !== undefined) throw options.throws
    return (
      options.reply ?? (() => new Response(JSON.stringify({sealed: false, t: 1, n: 1, progress: 0}), {status: 200}))
    )()
  }
  const deps: UnsealDeps = {
    env: options.env ?? {VAULT_HOST: 'vault.example.test'},
    fetch,
    isTty: options.isTty ?? true,
    prompt:
      options.isTty === false
        ? undefined
        : async message => {
            prompts.push(message)
            return 'promptAnswer' in options ? options.promptAnswer : SHARE
          },
    readStdin: async () => {
      stdinReads += 1
      return options.stdin ?? ''
    },
  }
  return {deps, seen, prompts, stdinReads: () => stdinReads}
}

const coded = (code: string): Error => Object.assign(new Error('network error'), {code})

async function run(options: Parameters<typeof harness>[0]) {
  const h = harness(options)
  const {ctx, captured} = createCapturedCtx()
  let exit: number | null = null
  try {
    await vaultUnsealAction({}, ctx, h.deps)
  } catch (error) {
    if (error instanceof MockProcessExit) exit = error.code
    else throw error
  }
  return {...h, exit, output: [...captured.stdout, ...captured.stderr].join('\n')}
}

describe('vault unseal: reading the share', () => {
  it('asks at a hidden prompt on a terminal and sends the share to the store over HTTPS', async () => {
    const result = await run({})
    expect(result.prompts).toHaveLength(1)
    expect(result.seen).toHaveLength(1)
    expect(result.seen[0]).toMatchObject({url: 'https://vault.example.test/v1/sys/unseal', method: 'PUT'})
    expect(JSON.parse(result.seen[0]?.body ?? '{}')).toEqual({key: SHARE})
    expect(result.exit).toBeNull()
    expect(result.output).toContain('unsealed')
  })

  it('reads one line from stdin when there is no terminal', async () => {
    const result = await run({isTty: false, stdin: `${SHARE}\n`})
    expect(result.prompts).toHaveLength(0)
    expect(JSON.parse(result.seen[0]?.body ?? '{}')).toEqual({key: SHARE})
    expect(result.exit).toBeNull()
  })

  it('refuses, and makes no request, with no terminal and nothing on stdin', async () => {
    for (const stdin of ['', '\n', '   \n']) {
      const result = await run({isTty: false, stdin})
      expect(result.seen, JSON.stringify(stdin)).toHaveLength(0)
      expect(result.exit).toBe(1)
      expect(result.output).toContain('terminal')
    }
  })

  it('refuses, and makes no request, when the prompt is cancelled or answered empty', async () => {
    for (const promptAnswer of [undefined, '', '   ']) {
      const result = await run({promptAnswer})
      expect(result.seen, String(promptAnswer)).toHaveLength(0)
      expect(result.exit).toBe(1)
    }
  })

  it('refuses a value that cannot be an unseal share, without echoing it', async () => {
    for (const bad of ['short', 'has spaces in it 0000000000', `${SHARE}\nsecond-line`, 'x'.repeat(600)]) {
      const result = await run({promptAnswer: bad})
      expect(result.seen, bad).toHaveLength(0)
      expect(result.exit).toBe(1)
      expect(result.output).not.toContain(bad)
    }
  })

  it('never reads stdin when it has a terminal', async () => {
    const result = await run({})
    expect(result.stdinReads()).toBe(0)
  })
})

describe('vault unseal: the share never leaves except to the store', () => {
  it('appears in no output on success', async () => {
    const result = await run({})
    expect(result.output).not.toContain(SHARE)
    expect(result.prompts.join('')).not.toContain(SHARE)
  })

  it('appears in no output when the store refuses it, and the error carries the status only', async () => {
    const result = await run({reply: () => new Response(JSON.stringify({errors: [`bad key ${SHARE}`]}), {status: 400})})
    expect(result.output).not.toContain(SHARE)
    expect(result.output).toContain('HTTP 400')
    expect(result.exit).toBe(1)
  })

  it('appears in no output when the request fails, even if the error text quotes it', async () => {
    const result = await run({throws: new Error(`socket closed while sending ${SHARE}`)})
    expect(result.output).not.toContain(SHARE)
    expect(result.exit).toBe(1)
  })

  it('is sent in the body, never in the URL or a header', async () => {
    const result = await run({})
    const request = result.seen[0]
    expect(request?.url).not.toContain(SHARE)
    expect([...(request?.headers.entries() ?? [])].join(' ')).not.toContain(SHARE)
    expect(request?.headers.get('x-vault-token')).toBeNull()
  })

  it('goes only to https', async () => {
    const result = await run({env: {VAULT_HOST: 'vault.example.test'}})
    expect(result.seen.every(request => request.url.startsWith('https://'))).toBe(true)
  })

  it('is never sent to an invalid host: the host is checked before the share is read', async () => {
    const result = await run({env: {VAULT_HOST: '-oProxyCommand=x'}})
    expect(result.seen).toHaveLength(0)
    expect(result.prompts).toHaveLength(0)
    expect(result.exit).toBe(1)
    expect(result.output).toContain('VAULT_HOST')
  })
})

describe('vault unseal: the answer', () => {
  it('says the store is unsealed when it is', async () => {
    const result = await run({})
    expect(result.output).toContain('The store is unsealed')
    expect(result.exit).toBeNull()
  })

  it('fails and reports progress when the store is still sealed', async () => {
    const result = await run({
      reply: () => new Response(JSON.stringify({sealed: true, t: 3, n: 5, progress: 1}), {status: 200}),
    })
    expect(result.output).toContain('still sealed')
    expect(result.output).toContain('1 of 3')
    expect(result.exit).toBe(1)
  })

  it('fails on an answer that is not OpenBao', async () => {
    for (const reply of [() => new Response('<html>', {status: 200}), () => new Response('{}', {status: 200})]) {
      const result = await run({reply})
      expect(result.exit).toBe(1)
    }
  })

  it('reports the outcome as unknown, not as still sealed, on a gateway or server error', async () => {
    for (const status of [500, 502, 503, 504, 400, 403, 429]) {
      const result = await run({reply: () => new Response('upstream error', {status})})
      expect(result.output, String(status)).toContain(`HTTP ${status}`)
      expect(result.output, String(status)).toContain('outcome is unknown')
      expect(result.output, String(status)).toContain('infra vault status')
      expect(result.output, String(status)).not.toContain('still sealed')
      expect(result.output, String(status)).not.toContain('Nothing was changed')
      expect(result.exit).toBe(1)
    }
  })

  it('reports still sealed only when a 200 body parses and says sealed: true', async () => {
    const result = await run({
      reply: () => new Response(JSON.stringify({sealed: true, t: 3, n: 5, progress: 2}), {status: 200}),
    })
    expect(result.output).toContain('still sealed')
    expect(result.output).not.toContain('outcome is unknown')
    expect(result.exit).toBe(1)
  })

  it('reports the outcome as unknown when a 200 body is truncated, or cannot be read', async () => {
    const dropped = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"sealed":tr'))
        controller.error(new Error('connection reset'))
      },
    })
    for (const reply of [
      () => new Response('{"sealed":tr', {status: 200}),
      () => new Response(dropped, {status: 200}),
    ]) {
      const result = await run({reply})
      expect(result.output).toContain('outcome is unknown')
      expect(result.output).toContain('infra vault status')
      expect(result.output).not.toContain('still sealed')
      expect(result.output).not.toContain('connection reset')
      expect(result.exit).toBe(1)
    }
  })

  it('says nothing was changed only when the request cannot have been sent: the connection was refused or the name did not resolve', async () => {
    for (const error of [
      coded('ECONNREFUSED'),
      coded('ENOTFOUND'),
      coded('ConnectionRefused'),
      Object.assign(new TypeError('fetch failed'), {cause: coded('ECONNREFUSED')}),
    ]) {
      const result = await run({throws: error})
      expect(result.output).toContain('could not be reached')
      expect(result.output).toContain('Nothing was changed')
      expect(result.exit).toBe(1)
    }
  })

  it('reports the outcome as unknown, and points at vault status, when the request may have been sent', async () => {
    for (const error of [
      new DOMException('The operation timed out.', 'TimeoutError'),
      new DOMException('The operation was aborted.', 'AbortError'),
      coded('ECONNRESET'),
      coded('UND_ERR_SOCKET'),
      new Error('socket closed'),
    ]) {
      const result = await run({throws: error})
      expect(result.output, String(error)).toContain('outcome is unknown')
      expect(result.output, String(error)).toContain('infra vault status')
      expect(result.output, String(error)).not.toContain('Nothing was changed')
      expect(result.output, String(error)).not.toContain('still sealed')
      expect(result.exit).toBe(1)
    }
  })

  it('does not put the share or the error text in the unknown-outcome message', async () => {
    const result = await run({throws: new Error(`socket closed while sending ${SHARE}`)})
    expect(result.output).toContain('outcome is unknown')
    expect(result.output).not.toContain(SHARE)
    expect(result.output).not.toContain('socket closed')
  })
})
