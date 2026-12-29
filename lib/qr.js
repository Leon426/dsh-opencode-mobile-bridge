import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const qrcode = require('../vendor/qrcode.cjs')

/** Render text as a self-contained SVG QR code. */
export function makeQrSvg(text, options = {}) {
  const qr = qrcode(0, options.level || 'M')
  qr.addData(text)
  qr.make()
  return qr.createSvgTag({
    cellSize: options.cellSize || 5,
    margin: options.margin || 4,
    scalable: true,
  })
}
