import {describe, expect, it} from 'bun:test'

import {startCallbackListener} from './callback-listener'

const start = (timeoutMs = 5000) => startCallbackListener({port: 0, path: '/oidc/callback', timeoutMs})

describe('startCallbackListener', () => {
  it('resolves with the first request to the callback path, and answers it', async () => {
    const listener = start()
    listener.arm('s1')
    try {
      const pending = listener.wait()
      const response = await fetch(`http://127.0.0.1:${listener.port}/oidc/callback?state=s1&code=c1`)
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('close this tab')
      expect(await pending).toEqual({kind: 'callback', state: 's1', code: 'c1', error: null})
    } finally {
      listener.close()
    }
  })

  it('reports an error parameter from the browser, with no code', async () => {
    const listener = start()
    listener.arm('s1')
    try {
      const pending = listener.wait()
      const response = await fetch(`http://127.0.0.1:${listener.port}/oidc/callback?error=access_denied&state=s1`)
      expect(response.status).toBe(200)
      expect(await pending).toEqual({kind: 'callback', state: 's1', code: null, error: 'access_denied'})
    } finally {
      listener.close()
    }
  })

  it('ignores other paths and methods, and keeps the first matching answer', async () => {
    const listener = start()
    listener.arm('first')
    try {
      const pending = listener.wait()
      const base = `http://127.0.0.1:${listener.port}`
      expect((await fetch(`${base}/other?code=x`)).status).toBe(404)
      expect((await fetch(`${base}/oidc/callback?code=x`, {method: 'POST'})).status).toBe(404)
      await fetch(`${base}/oidc/callback?state=first&code=1`)
      await fetch(`${base}/oidc/callback?state=first&code=2`)
      expect(await pending).toMatchObject({state: 'first', code: '1'})
    } finally {
      listener.close()
    }
  })

  it('answers a stale callback with a plain page, and neither resolves nor closes the listener', async () => {
    const listener = start()
    listener.arm('newest')
    try {
      const pending = listener.wait()
      const base = `http://127.0.0.1:${listener.port}/oidc/callback`
      const stale = await fetch(`${base}?state=older&code=c0`)
      expect(stale.status).toBe(409)
      expect(await stale.text()).toContain('this sign-in link is stale; finish the one in your newest tab')
      const noState = await fetch(`${base}?code=c0`)
      expect(noState.status).toBe(409)
      const staleError = await fetch(`${base}?error=access_denied&state=older`)
      expect(staleError.status).toBe(409)
      // Still listening, and still waiting: the right callback now resolves it.
      const right = await fetch(`${base}?state=newest&code=c1`)
      expect(right.status).toBe(200)
      expect(await pending).toEqual({kind: 'callback', state: 'newest', code: 'c1', error: null})
    } finally {
      listener.close()
    }
  })

  it('treats every callback as stale until it is armed, so an early request cannot take the slot', async () => {
    const listener = start()
    try {
      const pending = listener.wait()
      const base = `http://127.0.0.1:${listener.port}/oidc/callback`
      expect((await fetch(`${base}?state=anything&code=c0`)).status).toBe(409)
      listener.arm('s1')
      expect((await fetch(`${base}?state=s1&code=c1`)).status).toBe(200)
      expect(await pending).toMatchObject({state: 's1', code: 'c1'})
    } finally {
      listener.close()
    }
  })

  it('a stale callback does not stop the timeout from ending the wait', async () => {
    const listener = start(150)
    listener.arm('newest')
    try {
      const pending = listener.wait()
      await fetch(`http://127.0.0.1:${listener.port}/oidc/callback?state=older&code=c0`)
      expect(await pending).toEqual({kind: 'timeout'})
    } finally {
      listener.close()
    }
  })

  it('times out when nothing arrives', async () => {
    const listener = startCallbackListener({port: 0, path: '/oidc/callback', timeoutMs: 30})
    listener.arm('s1')
    try {
      expect(await listener.wait()).toEqual({kind: 'timeout'})
    } finally {
      listener.close()
    }
  })

  it('throws when the port is already taken, so login can stop before any request', () => {
    const first = startCallbackListener({port: 0, path: '/oidc/callback', timeoutMs: 1000})
    try {
      expect(() => startCallbackListener({port: first.port, path: '/oidc/callback', timeoutMs: 1000})).toThrow()
    } finally {
      first.close()
    }
  })
})
