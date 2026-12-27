# Third-Party Notices

Gugo is distributed under the MIT License. The following components retain
their own copyright and license terms. This file is informational and does not
replace the license text shipped by each dependency.

## Vendored browser runtime

These files are committed under `public/sandbox/` so previews also work in
air-gapped environments.

| File | Component | Version | Source | License |
|---|---|---:|---|---|
| `babel.standalone.js` | `@babel/standalone` | 7.29.7 | https://unpkg.com/@babel/standalone@7.29.7/babel.min.js | MIT |
| `react.umd.js` | React development UMD | 18.3.1 | https://unpkg.com/react@18.3.1/umd/react.development.js | MIT |
| `react-dom.umd.js` | ReactDOM development UMD | 18.3.1 | https://unpkg.com/react-dom@18.3.1/umd/react-dom.development.js | MIT |
| `tailwind.js` | Tailwind CSS Play CDN | 3.4.17 | https://cdn.tailwindcss.com/3.4.17 | MIT |

Upstream license texts:

- Babel: https://github.com/babel/babel/blob/main/LICENSE
- React and ReactDOM: https://github.com/facebook/react/blob/main/LICENSE
- Tailwind CSS: https://github.com/tailwindlabs/tailwindcss/blob/v3.4.17/LICENSE

The checked-in Babel bundle also includes the upstream
`regenerator-runtime` MIT notice in its source banner.

The offline artifact preview sandbox additionally vendors the unmodified
browser distributions of `mermaid@10.9.5` and `chart.js@4.4.1`, both under the
MIT license. Their exact source URLs and SHA-256 verification procedure are
recorded in `public/sandbox/README.md`. These copies replace runtime CDN loads;
Gugo does not contact those source URLs while rendering a preview.

## Bundled Windows media sidecars

The Windows desktop installer contains separate `ffmpeg.exe` and `ffprobe.exe`
sidecars. They are staged at release time from exact npm development
dependencies; the large executable files are intentionally not committed to
this repository.

| Sidecar | Resolver wrapper | Windows binary package | Exact reported build | Build source | Binary license |
|---|---|---|---|---|---|
| `ffmpeg.exe` | `@ffmpeg-installer/ffmpeg@1.1.0` | `@ffmpeg-installer/win32-x64@4.1.0` | `N-92722-gf22fcd4483` (`20181217-f22fcd4`) | [Zeranoe Windows 64-bit static build recorded by the package](https://www.npmjs.com/package/@ffmpeg-installer/win32-x64/v/4.1.0) | GNU General Public License version 3 |
| `ffprobe.exe` | `@ffprobe-installer/ffprobe@2.1.2` | `@ffprobe-installer/win32-x64@5.1.0` | `2023-02-13-git-2296078397-essentials_build-www.gyan.dev` (`20230213-2296078`) | [Gyan.dev Windows build](https://www.gyan.dev/ffmpeg/builds/) | GNU General Public License version 3 |

Both binaries report builds configured with `--enable-gpl` and
`--enable-version3`. The wrapper JavaScript packages declare LGPL-2.1, but
that does not replace the GPLv3 terms of the bundled executables. Corresponding
FFmpeg source revisions are available at
[`f22fcd4483`](https://github.com/FFmpeg/FFmpeg/tree/f22fcd4483) and
[`2296078397`](https://github.com/FFmpeg/FFmpeg/tree/2296078397). The complete
GPLv3 text is shipped as `resources/licenses/GPL-3.0.txt`; hashes and detailed
staging provenance are in `resources/licenses/FFMPEG-SIDECARS.md`.

## Sharp and libvips

Image transforms use `sharp@0.35.3` (Apache-2.0). Its platform packages ship
prebuilt libvips shared libraries under `LGPL-3.0-or-later`; the exact package
selected by npm depends on the operating system and CPU architecture. Gugo
loads these as replaceable shared libraries and does not modify libvips.

The complete LGPLv3 supplement and the incorporated GPLv3 terms are shipped as
`resources/licenses/LGPL-3.0.txt` and `resources/licenses/GPL-3.0.txt`.
Corresponding libvips source is available from
[libvips/libvips](https://github.com/libvips/libvips); Sharp's platform build
and packaging sources are available from
[lovell/sharp](https://github.com/lovell/sharp). The installed npm platform
package also records its precise binary and dependency versions.

## Direct production dependencies

Exact installed versions are resolved by `package-lock.json`. The direct
runtime dependency families and declared licenses are:

| Package | License |
|---|---|
| `@e965/xlsx` | Apache-2.0 |
| `@larksuiteoapi/node-sdk` | MIT |
| `@fontsource-variable/noto-sans-sc` | OFL-1.1 |
| `@tailwindcss/typography` | MIT |
| `better-sqlite3` | MIT |
| `framer-motion` | MIT |
| `fontkit` | MIT |
| `highlight.js` | BSD-3-Clause |
| `html-to-image` | MIT |
| `jsdom` | MIT |
| `jszip` | MIT OR GPL-3.0-or-later; Gugo uses it under MIT |
| `lucide-react` | ISC |
| `node-unrar-js` | MIT; bundles the official UnRAR source under the upstream UnRAR source license |
| `pdf-lib` | MIT |
| `pdfjs-dist` | Apache-2.0 |
| `pptxgenjs` | MIT |
| `qrcode` | MIT |
| `react`, `react-dom` | MIT |
| `react-markdown`, `rehype-highlight`, `rehype-sanitize`, `remark-gfm` | MIT |
| `sharp` | Apache-2.0; platform libvips shared libraries are LGPL-3.0-or-later |
| `undici` | MIT |
| `zod` | MIT |

## Bundled UI font

The browser UI self-hosts **Noto Sans SC Variable** from
`@fontsource-variable/noto-sans-sc@5.3.1` (Google Inc.), licensed under
**SIL Open Font License 1.1 (OFL-1.1)**. The exact package and integrity are
locked in `package-lock.json`; source and font metadata are available at
https://github.com/fontsource/font-files/tree/main/fonts/variable/noto-sans-sc
and https://fontsource.org/fonts/noto-sans-sc.

The unmodified package CSS uses `font-display: swap`, unicode-range WOFF2
subsets and a continuous 100–900 weight axis (including the UI's 400–700 and
650 weights). Vite bundles the local font files; no runtime font CDN is used.
The complete upstream copyright notice and OFL text are also shipped as
`public/licenses/NotoSansSC-OFL-1.1.txt`, copied by Vite to
`dist/licenses/NotoSansSC-OFL-1.1.txt`. Existing Web (`dist`) and desktop
(`dist/**/*`) release file lists include that license beside the built assets.
This UI font is separate from the server-only PDF TTF below; same-page Office
fallback content retains its original default stack, and authored document
fonts and iframe previews are not replaced.

## Bundled PDF font

`server/assets/fonts/NotoSansSC-Regular.ttf` is a weight-400 static instance of
Noto Sans SC from Google Fonts. It is redistributed under the SIL Open Font
License 1.1 so PDF watermarks, text overlays, and form appearances can embed
Chinese glyphs without relying on host fonts. The complete license, source,
conversion details, and checksum are shipped beside the font in
`server/assets/fonts/OFL.txt` and `server/assets/fonts/README.md`.

Run `npm run licenses` after dependency changes. The command inspects every
package in the production lock graph and fails on missing, unknown, or
non-allowlisted license metadata.


## Feishu long-connection implementation

`server/adapters/social/feishuSocketTransport.js` adapts the long-connection
lifecycle and event-dispatch approach from
[xmanrui/dsh-im, feishu-runtime.mjs at commit 6494e8c24a89b84d7d62b2b555b17cece077512b](https://github.com/xmanrui/dsh-im/blob/6494e8c24a89b84d7d62b2b555b17cece077512b/src/channels/feishu/feishu-runtime.mjs).
It is not a DSH runtime or client injection. Gugo modifies the implementation
to retain its own outbound network, authorization, and delivery boundaries.

The official `@larksuiteoapi/node-sdk@1.73.0` (MIT, Lark Technologies Pte. Ltd.)
is a pinned npm dependency; its license is shipped with that package.

Original [dsh-im MIT License](https://github.com/xmanrui/dsh-im/blob/6494e8c24a89b84d7d62b2b555b17cece077512b/LICENSE):

MIT License

Copyright (c) 2026 xmanrui

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


## DeepSeek Harness official tool tutorial fixture

`server/plugins/dsh/greetFixture.js` adapts only the official code example in
[DeepSeek Harness, Build a tool, release dsh-v0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/user/develop/basic/tool.md).
The release is pinned to commit `9c2670d3bce5275e0d1610272958121af87787bb`.
The tutorial's tool name, dependency declaration, parameter specification,
canonical greeting value, and text renderer are retained. Gugo drops the
TypeScript-only Cordis import and substitutes an audited local implementation
of the small `defineTool` / `ctx.tools.register` boundary. No DSH runtime,
npm package, or arbitrary plugin code is loaded by this fixture.

Copyright (c) 2026 DeepSeek. The fixture is redistributed under the upstream
[MIT License](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/LICENSE).
The complete original license and copyright notice are shipped alongside the
fixture at `server/plugins/dsh/fixtures/LICENSE.deepseek`. Gugo's local
adapter and tests are separate implementation code, not upstream DSH source.
