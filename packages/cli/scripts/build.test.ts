/**
 * Build script integration tests.
 *
 * These tests run the real Bun.build and assert the dist/ outputs.
 * They are intentionally slow (real bundler invocation) — each test
 * gets a generous timeout.
 *
 * NOTE: We invoke the build script as a subprocess (Bun.spawn) rather than
 * importing the build() function directly. This avoids a Bun 1.3.x test-runner
 * quirk where importing a module that calls Bun.build() causes the test runner
 * to attempt to resolve the build entrypoints as part of its own module graph,
 * producing spurious "Could not resolve" errors even though the files exist.
 * Running the build as a subprocess sidesteps this entirely.
 */

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'bun:test'

import {resolveHelperSourcePath, UNDER_BUN_TEST_ENV} from '../src/lib/auth/helper'

// ── Paths ─────────────────────────────────────────────────────────────────────

const pkgDir = resolve(import.meta.dir, '..')
const distDir = join(pkgDir, 'dist')
const srcDir = join(pkgDir, 'src')

// ── Setup / teardown ──────────────────────────────────────────────────────────

beforeAll(async () => {
  // Run the build script as a subprocess to avoid Bun test-runner module-graph
  // resolution quirks when Bun.build() is called inside an imported module.
  const proc = Bun.spawn(['bun', 'run', 'scripts/build.ts'], {
    cwd: pkgDir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const exitCode = await proc.exited
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text()
    const stdout = await new Response(proc.stdout).text()
    throw new Error(`Build failed (exit ${exitCode}):\n${stdout}\n${stderr}`)
  }
}, 60_000)

afterAll(() => {
  // Leave dist/ in place — it's gitignored build output.
  // Cleaning here would break incremental dev workflows.
})

// ── Happy path ────────────────────────────────────────────────────────────────

describe('dist/cli.js', () => {
  it('exists', () => {
    expect(existsSync(join(distDir, 'cli.js'))).toBe(true)
  })

  it('starts with the bun shebang', async () => {
    const text = await Bun.file(join(distDir, 'cli.js')).text()
    expect(text.startsWith('#!/usr/bin/env bun')).toBe(true)
  })

  it('is executable', () => {
    const mode = statSync(join(distDir, 'cli.js')).mode
    // At least one of owner/group/other exec bits must be set
    expect(mode & 0o111).toBeGreaterThan(0)
  })
})

describe('known_hosts asset', () => {
  it('is present in dist/', () => {
    // Bun emits the asset with a content-hash suffix (e.g. known_hosts-<hash>.)
    // OR the explicit fallback copies it to dist/resources/known_hosts.
    // Either way, at least one of these must exist.
    const distFiles = Array.from(new Bun.Glob('**/*known_hosts*').scanSync({cwd: distDir, absolute: true}))
    expect(distFiles.length).toBeGreaterThan(0)
  })

  it('is byte-equal to src/resources/known_hosts', async () => {
    // Find the emitted asset in dist/
    const distFiles = Array.from(new Bun.Glob('**/*known_hosts*').scanSync({cwd: distDir, absolute: true}))
    expect(distFiles.length).toBeGreaterThan(0)

    const srcAsset = join(srcDir, 'resources', 'known_hosts')
    const srcBytes = await Bun.file(srcAsset).arrayBuffer()

    // All emitted copies must be byte-equal to the source asset
    for (const distFile of distFiles) {
      const distBytes = await Bun.file(distFile).arrayBuffer()
      expect(new Uint8Array(distBytes)).toEqual(new Uint8Array(srcBytes))
    }
  })

  // The built CLI carries the shipped CERT_HOSTS, and a host whose flag is on never reads the pinned file until a session
  // exists, so the shipped build proves nothing about the asset once a flag flips. The test therefore runs a copy of
  // `dist/` whose flag literal is set all-false (the static path, which reads the pins first and then runs `ssh`), with a
  // stub `ssh` that records its arguments. Nothing else in the bundle changes: the asset path, its hashed name and the
  // resolver are the shipped ones. The copy sits beside `dist/` so the external dependencies still resolve and the
  // walk-up from the bundle finds the same (absent) checkout layout as the real one.
  it('resolves the packaged known_hosts asset when the built CLI runs from a foreign working directory', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'infra-cli-built-'))
    const staticDist = join(pkgDir, `dist-static-flags-${process.pid}`)
    const home = join(sandbox, 'home')
    const stubDir = join(sandbox, 'bin')
    const sshLog = join(sandbox, 'ssh-argv.log')
    const cwd = join(sandbox, 'elsewhere')
    for (const dir of [home, stubDir, cwd]) mkdirSync(dir, {recursive: true})

    try {
      cpSync(distDir, staticDist, {recursive: true})
      const bundlePath = join(staticDist, 'cli.js')
      const bundle = readFileSync(bundlePath, 'utf8')
      const literal = /var CERT_HOSTS = \{[^}]*\};/
      expect(bundle.match(new RegExp(literal.source, 'g')), 'the bundle holds one CERT_HOSTS literal').toHaveLength(1)
      const allOff = bundle.replace(literal, match => match.replaceAll(': true', ': false'))
      expect(allOff).not.toMatch(/var CERT_HOSTS = \{[^}]*: true/)
      writeFileSync(bundlePath, allOff)

      // `ssh` as the static path runs it: record the arguments, then fail like an unreachable host.
      const stub = join(stubDir, 'ssh')
      writeFileSync(stub, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg" >> '${sshLog}'; done\nexit 255\n`)
      chmodSync(stub, 0o755)

      const proc = Bun.spawn([process.execPath, bundlePath, 'gateway', 'status'], {
        cwd,
        // Minimal on purpose: no ambient credentials, tokens or agent. The marker keeps the Touch ID helper's fail-safe
        // on in the child.
        env: {
          PATH: `${stubDir}:/usr/bin:/bin`,
          HOME: home,
          [UNDER_BUN_TEST_ENV]: '1',
          NO_COLOR: '1',
          GATEWAY_HOST: 'localhost',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      const output = `${stdout}\n${stderr}`

      expect(output).not.toContain(
        'Pinned SSH known_hosts file not found; reinstall @marcusrbrown/infra or run from the repo checkout',
      )
      expect(output).toContain('SSH command failed')
      expect(exitCode).not.toBe(127)

      // The evidence: ssh was handed the packaged asset, from inside the copy of dist/, with host keys enforced.
      const argv = readFileSync(sshLog, 'utf8').split('\n')
      expect(argv).toContain('StrictHostKeyChecking=yes')
      const pinned = argv.find(arg => arg.startsWith('UserKnownHostsFile='))
      expect(pinned, 'ssh was given a UserKnownHostsFile').toBeDefined()
      const pinnedPath = (pinned ?? '').slice('UserKnownHostsFile='.length)
      expect(pinnedPath.startsWith(`${staticDist}/known_hosts`)).toBe(true)
      expect(existsSync(pinnedPath)).toBe(true)
      const packaged = new Uint8Array(readFileSync(pinnedPath))
      expect(packaged.length).toBeGreaterThan(0)
      expect(packaged).toEqual(new Uint8Array(readFileSync(join(srcDir, 'resources', 'known_hosts'))))
    } finally {
      rmSync(staticDist, {recursive: true, force: true})
      rmSync(sandbox, {recursive: true, force: true})
    }
  }, 60_000)
})

// ── Edge: inline/external split ───────────────────────────────────────────────

describe('dist/cli.js inline/external split', () => {
  let cliText: string

  beforeAll(async () => {
    cliText = await Bun.file(join(distDir, 'cli.js')).text()
  })

  it('does NOT contain @marcusrbrown/infra-shared import specifier', () => {
    // infra-shared must be inlined (no import/require specifier in the bundle).
    // Note: the inlined package.json JSON data contains the string as a devDependency
    // key — we check for an actual import/require call, not just any string occurrence.
    // Check for ESM `from "..."` or CJS `require("...")` import specifier.
    // Two separate checks to avoid overlapping quantifiers (regexp/no-super-linear-backtracking).
    expect(cliText).not.toMatch(/from ["']@marcusrbrown\/infra-shared/)
    expect(cliText).not.toMatch(/require\(["']@marcusrbrown\/infra-shared/)
  })

  it('retains external import specifiers for all 5 public deps', () => {
    // The 5 deps must appear as module specifiers (not inlined).
    // We check for their names in import statements / require calls.
    const externalDeps = ['@clack/prompts', '@goke/mcp', 'goke', 'string-dedent', 'zod'] as const
    for (const dep of externalDeps) {
      // Match: import ... from "dep" / import("dep") / require("dep")
      // Use a lenient check — just confirm the dep name appears as a quoted specifier.
      const escaped = dep.replaceAll('/', String.raw`\/`)
      const pattern = new RegExp(`["']${escaped}["']`)
      expect(pattern.test(cliText)).toBe(true)
    }
  })
})

// ── Edge: version display + import.meta.main ──────────────────────────────────

describe('dist/cli.js bundle integrity', () => {
  let cliText: string

  beforeAll(async () => {
    cliText = await Bun.file(join(distDir, 'cli.js')).text()
  })

  it('inlines the package version (JSON import)', async () => {
    // The package.json version is imported with {type:'json'} and should be
    // inlined as a literal string in the bundle.
    const pkgJson = (await Bun.file(join(pkgDir, 'package.json')).json()) as {version: string}
    expect(cliText).toContain(pkgJson.version)
  })

  it('entry code is present (import.meta.main guard inlined by Bun)', () => {
    // Bun evaluates `if (import.meta.main)` at build time for the entry point
    // (always true) and inlines the body directly — the guard itself is removed.
    // Assert the CLI entry code is present in the bundle instead.
    expect(cliText).toContain('cli.parse(process.argv')
    expect(cliText).toContain('cli.runMatchedCommand()')
  })
})

// ── Touch ID helper source ────────────────────────────────────────────────────

describe('Touch ID helper source', () => {
  const sourceRel = join('native', 'touchid-helper', 'main.swift')

  it('is listed in package.json files', async () => {
    const pkgJson = (await Bun.file(join(pkgDir, 'package.json')).json()) as {files: string[]}
    expect(pkgJson.files).toContain('native/touchid-helper/main.swift')
  })

  it('is found by the built CLI layout, beside dist/ and not inside it', () => {
    // dist/cli.js runs with import.meta.dir === dist/.
    expect(resolveHelperSourcePath(distDir)).toBe(join(pkgDir, sourceRel))
  })

  it('is in the packed tarball, with no other source file besides peers.ts', async () => {
    const proc = Bun.spawn(['bun', 'pm', 'pack', '--dry-run', '--ignore-scripts'], {
      cwd: pkgDir,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode).toBe(0)
    const packed = `${stdout}\n${stderr}`
    expect(packed).toContain('native/touchid-helper/main.swift')
    const sources = [...packed.matchAll(/packed\s+\S+\s+(src\/\S+)/g)].map(match => match[1])
    expect(sources).toEqual(['src/commands/vpn/peers.ts'])
  }, 30_000)
})
