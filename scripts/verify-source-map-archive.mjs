#!/usr/bin/env node
// Release gate for the web source-map split.
//
// Verifies the two halves produced by `scripts/prepare-web-source-maps.mjs`:
//
//   1. The public `dist/` tree is leak-free: maps are valid v3 maps without
//      `sourcesContent`, sources are checkout/temp-independent, and no file
//      contains the checkout absolute path or a build-temp directory marker.
//   2. The archive staging directory (`source-map-archive/web/`) contains the
//      three release-critical scripts -- the homepage entry bundle, the
//      error-page lazy stack resolver chunk, and `sw.js` -- byte-identical to
//      the files in `dist/`, together with their COMPLETE maps (mappings and
//      original source body). Real TraceMap lookups prove the archived frames
//      resolve to build-time repository sources, lines, and columns, and that
//      the original source text is present in the archive.
//
// Exits non-zero (and prints every problem) when any requirement is unmet.
// CI runs this as the gate immediately before the
// "Archive web source maps and matching bundles" upload step.
//
// Usage:
//   node scripts/verify-source-map-archive.mjs [--dist <dir>] [--archive <dir>]
//                                             [--repo-root <dir>]

import { readFile, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  TraceMap,
  eachMapping,
  originalPositionFor,
  sourceContentFor
} from '@jridgewell/trace-mapping'
import {
  findEntryScript,
  findErrorStackChunk,
  findLeakInText,
  isTemporaryGeneratedSource,
  normalizeMapSource
} from '../src/lib/source-map-release.ts'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const defaultRepoRoot = resolve(scriptDir, '..')

function parseArgs(argv) {
  const args = {
    repoRoot: process.env.JUMBLE_REPO_ROOT ?? defaultRepoRoot,
    distDir: process.env.JUMBLE_DIST_DIR ?? join(defaultRepoRoot, 'dist'),
    archiveDir:
      process.env.JUMBLE_SOURCE_MAP_ARCHIVE_DIR ?? join(defaultRepoRoot, 'source-map-archive')
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`)
      i += 1
      return value
    }
    if (arg === '--repo-root' || arg.startsWith('--repo-root=')) {
      args.repoRoot = arg.includes('=') ? arg.split('=')[1] : next()
    } else if (arg === '--dist' || arg.startsWith('--dist=')) {
      args.distDir = arg.includes('=') ? arg.split('=')[1] : next()
    } else if (arg === '--archive' || arg.startsWith('--archive=')) {
      args.archiveDir = arg.includes('=') ? arg.split('=')[1] : next()
    } else if (arg === '-h' || arg === '--help') {
      args.help = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  args.repoRoot = resolve(args.repoRoot)
  args.distDir = resolve(args.distDir)
  args.archiveDir = resolve(args.archiveDir)
  args.archiveWebDir = join(args.archiveDir, 'web')
  return args
}

const toPosix = (path) => path.split(sep).join('/')

async function walkFiles(rootDir) {
  const entries = await readdir(rootDir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const absolute = join(rootDir, entry.name)
    if (entry.isDirectory()) files.push(...(await walkFiles(absolute)))
    else if (entry.isFile()) files.push(absolute)
  }
  return files
}

async function sha256(filePath) {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex')
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

/** Find one decoded mapping that lands on an application source with content. */
function findAppFrame(traceMap, mapJson, sourceSuffix) {
  let sample = null
  eachMapping(traceMap, (mapping) => {
    if (sample || mapping.originalLine === null || mapping.originalColumn === null) return
    const normalized = normalizeMapSource(mapping.source)
    if (!normalized.endsWith(sourceSuffix)) return
    const content = sourceContentFor(traceMap, mapping.source)
    if (typeof content === 'string' && content.length > 0) {
      sample = mapping
    }
  })
  return sample
}

function findAnyMappedFrame(traceMap, mapJson) {
  let sample = null
  eachMapping(traceMap, (mapping) => {
    if (sample || mapping.originalLine === null) return
    const content = sourceContentFor(traceMap, mapping.source)
    if (typeof content === 'string' && content.length > 0) sample = mapping
  })
  return sample
}

export async function verifySourceMapArchive(options) {
  const errors = []
  const notes = []
  const fail = (message) => errors.push(message)

  const { repoRoot, distDir, archiveWebDir } = options

  const distExists = await stat(distDir)
    .then((s) => s.isDirectory())
    .catch(() => false)
  if (!distExists) {
    return { ok: false, errors: [`dist directory not found: ${distDir}`], notes }
  }

  // ---- 1a. Every public map is sanitized and structurally valid ----------
  const distFiles = await walkFiles(distDir)
  const distMapFiles = distFiles.filter((file) => file.endsWith('.map')).sort()
  const publicMaps = []
  for (const mapFile of distMapFiles) {
    const rel = toPosix(relative(distDir, mapFile))
    let map
    try {
      map = await readJson(mapFile)
    } catch (error) {
      fail(`public map ${rel} is not valid JSON: ${error.message}`)
      continue
    }
    if (map.version !== 3 || typeof map.mappings !== 'string' || !Array.isArray(map.sources)) {
      fail(`public map ${rel} is not a valid version-3 source map`)
      continue
    }
    if (
      Array.isArray(map.sourcesContent) &&
      map.sourcesContent.some((c) => typeof c === 'string' && c.length > 0)
    ) {
      fail(`public map ${rel} still embeds sourcesContent (original source body must not ship)`)
    }
    for (const source of map.sources) {
      if (typeof source !== 'string') {
        fail(`public map ${rel} has a non-string source`)
      } else if (
        source.startsWith('/') ||
        source.startsWith('file:') ||
        isTemporaryGeneratedSource(source)
      ) {
        fail(`public map ${rel} carries a non-portable source: ${source}`)
      }
    }
    publicMaps.push({ relativePath: rel, map })
  }
  if (publicMaps.length === 0) fail('dist contains no source maps')

  // ---- 1b. No checkout path or temp marker anywhere in the public tree ---
  for (const file of distFiles) {
    const rel = toPosix(relative(distDir, file))
    const text = await readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    const leak = findLeakInText(text, repoRoot)
    if (leak) {
      fail(`public file ${rel} contains a ${leak.kind}: ${leak.match}`)
    }
  }

  // ---- 2. Identify the three release-critical scripts --------------------
  const html = await readFile(join(distDir, 'index.html'), 'utf8').catch(() => null)
  const entryRel = html ? findEntryScript(html) : null
  if (!entryRel) fail('could not find the homepage entry module script in dist/index.html')

  const errorChunkRel = findErrorStackChunk(publicMaps)
  if (!errorChunkRel)
    fail('could not find the error-page lazy resolve-error-stack chunk map in dist')

  const required = [
    { label: 'homepage entry script', rel: entryRel, sourceSuffix: 'src/main.tsx' },
    {
      label: 'error-page lazy script',
      rel: errorChunkRel,
      sourceSuffix: 'src/lib/resolve-error-stack.ts'
    },
    { label: 'service worker', rel: 'sw.js', sourceSuffix: null }
  ].filter((item) => item.rel)

  const archiveExists = await stat(archiveWebDir)
    .then((s) => s.isDirectory())
    .catch(() => false)
  if (!archiveExists) {
    fail(
      `archive staging directory not found: ${archiveWebDir} (run "npm run build" or prepare script)`
    )
  }

  // ---- 3. Byte-identical bundles + complete maps in the archive ----------
  for (const item of required) {
    const distBundlePath = join(distDir, item.rel)
    const archiveBundlePath = join(archiveWebDir, item.rel)
    const archiveMapPath = `${archiveBundlePath}.map`
    const publicMapPath = `${distBundlePath}.map`

    const distBundleExists = await stat(distBundlePath)
      .then((s) => s.isFile())
      .catch(() => false)
    if (!distBundleExists) {
      fail(`${item.label}: released bundle missing in dist: ${item.rel}`)
      continue
    }

    if (archiveExists) {
      const archiveBundleExists = await stat(archiveBundlePath)
        .then((s) => s.isFile())
        .catch(() => false)
      if (!archiveBundleExists) {
        fail(`${item.label}: archived bundle missing: source-map-archive/web/${item.rel}`)
      } else {
        const [distHash, archiveHash] = await Promise.all([
          sha256(distBundlePath),
          sha256(archiveBundlePath)
        ])
        if (distHash !== archiveHash) {
          fail(
            `${item.label}: archived ${item.rel} is not byte-identical to the released dist script ` +
              `(sha256 ${archiveHash} vs ${distHash})`
          )
        } else {
          notes.push(
            `${item.label} ${item.rel}: bundle byte-identical (sha256 ${distHash.slice(0, 12)})`
          )
        }
      }

      let archiveMap
      try {
        archiveMap = await readJson(archiveMapPath)
      } catch {
        fail(
          `${item.label}: complete archived map missing or unreadable: ` +
            `source-map-archive/web/${item.rel}.map`
        )
        continue
      }
      if (
        archiveMap.version !== 3 ||
        typeof archiveMap.mappings !== 'string' ||
        archiveMap.mappings.length === 0
      ) {
        fail(
          `${item.label}: archived ${item.rel}.map has no usable mappings (complete location data required)`
        )
        continue
      }

      const archiveTrace = new TraceMap(archiveMap)

      if (item.sourceSuffix) {
        const frame = findAppFrame(archiveTrace, archiveMap, item.sourceSuffix)
        if (!frame) {
          fail(
            `${item.label}: archived map cannot resolve a frame to ${item.sourceSuffix} with source content`
          )
        } else {
          const resolved = originalPositionFor(archiveTrace, {
            line: frame.generatedLine,
            column: frame.generatedColumn
          })
          notes.push(
            `${item.label}: archived frame ${item.rel}:${frame.generatedLine}:${frame.generatedColumn + 1} ` +
              `-> ${resolved.source}:${resolved.line}:${resolved.column + 1}` +
              (resolved.name ? ` [${resolved.name}]` : '') +
              ' (source body present)'
          )

          // The public sanitized map must resolve the same generated frame to
          // the same repository file/line/column for Copy Error Details.
          try {
            const publicMap = await readJson(publicMapPath)
            const publicTrace = new TraceMap(publicMap)
            const publicResolved = originalPositionFor(publicTrace, {
              line: frame.generatedLine,
              column: frame.generatedColumn
            })
            const archiveSource = normalizeMapSource(frame.source)
            if (
              publicResolved.source === null ||
              normalizeMapSource(publicResolved.source) !== archiveSource ||
              publicResolved.line !== frame.originalLine ||
              publicResolved.column !== frame.originalColumn
            ) {
              fail(
                `${item.label}: public map resolution diverges from archive for ${item.rel}:` +
                  ` archive ${archiveSource}:${frame.originalLine}:${frame.originalColumn + 1}` +
                  ` vs public ${publicResolved.source}:${publicResolved.line}:${(publicResolved.column ?? -1) + 1}`
              )
            } else {
              notes.push(`${item.label}: public sanitized map resolves the same frame at runtime`)
            }
          } catch (error) {
            fail(
              `${item.label}: cannot read public map ${item.rel}.map for cross-check: ${error.message}`
            )
          }
        }
      } else {
        // The service worker's complete location data is the critical gate:
        // mappings plus the generated temporary SW source body.
        const hasSourceBody =
          Array.isArray(archiveMap.sourcesContent) &&
          archiveMap.sourcesContent.some(
            (content) => typeof content === 'string' && content.length > 0
          )
        const frame = findAnyMappedFrame(archiveTrace, archiveMap)
        if (!hasSourceBody || !frame) {
          fail(
            `service worker: archived sw.js.map is missing complete location data ` +
              `(mappings=${archiveMap.mappings.length}, sourceBody=${hasSourceBody}); ` +
              `the archive step must not publish this artifact`
          )
        } else {
          notes.push(
            `service worker sw.js: archived frame sw.js:${frame.generatedLine}:${frame.generatedColumn + 1} ` +
              `-> ${frame.source}:${frame.originalLine}:${frame.originalColumn + 1} (generated SW source body present)`
          )
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, notes }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(
      [
        'Verify public dist source-map hygiene and the complete CI archive.',
        '',
        'Options:',
        '  --dist <dir>      Build output directory (default: <repo>/dist)',
        '  --archive <dir>   Archive staging directory (default: <repo>/source-map-archive)',
        '  --repo-root <dir> Checkout root whose absolute path must not appear in dist',
        '  -h, --help        Show this help'
      ].join('\n') + '\n'
    )
    return
  }

  const result = await verifySourceMapArchive(args)
  for (const note of result.notes) process.stdout.write(`  ok  ${note}\n`)
  if (result.ok) {
    process.stdout.write(
      'Source-map release archive verified: public dist is sanitized and the CI archive is complete.\n'
    )
  } else {
    for (const error of result.errors) process.stderr.write(`FAIL  ${error}\n`)
    process.stderr.write(
      `Source-map archive verification failed with ${result.errors.length} problem(s).\n`
    )
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`verify-source-map-archive failed: ${error?.stack ?? error}\n`)
    process.exitCode = 1
  })
}
