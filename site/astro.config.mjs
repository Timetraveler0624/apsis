import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

const siteUrl = (process.env.SITE_URL || 'https://apsis.dangolab.com').replace(/\/+$/, '');
const socialImage = `${siteUrl}/showcase/og.jpg`;
const socialImageAlt = 'Apsis · 星回 — 有长期记忆的开源桌面 AI / Open-source desktop AI with long-term memory';

export default defineConfig({
  site: siteUrl,
  devToolbar: { enabled: false },
  integrations: [
    starlight({
      title: {
        'zh-CN': 'Apsis · 星回',
        en: 'Apsis',
      },
      disable404Route: true,
      description:
        'Apsis（星回）开源模块化 AI Agent Harness 与伙伴桌面空间官方文档 / Official documentation for Apsis, an open-source modular AI Agent Harness and partner workspace.',
      favicon: '/favicon.svg',
      logo: {
        dark: './src/assets/apsis-mark.svg',
        light: './src/assets/apsis-mark-light.svg',
        alt: 'Apsis',
      },
      defaultLocale: 'root',
      locales: {
        root: {
          label: '简体中文',
          lang: 'zh-CN',
        },
        en: {
          label: 'English',
          lang: 'en',
        },
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/Timetraveler0624/apsis',
        },
      ],
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: socialImage } },
        { tag: 'meta', attrs: { property: 'og:image:type', content: 'image/jpeg' } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { property: 'og:image:alt', content: socialImageAlt } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: socialImage } },
        { tag: 'meta', attrs: { name: 'twitter:image:alt', content: socialImageAlt } },
        {
          tag: 'link',
          attrs: {
            rel: 'alternate',
            type: 'text/plain',
            href: '/llms.txt',
            title: 'Apsis Documentation Index for LLMs',
          },
        },
      ],
      customCss: [
        '@fontsource-variable/manrope',
        '@fontsource-variable/inter',
        './src/styles/apsis-theme.css',
      ],
      components: {
        SiteTitle: './src/components/SiteTitle.astro',
        SocialIcons: './src/components/SocialIcons.astro',
        ThemeProvider: './src/components/ThemeProvider.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
      },
      expressiveCode: {
        themes: ['nord', 'github-light'],
        styleOverrides: {
          borderRadius: '0.625rem',
        },
      },
      pagefind: true,
      tableOfContents: {
        minHeadingLevel: 2,
        maxHeadingLevel: 3,
      },
      sidebar: [
        {
          slug: 'docs',
          label: '文档总览',
          translations: {
            en: 'Documentation Overview',
          },
        },
        {
          label: '快速上手',
          translations: {
            en: 'Getting Started',
          },
          items: [
            { slug: 'docs/getting-started/welcome' },
            { slug: 'docs/getting-started/install' },
            { slug: 'docs/getting-started/first-model' },
            { slug: 'docs/getting-started/first-session' },
          ],
        },
        {
          label: '日常体验与伙伴世界',
          translations: {
            en: 'Daily Guides & Partners',
          },
          items: [
            { slug: 'docs/guides/partners-and-persona' },
            { slug: 'docs/guides/memory-and-journal' },
            { slug: 'docs/guides/lounge-and-atlas' },
            { slug: 'docs/guides/chat-workflow' },
            { slug: 'docs/guides/appearance-and-updates' },
          ],
        },
        {
          label: '进阶能力与可扩展生态',
          translations: {
            en: 'Advanced & Ecosystem',
          },
          items: [
            { slug: 'docs/advanced/mcp-servers' },
            { slug: 'docs/advanced/skills-and-presets' },
            { slug: 'docs/advanced/subagents-and-lsp' },
            { slug: 'docs/advanced/automations-and-web' },
          ],
        },
        {
          label: '精确参考手册',
          translations: {
            en: 'Reference',
          },
          items: [
            { slug: 'docs/reference/shortcuts-and-commands' },
            { slug: 'docs/reference/data-and-storage' },
            { slug: 'docs/reference/privacy-and-security' },
            { slug: 'docs/reference/troubleshooting' },
          ],
        },
      ],
    }),
  ],
});
