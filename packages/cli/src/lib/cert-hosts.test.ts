import {STATUS_HOST_TYPES} from '@marcusrbrown/infra-shared/server/status-script'
import {describe, expect, it} from 'bun:test'

import {CERT_APPS, CERT_HOSTS, certHostEnabled, loginUserFor, statusHostTypeFor} from './cert-hosts'

describe('CERT_HOSTS', () => {
  // Unit 9 flips one host at a time, as part of that host's cutover. Until then nothing uses a certificate: a flag that
  // is on before its host trusts the CA locks the status and operator commands out of that host.
  it('ships every host off', () => {
    for (const app of CERT_APPS) expect(CERT_HOSTS[app], `${app} must ship off`).toBe(false)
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
