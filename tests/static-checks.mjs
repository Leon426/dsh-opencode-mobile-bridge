import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { PAIRING_PAGE_HTML } from '../lib/page.js'

const scripts = [...PAIRING_PAGE_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)]
assert.equal(scripts.length, 1)
new Function(scripts[0][1])
console.log('pairing page inline script parses')

for (const file of ['../package.json', '../locale/en.json', '../locale/zh.json']) {
  JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
}
console.log('package and locale JSON parse')

const icon = statSync(new URL('../icon.svg', import.meta.url)).size
assert.ok(icon > 0 && icon <= 256 * 1024)
console.log('icon bytes:', icon)

assert.ok(!/<(?:img|link|iframe|audio|video|source)\b/i.test(PAIRING_PAGE_HTML), 'pairing page must not embed remote resources')
assert.ok(!/url\(\s*['"]?https?:|@import\s/i.test(PAIRING_PAGE_HTML), 'pairing page CSS must not import remote resources')
console.log('pairing page has no remote resource dependencies')
