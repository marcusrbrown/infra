import {describe, expect, it} from 'bun:test'

import {WORKFLOW_NAME_MAX_LENGTH, workflowNameProblem} from './workflow-name'

describe('workflowNameProblem', () => {
  it.each(['Fro Bot', 'fro-bot', 'CI/CD pipeline', 'a'])('accepts %j', name => {
    expect(workflowNameProblem(name)).toBeUndefined()
  })

  it.each([
    ['', 'must not be empty'],
    ['a*', 'wildcard'],
    ['a?', 'wildcard'],
    ['-x', "must not start with '-'"],
    [' x', 'start or end with a space'],
    ['x ', 'start or end with a space'],
    ['a\nb', 'printable'],
    ['a\u00A0b', 'printable'],
    ['a'.repeat(WORKFLOW_NAME_MAX_LENGTH + 1), 'at most'],
  ])('rejects %j', (name, why) => {
    expect(workflowNameProblem(name)).toContain(why)
  })
})
