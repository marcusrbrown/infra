import {describe, expect, it} from 'bun:test'

import {startCallbackListener} from './callback-listener'

describe('startCallbackListener', () => {
  it('resolves with the first request to the callback path, and answers it', async () => {
    const listener = startCallbackListener({port: 0, path: '/oidc/callback', timeoutMs: 5000})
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
    const listener = startCallbackListener({port: 0, path: '/oidc/callback', timeoutMs: 5000})
    try {
      const pending = listener.wait()
      const response = await fetch(`http://127.0.0.1:${listener.port}/oidc/callback?error=access_denied&state=s1`)
      expect(response.status).toBe(200)
      expect(await pending).toEqual({kind: 'callback', state: 's1', code: null, error: 'access_denied'})
    } finally {
      listener.close()
    }
  })

  it('ignores other paths and methods, and keeps the first answer', async () => {
    const listener = startCallbackListener({port: 0, path: '/oidc/callback', timeoutMs: 5000})
    try {
      const pending = listener.wait()
      const base = `http://127.0.0.1:${listener.port}`
      expect((await fetch(`${base}/other?code=x`)).status).toBe(404)
      expect((await fetch(`${base}/oidc/callback?code=x`, {method: 'POST'})).status).toBe(404)
      await fetch(`${base}/oidc/callback?state=first&code=1`)
      await fetch(`${base}/oidc/callback?state=second&code=2`)
      expect(await pending).toMatchObject({state: 'first'})
    } finally {
      listener.close()
    }
  })

  it('times out when nothing arrives', async () => {
    const listener = startCallbackListener({port: 0, path: '/oidc/callback', timeoutMs: 30})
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
