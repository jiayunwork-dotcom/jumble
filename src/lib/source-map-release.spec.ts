import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  findEntryScript,
  findErrorStackChunk,
  findLeakInText,
  isServiceWorkerMap,
  isTemporaryGeneratedSource,
  normalizeMapSource,
  sanitizePublicMap,
  type SourceMapV3
} from './source-map-release'

const scriptsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts')
const prepareScript = join(scriptsDir, 'prepare-web-source-maps.mjs')
const verifyScript = join(scriptsDir, 'verify-source-map-archive.mjs')

const tempRoots: string[] = []

async function makeFixture(): Promise<{ root: string; dist: string; archive: string }> {
  const root = await mkdtemp(join(tmpdir(), 'jumble-source-map-release-'))
  tempRoots.push(root)
  const dist = join(root, 'dist')
  const assets = join(dist, 'assets')
  const archive = join(root, 'source-map-archive')
  await mkdir(assets, { recursive: true })

  await writeFile(
    join(dist, 'index.html'),
    `<!doctype html><html><head></head><body>
      <script type="module" crossorigin src="/assets/entry-aaaa.js"></script>
      <link rel="stylesheet" href="/assets/entry-aaaa.css">
      <script id="vite-plugin-pwa:register-sw" src="/registerSW.js"></script>
    </body></html>`
  )

  // The KAyCIA mapping decodes to generated (1,5) -> original (42,4),
  // i.e. stack column 1:6 -> source line 42, column 5.
  const fixtureMapping = 'KAyCIA'

  await writeFile(
    join(assets, 'entry-aaaa.js'),
    'const startApplication = () => {}\n//# sourceMappingURL=entry-aaaa.js.map\n'
  )
  await writeFile(
    join(assets, 'entry-aaaa.js.map'),
    JSON.stringify({
      version: 3,
      file: 'entry-aaaa.js',
      sources: ['../../src/main.tsx'],
      sourcesContent: [
        `// JUMBLE_FIXTURE_ENTRY_SECRET\nexport function startApplication() {}\n`.repeat(20)
      ],
      names: ['startApplication'],
      mappings: fixtureMapping
    } satisfies SourceMapV3)
  )

  await writeFile(
    join(assets, 'resolve-error-stack-bbbb.js'),
    'export async function resolveErrorStacks() {}\n//# sourceMappingURL=resolve-error-stack-bbbb.js.map\n'
  )
  await writeFile(
    join(assets, 'resolve-error-stack-bbbb.js.map'),
    JSON.stringify({
      version: 3,
      file: 'resolve-error-stack-bbbb.js',
      sources: ['../../src/lib/resolve-error-stack.ts'],
      sourcesContent: [
        `// JUMBLE_FIXTURE_RESOLVER_SECRET\nexport async function resolveErrorStacks() {}\n`.repeat(
          20
        )
      ],
      names: ['resolveErrorStacks'],
      mappings: fixtureMapping
    } satisfies SourceMapV3)
  )

  await writeFile(join(dist, 'sw.js'), 'self.skipWaiting();\n//# sourceMappingURL=sw.js.map\n')
  await writeFile(
    join(dist, 'sw.js.map'),
    JSON.stringify({
      version: 3,
      file: 'sw.js',
      // Exactly the workbox/tempy shape observed in real builds.
      sources: ['../tmp/f3aacf452a3b769fe0353abaead631b4/sw.js'],
      sourcesContent: [
        `import { clientsClaim } from '${root}/node_modules/workbox-core/clientsClaim.mjs';\n` +
          `// JUMBLE_FIXTURE_SW_SECRET\n${'workbox_precaching_precacheAndRoute([]);\n'.repeat(30)}`
      ],
      names: ['precacheAndRoute'],
      mappings: fixtureMapping
    } satisfies SourceMapV3)
  )

  await writeFile(
    join(dist, 'workbox-cccc.js'),
    'define([], function () {})\n//# sourceMappingURL=workbox-cccc.js.map\n'
  )
  await writeFile(
    join(dist, 'workbox-cccc.js.map'),
    JSON.stringify({
      version: 3,
      file: 'workbox-cccc.js',
      sources: ['node_modules/workbox-core/_version.js'],
      sourcesContent: ['export default "7.4.1"\n'],
      names: [],
      mappings: fixtureMapping
    } satisfies SourceMapV3)
  )

  return { root, dist, archive }
}

function runNodeScript(script: string, args: string[]): string {
  return execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    // Keep child stderr captured on the thrown error instead of inheriting the
    // vitest worker's stderr (which would look like test failures in logs).
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

afterEach(async () => {
  while (tempRoots.length) {
    const root = tempRoots.pop()!
    await rm(root, { recursive: true, force: true })
  }
})

describe('source map release policy (pure helpers)', () => {
  it('normalizes Vite and workbox source paths to repository-relative labels', () => {
    expect(normalizeMapSource('../../src/main.tsx')).toBe('src/main.tsx')
    expect(normalizeMapSource('../../src/lib/resolve-error-stack.ts')).toBe(
      'src/lib/resolve-error-stack.ts'
    )
    expect(normalizeMapSource('../src/lib/event.ts')).toBe('src/lib/event.ts')
    expect(
      normalizeMapSource('../../node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs')
    ).toBe('node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs')
    expect(normalizeMapSource('node_modules/workbox-core/_version.js')).toBe(
      'node_modules/workbox-core/_version.js'
    )
    expect(normalizeMapSource('/workspace/src/main.tsx', '/workspace')).toBe('src/main.tsx')
    expect(normalizeMapSource(`file:///workspace/node_modules/x/index.js`)).toBe(
      'node_modules/x/index.js'
    )
  })

  it('recognizes workbox temporary generated sources', () => {
    const tempSource = '../tmp/f3aacf452a3b769fe0353abaead631b4/sw.js'
    expect(isTemporaryGeneratedSource(tempSource)).toBe(true)
    expect(isTemporaryGeneratedSource('/tmp/f3aacf452a3b769fe0353abaead631b4/sw.js')).toBe(true)
    expect(normalizeMapSource(tempSource)).toBe('generated/sw.js')
    expect(isTemporaryGeneratedSource('src/lib/resolve-error-stack.ts')).toBe(false)
    expect(isTemporaryGeneratedSource('node_modules/workbox-core/_version.js')).toBe(false)
  })

  it('sanitizes application maps without dropping mappings or names', () => {
    const map: SourceMapV3 = {
      version: 3,
      file: 'entry-hash.js',
      sources: ['../../src/main.tsx', '../../node_modules/x/y.js'],
      sourcesContent: ['SECRET_SOURCE_BODY', 'LIB_BODY'],
      names: ['startApplication'],
      mappings: 'KAyCIA'
    }
    const publicMap = sanitizePublicMap(map, 'assets/entry-hash.js.map')
    expect(publicMap).toEqual({
      version: 3,
      file: 'entry-hash.js',
      sources: ['src/main.tsx', 'node_modules/x/y.js'],
      names: ['startApplication'],
      mappings: 'KAyCIA'
    })
    expect('sourcesContent' in publicMap).toBe(false)
  })

  it('neutralizes the service worker temp map into an unmapped public map', () => {
    const map: SourceMapV3 = {
      version: 3,
      file: 'sw.js',
      sources: ['../tmp/f3aacf452a3b769fe0353abaead631b4/sw.js'],
      sourcesContent: ['/workspace/node_modules/workbox-core/...'],
      names: ['x'],
      mappings: 'KAyCIA'
    }
    expect(isServiceWorkerMap(map, 'sw.js.map')).toBe(true)
    expect(sanitizePublicMap(map, 'sw.js.map')).toEqual({
      version: 3,
      file: 'sw.js',
      sources: ['sw.js'],
      names: [],
      mappings: ''
    })
  })

  it('finds the module entry script and the error lazy chunk', () => {
    const html = `<!doctype html><html><body>
      <script src="/registerSW.js"></script>
      <script type="module" crossorigin src="/assets/index-DOW5tv5h.js"></script>
    </body></html>`
    expect(findEntryScript(html)).toBe('assets/index-DOW5tv5h.js')

    const maps = [
      {
        relativePath: 'assets/index-DOW5tv5h.js.map',
        map: { version: 3, sources: ['../../src/main.tsx'], mappings: '' } satisfies SourceMapV3
      },
      {
        relativePath: 'assets/resolve-error-stack-DiLOHawA.js.map',
        map: {
          version: 3,
          sources: [
            '../../node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs',
            '../../src/lib/resolve-error-stack.ts'
          ],
          mappings: ''
        } satisfies SourceMapV3
      }
    ]
    expect(findErrorStackChunk(maps)).toBe('assets/resolve-error-stack-DiLOHawA.js')
  })

  it('detects checkout paths and temp markers in text', () => {
    expect(
      findLeakInText('built in /home/runner/work/jumble/jumble', '/home/runner/work/jumble/jumble')
    ).not.toBeNull()
    expect(
      findLeakInText('source ../tmp/f3aacf452a3b769fe0353abaead631b4/sw.js', '/workspace')
    ).toMatchObject({
      kind: 'temp-marker'
    })
    expect(
      findLeakInText('clean assets/index-DOW5tv5h.js and src/main.tsx', '/workspace')
    ).toBeNull()
  })
})

describe('prepare + verify source-map archive CLI', () => {
  it('sanitizes dist, preserves the complete archive, and passes the gate', async () => {
    const { root, dist, archive } = await makeFixture()
    const commonArgs = ['--dist', dist, '--archive', archive, '--repo-root', root]

    const prepareOutput = runNodeScript(prepareScript, commonArgs)
    expect(prepareOutput).toContain('Prepared 4 public source map(s)')

    const entryPublicMap = JSON.parse(
      await readFile(join(dist, 'assets', 'entry-aaaa.js.map'), 'utf8')
    )
    expect(entryPublicMap.sources).toEqual(['src/main.tsx'])
    expect(entryPublicMap.mappings).toBe('KAyCIA')
    expect(entryPublicMap.names).toEqual(['startApplication'])
    expect('sourcesContent' in entryPublicMap).toBe(false)
    expect(await readFile(join(dist, 'assets', 'entry-aaaa.js.map'), 'utf8')).not.toContain(
      'JUMBLE_FIXTURE_ENTRY_SECRET'
    )

    const errorPublicMap = JSON.parse(
      await readFile(join(dist, 'assets', 'resolve-error-stack-bbbb.js.map'), 'utf8')
    )
    expect(errorPublicMap.sources).toEqual(['src/lib/resolve-error-stack.ts'])
    expect('sourcesContent' in errorPublicMap).toBe(false)

    const swPublicMapRaw = await readFile(join(dist, 'sw.js.map'), 'utf8')
    const swPublicMap = JSON.parse(swPublicMapRaw)
    expect(swPublicMap).toEqual({
      version: 3,
      file: 'sw.js',
      sources: ['sw.js'],
      names: [],
      mappings: ''
    })
    expect(swPublicMapRaw).not.toContain('f3aacf452a3b769fe0353abaead631b4')
    expect(swPublicMapRaw).not.toContain('JUMBLE_FIXTURE_SW_SECRET')
    expect(swPublicMapRaw).not.toContain(root)

    // The archive keeps the exact raw maps with source bodies and the exact JS.
    const archivedEntryMap = await readFile(
      join(archive, 'web', 'assets', 'entry-aaaa.js.map'),
      'utf8'
    )
    expect(archivedEntryMap).toContain('JUMBLE_FIXTURE_ENTRY_SECRET')
    const archivedSwMap = await readFile(join(archive, 'web', 'sw.js.map'), 'utf8')
    expect(archivedSwMap).toContain('JUMBLE_FIXTURE_SW_SECRET')
    expect(archivedSwMap).toContain('f3aacf452a3b769fe0353abaead631b4')
    expect(await readFile(join(dist, 'sw.js'))).toEqual(
      await readFile(join(archive, 'web', 'sw.js'))
    )
    expect(await readFile(join(dist, 'assets', 'entry-aaaa.js'))).toEqual(
      await readFile(join(archive, 'web', 'assets', 'entry-aaaa.js'))
    )

    const verifyOutput = runNodeScript(verifyScript, commonArgs)
    expect(verifyOutput).toContain('Source-map release archive verified')
    // Real TraceMap frames for all three release-critical scripts.
    expect(verifyOutput).toContain('src/main.tsx:42:5')
    expect(verifyOutput).toContain('src/lib/resolve-error-stack.ts:42:5')
    expect(verifyOutput).toContain('generated SW source body present')
    expect(verifyOutput).toContain('byte-identical')
    // The public sanitized maps cross-check resolves the same frame.
    expect(verifyOutput).toContain('public sanitized map resolves the same frame at runtime')
  })

  it('fails the gate when the archived sw.js map loses its source body', async () => {
    const { root, dist, archive } = await makeFixture()
    const commonArgs = ['--dist', dist, '--archive', archive, '--repo-root', root]
    runNodeScript(prepareScript, commonArgs)

    await writeFile(
      join(archive, 'web', 'sw.js.map'),
      JSON.stringify({
        version: 3,
        file: 'sw.js',
        sources: ['../tmp/hash/sw.js'],
        names: [],
        mappings: 'KAyCIA'
      })
    )

    try {
      runNodeScript(verifyScript, commonArgs)
      throw new Error('verify should have failed')
    } catch (error) {
      const e = error as { status?: number; stderr?: string; stdout?: string }
      expect(e.status).toBe(1)
      expect(`${e.stderr ?? ''}${e.stdout ?? ''}`).toContain(
        'sw.js.map is missing complete location data'
      )
    }
  })

  it('fails the gate when the archived sw.js map is absent', async () => {
    const { root, dist, archive } = await makeFixture()
    const commonArgs = ['--dist', dist, '--archive', archive, '--repo-root', root]
    runNodeScript(prepareScript, commonArgs)
    await rm(join(archive, 'web', 'sw.js.map'), { force: true })

    try {
      runNodeScript(verifyScript, commonArgs)
      throw new Error('verify should have failed')
    } catch (error) {
      const e = error as { status?: number; stderr?: string; stdout?: string }
      expect(e.status).toBe(1)
      expect(`${e.stderr ?? ''}${e.stdout ?? ''}`).toContain('complete archived map missing')
      expect(`${e.stderr ?? ''}${e.stdout ?? ''}`).toContain('sw.js')
    }
  })

  it('fails the gate when the public tree still contains a checkout path', async () => {
    const { root, dist, archive } = await makeFixture()
    const commonArgs = ['--dist', dist, '--archive', archive, '--repo-root', root]
    runNodeScript(prepareScript, commonArgs)
    await writeFile(join(dist, 'leftover.txt'), `built at ${root}/checkout\n`)

    try {
      runNodeScript(verifyScript, commonArgs)
      throw new Error('verify should have failed')
    } catch (error) {
      const e = error as { status?: number; stderr?: string; stdout?: string }
      expect(e.status).toBe(1)
      expect(`${e.stderr ?? ''}${e.stdout ?? ''}`).toContain('contains a checkout-path')
    }
  })
})
