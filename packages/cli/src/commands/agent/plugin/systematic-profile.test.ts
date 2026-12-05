import type {FetchLike, ProfileBody, ProfileErrorDetail, ProfileSchema} from './systematic-profile'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {beforeAll, describe, expect, it} from 'bun:test'
import {z} from 'zod'
import {
  buildPayload,
  collectModelRefs,
  DEFAULT_PROVIDER_ALLOWLIST,
  findModelIssues,
  GITHUB_VARIABLE_MAX_BYTES,
  listProfileNames,
  loadProfileSchema,
  loadUserConfig,
  parseProviderAllowlist,
  prepareProfilePayload,
  resolveProfile,
  SYSTEMATIC_SCHEMA_URL,
  SystematicProfileError,
} from './systematic-profile'

// The schema is a vendored copy of the published one (see __fixtures__/README.md). Tests never hit the network.
const SCHEMA_FILE = join(import.meta.dir, '__fixtures__', 'systematic-config.schema.json')

// Synthetic user config: comments, trailing commas, several profiles and unrelated top-level keys.
const USER_CONFIG_JSONC = `{
  // top-level keys that must never reach the payload
  "disabled_skills": ["ce:plan"],
  "profile": "mixed",
  "agents": {"explorer": {"model": "anthropic/claude-top-level-1"}},
  "profiles": {
    /* the profile under test */
    "mixed": {
      "categories": {
        "review": {"model": "openai/gpt-test-1", "variant": "high",},
      },
      "agents": {
        "correctness-reviewer": {
          "model": "openai/gpt-test-1",
          "opencode": {"model": "openai/gpt-test-1"},
          "pi": {"model": "anthropic/claude-test-1", "thinking": "high"},
        },
        "explorer": {"model": "anthropic/claude-test-1",},
      },
    },
    "other": {"agents": {"fixer": {"model": "anthropic/claude-other-1"}}},
    "inherit": {"agents": {"explorer": {"model": null, "opencode": {"model": null}}}},
  },
}
`

let userConfig: unknown
let schema: ProfileSchema

beforeAll(async () => {
  const text = await Bun.file(SCHEMA_FILE).text()
  expect(text.length).toBeGreaterThan(1000)
  schema = await loadProfileSchema({schemaFile: SCHEMA_FILE})
  userConfig = Bun.JSONC.parse(USER_CONFIG_JSONC)
})

function profileConfig(body: ProfileBody, name = 'p'): unknown {
  return {profiles: {[name]: body}}
}

function prepare(body: ProfileBody, providers?: readonly string[]) {
  return prepareProfilePayload({profile: 'p', config: profileConfig(body), schema, providers})
}

function catchProfileError(run: () => unknown): ProfileErrorDetail {
  try {
    run()
  } catch (error) {
    if (error instanceof SystematicProfileError) return error.detail
    throw error
  }
  throw new Error('expected a SystematicProfileError')
}

async function catchProfileErrorAsync(run: () => Promise<unknown>): Promise<ProfileErrorDetail> {
  try {
    await run()
  } catch (error) {
    if (error instanceof SystematicProfileError) return error.detail
    throw error
  }
  throw new Error('expected a SystematicProfileError')
}

describe('loadUserConfig', () => {
  it('parses JSONC with comments and trailing commas', async () => {
    const loaded = await loadUserConfig({path: '/cfg/systematic.jsonc', readText: async () => USER_CONFIG_JSONC})

    expect(loaded.path).toBe('/cfg/systematic.jsonc')
    expect(listProfileNames(loaded.config)).toEqual(['inherit', 'mixed', 'other'])
  })

  it('searches systematic.jsonc, then systematic.json, in the config directory', async () => {
    const reads: string[] = []
    const readText = async (path: string) => {
      reads.push(path)
      return path.endsWith('systematic.json') ? '{"profiles":{"only-json":{}}}' : undefined
    }

    const loaded = await loadUserConfig({configDir: '/cfg', readText})

    expect(reads).toEqual(['/cfg/systematic.jsonc', '/cfg/systematic.json'])
    expect(loaded.path).toBe('/cfg/systematic.json')
  })

  it('names every path searched when no config exists', async () => {
    const detail = await catchProfileErrorAsync(() =>
      loadUserConfig({configDir: '/cfg', readText: async () => undefined}),
    )

    expect(detail).toEqual({kind: 'config-not-found', searched: ['/cfg/systematic.jsonc', '/cfg/systematic.json']})
  })

  it('reports unparseable config as config-invalid', async () => {
    const detail = await catchProfileErrorAsync(() =>
      loadUserConfig({path: '/cfg/x.jsonc', readText: async () => '{"a":'}),
    )

    expect(detail.kind).toBe('config-invalid')
  })

  it('reports an unreadable file as config-unreadable', async () => {
    const detail = await catchProfileErrorAsync(() =>
      loadUserConfig({
        path: '/cfg/x.jsonc',
        readText: async () => {
          throw new Error('EACCES')
        },
      }),
    )

    expect(detail).toEqual({kind: 'config-unreadable', path: '/cfg/x.jsonc', message: 'EACCES'})
  })

  it('reads a real file through the default reader', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'systematic-profile-'))
    try {
      await writeFile(join(dir, 'systematic.jsonc'), '{\n  // c\n  "profiles": {"a": {},},\n}\n')

      const loaded = await loadUserConfig({configDir: dir})

      expect(listProfileNames(loaded.config)).toEqual(['a'])
    } finally {
      await rm(dir, {recursive: true, force: true})
    }
  })
})

describe('prepareProfilePayload', () => {
  it('builds a payload with exactly the profile selector and the chosen profile', () => {
    const prepared = prepareProfilePayload({profile: 'mixed', config: userConfig, schema})

    expect(Object.keys(prepared.payload)).toEqual(['profile', 'profiles'])
    expect(prepared.payload.profile).toBe('mixed')
    expect(Object.keys(prepared.payload.profiles)).toEqual(['mixed'])
    expect(prepared.payload.profiles.mixed).toEqual(resolveProfile(userConfig, 'mixed').body)
  })

  it('serializes as strict JSON with JSON.stringify, not raw JSONC', () => {
    const prepared = prepareProfilePayload({profile: 'mixed', config: userConfig, schema})

    expect(prepared.json).toBe(JSON.stringify(prepared.payload))
    expect(JSON.parse(prepared.json)).toEqual(prepared.payload)
    expect(prepared.json).not.toContain('//')
    expect(prepared.json).not.toContain(',}')
    expect(prepared.bytes).toBe(new TextEncoder().encode(prepared.json).length)
  })

  it('carries no other profile and no other top-level key', () => {
    const prepared = prepareProfilePayload({profile: 'mixed', config: userConfig, schema})

    expect(prepared.json).not.toContain('claude-other-1')
    expect(prepared.json).not.toContain('claude-top-level-1')
    expect(prepared.json).not.toContain('disabled_skills')
    expect(prepared.json).not.toContain('"other"')
  })

  it('lists the available profiles when the name is unknown, and returns nothing else', () => {
    const detail = catchProfileError(() => prepareProfilePayload({profile: 'nope', config: userConfig, schema}))

    expect(detail).toEqual({kind: 'profile-not-found', profile: 'nope', available: ['inherit', 'mixed', 'other']})
  })

  it('puts the available profiles in the error message', () => {
    expect(() => prepareProfilePayload({profile: 'nope', config: userConfig, schema})).toThrow(
      /Available profiles: inherit, mixed, other/,
    )
  })

  it('does not resolve inherited object properties as profiles', () => {
    for (const name of ['constructor', '__proto__', 'toString']) {
      expect(catchProfileError(() => resolveProfile(userConfig, name)).kind).toBe('profile-not-found')
    }
  })

  it('names the empty case when the config defines no profiles', () => {
    expect(() => prepareProfilePayload({profile: 'x', config: {}, schema})).toThrow(/\(none defined\)/)
  })

  it('rejects a profile that is not an object', () => {
    const detail = catchProfileError(() => prepareProfilePayload({profile: 'p', config: {profiles: {p: 'x'}}, schema}))

    expect(detail.kind).toBe('profile-invalid')
  })

  it('treats a null model as inherit and skips it', () => {
    const prepared = prepareProfilePayload({profile: 'inherit', config: userConfig, schema})

    expect(prepared.payload.profiles.inherit).toEqual(resolveProfile(userConfig, 'inherit').body)
  })

  it('rejects an opencode-go model under the default allowlist, naming the agent and model', () => {
    const body = {agents: {explorer: {model: 'opencode-go/glm-test-1'}}}

    const detail = catchProfileError(() => prepare(body))

    expect(detail.kind).toBe('model-rejected')
    if (detail.kind !== 'model-rejected') return
    expect(detail.issues).toEqual([
      {
        path: 'agents.explorer.model',
        model: 'opencode-go/glm-test-1',
        problem: 'provider-not-allowed',
        provider: 'opencode-go',
      },
    ])
    expect(() => prepare(body)).toThrow(/agents\.explorer\.model.*opencode-go\/glm-test-1/)
  })

  it('accepts the same model once the allowlist is widened', () => {
    const body = {agents: {explorer: {model: 'opencode-go/glm-test-1'}}}

    const prepared = prepare(body, [...DEFAULT_PROVIDER_ALLOWLIST, 'opencode-go'])

    expect(prepared.payload.profiles.p).toEqual(body)
  })

  it('rejects a disallowed opencode.model on an agent whose own model is allowed, naming the nested field', () => {
    const body = {agents: {explorer: {model: 'anthropic/claude-test-1', opencode: {model: 'opencode-go/glm-test-1'}}}}

    const detail = catchProfileError(() => prepare(body))

    expect(detail.kind).toBe('model-rejected')
    if (detail.kind !== 'model-rejected') return
    expect(detail.issues.map(issue => issue.path)).toEqual(['agents.explorer.opencode.model'])
  })

  it('rejects a disallowed pi.model and a disallowed category model', () => {
    const body = {
      categories: {review: {model: 'acme/model-test-1'}},
      agents: {explorer: {pi: {model: 'acme/model-test-2'}}},
    }

    const detail = catchProfileError(() => prepare(body))

    expect(detail.kind).toBe('model-rejected')
    if (detail.kind !== 'model-rejected') return
    expect(detail.issues.map(issue => issue.path)).toEqual(['categories.review.model', 'agents.explorer.pi.model'])
  })

  it('reports every offending model at once', () => {
    const body = {
      agents: {
        explorer: {model: 'acme/one-1'},
        fixer: {model: 'acme/two-1'},
      },
    }

    const detail = catchProfileError(() => prepare(body))

    expect(detail.kind === 'model-rejected' && detail.issues.length).toBe(2)
  })

  it('accepts a provider outside PROVIDER_ORDER when the allowlist names it', () => {
    const body = {agents: {explorer: {model: 'acme-ai/model-test-1', pi: {model: 'acme-ai/model-test-2'}}}}

    expect(catchProfileError(() => prepare(body)).kind).toBe('model-rejected')
    expect(prepare(body, ['acme-ai']).payload.profiles.p).toEqual(body)
  })

  // These pass the published schema's loose provider/model check, so the format check is what stops them.
  it.each(['OpenAI/gpt-test-1', 'openai/GPT-test', 'openai/gpt-', 'a/b/c'])(
    'rejects the malformed model id %p',
    model => {
      const detail = catchProfileError(() => prepare({agents: {explorer: {model}}}))

      expect(detail.kind).toBe('model-rejected')
      if (detail.kind !== 'model-rejected') return
      expect(detail.issues).toEqual([{path: 'agents.explorer.model', model, problem: 'malformed'}])
    },
  )

  // The schema alone already refuses these; either rejection stops the publish.
  it.each(['gpt-test-1', 'openai/', '/gpt-test-1', 'openai/gpt test'])(
    'rejects the id %p without a provider or model part',
    model => {
      const detail = catchProfileError(() => prepare({agents: {explorer: {model}}}))

      expect(['schema-rejected', 'model-rejected']).toContain(detail.kind)
      expect(findModelIssues({agents: {explorer: {model}}})).toEqual([
        {path: 'agents.explorer.model', model, problem: 'malformed'},
      ])
    },
  )

  it('rejects a profile with a non-routing key', () => {
    const detail = catchProfileError(() => prepare({permission: {edit: 'deny'}}))

    expect(detail.kind).toBe('schema-rejected')
    if (detail.kind !== 'schema-rejected') return
    expect(detail.issues.some(issue => issue.path === 'profiles.p' && /permission/.test(issue.message))).toBe(true)
  })

  it('rejects a non-routing key inside an agent', () => {
    const detail = catchProfileError(() => prepare({agents: {explorer: {permission: {edit: 'deny'}}}}))

    expect(detail.kind).toBe('schema-rejected')
  })

  it('rejects an unknown agent', () => {
    const detail = catchProfileError(() => prepare({agents: {'no-such-agent': {model: 'anthropic/claude-test-1'}}}))

    expect(detail.kind).toBe('schema-rejected')
    if (detail.kind !== 'schema-rejected') return
    expect(detail.issues.some(issue => /no-such-agent/.test(issue.message))).toBe(true)
  })

  it('runs the schema check before the model check', () => {
    const detail = catchProfileError(() => prepare({permission: {}, agents: {explorer: {model: 'acme/x-1'}}}))

    expect(detail.kind).toBe('schema-rejected')
  })

  it('rejects a payload over the GitHub variable limit', () => {
    const detail = catchProfileError(() =>
      prepare({agents: {explorer: {model: `anthropic/${'a'.repeat(GITHUB_VARIABLE_MAX_BYTES)}`}}}),
    )

    expect(detail.kind).toBe('payload-too-large')
    if (detail.kind !== 'payload-too-large') return
    expect(detail.limit).toBe(48 * 1024)
    expect(detail.bytes).toBeGreaterThan(detail.limit)
  })

  it('counts bytes, not characters', () => {
    // 20k characters, 60k bytes: under the limit as characters, over it as UTF-8. A permissive schema keeps this
    // test about the size check; the real schema rejects the symbol anyway.
    const multibyte = '€'.repeat(20_000)
    const body = {agents: {explorer: {model: 'anthropic/claude-test-1', note: multibyte}}}

    const detail = catchProfileError(() =>
      prepareProfilePayload({profile: 'p', config: profileConfig(body), schema: z.unknown()}),
    )

    expect(multibyte.length).toBeLessThan(GITHUB_VARIABLE_MAX_BYTES)
    expect(detail.kind).toBe('payload-too-large')
  })
})

describe('findModelIssues and collectModelRefs', () => {
  it('collects model, opencode.model and pi.model under categories and agents, skipping null', () => {
    const refs = collectModelRefs({
      categories: {review: {model: 'a/b-1', opencode: {model: null}}},
      agents: {explorer: {model: null, opencode: {model: 'a/b-2'}, pi: {model: 'a/b-3'}}},
    })

    expect(refs.map(ref => ref.path)).toEqual([
      'categories.review.model',
      'agents.explorer.opencode.model',
      'agents.explorer.pi.model',
    ])
  })

  it('flags a non-string model as malformed', () => {
    expect(findModelIssues({agents: {explorer: {model: 5}}})).toEqual([
      {path: 'agents.explorer.model', model: '5', problem: 'malformed'},
    ])
  })

  it('ignores profiles with no routing tables', () => {
    expect(findModelIssues({})).toEqual([])
    expect(findModelIssues({agents: 'nope', categories: null})).toEqual([])
  })
})

describe('parseProviderAllowlist', () => {
  it('parses, trims and de-duplicates a comma list', () => {
    expect(parseProviderAllowlist('anthropic, openai,opencode-go,openai')).toEqual([
      'anthropic',
      'openai',
      'opencode-go',
    ])
  })

  it('accepts providers that are not in PROVIDER_ORDER', () => {
    expect(parseProviderAllowlist('acme-ai')).toEqual(['acme-ai'])
  })

  it.each(['', ' , ', 'Anthropic', 'open ai', 'a/b', '-x'])('rejects %p', input => {
    expect(catchProfileError(() => parseProviderAllowlist(input)).kind).toBe('providers-invalid')
  })
})

describe('loadProfileSchema', () => {
  const schemaText = () => Bun.file(SCHEMA_FILE).text()

  it('fetches the published schema URL and validates with it', async () => {
    const urls: string[] = []
    const fetchStub: FetchLike = async url => {
      urls.push(url)
      return new Response(await schemaText(), {headers: {'content-type': 'application/json'}})
    }

    const fetched = await loadProfileSchema({fetch: fetchStub})
    const prepared = prepareProfilePayload({profile: 'mixed', config: userConfig, schema: fetched})

    expect(urls).toEqual([SYSTEMATIC_SCHEMA_URL])
    expect(prepared.profile).toBe('mixed')
  })

  it('fails when the fetch rejects, and never skips validation', async () => {
    const fetchStub: FetchLike = async () => {
      throw new Error('network down')
    }

    const detail = await catchProfileErrorAsync(() => loadProfileSchema({fetch: fetchStub}))

    expect(detail).toMatchObject({kind: 'schema-unavailable', source: SYSTEMATIC_SCHEMA_URL})
    expect(detail.kind === 'schema-unavailable' && detail.message).toContain('network down')
  })

  it('fails on a non-2xx response', async () => {
    const fetchStub: FetchLike = async () => new Response('nope', {status: 503})

    const detail = await catchProfileErrorAsync(() => loadProfileSchema({fetch: fetchStub}))

    expect(detail.kind === 'schema-unavailable' && detail.message).toContain('503')
  })

  it('fails on a body that is not JSON', async () => {
    const fetchStub: FetchLike = async () => new Response('<html>', {status: 200})

    const detail = await catchProfileErrorAsync(() => loadProfileSchema({fetch: fetchStub}))

    expect(detail.kind).toBe('schema-unavailable')
  })

  it('validates offline from a schema file without calling fetch', async () => {
    const fetchStub: FetchLike = async () => {
      throw new Error('fetch must not be called')
    }

    const offline = await loadProfileSchema({schemaFile: SCHEMA_FILE, fetch: fetchStub})

    expect(prepareProfilePayload({profile: 'mixed', config: userConfig, schema: offline}).profile).toBe('mixed')
  })

  it('fails when the schema file is missing or not a schema', async () => {
    const missing = await catchProfileErrorAsync(() => loadProfileSchema({schemaFile: '/no/such/schema.json'}))
    const notJson = await catchProfileErrorAsync(() =>
      loadProfileSchema({schemaFile: '/x.json', readText: async () => 'not json'}),
    )
    const notObject = await catchProfileErrorAsync(() =>
      loadProfileSchema({schemaFile: '/x.json', readText: async () => '[]'}),
    )

    expect(missing).toMatchObject({kind: 'schema-unavailable', source: '/no/such/schema.json'})
    expect(notJson.kind).toBe('schema-unavailable')
    expect(notObject.kind).toBe('schema-unavailable')
  })

  it('rejects a valid JSON Schema that does not constrain Systematic profiles', async () => {
    const documents = [
      '{}',
      '{"type":"object"}',
      '{"type":"object","properties":{}}',
      '{"type":"object","properties":{"agents":{"type":"object"}}}',
      '{"type":"object","properties":{"profiles":true}}',
      '{"type":"object","properties":{"profiles":{}}}',
    ]

    for (const text of documents) {
      const detail = await catchProfileErrorAsync(() =>
        loadProfileSchema({schemaFile: '/other.json', readText: async () => text}),
      )
      expect(detail).toMatchObject({kind: 'schema-unavailable', source: '/other.json'})
      expect(detail.kind === 'schema-unavailable' && detail.message).toContain('profiles')
    }
  })

  it('rejects a fetched document that is not a Systematic config schema', async () => {
    const fetchStub: FetchLike = async () => new Response('{"type":"object"}', {status: 200})

    const detail = await catchProfileErrorAsync(() => loadProfileSchema({fetch: fetchStub}))

    expect(detail).toMatchObject({kind: 'schema-unavailable', source: SYSTEMATIC_SCHEMA_URL})
  })

  it('accepts the vendored published schema', async () => {
    const text = await schemaText()

    const accepted = await loadProfileSchema({schemaFile: SCHEMA_FILE, readText: async () => text})

    expect(accepted.safeParse({profile: 'x', profiles: {x: {}}}).success).toBe(true)
  })
})

describe('buildPayload', () => {
  it('holds exactly the selector and the one profile', () => {
    expect(buildPayload('x', {agents: {}})).toEqual({profile: 'x', profiles: {x: {agents: {}}}})
  })
})
