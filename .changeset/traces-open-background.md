---
'@marcusrbrown/infra': minor
---

`infra traces open --background` (or `--bg`) keeps the tunnel to Langfuse and Grafana open in the background. It returns once both ports work, and the tunnel stays open after the terminal closes. `infra traces close` closes it.
