import {STATUS_HOST_TYPES} from '@marcusrbrown/infra-shared/server/status-script'
import {describe, expect, it} from 'bun:test'

import {CERT_APPS, CERT_HOSTS, certHostEnabled, loginUserFor, statusHostTypeFor} from './cert-hosts'

describe('CERT_HOSTS', () => {
  // Unit 9 flips one host at a time, as part of that host's cutover, so no test pins which flags ship on: that is the
  // runbook's call, and tests start from every flag off (see `test-preload.ts`).
  it('has a boolean for every host', () => {
    for (const app of CERT_APPS) expect(typeof CERT_HOSTS[app], `${app} must be a boolean`).toBe('boolean')
  })

  it('starts every test with every host off, so the suite does not depend on which hosts have been cut over', () => {
    for (const app of CERT_APPS) expect(CERT_HOSTS[app], `${app} must start off`).toBe(false)
  })

  it('has one flag for each host type the status scripts cover, and no other', () => {
    expect([...CERT_APPS].sort()).toEqual([...STATUS_HOST_TYPES].sort())
    expect(Object.keys(CERT_HOSTS).sort()).toEqual([...CERT_APPS].sort())
  })

  it('is read per host, so one flag on leaves the others off', () => {
    const flags = {...CERT_HOSTS, gateway: true}
    expect(certHostEnabled('gateway', flags)).toBe(true)
    expect(certHostEnabled('umami', flags)).toBe(false)
    expect(certHostEnabled('gateway')).toBe(false)
  })
})

describe('loginUserFor', () => {
  it('is root on every host but the VPN box, which logs in as ubuntu', () => {
    for (const app of CERT_APPS) expect(loginUserFor(app)).toBe(app === 'vpn' ? 'ubuntu' : 'root')
  })
})

describe('statusHostTypeFor', () => {
  it('names the status script each host type runs', () => {
    for (const app of CERT_APPS) expect(statusHostTypeFor(app)).toBe(app)
  })
})
