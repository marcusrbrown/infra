// A CI role that meets every rule (its policy is generated from the manifest, never written), with made-up claim values. For tests and for the recorder: the repository
// ships no real CI role until a protected run has printed its claims (docs/plans/2026-12-11-001, Unit 2).

import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'

import {ciRecordsFor} from '../ci-auth'

type Rec = Record<string, unknown>

/** A role file for `app` that passes `ciRoleProblems`. The IDs and refs are invented, never GitHub's. */
export function sampleCiRole(app: string, audience: string, manifest: InputManifest): Rec {
  return {
    allowed_redirect_uris: [],
    bound_audiences: [audience],
    bound_claims: {
      repository_id: '1000000001',
      repository_owner_id: '2000000002',
      environment: app,
      ref: 'refs/heads/main',
      ref_protected: 'true',
      job_workflow_ref: `marcusrbrown/infra/.github/workflows/deploy-${app}.yaml@refs/heads/main`,
      workflow_ref: 'marcusrbrown/infra/.github/workflows/deploy.yaml@refs/heads/main',
      event_name: ['push', 'workflow_dispatch'],
    },
    bound_claims_type: 'string',
    bound_subject: '',
    callback_mode: 'client',
    claim_mappings: {},
    clock_skew_leeway: 30,
    expiration_leeway: 30,
    groups_claim: '',
    max_age: 0,
    not_before_leeway: 30,
    oauth2_metadata: [],
    oidc_disable_confirmation: false,
    oidc_scopes: [],
    role_type: 'jwt',
    token_bound_cidrs: [],
    token_explicit_max_ttl: '1m',
    token_max_ttl: '1m',
    token_no_default_policy: true,
    token_num_uses: ciRecordsFor(manifest, app).length + 1,
    token_period: 0,
    token_policies: [`ci-${app}`],
    token_policies_template_claims: false,
    token_strictly_bind_ip: false,
    token_ttl: '1m',
    token_type: 'service',
    user_claim: 'job_workflow_ref',
    user_claim_json_pointer: false,
    verbose_oidc_logging: false,
  }
}
