/**
 * Flags that only mean something for a local deploy (`--gateway-image-digest`, `--collector-image`, `--kit-file`, ...).
 * Without `--local` the command dispatches a workflow and would ignore them, which looks like they were honoured. A
 * mistyped command is told so, naming the flag (never a value), before anything is dispatched. `rerun` is the corrected
 * command, for a caller whose flag takes no value.
 */
export function assertLocalOnlyFlags(
  local: boolean,
  flags: readonly {flag: string; given: boolean}[],
  rerun?: string,
): void {
  if (local) return
  const named = flags.filter(entry => entry.given).map(entry => entry.flag)
  if (named.length === 0) return
  throw new Error(
    `${named.join(', ')} ${named.length === 1 ? 'only applies' : 'only apply'} to a local deploy: add --local. Nothing was dispatched.${rerun === undefined ? '' : ` Run: ${rerun}`}`,
  )
}
