#!/usr/bin/env node
// Validate local Markdown links and heading anchors in the repository docs.
// External URLs are intentionally skipped so CI stays deterministic/offline.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultFiles = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md']

function stripFencedBlocks(markdown) {
  return markdown
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
}

function stripCode(markdown) {
  return stripFencedBlocks(markdown).replace(/`[^`\n]*`/g, '')
}

function slugify(heading) {
  let out = ''
  for (const char of heading.trim().toLowerCase()) {
    if (char === ' ' || char === '-' || char === '_' || char === '\ufe0f') out += char
    else if (/[\p{L}\p{N}]/u.test(char)) out += char
  }
  return out.replace(/ /g, '-')
}

function anchorsFor(markdown) {
  const anchors = new Set()
  const counts = new Map()
  for (const line of stripFencedBlocks(markdown).split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.*)$/.exec(line)
    if (!match) continue
    const heading = match[1].replace(/\s+#+\s*$/, '').trim()
    const base = slugify(heading)
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    anchors.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return anchors
}

function extractLinks(markdown) {
  const links = []
  const pattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  for (const match of stripCode(markdown).matchAll(pattern)) {
    links.push(match[1].replace(/^<|>$/g, ''))
  }
  return links
}

function decodeTarget(target) {
  try {
    return decodeURIComponent(target)
  } catch {
    return target
  }
}

const files = process.argv.slice(2).length > 0 ? process.argv.slice(2) : defaultFiles
const anchorCache = new Map()
const errors = []
let checkedLinks = 0

for (const file of files) {
  const absolute = resolve(root, file)
  if (!existsSync(absolute)) {
    errors.push(`${file}: file not found`)
    continue
  }
  const markdown = readFileSync(absolute, 'utf8')
  const ownAnchors = anchorsFor(markdown)
  anchorCache.set(absolute, ownAnchors)

  for (const rawTarget of extractLinks(markdown)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(rawTarget)) continue // external/mailto
    checkedLinks += 1
    const target = decodeTarget(rawTarget)
    const hashIndex = target.indexOf('#')
    const pathPart = hashIndex >= 0 ? target.slice(0, hashIndex) : target
    const anchor = hashIndex >= 0 ? target.slice(hashIndex + 1) : ''
    if (!pathPart && !anchor) continue

    const targetPath = pathPart ? resolve(dirname(absolute), pathPart) : absolute
    if (!existsSync(targetPath)) {
      errors.push(`${file}: broken link "${rawTarget}" (missing ${relative(root, targetPath)})`)
      continue
    }
    if (anchor && ['.md', '.markdown'].includes(extname(targetPath).toLowerCase())) {
      if (!statSync(targetPath).isFile()) continue
      let anchors = anchorCache.get(targetPath)
      if (!anchors) {
        anchors = anchorsFor(readFileSync(targetPath, 'utf8'))
        anchorCache.set(targetPath, anchors)
      }
      if (!anchors.has(anchor)) {
        errors.push(`${relative(root, targetPath)}: missing anchor "#${anchor}" (linked from ${file})`)
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`Documentation check failed with ${errors.length} issue(s):`)
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}
console.log(`Documentation check passed: ${files.length} files, ${checkedLinks} local links/anchors checked.`)
