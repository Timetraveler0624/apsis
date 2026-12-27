# Contributing to Apsis / 参与贡献

Thank you for your interest in **Apsis (星回)**.

Apsis is an open-source project maintained by an independent developer under the [MIT License](./LICENSE). Issues and pull requests are reviewed in batches on a best-effort basis without a fixed response or resolution SLA.

感谢你关注并愿意参与 **Apsis（星回）**。Apsis 是由独立开发者维护的 MIT 开源项目，Issue 与 PR 会按节奏分批处理，暂不承诺固定响应或修复期限。

---

## Before You Start / 开始之前

- **Small fixes & docs are always welcome**: Bug fixes, typo corrections, documentation improvements, and focused test additions can be submitted directly as a pull request.
- **Discuss new features first**: Before working on a new feature, UI redesign, or architectural change, please open a [Feature Request](https://github.com/Timetraveler0624/apsis/issues/new/choose) to align on product direction. Apsis favors a calm, restrained interface and deliberately avoids feature bloat—unsolicited large PRs that diverge from the project's direction may be politely closed.
- **Keep contributions open-source neutral**: Do not include personal paths, private credentials, or non-free / copyleft-incompatible dependencies.

- **随时欢迎小修复与文档贡献**：明确的 Bug 修复、文案与翻译纠错、文档完善与补充测试，可直接提交 PR。
- **新功能与大改动请先对齐方向**：在动手实现新功能、界面改版或较大架构调整前，请先提交功能建议 Issue 沟通方向。Apsis 坚持克制、低干扰的产品取向，未经事先讨论直接提交的大型 PR 可能会被礼貌关闭。
- **保持开源中立与合规**：请勿在代码、文档或测试中带入本机绝对路径、个人密钥或与 MIT 不兼容的依赖；新增第三方依赖时请同步核对 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## Local Development & Verification / 本地开发与自测

Requirements: **Node.js `^24.22.3 || >=26.13.1`** and **`pnpm@11.28.5`**.

```bash
pnpm install                                    # Install monorepo dependencies
pnpm run build                                  # Build all Node + browser packages
pnpm run typecheck                              # Typecheck workspace
pnpm run lint:tokens                            # Verify UI design token hygiene
pnpm test                                       # Run unit & regression test suite
node site/scripts/verify-docs-truth.mjs --mode=all  # Verify docs & release metadata parity
```

For interactive development, use isolated dev mode so your daily production data (`~/.apsis`) stays untouched:

```bash
pnpm dev            # Isolated dev host (~/.apsis-dev, port 3180)
pnpm dev:desktop    # Electron desktop shell in dev mode
```

If your change updates user-visible behavior, shortcuts, settings, or storage formats, please update the corresponding bilingual docs under `site/src/content/docs/` and the built-in `packages/agent-profile/skills/apsis-doc/` reference where applicable, and add an entry under `[Unreleased]` in [CHANGELOG.md](./CHANGELOG.md).

如果改动涉及用户可见功能、快捷键、设置项或本地存储结构，请同步更新 `site/src/content/docs/` 下的中英文档、应用内 `packages/agent-profile/skills/apsis-doc/` 对应说明，并在 [CHANGELOG.md](./CHANGELOG.md) 的 `[Unreleased]` 区块记上一行。
