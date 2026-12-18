#!/usr/bin/env bun
/**
 * Retire the previous KeeWeb deploy key from `deploy-kw`'s authorized_keys after a rotation has deployed.
 *
 * Runs locally and SSHes into the server as root (the same access as setup-deploy-user.ts), sending a fixed shell script on
 * stdin. The script is exported (`retireScript`) so its tests run it under a real `sh` against temp files and a real
 * `ssh-keygen`; the runbook (docs/runbooks/vault.md, "KeeWeb deploy key") calls this file and does not carry a copy.
 *
 * Which entries go, from the ACTIVE entries only (not blank, first non-space character not `#`):
 *   1. every entry whose comment is exactly `infra-ci-keeweb` and whose fingerprint is not the new key's: the previous CI key
 *      (rotation step 2 appends each new key with that comment);
 *   2. the bootstrap entry, if it is still authorized: its fingerprint comes from `ssh-keygen -y` on the host's private key,
 *      never from `id_ed25519.pub`, which stays on disk after the entry is gone and can be stale.
 * An entry that matches neither rule stays: an operator key used for `--local` is never touched. It stops, changing nothing,
 * when the new key is not an active entry or when there is nothing to retire; after the rewrite it checks that every retired
 * fingerprint is gone and the new one is still there, and fails loudly if not. The file's mode and owner are kept
 * (`cp -p` of the original, truncated, then moved over it). Nothing it prints is a private key.
 *
 * Usage:
 *   bun --env-file=/dev/null apps/keeweb/server/retire-deploy-key.ts --new-fp SHA256:... [--dry-run] [--host other.host]
 */

export const RETIRE_COMMENT = 'infra-ci-keeweb'
const HOST_DEFAULT = 'box.heatvision.co'
const AUTH_FILE = '/home/deploy-kw/.ssh/authorized_keys'
const PRIV_KEY = '/home/deploy-kw/.ssh/id_ed25519'
const FINGERPRINT = /^SHA256:[A-Za-z\d+/]{43}$/
const HOST_NAME = /^[A-Z\d][A-Z\d.-]*$/i

/**
 * POSIX sh. Reads AUTH_FILE, PRIV_KEY, NEW_FP and DRY_RUN from the environment; the comment is the constant above.
 * Exit codes: 0 ok (or a dry run), 2 an input or a file it needs is unusable, 3 NEW_FP is not an active entry, 4 nothing to
 * retire, 5 the rewrite could not be written, 6 the verification after the rewrite failed.
 */
export const retireScript = String.raw`
C=@COMMENT@
fail() { echo "RETIRE_FAIL: $1" >&2; exit "$2"; }
[ -n "$AUTH_FILE" ] && [ -n "$PRIV_KEY" ] && [ -n "$NEW_FP" ] || fail "AUTH_FILE, PRIV_KEY and NEW_FP are required" 2
[ -r "$AUTH_FILE" ] || fail "authorized_keys is not readable" 2
strip() { printf '%s\n' "$1" | sed 's/^[[:space:]]*//'; }
fpline() { printf '%s\n' "$1" | ssh-keygen -lf - 2>/dev/null; }
fp_of() { fpline "$1" | awk '{print $2}'; }
boot=
if [ -e "$PRIV_KEY" ]; then
  pub=$(ssh-keygen -y -P "" -f "$PRIV_KEY" 2>/dev/null) || fail "ssh-keygen cannot read the bootstrap private key" 2
  boot=$(fp_of "$pub")
  [ -n "$boot" ] || fail "no fingerprint for the bootstrap key" 2
fi
active_fps() {
  while IFS= read -r line || [ -n "$line" ]; do
    t=$(strip "$line")
    case "$t" in ""|"#"*) continue;; esac
    fp_of "$t"
  done < "$AUTH_FILE"
}
retire=
newseen=0
while IFS= read -r line || [ -n "$line" ]; do
  t=$(strip "$line")
  case "$t" in ""|"#"*) continue;; esac
  info=$(fpline "$t")
  [ -n "$info" ] || continue
  fp=$(printf '%s\n' "$info" | awk '{print $2}')
  cm=$(printf '%s\n' "$info" | awk '{ s=""; for (i=3;i<NF;i++) s = s (i>3?" ":"") $i; print s }')
  if [ "$fp" = "$NEW_FP" ]; then newseen=1; continue; fi
  if [ "$cm" = "$C" ] || { [ -n "$boot" ] && [ "$fp" = "$boot" ]; }; then
    retire="$retire$fp
"
  fi
done < "$AUTH_FILE"
[ "$newseen" = 1 ] || fail "NEW_FP is not an active entry of authorized_keys; nothing was changed" 3
[ -n "$retire" ] || fail "nothing to retire: no other $C entry and no authorized bootstrap entry; nothing was changed" 4
printf '%s' "$retire" | sed 's/^/RETIRE /'
if [ "$DRY_RUN" = 1 ]; then echo "RETIRE_DRY_RUN"; exit 0; fi
tmp=$(mktemp "$AUTH_FILE.XXXXXX") || fail "cannot make a temporary file" 5
{ cp -p "$AUTH_FILE" "$tmp" && : > "$tmp"; } || { rm -f "$tmp"; fail "cannot prepare the temporary file" 5; }
while IFS= read -r line || [ -n "$line" ]; do
  t=$(strip "$line")
  case "$t" in ""|"#"*) printf '%s\n' "$line" >> "$tmp"; continue;; esac
  fp=$(fp_of "$t")
  if [ -n "$fp" ] && printf '%s' "$retire" | grep -qxF -- "$fp"; then continue; fi
  printf '%s\n' "$line" >> "$tmp"
done < "$AUTH_FILE"
mv "$tmp" "$AUTH_FILE" || { rm -f "$tmp"; fail "cannot replace authorized_keys" 5; }
now=$(active_fps)
bad=
for fp in $(printf '%s' "$retire"); do
  if printf '%s\n' "$now" | grep -qxF -- "$fp"; then bad="$bad $fp"; fi
done
printf '%s\n' "$now" | grep -qxF -- "$NEW_FP" || bad="$bad (NEW_FP missing: $NEW_FP)"
[ -z "$bad" ] || fail "verification failed after the rewrite:$bad" 6
printf '%s' "$retire" | sed 's/^/RETIRED /'
echo "RETIRE_OK"
`.replace('@COMMENT@', RETIRE_COMMENT)

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs one command on the host as root with `stdin` on its standard input. Tests inject a fake. */
export type RetireExec = (command: string, stdin: string) => Promise<ExecResult>

export interface RetireOptions {
  newFp: string
  dryRun: boolean
  host?: string
  exec?: RetireExec
}

function sshExec(host: string): RetireExec {
  return async (command, stdin) => {
    const proc = Bun.spawn(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', `root@${host}`, command], {
      stdin: new TextEncoder().encode(stdin),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return {code, stdout, stderr}
  }
}

/** The command line: the fingerprint is checked against a strict pattern, so nothing but it is ever quoted into the shell. */
export function retireCommand(newFp: string, dryRun: boolean): string {
  if (!FINGERPRINT.test(newFp))
    throw new Error('--new-fp must be a SHA256 fingerprint (SHA256: and 43 base64 characters)')
  return `NEW_FP='${newFp}' AUTH_FILE='${AUTH_FILE}' PRIV_KEY='${PRIV_KEY}' DRY_RUN=${dryRun ? 1 : 0} sh -s`
}

/** Returns what the script printed (fingerprints and fixed words only); throws, with its message, when it did not succeed. */
export async function retire(options: RetireOptions): Promise<string> {
  const command = retireCommand(options.newFp, options.dryRun)
  const host = options.host ?? HOST_DEFAULT
  if (!HOST_NAME.test(host)) throw new Error('--host is not a plausible host name')
  const result = await (options.exec ?? sshExec(host))(command, retireScript)
  if (result.code !== 0) {
    throw new Error(`The retirement did not finish (exit code ${result.code}). ${result.stderr.trim()}`.trim())
  }
  return result.stdout
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

if (import.meta.main) {
  retire({
    newFp: flag('--new-fp') ?? '',
    dryRun: process.argv.includes('--dry-run'),
    ...(flag('--host') === undefined ? {} : {host: flag('--host') as string}),
  })
    .then(output => {
      console.log(output.trimEnd())
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error)
      process.exit(1)
    })
}
