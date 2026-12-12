# Error diagnostics

The error page displays and copies the JavaScript stack, React component stack,
version, Git commit, timestamp, path, and browser/runtime details. A screenshot
may omit frames below the scroll area; prefer the full copied report.

## Build artifacts

Web and Electron builds generate external source maps. Renderer maps are in
`dist/`; Electron main/preload maps are in `dist-electron/`. The JS bundles
include `sourceMappingURL` comments so DevTools can discover the maps
automatically.

### Web release map split

The web `dist/` tree is the public, deployable product (the Docker image copies
only `dist/`). After `npm run build`, `scripts/prepare-web-source-maps.mjs`
rewrites the maps in `dist/` into a privacy-safe form:

- `sources` are normalized to stable repository-relative paths (`src/...`,
  `node_modules/...`), independent of the checkout directory;
- `sourcesContent` (the original source body) is removed from every public map;
- the service worker map is neutralized: workbox generates `sw.js` from a
  temporary file under the OS temp directory
  (`<tmp>/<32-hex-id>/sw.js`), so the public `sw.js.map` carries no mappings.
  Stack frames inside `sw.js` therefore keep their original generated
  `sw.js:line:column` location.

The JavaScript bundles are never modified by this step, so their
`sourceMappingURL` comments and bytes stay identical to the build output.

The complete, build-produced maps (with `sourcesContent`, original `sources`,
and mappings) are copied byte-for-byte, together with the matching bundles, into
`source-map-archive/web/` (git-ignored). CI's
**Archive web source maps and matching bundles** step uploads both the public
`dist/**/*.js`/`dist/**/*.map` files and the `source-map-archive/web/**`
mirror as the `source-maps-web-<sha>` artifact for 90 days. Before the upload,
`node scripts/verify-source-map-archive.mjs` checks that:

- every public map is valid, has no embedded source body, and contains no
  checkout absolute path or build-temp directory marker anywhere in `dist/`;
- the homepage entry script (the module script in `index.html`), the
  error-page lazy `resolve-error-stack` chunk, and `sw.js` exist in both `dist/`
  and the archive mirror and are byte-identical (SHA-256);
- each archived map resolves a real frame to its build-time repository
  source/line/column and that the original source body is present in the
  archive; the public sanitized maps resolve the same generated frames to the
  same repository locations;
- `sw.js.map` has complete mapping and source-body data — the gate fails the
  job (and no archive artifact is uploaded) if even that map is incomplete or
  missing.

The archive is the only place the full web maps exist. Use it (or a local
`source-map-archive/web/` staging directory from the release build) when you
need the original TypeScript/TSX source text for a report. Rebuilding the same
commit with other dependencies, environment variables, or tool versions can
produce different bundles and mappings, so archive the maps **from the actual
release build**.

### Electron and other builds

Electron CI/release jobs archive matching JavaScript bundles and maps from
`dist/` and `dist-electron/` as `source-maps-*` artifacts, labelled by commit
and platform, for 90 days; those maps keep embedded source content because the
desktop packages and their diagnostic artifacts are distributed through the
private release pipeline. Release publishing downloads only `jumble-*`
installer artifacts, so diagnostic artifacts are not attached to GitHub
Releases. Download artifacts before they expire when longer retention is
needed. Artifact access follows the repository's GitHub Actions permissions.

Flatpak builds also generate maps inside their build environment, but do not
currently archive them separately.

For web deployments outside these workflows, run `npm run build`, keep the
sanitized `dist/` maps with the deployment for runtime/DevTools
symbolication, and preserve the `source-map-archive/web/` mirror (or otherwise
archive the full maps and matching JS) before deployment. They are not part of
normal page loading.

## Locate an error

1. Match the report's commit, runtime, and bundle filename to its build artifact.
2. Find the stack frame's generated JS filename, line, and column. Preserve these
   even if the function name is shortened by minification.
3. Open Chrome DevTools with JavaScript source maps enabled to resolve the
   deployed bundles to repository paths, lines, and columns automatically. The
   public maps intentionally omit `sourcesContent`, so DevTools may not display
   the original file body from the deployment alone. For full source viewing,
   load the archived JS and its complete `.map` from the `source-maps-web-*`
   artifact (the `source-map-archive/web/` mirror pairs them with the same
   hashed filenames) or use **Add source map** on the archived map; DevTools then
   maps the generated location to the original TypeScript/TSX body.
4. Use the React component stack and surrounding frames to understand the path
   that led to the error. A throwing line alone may not explain the bad data.

The error page lazy-loads the mapping code after a crash and fetches the
matching sanitized `.js.map` files from the application's own origin. It
resolves JavaScript and React component stack locations for the entry bundle,
the lazy error-page chunk, and every other shipped chunk where a mapping exists,
showing the resolved error stack near the top for screenshots. Copied reports
include the resolved stack and the original JavaScript stack verbatim. Mapping
does not mutate `Error.stack` itself.

Map downloads time out after eight seconds. Missing, invalid, offline,
external, or unmapped frames retain their original locations. Service-worker
frames whose map describes the workbox temporary generated file (and the
neutralized public `sw.js.map`) likewise show only the generated
`sw.js:line:column` location; other application frames in the same stack are
still resolved. The page and copy/reload controls remain usable while
resolution runs. If valid application map data is restored for a deployment,
the next copied report resolves those frames again. Older releases built
without maps cannot be reliably symbolicated using maps generated by a new
build.
