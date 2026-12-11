/**
 * A position in the host's sshd journal, read over a connection the operator certificate has just made.
 *
 * `logins` proves a deploy authenticated with a certificate by reading the journal after this position. A time cannot
 * serve: the workstation's clock and the host's differ by seconds, and a login in the second of the reading belongs to
 * either side of it. A journal cursor is the host's own, exact, and names the position after the entry that reading
 * login wrote, so that login is before it and every login the deploy makes is after it.
 */

/** `s=<hex>;i=<hex>;b=<hex>;m=<hex>;t=<hex>;x=<hex>`: systemd's cursor syntax, nothing a shell would read. */
export const JOURNAL_CURSOR = /^(?:[a-z]=[0-9a-f]+;)*[a-z]=[0-9a-f]+$/

export function isJournalCursor(value: string): boolean {
  return value.length <= 300 && JOURNAL_CURSOR.test(value)
}

/**
 * Prints the cursor of the newest sshd entry. The reading login's own "Accepted" line is written before its command runs,
 * so one entry exists at least, and `-n 1` (not `-n 0`, which prints no entry to take a cursor from on every systemd)
 * always has the cursor to print. The entry itself is never shown.
 */
export function renderCursorScript(): string {
  return String.raw`out=$(journalctl --merge -u ssh -u sshd -n 1 --show-cursor --no-pager -o cat 2>/dev/null) || { echo INFRA_CURSOR_NO_JOURNAL; exit 1; }
printf '%s\n' "$out" | sed -n 's/^-- cursor: //p' | while IFS= read -r cursor; do echo "INFRA_CURSOR $cursor"; done
echo INFRA_CURSOR_DONE`
}

/** Exit 0, the end sentinel and exactly one well-formed cursor, or `undefined`: a partial answer is never a position. */
export function parseCursor(result: {exitCode: number; stdout: string}): string | undefined {
  const lines = result.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  if (result.exitCode !== 0 || lines.at(-1) !== 'INFRA_CURSOR_DONE') return undefined
  const cursors = lines.filter(line => line.startsWith('INFRA_CURSOR ')).map(line => line.slice('INFRA_CURSOR '.length))
  const [cursor] = cursors
  return cursors.length === 1 && cursor !== undefined && isJournalCursor(cursor) ? cursor : undefined
}
