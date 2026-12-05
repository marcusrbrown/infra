---
'@marcusrbrown/infra': patch
---

The package now ships the Swift source for a small Touch ID helper (`native/touchid-helper/main.swift`). It is groundwork for `infra login` and no command uses it yet. When a later release needs it, the CLI compiles it on first use with the Xcode Command Line Tools, signs it ad hoc and caches it under `~/.local/share/infra/touchid-helper/`. The helper keeps a session in the macOS Keychain, releases it only after Touch ID, and refuses without any prompt in an SSH session, with the screen locked or with no sensor.
