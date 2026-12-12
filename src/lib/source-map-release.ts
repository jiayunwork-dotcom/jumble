/**
 * Release-time source-map policy for the web build.
 *
 * The deployed `dist/` tree is public and must stay checkout-independent:
 *  - map `sources` are normalized to stable repository-relative paths
 *    (`src/...`, `node_modules/...`);
 *  - `sourcesContent` (the original source body) is removed from public maps;
 *  - the service worker map, whose only source is the temporary file created
 *    by workbox-build (`<os-tmp>/<32-hex>/sw.js`), is replaced by a map with
 *    no mappings so stack frames keep their original generated location.
 *
 * The complete maps (with `sourcesContent` and the original mappings) are
 * copied into the separate CI archive staging directory by
 * `scripts/prepare-web-source-maps.mjs` and validated by
 * `scripts/verify-source-map-archive.mjs`.
 *
 * This module is deliberately free of Node.js imports so it can be unit
 * tested in vitest and shared by the Node release scripts.
 */

export interface SourceMapV3 {
  version: 3
  file?: string
  sources: string[]
  sourcesContent?: ReadonlyArray<string | null> | null
  names?: string[]
  mappings: string
  [key: string]: unknown
}

/** The public, privacy-safe map shape written next to the deployed bundles. */
export interface PublicSourceMap {
  version: 3
  file?: string
  sources: string[]
  names: string[]
  mappings: string
}

/**
 * Matches the temporary directory that `workbox-build` creates through
 * `tempy`: `<os-tmp>/<32-hex unique-string>/sw.js`, including the
 * cwd-relative form (`../tmp/<32-hex>/sw.js`) emitted in the map `sources`.
 */
const TEMP_DIRECTORY_SOURCE = /(?:^|[\\/])tmp[\\/][^\\/]*[0-9a-f]{8,}[\\/]/i

/** A path segment that is exactly a 32-character hexadecimal identifier. */
const HEX_HASH_SEGMENT = /(?:^|[\\/])[0-9a-f]{32}(?:[\\/]|$)/i

const REPO_MARKER = /[\\/](src|electron|background|public|node_modules)[\\/]/

/**
 * Whether a map source points at build-temporary generated code rather than a
 * stable file in the repository. Such frames must only show the original
 * generated location in copied error reports.
 */
export function isTemporaryGeneratedSource(source: string): boolean {
  if (!source) return false
  const normalized = source.replaceAll('\\', '/')
  return TEMP_DIRECTORY_SOURCE.test(normalized) || HEX_HASH_SEGMENT.test(normalized)
}

function stripFileUrl(source: string): string {
  return source.replace(/^file:\/\/\//, '/').replace(/^file:\/\//, '')
}

/**
 * Convert a map `sources` entry into a stable, checkout-independent label.
 *
 * Build maps use two relative conventions:
 *  - maps in `dist/assets/` reference sources as `../../src/...` (relative to
 *    the bundle directory);
 *  - maps written at the `dist/` root by workbox reference sources relative to
 *    the build working directory (`node_modules/...`, `../tmp/...`).
 * Both collapse to the same repository-relative label. Absolute paths (and
 * `file://` URLs) are rebased onto `repoRoot` when given, otherwise trimmed
 * to the first stable repository marker (`src/`, `node_modules/`, ...).
 */
export function normalizeMapSource(source: string, repoRoot?: string): string {
  if (isTemporaryGeneratedSource(source)) {
    return 'generated/sw.js'
  }

  let normalized = stripFileUrl(source).replaceAll('\\', '/')

  // Windows drive letters (e.g. C:/checkout/src/...).
  normalized = normalized.replace(/^[A-Za-z]:\//, '/')

  if (normalized.startsWith('/')) {
    if (repoRoot) {
      const root = repoRoot.replaceAll('\\', '/').replace(/\/+$/, '')
      if (root && (normalized === root || normalized.startsWith(`${root}/`))) {
        return normalized.slice(root.length + 1)
      }
    }
    const marker = normalized.match(REPO_MARKER)
    if (marker && marker.index !== undefined) {
      return normalized.slice(marker.index + 1)
    }
    return normalized.replace(/^\/+/, '')
  }

  const parts = normalized.split('/')
  while (parts.length > 0 && parts[0] === '..') parts.shift()
  if (parts[0] === '.') parts.shift()
  return parts.join('/')
}

/** True for the workbox-generated service worker map (temp source or file). */
export function isServiceWorkerMap(map: SourceMapV3, mapRelativePath?: string): boolean {
  if (mapRelativePath?.replaceAll('\\', '/') === 'sw.js.map') return true
  if (map.file === 'sw.js') return true
  return map.sources.some((source) => isTemporaryGeneratedSource(source))
}

/**
 * Build the public map for a build-produced map.
 *
 * Application and dependency maps keep their `mappings` and `names` so the
 * error page can resolve file/line/column at runtime, but every source is
 * normalized and `sourcesContent` is dropped. The service worker map is
 * neutralized: its mappings described temporary generated code that must not
 * be exposed or presented as repository source locations.
 */
export function sanitizePublicMap(map: SourceMapV3, mapRelativePath?: string): PublicSourceMap {
  if (isServiceWorkerMap(map, mapRelativePath)) {
    return {
      version: 3,
      file: 'sw.js',
      sources: ['sw.js'],
      names: [],
      mappings: ''
    }
  }

  return {
    version: 3,
    ...(map.file ? { file: map.file } : {}),
    sources: map.sources.map((source) => normalizeMapSource(source)),
    names: Array.isArray(map.names) ? [...map.names] : [],
    mappings: map.mappings
  }
}

/** Extract the homepage entry bundle (the module script in `index.html`). */
export function findEntryScript(html: string): string | null {
  const scriptTags = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0])
  for (const tag of scriptTags) {
    const isModule = /\btype\s*=\s*["']module["']/i.test(tag)
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+\.js)["']/i)
    if (isModule && src) {
      return src[1].replace(/^\/+/, '')
    }
  }
  return null
}

/**
 * Find the error-page on-demand chunk: the lazy `resolve-error-stack` module
 * whose map carries `src/lib/resolve-error-stack.ts`. `mapRelatives` are
 * map paths relative to the web root using POSIX separators.
 */
export function findErrorStackChunk(
  maps: ReadonlyArray<{ relativePath: string; map: SourceMapV3 }>
): string | null {
  const hit = maps.find(({ map }) =>
    map.sources.some((source) =>
      normalizeMapSource(source).endsWith('src/lib/resolve-error-stack.ts')
    )
  )
  if (!hit) return null
  return hit.relativePath.replace(/\.map$/, '')
}

/**
 * Heuristic leak scan for text contents of the published tree. Returns the
 * first offending description, or `null` when the tree is clean.
 */
export function findLeakInText(
  text: string,
  repoRoot?: string
): { kind: 'checkout-path' | 'temp-marker'; match: string } | null {
  if (repoRoot) {
    const root = repoRoot.replaceAll('\\', '/')
    if (root && text.includes(root)) {
      return { kind: 'checkout-path', match: root }
    }
  }
  const tempMatch = text.match(/(?:^|[\\/"'])(?:tmp|temp)[\\/][^\\/"']*[0-9a-f]{8,}[\\/][^\\/"']*/i)
  if (tempMatch) {
    return { kind: 'temp-marker', match: tempMatch[0].slice(0, 120) }
  }
  const hashDir = text.match(/[\\/"']?[0-9a-f]{32}[\\/][A-Za-z0-9_.-]+\.(?:js|ts|tsx|mjs|cjs)/i)
  if (hashDir) {
    return { kind: 'temp-marker', match: hashDir[0].slice(0, 120) }
  }
  return null
}
