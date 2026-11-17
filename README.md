# Apsis · 星回

**Apsis** is an open-source, modular AI Agent Harness built on the [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) and Cordis microkernel ecosystem.

**Apsis（星回）** 是基于开源 DeepSeek Harness (`DSH`) 与 Cordis 微内核构建的模块化通用 AI Agent Harness。

## Highlights / 核心特性

- **Plugin-First Microkernel**: Non-invasive monorepo architecture (`@apsis-ai/*`) strictly decoupled via Cordis services and standard `DSH` bundles.
- **Plaintext-First Long-Term Memory**: Markdown-native source of truth with externalized worker-thread SQLite indexing and offline consolidation.
- **Multi-Agent Profiles & Group Collaboration**: Isolated agent profiles with instant Chat / Task mode switching and dynamic perspective projection.
- **Cross-Platform Ready**: Designed from day one for Windows, macOS, Linux desktop, and containerized cloud deployment.

## Requirements / 运行环境

- **Node.js**: `>= 24.9.0` (recommended: `24.21.0` LTS)
- **Package Manager**: `pnpm >= 10`

## Workspace Structure / 仓库结构

- `apps/host` — Isolated local profile launcher (`DSH_HOME` multi-environment separation)
- `apps/desktop` — Cross-platform Electron shell
- `packages/*` — Independent, modular `@apsis-ai/*` plugins and bundles

## License

[MIT](./LICENSE)
