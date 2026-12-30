# Gateway Release Checks

The checks for a Fro Bot gateway update, and how an agent drives the dashboard with [agent-browser](https://github.com/vercel-labs/agent-browser). [`operator-surface-acceptance.md`](operator-surface-acceptance.md) is the full manual checklist. Run it when something looks broken, or when the operator contract version changes.

---

## Gateway release checks

Run these on every gateway update: a new upstream version, or a change to what we deploy. A plain redeploy of the same version needs only steps 1 and 2. You need a signed-in [dashboard session](#browser-session). The `gateway status` and `ssh` commands also need an operator session (`bunx @marcusrbrown/infra login`).

When you finish, comment on the pull request that made the change with a pass or fail for each check.

### 1. Before you approve the deploy: no run is active

A deploy recreates the containers and ends any run in progress. Run this in the dashboard page (agent-browser `eval --stdin`, or the DevTools Console):

```js
;(async () => {
  const res = await fetch("/operator/runs", {credentials: "same-origin"})
  if (res.status !== 200) return {status: res.status}
  const {runs} = await res.json()
  const ended = ["succeeded", "failed", "cancelled"]
  const active = runs.filter(run => !ended.includes(run.status)).map(run => ({runId: run.runId, status: run.status}))
  return {status: res.status, listed: runs.length, active}
})()
```

Approve only when `status` is `200`, `listed` is above `0` and `active` is empty. Otherwise wait and run it again.

The list leaves out bound repos that the redaction policy denies. Runs in those repos can start only from Discord. If you have one, open its Discord channel and approve only when no run thread there is still waiting for its final reply. If you do not know whether one is bound, ask the operator before you approve.

### 2. After the deploy: the gateway is healthy

```bash
bunx @marcusrbrown/infra gateway status
```

Pass: it prints `Status: OK`. Otherwise the status line names each service that is stopped, missing, starting or unhealthy. Right after a restart, wait for the first health check and run it again.

### 3. After the deploy: the OpenCode version matches the pin

Run from the repo root on the deployed commit. The first command prints the version that the pinned release declares. The second prints the version that the workspace runs.

```bash
gh api "repos/fro-bot/agent/contents/packages/runtime/src/shared/opencode-v2-pin.json?ref=$(jq -r .ref apps/gateway/upstream.json)" \
  -H 'Accept: application/vnd.github.raw+json' | jq -r .version
bunx @marcusrbrown/infra ssh gateway -- 'docker compose --project-directory /opt/gateway/deploy exec -T workspace curl -sS http://127.0.0.1:9100/readyz'
```

Pass: `/readyz` shows `"ready":true`, and its `opencodeVersion` equals the first output.

### 4. After the deploy: one run gets a model reply

From the dashboard, launch one run against `fro-bot/agent` with the prompt `Reply with only the word OK.`

Pass: the run reads `Succeeded` and its output holds the model's reply. This is the only check of the live provider path. If it fails, read `bunx @marcusrbrown/infra gateway logs gateway` and `bunx @marcusrbrown/infra gateway logs workspace`.

### 5. After the deploy: a second mention finds the first conversation

In a bound Discord channel, mention the bot with a short request and wait for its reply. Then mention it again in the same channel, not inside the thread, and ask what the first conversation was about.

Pass: the second reply finds the first conversation. If the first thread says `This turn’s session wasn’t saved.`, the check fails: read `bunx @marcusrbrown/infra gateway logs gateway` for `session-store` lines.

### 6. After the deploy: a mention inside the thread continues that conversation

After the reply in step 5's first conversation, mention the bot inside that thread and ask about what was said there. Type the mention: a reply ping, `@everyone` or a role ping does not count in a thread.

Pass: it answers from that conversation, in the same thread.

---

## Browser session

Every agent-browser command uses the same session:

```bash
agent-browser --session infra-operator-acceptance --restore --restore-save auto <command>
```

- Session state lives in `~/.agent-browser/sessions/`, outside the repo. Put no credentials in tracked files.
- `--allowed-domains` cannot be combined with `--restore`. Do not pass it. If the error stays after you drop the flag, the session daemon has cached it: run `agent-browser --session infra-operator-acceptance close`, then delete `~/.agent-browser/infra-operator-acceptance.config` and `.target`. The saved sign-in in `sessions/` is kept.
- Never type credentials. Never print cookies, CSRF tokens, session IDs or push endpoints. Keep them inside `eval` and return only non-secret fields.

### Sign-in

1. Run `agent-browser --session infra-operator-acceptance --restore --restore-save auto --headed open https://dashboard.fro.bot/operator/auth/github/start`.
2. The operator signs in to GitHub in that window. The browser returns to the dashboard signed in.
3. Close the headed browser. Later runs reuse the saved state headless.

The dashboard session lasts seven days. When it lapses, or after logout, open `/operator/auth/github/start` again. It signs in without interaction while the GitHub cookie is valid. If it lands on a GitHub login page, stop and ask the operator.

### Tool notes

- `eval` does not allow top-level `await`. Wrap code in an async IIFE: `(async () => { … })()`. Pipe multi-line code with `eval --stdin`.
- Pass absolute paths to `screenshot`. A relative path resolves against the browser daemon's working directory.
- Refs (`@eN`) change after a reload and whenever the run list refreshes. Run `snapshot -i` again and act on the ref at once.
- A run card expands and collapses on click, and a list refresh can reset it. Take a new snapshot before you act.
- Select the repository in the Launch panel before you fill the prompt.
- Every command opens the browser if it is closed. Do not poll with `eval` in a loop.
- Do not wrap agent-browser commands in `timeout`. Killing the wrapper can kill the browser daemon.
- Close the session when you finish.

---

## Full checklist with agent-browser

The checks and their pass conditions are in the [manual checklist](operator-surface-acceptance.md#checks). The notes below cover what differs in agent-browser.

- The gateway allows 3 launches per minute and 10 per hour per operator. A refused launch shows "Too many launch requests" and creates no run. A refusal can last until the hourly window ends.
- Cancel a run only as [check 7](operator-surface-acceptance.md#7-cancel-a-running-run) describes. Cancel asks for confirmation: press "Cancel run", then "Confirm cancel".
- [Check 11](operator-surface-acceptance.md#11-expired-output) and [check 13](operator-surface-acceptance.md#13-question-notification-deep-link): open `/#<runId>`, reload, then `wait '[data-run-id="<runId>"][data-expanded="true"]'`. For check 13 this shows only that the link opens the run; record it as `simulated`.
- [Check 16](operator-surface-acceptance.md#16-launch-prompt) step 1: hook `window.alert` with `eval` before you expand the card. Step 3: the tool will not click a disabled button, so read the disabled state from `snapshot -i`.
- [Check 15](operator-surface-acceptance.md#15-logout-and-csrf): run it last, with the snippets as page-context `eval` code that returns only status codes. Then sign in again.

### Stream frames

[Check 4](operator-surface-acceptance.md#4-contract-handshake) and [check 17](operator-surface-acceptance.md#17-run-wait-reason) read the run's event stream. An `eval` that waits blocks every later command, so this one starts a reader and returns at once. Define `runId` inline. Read the result later with `window.__obs`. A reload discards it.

```js
;(() => {
  const runId = "<runId>"
  const obs = (window.__obs = {contractVersion: null, frames: [], end: null})
  void (async () => {
    const res = await fetch(`/operator/runs/${runId}/stream`, {
      credentials: "same-origin",
      headers: {accept: "text/event-stream"},
    })
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ""
    for (;;) {
      const {value, done} = await reader.read()
      if (done) break
      buf += decoder.decode(value, {stream: true})
      const frames = buf.split("\n\n")
      buf = frames.pop()
      for (const frame of frames) {
        const event = frame.match(/^event: (.*)$/m)?.[1]
        if (event !== "ready" && event !== "status") continue
        const data = JSON.parse(frame.match(/^data: (.*)$/m)?.[1] ?? "null")
        if (event === "ready") obs.contractVersion = data?.contractVersion
        else obs.frames.push({at: new Date().toISOString(), status: data?.status, waitReason: data?.waitReason ?? null})
      }
    }
    obs.end = "closed"
  })().catch(() => {
    obs.end = "error"
  })
  return "started"
})()
```

### Not automatable

Record these as `skip` or `not automated`:

- [Check 3](operator-surface-acceptance.md#3-non-allowlisted-account): there is one operator and no second account.
- [Check 10](operator-surface-acceptance.md#10-agent-question) step 4 (Discord settlement) and step 6 (question push).
- [Check 12](operator-surface-acceptance.md#12-push) delivery steps.
- [Check 13](operator-surface-acceptance.md#13-question-notification-deep-link) notification taps.
- [Check 16](operator-surface-acceptance.md#16-launch-prompt) step 4: no safe trigger.
- [Check 17](operator-surface-acceptance.md#17-run-wait-reason) step 4: browser offline mode does not drop an open stream.
- [Check 17](operator-surface-acceptance.md#17-run-wait-reason) step 6: no safe trigger.
