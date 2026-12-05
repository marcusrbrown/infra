import {afterEach, describe, expect, it} from 'bun:test'

import {promptHidden} from './prompt-hidden'

const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')

function setTty(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', {value, configurable: true, writable: true})
}

afterEach(() => {
  if (original === undefined) {
    Reflect.deleteProperty(process.stdin, 'isTTY')
  } else {
    Object.defineProperty(process.stdin, 'isTTY', original)
  }
})

describe('promptHidden', () => {
  it('answers undefined and asks nothing when standard input is not a terminal', async () => {
    setTty(false)
    expect(await promptHidden('Secret')).toBeUndefined()
  })

  it('answers undefined when the terminal state is unknown', async () => {
    setTty(undefined)
    expect(await promptHidden('Secret')).toBeUndefined()
  })
})
