# Third-Party Notices & Attributions

`@apsis-ai/*` (`Apsis · 星回`) is released under the MIT License (`LICENSE`).

Portions of Apsis interoperate with, bundle, or draw algorithmic and prompt design inspiration from the following open-source MIT, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, and SIL OFL 1.1 projects. Standalone distributions of `@apsis-ai/ui-shell` carry complete verbatim upstream `LICENSE` and `NOTICE` texts for every bundled package in `packages/ui-shell/LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt` (alongside individual license/notice files under `packages/ui-shell/LICENSES/` and the full bundle inventory in `packages/ui-shell/THIRD_PARTY_NOTICES.md`).

---

## 1. DeepSeek Harness (`@deepseek-ai/*`)

- **Repository**: https://github.com/deepseek-ai/deepseek-harness
- **License**: MIT License
- **Copyright**: `Copyright (c) 2026 DeepSeek`
- **Usage**: Installed via npm workspace catalog (`v0.3.0-rc.5`) with targeted compatibility patches under `patches/`:
  - `patches/@deepseek-ai__dsh-base@0.3.0-rc.5.patch`: redirects the `llm-pi-ai` provider slot from `@deepseek-ai/dsh-llm-pi-ai` to `@apsis-ai/llm-pi`.
  - Additionally, `packages/core-infra/src/compaction.ts` adapts surface-range selection and automatic compaction listener orchestration from `@deepseek-ai/dsh-compaction-basic` (MIT), and `packages/llm-pi` (`@apsis-ai/llm-pi`) adapts and extends the provider adapter, durable replay envelope, Anthropic prefix-binding, and model discovery layers from `@deepseek-ai/dsh-llm-pi-ai` (MIT).

```text
MIT License

Copyright (c) 2026 DeepSeek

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
```

---

## 2. Hindsight (`vectorize-io/hindsight`)

- **Repository**: https://github.com/vectorize-io/hindsight
- **License**: MIT License
- **Copyright**: `Copyright (c) 2025 Vectorize AI, Inc.`
- **Usage**: Clean-room TypeScript adaptation of multi-channel Reciprocal Rank Fusion (`RRF`), bounded multiplicative recency & evidence-proof scoring, IDF-selective full-text query term selection, skip-not-break token-budget packing, and language-preserving / atomic single-facet extraction & consolidation prompt principles in `@apsis-ai/memory`.

```text
MIT License

Copyright (c) 2025 Vectorize AI, Inc.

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
```

---

## 3. ONNX Runtime, HuggingFace Tokenizers & Sharp

- **`onnxruntime-node@1.31.1`** (Intel macOS builds use **`1.23.2`**) — MIT License (`Copyright (c) Microsoft Corporation`)
- **`@huggingface/tokenizers@0.2.0`**: Apache License 2.0 (`Copyright (c) Hugging Face`) — full Apache License 2.0 text reproduced in [Section 12](#12-apache-license-version-20-full-text).
- **`sharp@0.35.5`** (`https://sharp.pixelplumbing.com`, Apache-2.0) — Packaged Linux desktop builds use **`@img/sharp-wasm32@0.35.5`** (`Apache-2.0 AND LGPL-3.0-or-later AND MIT`, `Copyright (c) Lovell Fuller` and libvips contributors) instead of `@img/sharp-linux-x64` to avoid GLib symbol collisions with Electron on Linux; its full `LICENSE` ships inside `resources/app.asar` at `host/node_modules/@img/sharp-wasm32/LICENSE`.

---

## 4. Bundled Offline Fonts (SIL Open Font License 1.1)

`@apsis-ai/ui-shell` bundles WOFF2 font slices (weights 400, 500, 600, 700 for UI/body/code and weight 400 for display greetings) offline for local rendering without CDN requests:

- **Inter** (`@fontsource/inter@5.3.0`): `Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)` — SIL Open Font License, Version 1.1
- **Noto Sans SC** (`@fontsource/noto-sans-sc@5.3.1`): `Copyright Google Inc.` (unicode-range sliced WOFF2 distribution) — SIL Open Font License, Version 1.1
- **JetBrains Mono** (`@fontsource/jetbrains-mono@5.3.0`): `Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)` — SIL Open Font License, Version 1.1
- **LXGW WenKai Screen (`霞鹜文楷 Screen`)** (`cn-fontsource-lxgw-wen-kai-screen@1.0.6`, upstream `https://github.com/lxgw/LxgwWenKai-Screen`, derived from FONTWORKS `Klee One`): `Copyright (c) 2020 FONTWORKS Inc.; Copyright (c) 2021-2024 Lxgw` (unicode-range sliced WOFF2 distribution) — SIL Open Font License, Version 1.1

```text
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining a
copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created using
the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE FONT SOFTWARE.
```

---

## 5. Libraries.dev Micro-Interaction Packages (`border-beam`, `thinking-orbs`, `metal-fx`, `liquid-gooey`)

`@apsis-ai/ui-shell` bundles four npm packages from the Libraries.dev collection (`https://github.com/Jakubantalik/Libraries.dev`) via workspace catalog pins (`border-beam`, `thinking-orbs`, and `liquid-gooey` unmodified; `metal-fx@2.0.10` carries a targeted pnpm lifecycle bugfix patch described below):

- **`border-beam@1.3.0`** — MIT License (`Copyright (c) 2026 Jakub Antalik`)
- **`thinking-orbs@0.3.1`** — MIT License (`Copyright (c) 2026 Jakub Antalik`)
- **`metal-fx@2.0.10`** — MIT License (`Copyright (c) 2026 Jakub Antalik`), embedding unmodified Apache-2.0 Paper Shaders (`@paper-design/shaders@0.0.80`; full Apache License 2.0 text in [Section 12](#12-apache-license-version-20-full-text))
  - **Local runtime bugfix patch (`patches/metal-fx@2.0.10.patch`)**: strictly fixes two host-lifecycle/WebGL cleanup bugs in `dist/index.es.js` and `dist/index.cjs.js` without modifying any shader source or visual behavior:
    1. Guards `webglcontextlost`/`webglcontextrestored` handlers against stale torn-down contexts (`x === state`) and removes both listeners on renderer teardown (`xr`/`Cr`) to prevent cross-context poisoning during React StrictMode double-mounts and hot-remounts.
    2. Moves the module-top-level `document:visibilitychange` listener and `#metal-fx-styles` injection into the shared renderer lifecycle (`Kn`/`no` & `xr`/`Cr`) after host 2D/WebGL2 context acquisition succeeds (with full rollback on error paths and lazy preset application), so failed mounts or hot-disabling `@apsis-ai/ui-shell` leave zero leaked document listeners and subsequent valid mounts cleanly re-inject styles.
- **`liquid-gooey@0.2.1`** — MIT License (`Copyright (c) 2026 Jakub`)

```text
MIT License

Copyright (c) 2026 Jakub Antalik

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
```

### Embedded Paper Shaders Notice (`metal-fx@2.0.10` `NOTICE`, Apache License 2.0)

```text
metal-fx
Copyright (c) Jakub Antalik

This product includes software developed by Paper Design, Inc.

  Paper Shaders (https://github.com/paper-design/shaders)
  Copyright (c) Paper Design, Inc.
  Licensed under the Apache License, Version 2.0
  http://www.apache.org/licenses/LICENSE-2.0

Specifically:

  * The `liquidMetal` fragment shader is consumed unmodified at build time
    from the `@paper-design/shaders` npm package and inlined into the
    distributed bundle. See src/engine/shaders.ts.

  * The sizing vertex shader in src/engine/shaders.ts (`VERT_SHADER_SRC`) is
    copied verbatim from `packages/shaders/src/vertex-shader.ts` @ 0.0.80.
    It is vendored rather than imported because the package exposes it only
    through `ShaderMount`, which owns its own canvas and animation loop.

No changes were made to either shader's source.
```

---

## 6. Lucide Icons (`lucide-react`)

`@apsis-ai/ui-shell` bundles icons from **`lucide-react@1.91.0`** (`https://lucide.dev`, ISC License), including icons derived from the Feather project (MIT License). Full verbatim text is also distributed inside `packages/ui-shell/LICENSES/lucide-react.LICENSE.txt`.

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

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
```

---

## 7. Optional Weather Data Services (Opt-In Only, Disabled by Default)

`@apsis-ai/ui-shell` makes **zero outbound network requests** by default. Only when a user explicitly enables "Follow real weather" and configures a reference city in Settings does the backend weather route query one of the following public services:

- **MET Norway Locationforecast 2.0** (`https://api.met.no/weatherapi/locationforecast/2.0/compact`, default): Data licensed under **CC BY 4.0** by the Norwegian Meteorological Institute (permitted for personal and commercial use with attribution; no implied endorsement).
- **OpenStreetMap Nominatim** (`https://nominatim.openstreetmap.org/search`, one-shot cached geocoding fallback only for cities outside the bundled offline coordinate table): Data © OpenStreetMap contributors, licensed under **ODbL 1.0**.
- **Open-Meteo** (`https://api.open-meteo.com`, optional user-selectable provider): Data licensed under **CC BY 4.0**; the public hosted free tier is limited to non-commercial use under Open-Meteo's terms of service.

---

## 8. Offline Artifact Preview Runtimes (`mermaid`, `sucrase`, `react` / `react-dom` Local IIFE)

HTML and SVG preview preparation in `lib/client.browser.js` uses **`parse5@8.1.1`** (MIT, Ivan Nikulin) and **`entities@9.0.0`** (BSD-2-Clause, Felix Böhm). Both license texts are included in [the UI bundle license inventory](packages/ui-shell/LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt).

`@apsis-ai/ui-shell` builds standalone offline browser IIFE runtimes under `lib/artifact-runtimes/` via `packages/ui-shell/scripts/prepare-artifact-runtimes.mjs` for local Mermaid diagram pre-rendering and isolated sandboxed JSX/TSX preview without external CDN requests. Every bundled third-party package discovered from the Rolldown module graph has its full verbatim upstream `LICENSE` / `NOTICE` text compiled into `packages/ui-shell/LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt` (and indexed in `packages/ui-shell/THIRD_PARTY_NOTICES.md`):

- **`react@19.3.1`, `react-dom@19.3.1`, and `scheduler@0.28.0`** (`https://github.com/facebook/react`, locally bundled browser IIFEs) — MIT License (`Copyright (c) Meta Platforms, Inc. and affiliates.`)
- **`sucrase@3.35.1`** (`https://github.com/alangpierce/sucrase`, locally bundled browser IIFE exposing `globalThis.ApsisSucrase`) — MIT License (`Copyright (c) 2012-2018 various contributors`), with the following actual dependencies inlined into `lib/artifact-runtimes/sucrase.min.js`:
  - **`ts-interface-checker@0.1.13`** (`Dmitry S, Grist Labs`) — **Apache License 2.0** (full text in [Section 12](#12-apache-license-version-20-full-text))
  - **`lines-and-columns@1.2.4`** (`Copyright (c) 2015 Brian Donovan`) — **MIT License**
  - **`@jridgewell/gen-mapping@0.3.13`**, **`@jridgewell/resolve-uri@3.1.3`**, **`@jridgewell/sourcemap-codec@1.6.0`**, **`@jridgewell/trace-mapping@0.3.31`** (`Copyright 2019–2024 Justin Ridgewell`) — **MIT License**
- **`mermaid@12.4.1`** (`https://github.com/mermaid-js/mermaid`, locally bundled browser IIFE built from `mermaid/dist/mermaid.core.mjs` with **`elkjs` and `@mermaid-js/layout-elk` explicitly excluded** and verified absent at build time) — MIT License (`Copyright (c) 2014 - 2022 Knut Sveidqvist`), with all 62 actual permissive dependencies inlined into `lib/artifact-runtimes/mermaid.min.js`:
  - **`dompurify@3.5.1`** (`Dr.-Ing. Mario Heiderich, Cure53`) — **Apache License 2.0** (elected from `MPL-2.0 OR Apache-2.0`; full text in [Section 12](#12-apache-license-version-20-full-text))
  - **`chevrotain@13.2.0`** & **`@chevrotain/{gast,regexp-to-ast,utils}@13.2.0`** (`Shahar Soel & Chevrotain contributors`) — **Apache License 2.0** (full text in [Section 12](#12-apache-license-version-20-full-text))
  - **`d3@7.9.2`** & ISC `d3-*` subpackages (`d3-array@3.2.5`, `d3-axis@3.0.1`, `d3-brush@3.0.1`, `d3-chord@3.0.2`, `d3-color@3.1.1`, `d3-contour@4.0.3`, `d3-delaunay@6.0.6` [`Copyright 2018-2026 Observable, Inc.; Copyright 2021 Mapbox`], `d3-dispatch@3.0.2`, `d3-drag@3.0.1`, `d3-dsv@3.0.2`, `d3-fetch@3.0.2`, `d3-force@3.0.1`, `d3-format@3.1.3`, `d3-geo@3.1.2` [`Copyright 2010-2026 Mike Bostock; Copyright 2008-2012 Charles Karney`], `d3-hierarchy@3.1.3`, `d3-interpolate@3.0.2`, `d3-path@3.1.1`, `d3-polygon@3.0.2`, `d3-quadtree@3.0.2`, `d3-random@3.0.2`, `d3-scale@4.0.3`, `d3-scale-chromatic@3.1.1` [`Copyright 2010-2026 Mike Bostock; Copyright 2002 Cynthia Brewer, Mark Harrower, and The Pennsylvania State University`], `d3-selection@3.0.1`, `d3-shape@3.2.1`, `d3-time@3.1.1`, `d3-time-format@4.1.1`, `d3-timer@3.0.2`, `d3-transition@3.0.2`, `d3-zoom@3.0.1`) — **ISC License** (`Copyright 2010-2026 Mike Bostock`, plus package-specific co-authors noted above)
  - **`d3-sankey@0.12.3`** (`Copyright 2015, Mike Bostock`), **`d3-ease@3.0.2`** (`Copyright 2010-2026 Mike Bostock; Copyright 2001 Robert Penner`), **`d3-array@2.12.1`** (`Copyright 2010-2020 Mike Bostock`), **`d3-path@1.0.9`** (`Copyright 2015-2016 Mike Bostock`), **`d3-shape@1.3.7`** (`Copyright 2010-2015 Mike Bostock`) — **BSD-3-Clause License**
  - **`es-toolkit@1.53.2`** (`Copyright (c) 2024 Viva Republica, Inc.`) — **MIT License** (includes Lodash-derived compatibility attribution `NOTICE`, reproduced in `packages/ui-shell/LICENSES/es-toolkit.NOTICE.txt` and `BUNDLED_THIRD_PARTY_LICENSES.txt`)
  - **MIT-licensed Mermaid dependencies** (full verbatim licenses in `packages/ui-shell/LICENSES/BUNDLED_THIRD_PARTY_LICENSES.txt`):
    - `dayjs@1.11.23` (`Copyright (c) 2018-present, iamkun`)
    - `katex@0.18.10` (`Copyright (c) 2013-2020 Khan Academy and other contributors`)
    - `cytoscape@3.35.0` (`Copyright (c) 2016-2026, The Cytoscape Consortium.`)
    - `cytoscape-cose-bilkent@4.1.0` (`Copyright (c) 2016-2018, The Cytoscape Consortium.`)
    - `cytoscape-fcose@2.2.0` (`Copyright (c) 2018 - present, iVis-at-Bilkent.`)
    - `cose-base@1.0.3` & `cose-base@2.2.0` (`Copyright (c) 2019 - present, iVis@Bilkent.`)
    - `layout-base@1.0.2` & `layout-base@2.0.1` (`Copyright (c) 2019 iVis@Bilkent`)
    - `dagre-d3-es@7.0.14` (`Copyright (c) 2012-2014 Chris Pettitt`)
    - `khroma@2.1.0` (`Copyright (c) 2019-present Fabio Spampinato, Andrew Maney`)
    - `lodash-es@4.18.1` (`Copyright OpenJS Foundation and other contributors; Based on Underscore.js, copyright Jeremy Ashkenas`)
    - `marked@16.4.2` (`Copyright (c) 2018+, MarkedJS; Copyright (c) 2011-2018, Christopher Jeffrey; Copyright © 2004, John Gruber`)
    - `roughjs@4.6.6` (`Copyright (c) 2019 Preet Shihn`)
    - `stylis@4.4.0` (`Copyright (c) 2016-present Sultan Tarimo`)
    - `ts-dedent@2.3.0` (`Copyright (c) 2018 Tamino Martinius`)
    - `@braintree/sanitize-url@7.1.2` (`Copyright (c) 2017 Braintree`)
    - `@iconify/utils@3.1.8` (`Copyright (c) 2021-PRESENT Vjacheslav Trushkin`)
    - `@mermaid-js/parser@2.0.1` (`Copyright (c) 2023 Yokozuna59`)
    - `@upsetjs/venn.js@2.0.0` (`Copyright (c) 2013 Ben Frederickson; Copyright (c) 2021 Samuel Gratzl`)

### BSD-3-Clause Notice (`d3-sankey@0.12.3`, `d3-ease@3.0.2`)

```text
Copyright 2010-2026 Mike Bostock
Copyright 2001 Robert Penner
All rights reserved.

Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

* Neither the name of the author nor the names of contributors may be used to
  endorse or promote products derived from this software without specific prior
  written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE, ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## 9. Pi AI (`@earendil-works/pi-ai`)

- **Repository**: https://github.com/earendil-works/pi (`packages/ai`)
- **License**: MIT License
- **Author**: Mario Zechner (`@earendil-works/pi-ai`)
- **Usage**: Installed via npm workspace catalog (`^1.10.0`, unmodified with zero runtime patches) and consumed directly by `@apsis-ai/llm-pi` for multi-provider LLM wire protocols, streaming, and built-in model catalog metadata.

---

## 10. Agent Client Protocol TypeScript SDK (`@agentclientprotocol/sdk`)

- **Package**: `@agentclientprotocol/sdk@1.4.0` (transitive dependency of `@deepseek-ai/dsh-subagent-acp@0.3.0-rc.5`)
- **License**: Apache License 2.0 (full text in [Section 12](#12-apache-license-version-20-full-text))
- **Usage**: Used unmodified by `@deepseek-ai/dsh-subagent-acp` to drive out-of-process ACP-compatible subagents over NDJSON stdio streams.

---

## 11. `node-pty` (`patches/node-pty@1.2.0-beta.15.patch`)

- **Package**: `node-pty@1.2.0-beta.15` (`https://github.com/microsoft/node-pty`, transitive dependency of DeepSeek Harness terminal runtime)
- **License**: MIT License (`Copyright (c) 2012-2015, Christopher Jeffrey; Copyright (c) 2016, Daniel Imms; Copyright (c) 2018 - present Microsoft Corporation`)
- **Local compatibility patch (`patches/node-pty@1.2.0-beta.15.patch`, aligned with DeepSeek Harness)**:
  1. `lib/unixTerminal.js`: adds support for resolving `spawn-helper` via `process.env.DSH_NODE_PTY_SPAWN_HELPER` or an executable-sibling `${process.execPath}-spawn-helper` path before falling back to the package-relative helper path (enabling embedded/packaged runtimes).
  2. `lib/windowsPtyAgent.js`: invokes `this._conoutSocketWorker.dispose()` immediately inside `kill()` so Windows ConPTY processes that exit without emitting trailing output still drain and terminate cleanly without hanging.

---

## Bundled desktop package manager and updater

Desktop installers include [pnpm 11.28.5](https://github.com/pnpm/pnpm) for profile plugin management.
The MIT license and copyright notice ship with the package at `resources/runtime/pnpm/LICENSE`.

The desktop update client uses [electron-updater 6.8.11](https://github.com/electron-userland/electron-builder/tree/master/packages/electron-updater) (MIT, Copyright (c) 2015 Loopline Systems). Its license ships inside `resources/app.asar` at `node_modules/electron-updater/LICENSE`.

---

## 12. Apache License, Version 2.0 (Full Text)

Applies to `@huggingface/tokenizers@0.2.0`, `@paper-design/shaders@0.0.80` (embedded in `metal-fx@2.0.10`), `ts-interface-checker@0.1.13` (inlined in `sucrase.min.js`), `dompurify@3.5.1` (elected under Apache-2.0 inside `mermaid.min.js`), `chevrotain@13.2.0` / `@chevrotain/*@13.2.0`, and `@agentclientprotocol/sdk@1.4.0`:

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS
```
