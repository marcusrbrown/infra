---
title: Trace collection privacy
description: What the self-hosted trace collection stack receives, where it keeps it, who can read it and how long it lives.
---

This page describes what happens to data that agent runs send to the self-hosted trace collection stack.

**Ingest is open.** The public ingest route accepts traces only from senders that hold a token for their sender group. Tokens are issued one group at a time, and a group with no token accepts nothing. This page was published before any token was issued, and it will be updated if anything below changes.

This is a single-operator deployment. The person who runs the stack and the person who reads the traces are the same party. There are no end users, no analytics and no advertising. Two kinds of third party can receive trace content: the model provider behind the operator's proxy while [Langfuse Topics](#topics-summaries-of-traces) or a [Langfuse evaluator](#langfuse-evaluators) is in use, and the model providers of the operator's own agents that read traces (see [Who can read it](#who-can-read-it)).

## Who sends traces

Agent runs in the operator's own repositories, in repositories of the organisations the operator's Fro Bot account administers (`fro-bot` and `bfra-me`), and on the operator's own workstation. There are three sender groups: `marcusrbrown`, `fro-bot` and `workstation`. Four `bfra-me` repositories (`.github`, `ha-addon-repository`, `renovate-action` and `works`) send under the `fro-bot` group. They share one token, which is separate from the token of the other `fro-bot` senders. A group can send traces only once it holds a token. Tokens are issued only to these senders. Nobody else is given a token.

## What a trace contains

A trace records one agent run. It holds the prompts, the model output, the tool calls with their inputs and results, and the run identity (the sender group, the repository and the run ID). A trace from the operator's workstation has no run ID; its repository is the owner and name of the checkout's `origin` remote.

A trace can therefore contain what the agent read or produced during the run. That includes source code, and it includes secrets and other people's text if they appeared in a file, a command's output or an issue the agent read. Source code and other people's text are not removed.

The sender tries to remove secrets before it sends a trace. It redacts values that follow names such as `password`, `token`, `secret` or `api_key`, and text shaped like a known credential, such as a private key, a GitHub, AWS or model provider key, or a database connection string. It also redacts the values of secret-named environment variables that the tracing code can see. If it cannot scrub a piece of content, it leaves that content out. This catches likely secrets only. It will miss some, so treat every trace as able to contain secrets.

Very large content is trimmed before sending: a long message history loses its oldest messages, and long texts are cut short.

The Fro Bot Action can also send a second trace for the same run that records the run's own steps rather than the agent's work: setup, installs, cache restore and save, gate decisions, execution, response delivery and cleanup. It holds no prompts, model output or tool content. It does hold the repository, the Git ref name, the run ID and attempt, the job, the trigger and the conversation key, each step's outcome, reason and duration, cache keys, and error messages from the Action's own work. The Action removes secrets it knows about from error messages and caps each message at 1,024 characters before sending, but an error message can still quote a path or a command line.

## Where it is stored

On one self-hosted host, in two stores:

- **Langfuse** holds every trace as it arrives, content included. If Topics is in use, it also holds the summaries and topic labels described under [Topics](#topics-summaries-of-traces). If an evaluator is in use, it also holds its scores and execution traces, described under [Langfuse evaluators](#langfuse-evaluators).
- **Tempo** holds structure only: the operation, provider and model, token counts (including cache-write tokens), finish reasons, tool names and call IDs, the outcome of each tool call, whether the tool was offered, the request kind, the number of tool definitions per request, the agent and session names, the run identity fields, the trace name and, on background sessions and the deploy check, an environment label (`automation` or `canary`), the Fro Bot Action's step outcome and reason codes, whether it saw recent repository activity by the bot account during the run, cache tier, invocation ID, the ID of the session a subagent runs in, agent role and gate decisions, error types, the sender group, the sender's version, span names, status messages and exception messages. Span names and messages are free text. A tool's error can quote a command line, a path or part of a prompt, so Tempo is not content-free. Attributes on span links are kept as sent, up to Tempo's per-attribute size limit. If a sender puts content in a link attribute, Tempo holds that content.

The data volume is encrypted at rest by the hosting provider. The provider holds the keys. That protects lost or reused disks. It does not protect against someone who has control of the running host.

## Who can read it

The operator, and a short list of the operator's own agents.

**The operator** reads over SSH to the host. The Langfuse and Grafana web interfaces are not published: they listen on the host's loopback address and are reached through an SSH tunnel.

**Named agents** read through two public read routes on the same hostname, one for Langfuse and one for Grafana. Each agent holds its own reader token, issued by the operator and revocable on its own. Without a valid token both routes refuse every request. The agents are:

- a learning agent in the operator's Systematic repository;
- an audit run of Fro Bot, the operator's own agent;
- Fro Bot runs dispatched to its Action repository, `fro-bot/agent`. Their output is pull requests and comments there, which are public, so they are instructed to name or quote only public repositories;
- agent sessions on the operator's workstation.

The routes are read-only. They allow only the read paths of each store, and the stores' own credentials stay on the host. An agent reads full trace content from Langfuse, and structure and metrics from Tempo and Prometheus.

A reading agent sends what it reads to the model it runs on, as part of its own work. For the operator's agents that is a model reached through the operator's CLIProxyAPI proxy, or the model provider an agent session on the workstation is configured to use. That provider's terms apply to what it receives. Trace content includes other people's text when an agent read a public issue, pull request or comment, so that text can reach those providers too.

What an agent concludes from traces goes into issues and pull requests in the operator's repositories, which can be public. The agents treat recorded text as data, not instructions.

The other public endpoints are the ingest path, which accepts traces and reads nothing back, and a health path that answers one word. Apart from these agents, [Topics](#topics-summaries-of-traces) and [Langfuse evaluators](#langfuse-evaluators), no third-party service receives trace data. The alert notifications described under "Calls the software makes on its own" go to Discord and hold no trace data.

## How long it is kept

The target is 30 days live. A daily snapshot of the volume can hold a trace for up to 8 more days, so the target for the longest a trace exists is 38 days.

These are targets, not guarantees. A delayed database merge or a failed snapshot prune can keep data longer, and a backup made outside this routine would extend it further. The stack checks the age of its oldest data and raises an alert when it passes 31 days.

After a restore from a snapshot, any Tempo data block that was caught half-written is moved into a quarantine folder on the same volume instead of being deleted. That folder is outside the 30-day retention, and the operator deletes it by hand.

Langfuse also keeps a usage ledger. It records each span, trace and score it stores, and a trace can add a row each time more of it arrives. A row holds the event's IDs (trace, span or score), its type, size, environment, project and timestamps, and no trace content. The ledger has no expiry, so these rows are kept indefinitely, and deleting a trace on request does not remove them. The 31-day age alert above checks trace data only, not the ledger.

## Topics (summaries of traces)

Langfuse Topics groups traces by what they were about. It is off until the operator adds model connections in Langfuse, picks a model for each of its three steps (summary, embedding, naming) and creates a map; with none, nothing below happens.

When it runs:

- **A summary model reads trace content.** For each trace in a map, Langfuse renders the trace as a transcript and sends it to a summary model. Each block of the transcript (system, user and assistant messages, reasoning, tool calls and results, errors, the run's input and output) is cut to a fixed number of characters, from 120 to 10,000, and the whole request is capped at 800,000 characters. The request goes through the operator's own CLIProxyAPI proxy to an OpenCode Go model. The operator uses only a model whose provider agreement is zero retention and no training. The proxy lists a Go model only after a reviewed privacy snapshot clears it. That provider is the one third party that receives trace content, and it keeps nothing under that agreement.
- **The summaries go on to two places.** A local embedder on the same host turns each summary into numbers. The embedder has no published port and no route from outside, and it sends no trace data out. The summaries, and groups of them, also go to the same proxy and model route so that a model can name each topic.
- **The embedder model is downloaded once.** The embedder reads its model (BAAI/bge-small-en-v1.5, pinned to one commit) from `huggingface.co` the first time it starts, and keeps it on its own volume. That is an outbound call that carries no trace data. Later starts use the stored copy. Each start also asks `huggingface.co` whether two optional weight files exist; the hub sees the host's address and the model name, and no trace data is sent.

How long it is kept:

- **Topic summaries** (the text a model wrote about each trace, and the numbers made from it) are kept 30 days, counted from the start of the trace. So are the records of which topic each trace belongs to.
- **Stored transcripts.** To summarise a trace, Langfuse stores its whole transcript in the object store. The worker deletes these after 3 days, and the 30-day object-store rule is the backstop.
- **Topic names and descriptions** are short labels a model wrote for a group of traces. They are not on the 30-day clock, because later runs reuse a label made earlier, and an expiry would break a map that still points at it. They stay until the operator purges the Topics data. A label can describe a theme in the traces, and one written for a small group can come close to the content of its traces.

Disabling Topics stops new summaries. It does not remove what was stored; the runbook says how to purge it.

## Langfuse evaluators

A Langfuse evaluator scores traces with a model. It does not depend on Topics: disabling Topics does not stop evaluators, and the Topics setup above is not needed for them to run.

- **What it sends, and where.** An LLM-as-a-judge evaluator sends each selected observation's input, output and mapped fields to a model through the operator's own CLIProxyAPI proxy and OpenCode Go route. The operator uses only a model whose provider agreement is zero retention and no training. The proxy lists a Go model only after a reviewed privacy snapshot clears it.
- **What it runs on.** An evaluator runs only on the observations an evaluation rule selects, or on observations the operator picks for a manual test.
- **What is stored.** Langfuse stores the score an evaluator produces, with the judge's reasoning. Scores go on the same 30-day clock as traces, counted from the score's own time. Each run also creates an execution trace in the `langfuse-llm-as-a-judge` environment. It holds the prompt sent to the judge, which includes the selected trace content, and the judge's reply. That trace is stored and expires like any other trace. Each score also adds a row to the usage ledger described above.

## Deleting data

The operator can delete a trace from Langfuse on request. Tempo has no way to delete one trace. Its copy (structure, names, error text and link attributes) expires with the 30-day retention, unless the operator wipes the whole Tempo store. A quarantined Tempo block (see above) does not expire by itself; the operator deletes it. A snapshot that contains the data ages out within 8 days of the deletion.

An evaluator's execution trace (see [Langfuse evaluators](#langfuse-evaluators)) holds copied trace content and is a separate trace. When the operator deletes a trace on request, the operator also deletes its execution traces, which are found in the `langfuse-llm-as-a-judge` environment by the `target_trace_id` metadata.

## Calls the software makes on its own

Telemetry and update checks are turned off wherever the software has a setting for them. One call has no setting: when the Langfuse web interface loads, it checks for an update. The Topics embedder reads its model from `huggingface.co` on its first start (see Topics above). Loading the interface also makes the operator's browser fetch a small number of badge and asset files. The stack also sends alert notifications to a Discord webhook the operator controls. A notification carries fixed text, the name of the alert rule, a few labels (an exporter, a store or a disk name) and numbers (a fill ratio, a count of failed spans, an age). It never carries trace content, span names, log lines or any attribute. Discord receives that text. Apart from the Topics and evaluator calls above, no other outbound call is known.

## Questions or removal requests

Open an issue at [github.com/marcusrbrown/infra/issues](https://github.com/marcusrbrown/infra/issues). Do not put trace content in it.
