import { describe, expect, it } from 'vitest'
import { buildArtifactSandboxSrcDoc } from '../src/client/artifacts/sandbox-builder.js'

function preview(code: string, kind: 'html' | 'svg' = 'html', allowExternal = false): string {
  return buildArtifactSandboxSrcDoc({ kind, code, title: 'Preview', allowExternal })
}

describe('artifact HTML navigation guards', () => {
  // The two postcard loops differ only by whitespace. A later > used to end a false <base> match.
  it.each(['j<base-1.2*u', 'j < base-1.2*u', 'j<base && j>0'])(
    'keeps the entire script for %s',
    condition => {
      const script = `<script>for(let j=y+u*1.7;${condition};j+=3.8*u)if(rand()<lights)put(c,rand()>.5?'#ffc28f':'#fb875b',k,j,1.3*u,1.4*u)</script>`
      expect(preview(script)).toContain(script)
      expect(preview(`<!doctype html><html><head><base href="/"></head><body>${script}</body></html>`))
        .toContain(`<head></head><body>${script}</body>`)
    },
  )

  it('preserves literal markup in raw text, attributes, comments and custom elements byte for byte', () => {
    const code = [
      '<!-- <base href="/comment/"> -->',
      '<script type="module" data-x=">">const html = \'<base href="/literal/"><meta http-equiv="refresh">\'</script>',
      '<style>p::before { content: "<base>"; }</style>',
      '<textarea><base target="_blank"></textarea>',
      '<p data-label="a <base> b">雨 🚂</p>',
      '<base-card>station</base-card>',
      '<meta name="description" content="http-equiv=refresh">',
    ].join('\r\n')
    expect(preview(code)).toContain(code)
  })

  it.each([false, true])('strips real base and refresh tags before and after scripts (HTTPS = %s)', allow => {
    const script = '<script>const compare = (n, base) => n<base && 3>1</script>'
    const doc = preview([
      '<!doctype html><html><head>🚂',
      '<BaSe\nHREF="a>b" target="_top">',
      '<META content="0; url=a>b" HTTP-EQUIV=ReFrEsH>',
      '<meta charset="utf-8">',
      '</head><body>',
      script,
      '<base/><meta http-equiv="  re&#102;resh " content="0">',
      '<template><base target=_blank></template>',
      '<p>done</p></body></html>',
    ].join(''), 'html', allow)
    expect(doc).toContain(`🚂<meta charset="utf-8"></head><body>${script}<template></template><p>done</p>`)
    expect(doc).toContain('base-uri &#39;none&#39;')
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<html>'))
  })

  it('applies the same rule to HTML inside SVG previews', () => {
    const code = '<svg><foreignObject><base href="/"><meta http-equiv="refresh"><script>if(i<base && j>0) draw()</script></foreignObject></svg>'
    expect(preview(code, 'svg')).toContain(
      '<svg><foreignObject><script>if(i<base && j>0) draw()</script></foreignObject></svg>',
    )
  })
})
