/**
 * The one rule for an agent workflow name, shared by the provisioner (`apps/agent/server/provision.ts`) and the CLI
 * (`infra agent storage`), so a name is judged the same way before any AWS or GitHub change on either side.
 */
export const WORKFLOW_NAME_MAX_LENGTH = 100

/**
 * The `workflow` OIDC claim is the workflow's display name (`name:` in the file, e.g. `Fro Bot`) and the trust policy
 * matches it exactly, so it must not contain `*` or `?`, which would read as wildcards. Spaces are allowed; control,
 * format, line-break and non-ASCII space characters, a leading `-`, and leading or trailing spaces are not. Returns why
 * the name is unusable, or undefined when it is fine.
 */
export function workflowNameProblem(value: string): string | undefined {
  if (value.length === 0) return 'must not be empty'
  if (value.length > WORKFLOW_NAME_MAX_LENGTH) return `must be at most ${WORKFLOW_NAME_MAX_LENGTH} characters`
  if (value.includes('*') || value.includes('?')) return 'must not contain wildcard characters (* or ?)'
  if (value.startsWith('-')) return "must not start with '-'"
  if (value !== value.trim()) return 'must not start or end with a space'
  if (/[\p{C}\p{Z}]/u.test(value.replaceAll(' ', ''))) {
    return 'must be printable: no control, line-break or non-ASCII space characters'
  }
  return undefined
}
