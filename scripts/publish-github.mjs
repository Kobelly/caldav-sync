#!/usr/bin/env node
/**
 * Build AppImage (if needed) and publish a GitHub Release.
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
const latestYml = join(root, 'release', 'latest-linux.yml')
const blockMapPath = `${assetPath}.blockmap`
const skipBuild = process.argv.includes('--skip-build')
const repo = 'Kobelly/caldav-sync'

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

function runCapture(cmd, args) {
  return spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8'
  })
}

/** Commits since the previous version tag (or a short recent log). */
function changelogNotes() {
  runCapture('git', ['fetch', 'origin', '--tags', '--quiet'])
  const tags = runCapture('git', ['tag', '--list', 'v*', '--sort=-v:refname'])
  const list = (tags.stdout || '')
    .split('\n')
    .map((t) => t.trim())
    .filter(Boolean)
  // Prefer the latest tag that is not this release (tag may already exist on edit).
  const prev = list.find((t) => t !== tag)

  const range = prev ? `${prev}..HEAD` : 'HEAD~15..HEAD'
  const log = runCapture('git', ['log', range, '--pretty=format:- %s', '--no-merges'])
  const lines = (log.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

  const unique = [...new Set(lines)]
  if (unique.length === 0) {
    return `- CalDAV Sync ${version}`
  }
  return unique.join('\n')
}

function buildReleaseNotes() {
  const changes = changelogNotes()
  return `## What's new

${changes}

## Downloads

- \`${assetName}\`
- \`${assetName}.sha256\`
- \`latest-linux.yml\` (in-app updater)
`
}

if (!skipBuild) {
  console.log('→ typecheck + AppImage build')
  run('npm', ['run', 'release'])
}

if (!existsSync(assetPath)) {
  console.error(`Missing AppImage: ${assetPath}`)
  process.exit(1)
}
if (!existsSync(latestYml)) {
  console.error(`Missing electron-updater manifest: ${latestYml}`)
  process.exit(1)
}

const buf = readFileSync(assetPath)
const sha = createHash('sha256').update(buf).digest('hex')
writeFileSync(shaPath, `${sha}  ${assetName}\n`)
console.log(`→ sha256 ${sha}`)

const uploadPaths = [assetPath, shaPath, latestYml]
if (existsSync(blockMapPath)) uploadPaths.push(blockMapPath)

const notes = buildReleaseNotes()
console.log('→ release notes:\n' + notes)

const existing = spawnSync('gh', ['release', 'view', tag, '-R', repo], {
  encoding: 'utf8'
})

if (existing.status === 0) {
  console.log(`→ updating existing release ${tag}`)
  run('gh', ['release', 'upload', tag, ...uploadPaths, '-R', repo, '--clobber'])
  run('gh', ['release', 'edit', tag, '-R', repo, '--notes', notes])
} else {
  console.log(`→ creating release ${tag}`)
  run('gh', [
    'release',
    'create',
    tag,
    ...uploadPaths,
    '-R',
    repo,
    '--title',
    `CalDAV Sync ${version}`,
    '--notes',
    notes
  ])
}

console.log(`✓ published https://github.com/${repo}/releases/tag/${tag}`)
