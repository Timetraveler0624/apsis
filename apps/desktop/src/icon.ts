import { deflateSync } from 'node:zlib'

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!
    for (let bit = 0; bit < 8; bit++) {
      const mask = -(crc & 1)
      crc = (crc >>> 1) ^ (0xedb88320 & mask)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const payload = Buffer.concat([typeBytes, Buffer.from(data)])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(payload), 0)
  return Buffer.concat([lenBuf, payload, crcBuf])
}

/**
 * Generate a crisp 32x32 RGBA PNG tray/window icon featuring Apsis's eccentric warm-amber orbit arc
 * over a deep-space dark core (zero external asset file dependency across platforms).
 */
export function createApsisOrbitIconPng(size = 32): Buffer {
  const rawRows = Buffer.alloc(size * (1 + size * 4))
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (1 + size * 4)
    rawRows[rowOffset] = 0 // Filter type 0 (None)
    for (let x = 0; x < size; x++) {
      const pxOffset = rowOffset + 1 + x * 4
      // Slightly tilted eccentric ellipse distance
      const dx = (x - cx) / (size * 0.42)
      const dy = (y - cy) / (size * 0.42)
      const r = Math.hypot(dx, dy)

      // Tilted orbit coordinates
      const angle = -0.52
      const rx = dx * Math.cos(angle) - dy * Math.sin(angle) + 0.12
      const ry = (dx * Math.sin(angle) + dy * Math.cos(angle)) * 1.45
      const orbitDist = Math.abs(Math.hypot(rx, ry) - 0.72)

      if (r <= 1.0) {
        // Deep-space slate core (#151821)
        let red = 21
        let green = 24
        let blue = 33
        const alpha = r > 0.92 ? Math.round(((1.0 - r) / 0.08) * 255) : 255

        // Warm champagne-gold eccentric orbit ring (brighter near periapsis rx < 0)
        if (orbitDist < 0.14) {
          const ringStrength = (1 - orbitDist / 0.14) * (rx < 0.1 ? 1.0 : 0.55)
          red = Math.min(255, Math.round(red + (236 - red) * ringStrength))
          green = Math.min(255, Math.round(green + (190 - green) * ringStrength))
          blue = Math.min(255, Math.round(blue + (118 - blue) * ringStrength))
        }

        rawRows[pxOffset] = red
        rawRows[pxOffset + 1] = green
        rawRows[pxOffset + 2] = blue
        rawRows[pxOffset + 3] = alpha
      }
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const idat = deflateSync(rawRows)
  const iend = Buffer.alloc(0)

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', iend),
  ])
}
