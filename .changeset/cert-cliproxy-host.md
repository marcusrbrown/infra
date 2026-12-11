---
'@marcusrbrown/infra': patch
---

The cliproxy host uses certificate SSH. Every `cliproxy` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). `cliproxy status` reads the running image through a status certificate; if it cannot be signed, status reports the image as unavailable and still runs its HTTPS checks. `cliproxy open`, `cliproxy login` and `cliproxy deploy --local` sign an operator certificate, so re-authenticating a provider needs the store unsealed, `infra login` and a Touch ID. If the certificate cannot be signed, those commands stop.
