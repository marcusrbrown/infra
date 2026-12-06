/// <reference types="bun" />

/**
 * Behavior contract for the secret store's volume backup. The engine's guards (read-back retries, the age check,
 * pruning, the alert reconciliation) are covered through `traces-backup.test.ts`, which runs the same engine; this file
 * covers what the store's binding changes: the names, the token, the deployed switch and the wording.
 */

import type {GhResult, GhRunner} from './alert-issue'
import type {Snapshot} from './volume-backup'
import {describe, expect, it} from 'bun:test'
import {VAULT_DROPLET_NAME, VAULT_VOLUME_NAME} from '../../../apps/vault/src/host'
import {
  ALERT_LABEL,
  buildDiscordContent,
  DROPLET_NAME,
  isDaily,
  isOurs,
  planBackupAlert,
  readAlertEnv,
  REAL_MARKER,
  runBackup,
  runIssueStep,
  scopeOf,
  selectLiveVolume,
  SNAPSHOT_TAG,
  snapshotName,
  VOLUME_NAME,
} from './vault-backup'

const TOKEN = 'dop_v1_PLACEHOLDER-do-token-0000'
const NOW = new Date('2026-12-06T12:00:00.000Z')
const DROPLET_ID = 777
const LIVE = 'aaaaaaaa-0000-4000-8000-000000000001'
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002'

describe('vault backup: the live volume', () => {
  it('selects the vault-data-* volume attached to the droplet, never the detached original', () => {
    const volumes = [
      {id: OTHER, name: 'vault-data', dropletIds: []},
      {id: LIVE, name: 'vault-data-restore-20261206', dropletIds: [DROPLET_ID]},
    ]
    expect(selectLiveVolume(volumes, [{id: DROPLET_ID}]).id).toBe(LIVE)
  })
})

describe('vault backup: names', () => {
  it('names the droplet and the volume family as apps/vault/src/host.ts does', () => {
    expect(DROPLET_NAME).toBe(VAULT_DROPLET_NAME)
    expect(VOLUME_NAME).toBe(VAULT_VOLUME_NAME)
  })

  it('names snapshots vault-<yyyymmdd>-<hhmm> in UTC', () => {
    expect(snapshotName(new Date('2026-12-06T04:47:30.000Z'))).toBe('vault-20261206-0447')
  })

  it('treats only vault-named snapshots of the vault family as its own', () => {
    const scope = scopeOf([
      {id: LIVE, name: 'vault-data', dropletIds: [DROPLET_ID]},
      {id: OTHER, name: 'traces-data', dropletIds: []},
    ])
    const snapshot = (name: string, resourceId: string, tags: string[]): Snapshot => ({
      id: 's',
      name,
      createdAt: NOW.getTime(),
      resourceId,
      resourceType: 'volume',
      tags,
    })

    expect(isOurs(snapshot('vault-20261206-0447', LIVE, []), scope)).toBe(true)
    expect(isOurs(snapshot('vault-pre-upgrade', LIVE, []), scope)).toBe(true)
    expect(isDaily(snapshot('vault-pre-upgrade', LIVE, [SNAPSHOT_TAG]), scope)).toBe(false)
    // A trace snapshot is never ours, tagged or not, and neither is a vault-named snapshot of another volume.
    expect(isOurs(snapshot('traces-20261206-0447', LIVE, [SNAPSHOT_TAG]), scope)).toBe(false)
    expect(isOurs(snapshot('vault-20261206-0447', OTHER, [SNAPSHOT_TAG]), scope)).toBe(false)
  })
})

interface Calls {
  readonly requests: {method: string; url: string; body: string | undefined; authorization: string | null}[]
}

/** A minimal DigitalOcean: one droplet, one live volume, and whatever snapshot list the caller supplies. */
function fakeDo(snapshots: () => unknown[]): {
  fetch: (url: string | URL | Request, init?: RequestInit) => Promise<Response>
  calls: Calls
} {
  const calls: Calls = {requests: []}
  const respond = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}})
  return {
    calls,
    fetch: async (url, init) => {
      const target = String(url)
      const headers = new Headers(init?.headers)
      calls.requests.push({
        method: init?.method ?? 'GET',
        url: target,
        body: typeof init?.body === 'string' ? init.body : undefined,
        authorization: headers.get('authorization'),
      })
      if (target.includes('/v2/droplets')) return respond({droplets: [{id: DROPLET_ID, name: 'vault'}]})
      if (target.includes('/v2/volumes?')) {
        return respond({volumes: [{id: LIVE, name: 'vault-data', droplet_ids: [DROPLET_ID]}]})
      }
      if (target.endsWith(`/v2/volumes/${LIVE}/snapshots`)) return respond({snapshot: {id: 'snap-new'}}, 201)
      if (target.includes('/v2/snapshots')) return respond({snapshots: snapshots()})
      return respond({}, 404)
    },
  }
}

function deps(fetch: ReturnType<typeof fakeDo>['fetch']) {
  const outputs: string[] = []
  const logs: string[] = []
  const summary: string[] = []
  return {
    outputs,
    logs,
    summary,
    deps: {
      fetch,
      now: () => NOW,
      writeOutput: (name: string, value: string) => outputs.push(`${name}=${value}`),
      log: (line: string) => logs.push(line),
      appendSummary: (line: string) => summary.push(line),
      sleep: async () => {},
    },
  }
}

describe('vault backup: the deployed switch and the token', () => {
  it('does nothing and exits green while VAULT_DEPLOY_ENABLED is not exactly true', async () => {
    for (const value of [undefined, '', 'false', 'TRUE', '1']) {
      const fake = fakeDo(() => [])
      const run = deps(fake.fetch)
      const outcome = await runBackup({VAULT_DEPLOY_ENABLED: value, VAULT_SNAPSHOT_DO_TOKEN: TOKEN}, run.deps)

      expect(outcome).toMatchObject({exitCode: 0, deployed: false, created: false})
      expect(run.outputs).toEqual(['deployed=false'])
      expect(fake.calls.requests).toHaveLength(0)
    }
  })

  it('fails with snapshot-token-missing once the store is deployed and the token is absent, and calls nothing', async () => {
    const fake = fakeDo(() => [])
    const run = deps(fake.fetch)
    const outcome = await runBackup({VAULT_DEPLOY_ENABLED: 'true'}, run.deps)

    expect(outcome).toMatchObject({exitCode: 1, deployed: true, failures: ['snapshot-token-missing']})
    expect(fake.calls.requests).toHaveLength(0)
    expect(run.logs.join('\n')).toContain('VAULT_SNAPSHOT_DO_TOKEN is not set')
    expect(run.logs.join('\n')).not.toContain(TOKEN)
  })

  it('snapshots the live vault volume with the vault tag and name, using only the snapshot token', async () => {
    const created = {
      id: 'snap-new',
      name: 'vault-20261206-1200',
      created_at: NOW.toISOString(),
      resource_id: LIVE,
      resource_type: 'volume',
      tags: [SNAPSHOT_TAG],
    }
    const fake = fakeDo(() => [created])
    const run = deps(fake.fetch)
    const outcome = await runBackup({VAULT_DEPLOY_ENABLED: 'true', VAULT_SNAPSHOT_DO_TOKEN: TOKEN}, run.deps)

    expect(outcome).toMatchObject({exitCode: 0, deployed: true, created: true, failures: []})
    const post = fake.calls.requests.find(request => request.method === 'POST')
    expect(post?.url).toBe(`https://api.digitalocean.com/v2/volumes/${LIVE}/snapshots`)
    expect(JSON.parse(post?.body ?? '{}')).toEqual({name: 'vault-20261206-1200', tags: ['vault-backup']})
    for (const request of fake.calls.requests) expect(request.authorization).toBe(`Bearer ${TOKEN}`)
    expect(run.summary.join('\n')).toContain('Vault snapshot backup: snapshot created')
    expect(run.logs.join('\n') + run.summary.join('\n')).not.toContain(TOKEN)
  })

  it('fails when the newest daily snapshot is older than 36 hours', async () => {
    const stale = {
      id: 'snap-old',
      name: 'vault-20261203-0447',
      created_at: '2026-12-03T04:47:00.000Z',
      resource_id: LIVE,
      resource_type: 'volume',
      tags: [SNAPSHOT_TAG],
    }
    const fake = fakeDo(() => [stale])
    const run = deps(fake.fetch)
    const outcome = await runBackup({VAULT_DEPLOY_ENABLED: 'true', VAULT_SNAPSHOT_DO_TOKEN: TOKEN}, run.deps)

    expect(outcome.exitCode).toBe(1)
    expect(outcome.failures).toContain('created-snapshot-not-listed')
    expect(outcome.failures).toContain('newest-snapshot-too-old')
  })
})

describe('vault backup: the alert', () => {
  const RUN = {
    GITHUB_REPOSITORY: 'marcusrbrown/infra',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '123',
    GITHUB_WORKFLOW: 'Vault Backup',
    GITHUB_ACTOR: 'marcusrbrown',
    GITHUB_REPOSITORY_OWNER: 'marcusrbrown',
    ALERT_BACKUP_RESULT: 'failure',
    ALERT_BACKUP_DEPLOYED: 'true',
    ALERT_REHEARSE: '',
    ALERT_RUN_ATTEMPT: '1',
  }

  it('carries the vault label and marker, and the vault runbook', () => {
    expect(ALERT_LABEL).toBe('vault-backup-failure')
    expect(REAL_MARKER).toBe('<!-- vault-backup-alert:v1 -->')
    const text = buildDiscordContent('created', readAlertEnv(RUN), 12)

    expect(text).toContain('**Secret store backup failed**')
    expect(text).toContain('the secret store data is not backed up')
    expect(text).toContain('docs/runbooks/vault.md')
    expect(text).not.toMatch(/trace/i)
  })

  it('alerts on a failed or cancelled backup, and stays quiet while the store is not deployed', () => {
    expect(planBackupAlert({backupResult: 'failure', deployed: 'true', rehearse: 'none'})).toEqual({
      kind: 'alert',
      identity: 'real',
    })
    expect(planBackupAlert({backupResult: 'success', deployed: 'false', rehearse: 'none'})).toEqual({kind: 'none'})
  })

  it('opens one issue labelled vault-backup-failure with the vault marker and title', async () => {
    const posts: {path: string; body: Record<string, unknown>}[] = []
    const ok = (stdout: string): GhResult => ({code: 0, stdout, stderr: ''})
    const gh: GhRunner = async (args, stdin) => {
      const path = args.at(-1) ?? ''
      if (args.includes('--paginate')) return ok('[[]]')
      if (path.includes('/labels/')) return ok('HTTP/2.0 200 OK\n')
      const body = stdin === undefined ? {} : (JSON.parse(stdin) as Record<string, unknown>)
      posts.push({path, body})
      return ok(
        JSON.stringify({number: 9, id: 1, state: 'open', html_url: 'https://github.com/marcusrbrown/infra/issues/9'}),
      )
    }
    const result = await runIssueStep(RUN, {
      gh,
      log: () => {},
      writeOutput: () => {},
      appendSummary: () => {},
    })

    expect(result.exitCode).toBe(0)
    const created = posts.find(post => post.path.endsWith('/issues'))
    expect(created?.body.title).toBe('Secret store backup is failing')
    expect(created?.body.labels).toEqual(['vault-backup-failure'])
    expect(String(created?.body.body)).toContain('<!-- vault-backup-alert:v1 -->')
    expect(String(created?.body.body)).toContain('docs/runbooks/vault.md')
  })
})
