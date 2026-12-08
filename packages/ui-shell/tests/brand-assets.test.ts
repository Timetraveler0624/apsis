import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import {
  APSIS_BRAND_ROUTE_PREFIX,
  APSIS_FAVICON_ICO_PATH,
  createApsisBrandResource,
} from '../src/brand-route.js'
import {
  ApsisHeroBrandCard,
  APSIS_HOME_BRAND_MARK_SRC,
  computeHeroBrandCardPose,
} from '../src/client/home/ApsisHeroBrandCard.js'
import { mountApsisBrandFavicons } from '../src/client/shell/brand-favicon.js'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const BRAND_ASSETS_DIR = join(THIS_DIR, '..', 'assets', 'brand')

describe('Apsis web brand assets route & favicon lifecycle', () => {
  it('serves adaptive favicon.svg, /apsis-brand/favicon.ico, /favicon.ico, and apple-touch-icon.png with ETag & security guards', async () => {
    const resource = createApsisBrandResource(BRAND_ASSETS_DIR)

    // 1. Adaptive SVG favicon
    const svgRes = await resource(new Request(`http://127.0.0.1${APSIS_BRAND_ROUTE_PREFIX}/favicon.svg`))
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
    expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff')
    const svgEtag = svgRes.headers.get('etag')
    expect(svgEtag).toBeTruthy()
    const svgText = await svgRes.text()
    expect(svgText).toContain('prefers-color-scheme: dark')
    expect(svgText).toContain('<svg')

    // Conditional 304
    const svg304 = await resource(
      new Request(`http://127.0.0.1${APSIS_BRAND_ROUTE_PREFIX}/favicon.svg`, {
        headers: { 'if-none-match': svgEtag! },
      }),
    )
    expect(svg304.status).toBe(304)

    // 2. Root /favicon.ico exact path & HEAD
    const icoRes = await resource(new Request(`http://127.0.0.1${APSIS_FAVICON_ICO_PATH}`))
    expect(icoRes.status).toBe(200)
    expect(icoRes.headers.get('content-type')).toBe('image/x-icon')
    const icoBytes = Buffer.from(await icoRes.arrayBuffer())
    expect(icoBytes.readUInt16LE(0)).toBe(0)
    expect(icoBytes.readUInt16LE(2)).toBe(1)

    const headRes = await resource(
      new Request(`http://127.0.0.1${APSIS_BRAND_ROUTE_PREFIX}/apple-touch-icon.png`, {
        method: 'HEAD',
      }),
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('content-type')).toBe('image/png')
    expect(Number(headRes.headers.get('content-length'))).toBeGreaterThan(1000)

    const markRes = await resource(
      new Request(`http://127.0.0.1${APSIS_HOME_BRAND_MARK_SRC}`),
    )
    expect(markRes.status).toBe(200)
    expect(markRes.headers.get('content-type')).toBe('image/png')
    const markBytes = Buffer.from(await markRes.arrayBuffer())
    expect(markBytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))

    // 3. Reject unsupported methods, path traversal, and non-allowlisted filenames
    const postRes = await resource(
      new Request(`http://127.0.0.1${APSIS_FAVICON_ICO_PATH}`, { method: 'POST' }),
    )
    expect(postRes.status).toBe(405)

    const travRes = await resource(
      new Request(`http://127.0.0.1${APSIS_BRAND_ROUTE_PREFIX}/%2e%2e%2fbackdrops%2fcity-night.webp`),
    )
    expect(travRes.status).toBe(403)

    const rawTravRes = await resource({
      method: 'GET',
      url: `http://127.0.0.1${APSIS_BRAND_ROUTE_PREFIX}/../backdrops/city-night.webp`,
      headers: new Headers(),
    } as unknown as Request)
    expect(rawTravRes.status).toBe(403)

    const unknownRes = await resource(
      new Request(`http://127.0.0.1${APSIS_BRAND_ROUTE_PREFIX}/unknown.png`),
    )
    expect(unknownRes.status).toBe(404)
  })

  it('mounts Apsis favicons in document.head and restores host favicons cleanly on hot-disable', () => {
    interface FakeLink {
      attrs: Map<string, string>
      parentNode: FakeHead | null
      nextSibling: FakeLink | null
      getAttribute(k: string): string | null
      setAttribute(k: string, v: string): void
      hasAttribute(k: string): boolean
      remove(): void
    }

    class FakeHead {
      children: FakeLink[] = []
      appendChild(el: FakeLink): FakeLink {
        this.insertBefore(el, null)
        return el
      }
      insertBefore(el: FakeLink, ref: FakeLink | null): FakeLink {
        el.remove()
        const idx = ref ? this.children.indexOf(ref) : -1
        if (idx === -1) {
          this.children.push(el)
        } else {
          this.children.splice(idx, 0, el)
        }
        el.parentNode = this
        this.relink()
        return el
      }
      removeChild(el: FakeLink): void {
        const idx = this.children.indexOf(el)
        if (idx !== -1) {
          this.children.splice(idx, 1)
          el.parentNode = null
          el.nextSibling = null
          this.relink()
        }
      }
      relink(): void {
        for (let i = 0; i < this.children.length; i++) {
          this.children[i]!.nextSibling = this.children[i + 1] ?? null
        }
      }
      querySelectorAll(selector: string): FakeLink[] {
        if (selector === 'link[data-apsis-favicon]') {
          return this.children.filter(c => c.hasAttribute('data-apsis-favicon'))
        }
        if (selector === 'link[rel]') {
          return this.children.filter(c => c.hasAttribute('rel'))
        }
        return []
      }
    }

    const makeLink = (initialAttrs: Record<string, string> = {}): FakeLink => {
      const attrs = new Map(Object.entries(initialAttrs))
      const node: FakeLink = {
        attrs,
        parentNode: null,
        nextSibling: null,
        getAttribute: k => attrs.get(k) ?? null,
        setAttribute: (k, v) => {
          attrs.set(k, v)
        },
        hasAttribute: k => attrs.has(k),
        remove() {
          this.parentNode?.removeChild(this)
        },
      }
      return node
    }

    const head = new FakeHead()
    const hostIcon = makeLink({ rel: 'icon', href: '/legacy-dsh.ico' })
    const stylesheet = makeLink({ rel: 'stylesheet', href: '/app.css' })
    head.appendChild(hostIcon)
    head.appendChild(stylesheet)

    const fakeDoc = {
      head,
      createElement: () => makeLink(),
    } as unknown as Document

    const dispose = mountApsisBrandFavicons(fakeDoc)

    // Host icon temporarily suspended; stylesheet untouched; 3 Apsis favicon links mounted
    expect(head.children).not.toContain(hostIcon)
    expect(head.children).toContain(stylesheet)
    const mountedApsis = head.children.filter(c => c.hasAttribute('data-apsis-favicon'))
    expect(mountedApsis.map(c => c.getAttribute('href'))).toEqual([
      '/apsis-brand/favicon.svg',
      '/apsis-brand/favicon.ico',
      '/apsis-brand/apple-touch-icon.png',
    ])

    // Hot-disable restores exact original host favicon order with zero Apsis residue
    dispose()
    expect(head.children.filter(c => c.hasAttribute('data-apsis-favicon'))).toEqual([])
    expect(head.children).toEqual([hostIcon, stylesheet])

    // Idempotent second dispose
    dispose()
    expect(head.children).toEqual([hostIcon, stylesheet])
  })

  it('computes invisible-at-rest and proximity/hover clear-glass 3D pose for ApsisHeroBrandCard', () => {
    const rect = { left: 200, top: 100, width: 84, height: 84 }

    // Far away -> completely transparent & level (prox=0, rx=0, ry=0)
    const farPose = computeHeroBrandCardPose(800, 700, rect)
    expect(farPose.prox).toBe(0)
    expect(farPose.hover).toBe(0)
    expect(farPose.rx).toBe(0)
    expect(farPose.ry).toBe(0)

    // Near field (outside card, within 280px radius) -> glass rim & sheen gently wake up
    const nearPose = computeHeroBrandCardPose(110, 70, rect)
    expect(nearPose.prox).toBeGreaterThan(0.15)
    expect(nearPose.prox).toBeLessThan(1)
    expect(nearPose.hover).toBe(0)
    expect(nearPose.gx).toBeLessThan(20)
    expect(nearPose.gy).toBeLessThan(25)
    expect(nearPose.ry).toBeLessThan(0)
    expect(nearPose.rx).toBeGreaterThan(0)

    // Hovering bottom-right corner -> full clarity + press-tilt right & bottom inward
    const cornerPose = computeHeroBrandCardPose(280, 180, rect, { pressed: true })
    expect(cornerPose.prox).toBe(1)
    expect(cornerPose.hover).toBe(1)
    expect(cornerPose.ry).toBeGreaterThan(12)
    expect(cornerPose.rx).toBeLessThan(-12)
    expect(cornerPose.press).toBe(1)

    // SSR markup mounts offline metallic mark image cleanly
    const html = renderToStaticMarkup(createElement(ApsisHeroBrandCard))
    expect(html).toContain('data-apsis-home-brand-card="true"')
    expect(html).toContain(APSIS_HOME_BRAND_MARK_SRC)
  })
})
