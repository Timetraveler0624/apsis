import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import {
  VERSION,
  GITHUB,
  RELEASES,
  DOCS,
  AUTHOR,
  MIRROR,
  platforms,
  systems,
  installer,
} from './src/release.ts'

const links: Record<string, string> = { VERSION, GITHUB, RELEASES, DOCS, AUTHOR, MIRROR }
const fallback = platforms
  .map((p) => '<a href="' + installer(p).url + '">' + systems[p].name + ' · ' + systems[p].build + '</a>')
  .join('\n')

export default defineConfig({
  plugins: [
    {
      name: 'static-apsis-page',
      transformIndexHtml: {
        order: 'pre',
        handler(html) {
          return html
            .replace('<!--symbols-->', readFileSync(resolve(import.meta.dirname, 'src/symbols.html'), 'utf8'))
            .replace('<!--experience-->', readFileSync(resolve(import.meta.dirname, 'src/story.html'), 'utf8'))
            .replace('<!--atlas-->', readFileSync(resolve(import.meta.dirname, 'src/atlas.html'), 'utf8'))
            .replace('<!--download-->', readFileSync(resolve(import.meta.dirname, 'src/downloads.html'), 'utf8'))
            .replace('<!--installers-->', fallback)
            .replace(/\{\{([A-Z]+)\}\}/g, (_, key) => links[key])
        },
      },
    },
  ],
  appType: 'mpa',
  build: {
    target: 'es2020',
    outDir: '../dist-landing',
    emptyOutDir: true,
    rolldownOptions: { input: { home: resolve(import.meta.dirname, 'index.html') } },
  },
  server: { host: '127.0.0.1', port: 4324, strictPort: true },
  preview: { host: '127.0.0.1', port: 4324, strictPort: true },
})
