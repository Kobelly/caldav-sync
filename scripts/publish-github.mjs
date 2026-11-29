#!/usr/bin/env node
/**
 * Build AppImage (if needed) and publish a GitHub Release for CachyOS / GitHub installs.
 *
 * Usage:
 *   npm run publish:github
 *   npm run publish:github -- --skip-build
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version
const tag = `v${version}`
const assetName = `caldav-sync-${version}-x86_64.AppImage`
const assetPath = join(root, 'release', assetName)
const shaPath = `${assetPath}.sha256`
const skipBuild = process.argv.includes('--skip-build')

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    encoding: 'utf8',
    ...opts
  })
  if (res.status !== 0) {
    process.exit(res.status || 1)
  }
  return res
}

if (!skipBuild) {
  console.log('→ typecheck + AppImage build')
  run('npm', ['run', 'release'])
}

if (!existsSync(assetPath)) {
  console.error(`Missing AppImage: ${assetPath}`)
  process.exit(1)
}

const buf = readFileSync(assetPath)
const sha = createHash('sha256').update(buf).digest('hex')
writeFileSync(shaPath, `${sha}  ${assetName}\n`)
console.log(`→ sha256 ${sha}`)

const notes = `CalDAV Sync ${version}

## Install (CachyOS)

**Recommended (GitHub update checks):** Package Installer → AppImage → **From GitHub…** →
\`https://github.com/Kobelly/caldav-sync\`

Dragging a downloaded \`.AppImage\` onto the AppImage page installs it locally, but
CachyOS Package Installer only tracks updates when the app was added via **From GitHub…**.

## Assets
- \`${assetName}\`
- \`${assetName}.sha256\`
`

const existing = spawnSync('gh', ['release', 'view', tag, '-R', 'Kobelly/caldav-sync'], {
  encoding: 'utf8'
})

if (existing.status === 0) {
  console.log(`→ updating existing release ${tag}`)
  run('gh', [
    'release',
    'upload',
    tag,
    assetPath,
    shaPath,
    '-R',
    'Kobelly/caldav-sync',
    '--clobber'
  ])
} else {
  console.log(`→ creating release ${tag}`)
  run('gh', [
    'release',
    'create',
    tag,
    assetPath,
    shaPath,
    '-R',
    'Kobelly/caldav-sync',
    '--title',
    `CalDAV Sync ${version}`,
    '--notes',
    notes
  ])
}

console.log(`✓ published https://github.com/Kobelly/caldav-sync/releases/tag/${tag}`)
console.log(`CachyOS: From GitHub… → https://github.com/Kobelly/caldav-sync`)
