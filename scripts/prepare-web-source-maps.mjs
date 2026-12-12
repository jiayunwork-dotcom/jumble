#!/usr/bin/env node
// Post-build step for the web bundle (`npm run build`).
//
// 1. Copies the EXACT build-produced JavaScript bundles and complete source
//    maps (including sourcesContent and the workbox temporary SW map) into
//    `source-map-archive/web/`, preserving the `dist/`-relative layout.
//    This staging directory is uploaded by the "Archive web source maps and
//    matching bundles" CI step and is the only place the full maps live.
// 2. Rewrites every map inside the public `dist/` tree into its privacy-safe
//    form (stable repository-relative sources, no sourcesContent; the SW map
//    is neutralized). The JavaScript files are never modified, so the archived
//    bundles are byte-identical to the released scripts.
//
// Usage:
//   node scripts/prepare-web-source-maps.mjs [--dist <dir>] [--archive <dir>]
//                                           [--repo-root <dir>]
// Environment overrides: JUMBLE_DIST_DIR, JUMBLE_SOURCE_MAP_ARCHIVE_DIR,
// JUMBLE_REPO_ROOT.

import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sanitizePublicMap } from '../src/lib/source-map-release.ts'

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
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`)
      }
      i += 1
      return value
    }
    if (arg === '--repo-root' || arg.startsWith('--repo-root=')) {
      args.repoRoot = arg.includes('=') ? arg.split('=')[1] : next()
    } else if (arg === '--dist' || arg.startsWith('--dist=')) {
      args.distDir = arg.includes('=') ? arg.split('=')[1] : next()
    } else if (arg === '--archive' || arg.startsWith('--archive=')) {
      args.archiveDir = arg.includes('=') ? arg.split('=')[1] : next()
    } else if (arg === '--help' || arg === '-h') {
      args.help = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  args.repoRoot = resolve(args.repoRoot)
  args.distDir = resolve(args.distDir)
  args.archiveDir = resolve(args.archiveDir)
  return args
}

const toPosix = (path) => path.split(sep).join('/')

async function walkFiles(rootDir) {
  const entries = await readdir(rootDir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const absolute = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(absolute)))
    } else if (entry.isFile()) {
      files.push(absolute)
    }
  }
  return files
}

async function sha256(filePath) {
  const buffer = await readFile(filePath)
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Prepare the public dist and the full-map archive staging directory.
 * @returns {Promise<{mapCount: number, jsCount: number, archiveWebDir: string, manifest: object}>}
 */
export async function prepareWebSourceMaps(options) {
  const { repoRoot, distDir, archiveDir } = options
  const archiveWebDir = join(archiveDir, 'web')

  const distStat = await stat(distDir).catch(() => null)
  if (!distStat?.isDirectory()) {
    throw new Error(`Build output directory not found: ${distDir}. Run "npm run build" first.`)
  }
  const indexHtmlPath = join(distDir, 'index.html')
  await stat(indexHtmlPath).catch(() => {
    throw new Error(`Expected ${indexHtmlPath} to exist; run "npm run build" first.`)
  })

  // Start from a clean staging directory so a previous run cannot leave maps
  // behind that no longer match the current build.
  await rm(archiveDir, { recursive: true, force: true })
  await mkdir(archiveWebDir, { recursive: true })

  const allFiles = await walkFiles(distDir)
  const mapFiles = allFiles.filter((file) => file.endsWith('.map')).sort()
  const jsFiles = allFiles.filter((file) => file.endsWith('.js')).sort()

  // 1) Preserve the exact build-produced bundles and complete maps. Copy the
  //    raw map bytes (do not re-serialize) so the archive matches the build.
  for (const jsFile of jsFiles) {
    const rel = toPosix(relative(distDir, jsFile))
    const target = join(archiveWebDir, rel)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(jsFile, target)
  }

  const archivedMaps = []
  for (const mapFile of mapFiles) {
    const rel = toPosix(relative(distDir, mapFile))
    const target = join(archiveWebDir, rel)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(mapFile, target)

    const raw = JSON.parse(await readFile(mapFile, 'utf8'))
    archivedMaps.push({
      path: rel,
      sources: Array.isArray(raw.sources) ? raw.sources : [],
      hasSourcesContent: Array.isArray(raw.sourcesContent)
        ? raw.sourcesContent.some((content) => typeof content === 'string' && content.length > 0)
        : false,
      mappingsLength: typeof raw.mappings === 'string' ? raw.mappings.length : 0,
      mapSha256: await sha256(mapFile)
    })
  }

  // 2) Sanitize the maps that ship in the public tree. JS stays untouched.
  for (const mapFile of mapFiles) {
    const rel = toPosix(relative(distDir, mapFile))
    const raw = JSON.parse(await readFile(mapFile, 'utf8'))
    const publicMap = sanitizePublicMap(raw, rel)
    await writeFile(mapFile, `${JSON.stringify(publicMap)}\n`, 'utf8')
  }

  const manifest = {
    schemaVersion: 1,
    generator: 'scripts/prepare-web-source-maps.mjs',
    repoRoot: null, // never record the checkout absolute path in the archive
    distRelativeLayout: 'web/',
    bundleCount: jsFiles.length,
    mapCount: mapFiles.length,
    maps: archivedMaps.map((entry) => ({ ...entry, bundle: entry.path.replace(/\.map$/, '') }))
  }
  await writeFile(
    join(archiveDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  )

  return { mapCount: mapFiles.length, jsCount: jsFiles.length, archiveWebDir, manifest }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(
      [
        'Prepare public sanitized dist maps and the full-map CI archive.',
        '',
        'Options:',
        '  --dist <dir>          Build output directory (default: <repo>/dist)',
        '  --archive <dir>        Archive staging directory (default: <repo>/source-map-archive)',
        '  --repo-root <dir>     Repository root used for path normalization',
        '  -h, --help            Show this help'
      ].join('\n') + '\n'
    )
    return
  }

  const result = await prepareWebSourceMaps(args)
  process.stdout.write(
    `Prepared ${result.mapCount} public source map(s) and archived ` +
      `${result.jsCount} bundle(s) with full maps under ${toPosix(relative(args.repoRoot, result.archiveWebDir))}\n`
  )
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`prepare-web-source-maps failed: ${error?.stack ?? error}\n`)
    process.exitCode = 1
  })
}
