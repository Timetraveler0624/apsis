# Third-Party Notices & Attributions

`@apsis-ai/*` (`Apsis · 星回`) is released under the MIT License (`LICENSE`).

Portions of Apsis interoperate with or draw algorithmic and prompt design inspiration from the following open-source MIT / Apache-2.0 projects:

---

## 1. DeepSeek Harness (`@deepseek-ai/*`)

- **Repository**: https://github.com/deepseek-ai/deepseek-harness
- **License**: MIT License
- **Usage**: Installed via npm workspace catalog (`v0.2.2-rc.3`) with targeted compatibility patches under `patches/`.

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
