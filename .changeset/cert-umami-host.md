---
'@marcusrbrown/infra': patch
---

The umami host uses certificate SSH. Three commands connect to it over SSH, and all three now use a short-lived certificate from the store with no static-key fallback: `umami status` and `umami logs` use a status or operator certificate, and `umami deploy --local` signs an operator certificate. If the certificate cannot be signed, the command stops.
