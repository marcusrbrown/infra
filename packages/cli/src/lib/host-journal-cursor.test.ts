import {describe, expect, it} from 'bun:test'

import {isJournalCursor, parseCursor, renderCursorScript} from './host-journal-cursor'

const CURSOR = 's=0a1b2c;i=1f4;b=9e8d7c;m=3c2b1a;t=5f3e;x=77aa'

describe('the journal cursor script', () => {
  it('reads the journal and writes nothing', () => {
    const script = renderCursorScript()
    expect(script).toContain('journalctl')
    expect(script).toContain('--show-cursor')
    expect(script).toContain('-n 1')
    expect(script).not.toMatch(/\b(rm|mv|cp|tee|chmod|systemctl)\b/)
  })
})

describe('parseCursor', () => {
  const ok = (...lines: string[]) => ({exitCode: 0, stdout: `${lines.join('\n')}\nINFRA_CURSOR_DONE\n`})

  it('takes the one well-formed cursor', () => {
    expect(parseCursor(ok(`INFRA_CURSOR ${CURSOR}`))).toBe(CURSOR)
  })

  it.each([
    ['a failed command', {exitCode: 1, stdout: `INFRA_CURSOR ${CURSOR}\nINFRA_CURSOR_DONE\n`}],
    ['no end sentinel', {exitCode: 0, stdout: `INFRA_CURSOR ${CURSOR}\n`}],
    ['no cursor line', ok()],
    ['two cursors', ok(`INFRA_CURSOR ${CURSOR}`, `INFRA_CURSOR ${CURSOR}`)],
    ['a cursor a shell would read', ok('INFRA_CURSOR s=1;$(id)')],
    ['a quote in the cursor', ok(`INFRA_CURSOR s=1;"x`)],
    ['an empty cursor', ok('INFRA_CURSOR ')],
    ['no journal', {exitCode: 1, stdout: 'INFRA_CURSOR_NO_JOURNAL\n'}],
  ])('refuses %s', (_name, result) => {
    expect(parseCursor(result)).toBeUndefined()
  })
})

describe('isJournalCursor', () => {
  it('accepts systemd cursors and nothing a shell reads', () => {
    expect(isJournalCursor(CURSOR)).toBe(true)
    for (const bad of ['', 'x', 's=;', 's=1;', 's=zz', `s=1;i=2\n`, 's=1 2', 's=1;"; reboot; "', 'a'.repeat(400)]) {
      expect(isJournalCursor(bad)).toBe(false)
    }
  })
})
