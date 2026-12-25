#!/usr/bin/env node
// Verify the npm package manifest and tarball contents before publishing:
// every export target must exist and be included in `npm pack`.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const errors = []

const exportsMap =
  typeof pkg.exports === 'string'
    ? { '.': pkg.exports }
    : pkg.exports && typeof pkg.exports === 'object'
      ? pkg.exports
      : {}

function targetOf(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    return value.import ?? value.default ?? value.types
  }
  return undefined
}

for (const [key, value] of Object.entries(exportsMap)) {
  const target = targetOf(value)
  if (!target) {
    errors.push(`exports["${key}"] has no resolvable target`)
    continue
  }
  const file = resolve(root, target.replace(/^\.\//, ''))
  if (!existsSync(file)) errors.push(`exports["${key}"] target does not exist: ${target}`)
}

let packed
try {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  packed = JSON.parse(output)
} catch (error) {
  console.error('Could not run npm pack --dry-run:', error.message)
  process.exit(1)
}

const files = new Set((packed[0]?.files ?? []).map((entry) => entry.path))
for (const entry of packed[0]?.files ?? []) {
  if (entry.path.startsWith('src/') && !entry.path.endsWith('.ts')) {
    errors.push(`unexpected non-TypeScript file packaged under src/: ${entry.path}`)
  }
}
for (const required of ['package.json', 'src/index.ts', 'src/tui.ts']) {
  if (!files.has(required)) errors.push(`tarball is missing ${required}`)
}
for (const [key, value] of Object.entries(exportsMap)) {
  const target = targetOf(value)
  if (target && target.startsWith('./src/')) {
    const packedPath = target.replace(/^\.\//, '')
    if (!files.has(packedPath)) {
      errors.push(`exports["${key}"] target is not in the tarball: ${target}`)
    }
  }
}
if (!files.has('src/utils/request-routing.ts') || !files.has('src/utils/litellm-status.ts')) {
  errors.push('tarball is missing new utility modules')
}

if (errors.length > 0) {
  console.error(`Package verification failed with ${errors.length} issue(s):`)
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}
console.log(
  `Package verification passed: ${pkg.name}@${pkg.version}, ${files.size} files, exports: ${Object.keys(exportsMap).join(', ')}.`,
)
