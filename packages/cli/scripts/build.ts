#!/usr/bin/env bun

/**
 * Build script for @marcusrbrown/infra CLI.
 *
 * Bundles packages/cli into dist/ with:
 * - The public runtime deps kept EXTERNAL (resolved from node_modules at runtime)
 * - The private @marcusrbrown/infra-shared INLINED into the bundle
 * - known_hosts file-asset copied into dist/ by Bun's asset loader
 * - Shebang + executable bit on dist/cli.js (Bun sets these automatically)
 * - The Touch ID helper's Swift source is verified present and listed in package.json `files`
 *
 * Style mirrors apps/keeweb/src/build.ts.
 */

import {chmodSync, existsSync, mkdirSync, rmSync} from 'node:fs'
import {join, resolve} from 'node:path'

// ── Paths ─────────────────────────────────────────────────────────────────────

const pkgDir = resolve(import.meta.dir, '..')
const srcDir = join(pkgDir, 'src')
const distDir = join(pkgDir, 'dist')

// ── ANSI helpers ──────────────────────────────────────────────────────────────

const ANSI = {
  blue: '\u001B[1;34m',
  green: '\u001B[1;32m',
  red: '\u001B[1;31m',
  reset: '\u001B[0m',
}

function logStep(message: string): void {
  console.log(`${ANSI.blue}==>${ANSI.reset} ${message}`)
}

function logSuccess(message: string): void {
  console.log(`${ANSI.green}✓${ANSI.reset} ${message}`)
}

function logError(message: string): void {
  console.error(`${ANSI.red}ERROR:${ANSI.reset} ${message}`)
}

// ── External deps (kept as runtime imports in the bundle) ─────────────────────

const EXTERNAL_DEPS = ['@clack/prompts', '@goke/mcp', 'goke', 'string-dedent', 'zod'] as const

// ── Shipped native source ─────────────────────────────────────────────────────

/** Package-relative path of the Swift source for the Touch ID helper. Not bundled: it ships as a file. */
const HELPER_SOURCE = 'native/touchid-helper/main.swift'

// ── Build ─────────────────────────────────────────────────────────────────────

export async function build(): Promise<void> {
  // 1. Clean dist/
  logStep('Cleaning dist/')
  if (existsSync(distDir)) {
    rmSync(distDir, {recursive: true, force: true})
  }
  mkdirSync(distDir, {recursive: true})

  // 2. Run Bun.build — only the CLI bin entrypoint.
  // The ./vpn/peers export ships as raw source (src/commands/vpn/peers.ts),
  // so it does not need a dist artifact.
  logStep('Bundling CLI entrypoint')
  const result = await Bun.build({
    entrypoints: [join(srcDir, 'cli.ts')],
    outdir: distDir,
    target: 'bun',
    format: 'esm',
    external: [...EXTERNAL_DEPS],
    // With a single entrypoint at src/cli.ts, the output lands at:
    //   dist/cli.js
    // The known_hosts file-asset is auto-copied to dist/ with a content-hash
    // suffix (e.g. known_hosts-<hash>.) and the path constant in the bundle
    // is rewritten to the dist-relative path.
  })

  if (!result.success) {
    for (const log of result.logs) {
      logError(String(log))
    }
    throw new Error('Bun.build failed — see logs above')
  }

  logSuccess(`Bundled ${result.outputs.length} output(s)`)

  // 3. Verify expected output exists
  const cliBin = join(distDir, 'cli.js')

  if (!existsSync(cliBin)) {
    throw new Error(`Expected output missing: ${cliBin}`)
  }

  // 4. Shebang + exec bit
  // Bun automatically copies the shebang from src/cli.ts (which starts with
  // #!/usr/bin/env bun) and sets the executable bit on the output. We verify
  // and enforce both as a safety net.
  const cliBinText = await Bun.file(cliBin).text()
  if (!cliBinText.startsWith('#!/usr/bin/env bun')) {
    logStep('Prepending shebang to dist/cli.js')
    await Bun.write(cliBin, `#!/usr/bin/env bun\n${cliBinText}`)
  }
  chmodSync(cliBin, 0o755)
  logSuccess('dist/cli.js: shebang present, executable bit set')

  // 5. Verify known_hosts asset landed in dist/
  // Bun copies the file-asset (imported with {type:'file'}) to outdir and
  // rewrites the path constant in the bundle. The emitted filename includes a
  // content-hash suffix (e.g. known_hosts-<hash>.).
  const assetFiles = result.outputs.filter(o => o.kind === 'asset')
  if (assetFiles.length === 0) {
    throw new Error('known_hosts file-asset was not emitted by bun build — the bundle would fail-closed at runtime')
  }
  for (const asset of assetFiles) {
    logSuccess(`Asset emitted: ${asset.path}`)
  }

  // 6. Verify the Touch ID helper source ships
  // The helper is compiled on the operator's Mac on first use, so the published package must carry its source.
  // It sits beside dist/ (not inside it) and package.json `files` lists it; dist/cli.js finds it at ../native/....
  const helperSource = join(pkgDir, HELPER_SOURCE)
  if (!existsSync(helperSource) || (await Bun.file(helperSource).text()).trim() === '') {
    throw new Error(`Touch ID helper source missing or empty: ${helperSource}`)
  }
  const pkg = (await Bun.file(join(pkgDir, 'package.json')).json()) as {files?: string[]}
  if (!pkg.files?.includes(HELPER_SOURCE)) {
    throw new Error(`package.json "files" must list ${HELPER_SOURCE}, or the published CLI cannot build the helper`)
  }
  logSuccess(`${HELPER_SOURCE}: present and listed in package.json files`)

  logSuccess(`Build complete → ${distDir}`)
}

// ── Entry guard ───────────────────────────────────────────────────────────────

if (import.meta.main) {
  build().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    logError(message)
    process.exit(1)
  })
}
