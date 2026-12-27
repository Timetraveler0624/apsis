# Security Policy / 安全策略

## Reporting a Vulnerability / 报告安全漏洞

Apsis runs locally with optional filesystem, terminal, browser automation (CDP), MCP server, and local webhook capabilities. If you discover a security vulnerability, **please do not disclose it in a public GitHub Issue**.

Apsis 支持本地文件读写、终端执行、浏览器自动化、MCP 与本地 Webhook 等高权限能力。如果你发现潜在安全漏洞，**请勿直接在公开 Issue 中披露细节**。

Instead, please submit a private report via GitHub:

- **Private Vulnerability Reporting**: [Report a vulnerability on GitHub](https://github.com/Timetraveler0624/apsis/security/advisories/new)

Please include a clear description of the issue, affected version and OS, reproduction steps, and potential impact. We prioritize security reports and will follow up as soon as possible.

请尽量提供受影响的版本、操作系统、清晰复现步骤与潜在影响范围。安全报告会获得最高优先级处理。

---

## Supported Versions / 维护版本

During the early `0.x` stage, security fixes are delivered on the **latest release** only.

在 `0.x` 早期阶段，安全修复仅针对**最新正式版本**提供。

---

## Privacy Reminder When Filing Regular Issues / 提交普通反馈时的隐私提醒

Before posting logs, screenshots, or configuration snippets in a public Issue, please verify that you have removed:

- API keys, OAuth tokens, and `$DSH_HOME/.credentials.yaml` contents
- Personal conversations, private memories (`$DSH_HOME/memory/`), or unredacted trace excerpts
- Sensitive local file paths or OS usernames

You can also use the built-in `/feedback` command inside Apsis, which automatically redacts common secrets and local usernames and shows a full preview before sending.

For execution permission boundaries (including why directory isolation `--mode` is not an OS sandbox) and the complete outbound network inventory, see the [Privacy & Security Model](https://apsis.dangolab.com/en/docs/reference/privacy-and-security/) ([中文版](https://apsis.dangolab.com/docs/reference/privacy-and-security/)).
