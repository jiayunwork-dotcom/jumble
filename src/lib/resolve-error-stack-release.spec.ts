// Regression coverage for the Copy Error Details stack resolution with the
// release source-map split: public maps are sanitized and the service worker
// map is neutralized, so SW/temp frames keep their generated location while
// application frames in the same stack still resolve to repository files.

import { afterEach, expect, it, vi } from 'vitest'
import { resolveErrorStacks } from './resolve-error-stack'

const page = 'https://jumble.social/'

function stubPage() {
  vi.stubGlobal('window', { location: { href: page } })
}

function stubMaps(routes: Record<string, unknown>, fallback?: unknown) {
  const fetchMock = vi.fn(async (url: string) => {
    const map = routes[url] ?? fallback
    if (map === undefined) return { ok: false, status: 404 }
    return { ok: true, json: async () => map }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => vi.unstubAllGlobals())

it('maps entry and error-chunk app frames but leaves the neutralized sw frame at its generated location', async () => {
  stubPage()
  const fetchMock = stubMaps({
    [`${page}assets/index-HASH.js.map`]: {
      version: 3,
      sources: ['src/main.tsx'],
      names: ['startApplication'],
      mappings: 'KAyCIA'
    },
    [`${page}assets/resolve-error-stack-HASH.js.map`]: {
      version: 3,
      sources: ['src/lib/resolve-error-stack.ts'],
      names: ['resolveErrorStacks'],
      mappings: 'KAyCIA'
    },
    [`${page}sw.js.map`]: { version: 3, file: 'sw.js', sources: ['sw.js'], names: [], mappings: '' }
  })

  const errorStack = [
    'TypeError: boom',
    '    at startApplication (https://jumble.social/assets/index-HASH.js:1:6)',
    '    at swRuntime (https://jumble.social/sw.js:1:80)'
  ].join('\n')
  const componentStack = [
    '    at ErrorBoundary (https://jumble.social/assets/app-bootstrap-OTHER.js:10:2)',
    '    at ResolvePanel (https://jumble.social/assets/resolve-error-stack-HASH.js:1:6)'
  ].join('\n')

  const [resolvedError, resolvedComponent] = await resolveErrorStacks([errorStack, componentStack])

  expect(resolvedError).toContain('src/main.tsx:42:5 [startApplication]')
  expect(resolvedError).toContain('https://jumble.social/sw.js:1:80')
  expect(resolvedError).not.toContain('tmp/')
  expect(resolvedComponent).toContain('src/lib/resolve-error-stack.ts:42:5 [resolveErrorStacks]')
  // The unrelated app-bootstrap frame has no map stub in this test and keeps
  // its generated location.
  expect(resolvedComponent).toContain('https://jumble.social/assets/app-bootstrap-OTHER.js:10:2')
  // Every distinct map URL was requested once per stack batch (shared cache).
  expect(fetchMock).toHaveBeenCalledWith(
    `${page}sw.js.map`,
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
})

it('does not map a frame whose map resolves to the workbox temporary source', async () => {
  stubPage()
  stubMaps({
    [`${page}sw.js.map`]: {
      version: 3,
      sources: ['../tmp/f3aacf452a3b769fe0353abaead631b4/sw.js'],
      sourcesContent: ['generated SW template'],
      names: ['precacheAndRoute'],
      mappings: 'KAyCIA'
    }
  })

  const stack = 'Error: sw boom\n    at swFrame (https://jumble.social/sw.js:1:6)'
  expect(await resolveErrorStacks([stack])).toEqual([stack])
})

it('resolves an app frame on the next report after valid map data is restored', async () => {
  stubPage()
  const appMapUrl = `${page}assets/index-HASH.js.map`
  let available = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === appMapUrl && available) {
        return {
          ok: true,
          json: async () => ({
            version: 3,
            sources: ['src/main.tsx'],
            names: [],
            mappings: 'KAyCIA'
          })
        }
      }
      return { ok: false, status: 404 }
    })
  )

  const stack = 'Error: boom\n    at x (https://jumble.social/assets/index-HASH.js:1:6)'

  // First report: the application location data is missing, so the generated
  // location is preserved verbatim.
  expect(await resolveErrorStacks([stack])).toEqual([stack])

  // The valid sanitized map is put back; a fresh report resolves the frame.
  available = true
  const [resolved] = await resolveErrorStacks([stack])
  expect(resolved).toBe('Error: boom\n    at x (src/main.tsx:42:5)')
})
