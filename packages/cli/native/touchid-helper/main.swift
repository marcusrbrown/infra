// infra-touchid-helper: Touch ID gated Keychain session store for the `infra` CLI.
//
//   infra-touchid-helper store                        token on stdin; replaces this build's item
//   infra-touchid-helper release --reason "<text>"    Touch ID, then the token on stdout (no newline)
//   infra-touchid-helper confirm --reason "<text>"    Touch ID only; releases nothing
//   infra-touchid-helper clear                        deletes this build's item (idempotent)
//
// The item is a legacy (file-based) generic password whose ACL trusts only this binary, so any other
// reader gets the system's keychain dialog instead of the value.
//
// Build identity: with ad-hoc signing the ACL identity is the binary's cdhash, so a rebuilt helper cannot read,
// replace or delete the item an earlier build stored. The item name therefore carries a hash of this very
// executable. A rebuilt helper starts with no session (the operator logs in again) and never touches the old
// build's item. Orphaned items hold only tokens that expire within the operator token's max TTL.
//
// Presence: `release` and `confirm` run the Touch ID policy with the caller's reason, which is mandatory and
// is the text the operator reads on the prompt. There is no password fallback. Before any prompt the helper
// refuses, with no prompt shown, when the caller's security session has no graphic access (an SSH session
// into the Mac is such a caller, and without this check it can raise a prompt on the local screen), when the
// screen is locked, or when there is no usable sensor.
//
// Test builds define a compile-time flag that adds a verdict, keychain and session override so the keychain
// and refusal logic can run headless in a temporary keychain. Everything the flag adds sits in guarded
// regions that no production build compiles; a test in the CLI package checks both the source layout and the
// built production binary.
import CoreGraphics
import CryptoKit
import Foundation
import LocalAuthentication
import Security

let itemAccount = "operator"

// Distinct exit codes so the CLI can tell a denial from "no sensor" without parsing text.
enum Failure: Int32 {
  case usage = 2
  case denied = 10  // failed biometric match
  case cancelled = 11  // user, app or system cancel
  case noBiometry = 12  // no sensor, not enrolled, or locked out
  case noGUI = 13  // caller has no graphic access (ssh session, launchd daemon)
  case screenLocked = 14
  case other = 19
  case notFound = 20
  case keychain = 21
  case notTrusted = 22  // item exists but this binary is not in its ACL

  var label: String {
    switch self {
    case .usage: return "usage"
    case .denied: return "denied"
    case .cancelled: return "cancelled"
    case .noBiometry: return "no-biometry"
    case .noGUI: return "no-gui-session"
    case .screenLocked: return "screen-locked"
    case .other: return "error"
    case .notFound: return "not-found"
    case .keychain: return "keychain-error"
    case .notTrusted: return "not-trusted"
    }
  }
}

func fail(_ failure: Failure, _ message: String) -> Never {
  FileHandle.standardError.write(Data("infra-touchid-helper: \(failure.label): \(message)\n".utf8))
  exit(failure.rawValue)
}

// -- arguments ---------------------------------------------------------------------------------------
struct Request {
  let verb: String
  let reason: String?
}

// The reason is what the operator reads on the prompt. Strip control and format characters (no spoofed
// extra lines, no bidirectional tricks) and cap the length; the caller names the command and target, never
// a secret.
func sanitizedReason(_ raw: String) -> String {
  let kept = raw.unicodeScalars.filter {
    $0.properties.generalCategory != .control && $0.properties.generalCategory != .format
  }
  let text = String(String.UnicodeScalarView(kept)).trimmingCharacters(in: .whitespaces)
  return String(text.prefix(160)).trimmingCharacters(in: .whitespaces)
}

func parseArguments() -> Request {
  let arguments = Array(CommandLine.arguments.dropFirst())
  guard let verb = arguments.first else {
    fail(.usage, "verb required: store | release | confirm | clear")
  }
  let rest = Array(arguments.dropFirst())
  switch verb {
  case "store", "clear":
    if !rest.isEmpty { fail(.usage, "\(verb) takes no arguments") }
    return Request(verb: verb, reason: nil)
  case "release", "confirm":
    guard rest.count == 2, rest[0] == "--reason" else {
      fail(.usage, "\(verb) requires exactly --reason \"<text>\"")
    }
    let reason = sanitizedReason(rest[1])
    if reason.isEmpty { fail(.usage, "--reason is empty") }
    return Request(verb: verb, reason: reason)
  #if INFRA_TEST_HOOKS
    case "preflight":
      if !rest.isEmpty { fail(.usage, "preflight takes no arguments") }
      return Request(verb: verb, reason: nil)
  #endif
  default:
    fail(.usage, "unknown verb \(verb)")
  }
}

// -- keychain ----------------------------------------------------------------------------------------
// The item name carries a hash of this executable. See the build identity note at the top.
func itemService() -> String {
  guard let url = Bundle.main.executableURL, let data = try? Data(contentsOf: url) else {
    fail(.other, "cannot read this executable to name the keychain item")
  }
  let digest = SHA256.hash(data: data)
  return "infra-session-" + digest.prefix(8).map { String(format: "%02x", $0) }.joined()
}

// nil means the user's default search list. A test build takes explicit temporary keychain files instead, colon
// separated, so it can hold the same item name in two keychains.
func selectedKeychains() -> [SecKeychain]? {
  #if INFRA_TEST_HOOKS
    // A test build never touches the login keychain: it needs explicit temporary keychain files.
    guard let paths = ProcessInfo.processInfo.environment["INFRA_TEST_KEYCHAIN"], !paths.isEmpty else {
      fail(.usage, "test build: set INFRA_TEST_KEYCHAIN to a temporary keychain file")
    }
    return paths.split(separator: ":").map { path in
      var keychain: SecKeychain?
      let status = SecKeychainOpen(String(path), &keychain)
      guard status == errSecSuccess, let keychain else { fail(.keychain, "cannot open keychain (\(status))") }
      return keychain
    }
  #else
    return nil
  #endif
}

func baseQuery(_ keychains: [SecKeychain]?) -> [String: Any] {
  var query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: itemService(),
    kSecAttrAccount as String: itemAccount,
  ]
  if let keychains { query[kSecMatchSearchList as String] = keychains }
  return query
}

func makeAccess() -> SecAccess {
  // A nil path means "the calling application", i.e. this binary, and only this binary.
  var trusted: SecTrustedApplication?
  guard SecTrustedApplicationCreateFromPath(nil, &trusted) == errSecSuccess, let trusted else {
    fail(.keychain, "cannot describe this binary for the ACL")
  }
  var access: SecAccess?
  guard SecAccessCreate("infra session" as CFString, [trusted] as CFArray, &access) == errSecSuccess, let access else {
    fail(.keychain, "cannot create the ACL")
  }
  return access
}

func removeItem(_ keychains: [SecKeychain]?) -> OSStatus {
  SecItemDelete(baseQuery(keychains) as CFDictionary)
}

func failWriteIfForced() {
  #if INFRA_TEST_HOOKS
    if (ProcessInfo.processInfo.environment["INFRA_TEST_FAIL_WRITE"] ?? "").isEmpty { return }
    fail(.keychain, "test build: write forced to fail")
  #endif
}

// Replaces this build's session without ever removing the old one first. An interrupted or failed write must
// leave the old session readable, because `SessionStore.save` promises that a failed save keeps it.
//   - No item matches: one is added with an ACL that trusts only this binary.
//   - Exactly one item matches: its ACL is inspected, and the write goes to that very item through the reference
//     that was inspected, never through a second search. If the item has gone by then, nothing is written and
//     nothing is added. The write passes the new value and nothing else, so the ACL is neither rebuilt nor widened.
//   - More than one item matches (the same name in several keychains of the search list), or the one that matches
//     does not trust exactly this build: refuse as not trusted and change nothing.
func storeToken(_ token: Data) {
  let keychains = selectedKeychains()
  var query = baseQuery(keychains)
  query[kSecReturnRef as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitAll
  var result: CFTypeRef?
  switch SecItemCopyMatching(query as CFDictionary, &result) {
  case errSecItemNotFound:
    addToken(token, keychains)
  case errSecSuccess:
    guard let matches = result as? [AnyObject] else { fail(.keychain, "unexpected result type") }
    if matches.count != 1 {
      fail(.notTrusted, "\(matches.count) items match this build's name; none was changed")
    }
        updateToken(token, in: matches[0] as! SecKeychainItem)
  case let status:
    fail(.keychain, "SecItemCopyMatching failed (\(status))")
  }
}

func updateToken(_ token: Data, in item: SecKeychainItem) {
  // The system lets any app write an item's value (the default "encrypt" entry is open), so trust is checked
  // here, from the ACL, before anything is written. No prompt, and the value is never read.
  if !itemTrustsOnlyThisBuild(item) {
    fail(.notTrusted, "the existing item does not trust exactly this build and was not changed")
  }
  #if INFRA_TEST_HOOKS
    // Simulates the item going away between the inspection and the write.
    if !(ProcessInfo.processInfo.environment["INFRA_TEST_REMOVE_BEFORE_WRITE"] ?? "").isEmpty {
      _ = SecItemDelete([kSecValueRef as String: item] as CFDictionary)
    }
  #endif
  failWriteIfForced()
  let status = token.withUnsafeBytes { SecKeychainItemModifyAttributesAndData(item, nil, UInt32(token.count), $0.baseAddress) }
  switch status {
  case errSecSuccess: return
  case errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled:
    fail(.notTrusted, "the existing item is not trusted by this build and was not changed (\(status))")
  default:
    // Includes an item that disappeared after the inspection. Never falls back to an add.
    fail(.keychain, "the inspected item could not be updated (\(status)); nothing was written")
  }
}

func addToken(_ token: Data, _ keychains: [SecKeychain]?) {
  var query = baseQuery(keychains)
  query[kSecMatchSearchList as String] = nil
  query[kSecValueData as String] = token
  query[kSecAttrAccess as String] = makeAccess()
  query[kSecAttrLabel as String] = "infra operator session"
  if let keychain = keychains?.first { query[kSecUseKeychain as String] = keychain }
  failWriteIfForced()
  let status = SecItemAdd(query as CFDictionary, nil)
  guard status == errSecSuccess else { fail(.keychain, "SecItemAdd failed (\(status))") }
}

// True only when the item's decrypt ACL lists exactly one trusted application and it is this binary. An item that
// trusts anyone else (or anyone at all, `nil`), or that cannot be inspected, is not ours to update.
func itemTrustsOnlyThisBuild(_ item: SecKeychainItem) -> Bool {
  var access: SecAccess?
  guard SecKeychainItemCopyAccess(item, &access) == errSecSuccess, let access else { return false }
  guard let acls = SecAccessCopyMatchingACLList(access, kSecACLAuthorizationDecrypt) as? [SecACL],
    !acls.isEmpty
  else { return false }
  var mine: SecTrustedApplication?
  guard SecTrustedApplicationCreateFromPath(nil, &mine) == errSecSuccess, let mine else { return false }
  var myData: CFData?
  guard SecTrustedApplicationCopyData(mine, &myData) == errSecSuccess, let myData else { return false }
  for acl in acls {
    var applications: CFArray?
    var description: CFString?
    var selector = SecKeychainPromptSelector()
    guard SecACLCopyContents(acl, &applications, &description, &selector) == errSecSuccess,
      let list = applications as? [SecTrustedApplication], list.count == 1
    else { return false }
    var data: CFData?
    guard SecTrustedApplicationCopyData(list[0], &data) == errSecSuccess, let data, (data as Data) == (myData as Data)
    else { return false }
  }
  return true
}

// Attributes only: needs no ACL approval and never decrypts the value.
func itemExists(_ keychain: [SecKeychain]?) -> Bool {
  var query = baseQuery(keychain)
  query[kSecReturnAttributes as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitOne
  var result: CFTypeRef?
  switch SecItemCopyMatching(query as CFDictionary, &result) {
  case errSecSuccess: return true
  case errSecItemNotFound: return false
  case let status: fail(.keychain, "SecItemCopyMatching failed (\(status))")
  }
}

// Lets `release` stop before the prompt when there is nothing to release.
func requireStoredItem() {
  if !itemExists(selectedKeychains()) { fail(.notFound, "no session stored for this build; log in again") }
}

func readToken() -> Data {
  var query = baseQuery(selectedKeychains())
  query[kSecReturnData as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitOne
  var result: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &result)
  switch status {
  case errSecSuccess:
    guard let data = result as? Data else { fail(.keychain, "unexpected result type") }
    return data
  case errSecItemNotFound:
    fail(.notFound, "no session stored for this build; log in again")
  case errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled:
    fail(.notTrusted, "this binary is not trusted by the item (\(status)); log in again")
  default:
    fail(.keychain, "SecItemCopyMatching failed (\(status))")
  }
}

// -- presence ----------------------------------------------------------------------------------------
// True only when the caller's own security session can show windows. An SSH session into the Mac has a
// session without graphic access, even though it can still reach the console user's window server and
// raise a prompt on the local screen.
func callerHasGraphicAccess() -> Bool {
  var sessionId: SecuritySessionId = 0
  var attributes: SessionAttributeBits = []
  guard SessionGetInfo(callerSecuritySession, &sessionId, &attributes) == errSecSuccess else { return false }
  return attributes.contains(.sessionHasGraphicAccess)
}

// Refusals that come before any prompt. Order matters only for the label the operator sees.
func realPreflight() -> Failure? {
  // Extra signal only: an interactive local shell never carries these. The graphic-access check below is
  // the one that decides.
  let environment = ProcessInfo.processInfo.environment
  for name in ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"] where !(environment[name] ?? "").isEmpty {
    return .noGUI
  }
  if !callerHasGraphicAccess() { return .noGUI }
  guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return .noGUI }
  if let onConsole = session["kCGSSessionOnConsoleKey"] as? Bool, !onConsole { return .noGUI }
  // Undocumented but long-stable key; present only while the screen is locked.
  if (session["CGSSessionScreenIsLocked"] as? Bool) == true || (session["CGSSessionScreenIsLocked"] as? Int) == 1 {
    return .screenLocked
  }
  var error: NSError?
  if !LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) { return .noBiometry }
  return nil
}

func requirePresenceAllowed() {
  #if INFRA_TEST_HOOKS
    // A forced result is enforced. Without one the real result is only reported, so the keychain tests can
    // run headless.
    if let forced = ProcessInfo.processInfo.environment["INFRA_TEST_PREFLIGHT"] {
      switch forced {
      case "ok": return
      case "no-gui-session": fail(.noGUI, "test build: forced")
      case "screen-locked": fail(.screenLocked, "test build: forced")
      case "no-biometry": fail(.noBiometry, "test build: forced")
      default: fail(.usage, "test build: INFRA_TEST_PREFLIGHT must be ok|no-gui-session|screen-locked|no-biometry")
      }
    }
    FileHandle.standardError.write(
      Data("infra-touchid-helper: test build, preflight=\(realPreflight()?.label ?? "ok")\n".utf8))
  #else
    if let problem = realPreflight() { fail(problem, "cannot ask for Touch ID here") }
  #endif
}

func map(_ error: Error?) -> (Failure, String) {
  guard let la = error as? LAError else { return (.other, error.map { "\($0)" } ?? "unknown") }
  switch la.code {
  case .authenticationFailed: return (.denied, "fingerprint did not match")
  case .userCancel, .appCancel, .systemCancel: return (.cancelled, "prompt dismissed")
  case .biometryNotAvailable, .biometryNotEnrolled, .biometryLockout: return (.noBiometry, "no usable biometry")
  case .notInteractive: return (.noGUI, "no interactive session")
  default: return (.other, "LocalAuthentication error \(la.code.rawValue)")
  }
}

func requireTouch(reason: String) {
  #if INFRA_TEST_HOOKS
    switch ProcessInfo.processInfo.environment["INFRA_TEST_AUTH"] {
    case "approve": return
    case "deny": fail(.denied, "test build: denied")
    case "cancel": fail(.cancelled, "test build: cancelled")
    default: fail(.usage, "test build: set INFRA_TEST_AUTH=approve|deny|cancel")
    }
  #else
    let context = LAContext()
    context.localizedFallbackTitle = ""  // no password fallback in v1
    let done = DispatchSemaphore(value: 0)
    var outcome: (Bool, Error?) = (false, nil)
    context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { ok, error in
      outcome = (ok, error)
      done.signal()
    }
    done.wait()
    if !outcome.0 {
      let (failure, message) = map(outcome.1)
      fail(failure, message)
    }
  #endif
}

// -- verbs -------------------------------------------------------------------------------------------
let request = parseArguments()

// The helper never shows the system keychain dialog: an untrusted build must fail closed, not prompt.
SecKeychainSetUserInteractionAllowed(false)

switch request.verb {
case "store":
  var input = FileHandle.standardInput.readDataToEndOfFile()
  if input.last == 0x0A { input.removeLast() }
  if input.isEmpty || input.count > 8192 { fail(.usage, "token on stdin must be 1 to 8192 bytes") }
  storeToken(input)
case "release":
  requirePresenceAllowed()
  requireStoredItem()  // nothing to release means no prompt
  requireTouch(reason: request.reason ?? "")
  FileHandle.standardOutput.write(readToken())
case "confirm":
  requirePresenceAllowed()
  requireTouch(reason: request.reason ?? "")
case "clear":
  let status = removeItem(selectedKeychains())
  if status != errSecSuccess && status != errSecItemNotFound { fail(.keychain, "SecItemDelete failed (\(status))") }
#if INFRA_TEST_HOOKS
  case "preflight":
    // Reports the real result and never prompts. Lets the session check be run for real in a test build.
    if let problem = realPreflight() { fail(problem, "preflight refused") }
#endif
default:
  fail(.usage, "unknown verb \(request.verb)")
}
