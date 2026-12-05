import {describe, expect, it} from 'bun:test'

import {composeFile, pinnedImage} from './local-store'

const real = await Bun.file(new URL('../../docker-compose.yaml', import.meta.url)).text()

describe('the local store', () => {
  it('takes its images from the pins in docker-compose.yaml, tag and digest, and copies none of them', () => {
    for (const repository of ['ghcr.io/openbao/openbao', 'ghcr.io/dexidp/dex', 'caddy']) {
      expect(pinnedImage(real, repository)).toMatch(/^[\w./-]+:[\w.-]+@sha256:[\da-f]{64}$/)
    }
    expect(() => pinnedImage(real, 'ghcr.io/example/missing')).toThrow('no ghcr.io/example/missing image')
  })

  it('publishes OpenBao on loopback only, and nothing else', () => {
    const text = composeFile({openbao: 'o:1@sha256:0', dex: 'd:1@sha256:0', caddy: 'c:1@sha256:0'})
    const ports = [...text.matchAll(/ports:\s*\[([^\]]*)\]/g)].map(match => match[1])
    expect(ports).toHaveLength(1)
    expect(ports[0]).toMatch(/^'127\.0\.0\.1:\d+:8200'$/)
    expect(text).not.toMatch(/0\.0\.0\.0|network_mode|privileged/)
  })

  it('uses throwaway named volumes and no bind mount of the repository or the host', () => {
    const text = composeFile({openbao: 'o:1@sha256:0', dex: 'd:1@sha256:0', caddy: 'c:1@sha256:0'})
    expect(text).toContain('bao_file:/openbao/file')
    expect(text).not.toMatch(/\/mnt\/vault|\.env/)
  })
})
