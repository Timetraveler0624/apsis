# Third-Party Notices & Attributions

`@apsis-ai/*` (`Apsis · 星回`) is released under the MIT License (`LICENSE`).

Portions of Apsis interoperate with or draw algorithmic and prompt design inspiration from the following open-source MIT / Apache-2.0 projects:

---

## 1. DeepSeek Harness (`@deepseek-ai/*`)

- **Repository**: https://github.com/deepseek-ai/deepseek-harness
- **License**: MIT License
- **Copyright**: `Copyright (c) 2026 DeepSeek`
- **Usage**: Installed via npm workspace catalog (`v0.2.2-rc.3`) with targeted compatibility patches under `patches/`. Additionally, `packages/core-infra/src/compaction.ts` adapts surface-range selection and automatic compaction listener orchestration from `@deepseek-ai/dsh-compaction-basic` (MIT), and `packages/llm-pi` (`@apsis-ai/llm-pi`) adapts and extends the provider adapter, durable replay envelope, Anthropic prefix-binding, and model discovery layers from `@deepseek-ai/dsh-llm-pi-ai` (MIT).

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

## 3. ONNX Runtime & HuggingFace Tokenizers

- **`onnxruntime-node`**: MIT License (`Copyright (c) Microsoft Corporation`)
- **`@huggingface/tokenizers`**: Apache License 2.0 (`Copyright (c) Hugging Face`)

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
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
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
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

---

## 5. Libraries.dev Micro-Interaction Packages (`border-beam`, `thinking-orbs`, `metal-fx`, `liquid-gooey`)

`@apsis-ai/ui-shell` consumes four npm packages from the Libraries.dev collection (`https://github.com/Jakubantalik/Libraries.dev`) via workspace catalog pins (`border-beam`, `thinking-orbs`, and `liquid-gooey` unmodified; `metal-fx@2.0.10` carries a targeted pnpm lifecycle bugfix patch described below):

- **`border-beam@1.3.0`** — MIT License (`Copyright (c) 2026 Jakub Antalik`)
- **`thinking-orbs@0.3.1`** — MIT License (`Copyright (c) 2026 Jakub Antalik`)
- **`metal-fx@2.0.10`** — MIT License (`Copyright (c) 2026 Jakub Antalik`), embedding unmodified Apache-2.0 Paper Shaders (`@paper-design/shaders@0.0.80`)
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

## 6. Optional Weather Data Services (Opt-In Only, Disabled by Default)

`@apsis-ai/ui-shell` makes **zero outbound network requests** by default. Only when a user explicitly enables "Follow real weather" and configures a reference city in Settings does the backend weather route query one of the following public services:

- **MET Norway Locationforecast 2.0** (`https://api.met.no/weatherapi/locationforecast/2.0/compact`, default): Data licensed under **CC BY 4.0** by the Norwegian Meteorological Institute (permitted for personal and commercial use with attribution; no implied endorsement).
- **OpenStreetMap Nominatim** (`https://nominatim.openstreetmap.org/search`, one-shot cached geocoding fallback only for cities outside the bundled offline coordinate table): Data © OpenStreetMap contributors, licensed under **ODbL 1.0**.
- **Open-Meteo** (`https://api.open-meteo.com`, optional user-selectable provider): Data licensed under **CC BY 4.0**; the public hosted free tier is limited to non-commercial use under Open-Meteo's terms of service.

---

## 7. Offline Artifact Preview Runtimes (`mermaid`, `sucrase`, `react` / `react-dom` UMD)

`@apsis-ai/ui-shell` bundles static offline browser runtimes under `lib/artifact-runtimes/` for local Mermaid diagram pre-rendering and isolated sandboxed JSX/TSX preview without external CDN requests:

- **`mermaid@12.4.1`** (`https://github.com/mermaid-js/mermaid`) — MIT License (`Copyright (c) 2014 - 2022 Knut Sveidqvist`)
- **`sucrase@3.35.1`** (`https://github.com/alangpierce/sucrase`) — MIT License (`Copyright (c) 2012-2018 various contributors`)
- **`react@18.3.1` & `react-dom@18.3.1`** (`https://github.com/facebook/react`) — MIT License (`Copyright (c) Meta Platforms, Inc. and affiliates.`)

---

## 8. Pi AI (`@earendil-works/pi-ai`)

- **Repository**: https://github.com/earendil-works/pi (`packages/ai`)
- **License**: MIT License
- **Author**: Mario Zechner (`@earendil-works/pi-ai`)
- **Usage**: Installed via npm workspace catalog (`^1.10.0`, unmodified with zero runtime patches) and consumed directly by `@apsis-ai/llm-pi` for multi-provider LLM wire protocols, streaming, and built-in model catalog metadata.

---

## 9. Agent Client Protocol TypeScript SDK (`@agentclientprotocol/sdk`)

- **Package**: `@agentclientprotocol/sdk@1.4.0` (transitive dependency of `@deepseek-ai/dsh-subagent-acp@0.2.2-rc.3`)
- **License**: Apache License 2.0
- **Usage**: Used unmodified by `@deepseek-ai/dsh-subagent-acp` to drive out-of-process ACP-compatible subagents over NDJSON stdio streams.


