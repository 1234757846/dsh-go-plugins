// 打包浏览器扩展：Firefox .xpi、Chromium .zip 与 .crx（CRX3，自签 RSA 密钥）。
// 不依赖任何 npm 包：ZIP 用 store 模式自己写，CRX3 头用最小 protobuf 编码。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(HERE, 'src')
const BUILD = path.join(HERE, 'build')
const RELEASE = path.join(HERE, '..', 'release')
const KEY_FILE = path.join(HERE, '.key.pem')

const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'))
const VERSION = pkg.version
// 固定 2024-01-01，避免 0 日期被某些解析器当成非法
const DOS_DATE = ((2024 - 1980) << 9) | (1 << 5) | 1

// ---------- PNG 图标 ----------
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer) {
  let crc = -1
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

function makeIcon(size) {
  const pixels = Buffer.alloc(size * size * 4)
  const radius = size * 0.22
  const cx = size / 2
  const cy = size / 2
  const ringOuter = size * 0.3
  const ringInner = size * 0.22
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5
      const py = y + 0.5
      // 圆角矩形
      const dx = Math.max(radius - px, px - (size - radius), 0)
      const dy = Math.max(radius - py, py - (size - radius), 0)
      const inside = Math.hypot(dx, dy) <= radius
      const index = (y * size + x) * 4
      if (!inside) {
        pixels[index + 3] = 0
        continue
      }
      let color = [11, 107, 203]
      const dist = Math.hypot(px - cx, py - cy)
      const inRing = dist <= ringOuter && dist >= ringInner
      const inEquator = Math.abs(py - cy) <= Math.max(0.8, size * 0.035) && dist <= ringOuter
      const inMeridian = Math.abs(px - cx) <= Math.max(0.8, size * 0.035) && dist <= ringOuter
      if (inRing || inEquator || inMeridian) color = [255, 255, 255]
      pixels[index] = color[0]
      pixels[index + 1] = color[1]
      pixels[index + 2] = color[2]
      pixels[index + 3] = 255
    }
  }
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------- ZIP（store） ----------
function zip(files) {
  const locals = []
  const central = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const data = file.data
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, data)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt16LE(0, 10)
    entry.writeUInt16LE(0, 12)
    entry.writeUInt16LE(DOS_DATE, 14)
    entry.writeUInt32LE(crc, 16)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(data.length, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt16LE(0, 30)
    entry.writeUInt16LE(0, 32)
    entry.writeUInt16LE(0, 34)
    entry.writeUInt16LE(0, 36)
    entry.writeUInt32LE(0, 38)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, name)
    offset += local.length + name.length + data.length
  }
  const centralBuffer = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuffer, end])
}

// ---------- CRX3 ----------
function varint(value) {
  const bytes = []
  let rest = value
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80)
    rest = Math.floor(rest / 128)
  }
  bytes.push(rest)
  return Buffer.from(bytes)
}

function pbBytes(field, payload) {
  return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload])
}

function u32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value >>> 0, 0)
  return buffer
}

function loadKey() {
  if (fs.existsSync(KEY_FILE)) return fs.readFileSync(KEY_FILE, 'utf8')
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  fs.writeFileSync(KEY_FILE, pem, { mode: 0o600 })
  return pem
}

function crx3(archive, privateKey) {
  const publicKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  const crxId = crypto.createHash('sha256').update(publicKey).digest().subarray(0, 16)
  const signedHeaderData = pbBytes(1, crxId)
  const signed = Buffer.concat([Buffer.from('CRX3 SignedData\x00'), u32(signedHeaderData.length), signedHeaderData, archive])
  const signature = crypto.sign('sha256', signed, privateKey)
  const proof = Buffer.concat([pbBytes(1, publicKey), pbBytes(2, signature)])
  const header = Buffer.concat([pbBytes(2, proof), pbBytes(10000, signedHeaderData)])
  return Buffer.concat([Buffer.from('Cr24'), u32(3), u32(header.length), header, archive])
}

// ---------- 打包 ----------
function readSource() {
  const files = []
  for (const name of fs.readdirSync(SRC)) {
    if (name.startsWith('manifest.')) continue
    const full = path.join(SRC, name)
    if (!fs.statSync(full).isFile()) continue
    files.push({ name, data: fs.readFileSync(full) })
  }
  for (const size of [16, 32, 48, 128]) {
    files.push({ name: `icons/icon-${size}.png`, data: makeIcon(size) })
  }
  return files
}

function writeDir(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true })
  for (const file of files) {
    const target = path.join(dir, file.name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, file.data)
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

const base = readSource()
const firefoxManifest = fs.readFileSync(path.join(SRC, 'manifest.firefox.json'))
const chromiumManifest = fs.readFileSync(path.join(SRC, 'manifest.chromium.json'))

const firefoxFiles = [...base, { name: 'manifest.json', data: firefoxManifest }]
const chromiumFiles = [...base, { name: 'manifest.json', data: chromiumManifest }]

writeDir(path.join(BUILD, 'firefox'), firefoxFiles)
writeDir(path.join(BUILD, 'chromium'), chromiumFiles)
fs.mkdirSync(RELEASE, { recursive: true })

const firefoxZip = zip(firefoxFiles)
const chromiumZip = zip(chromiumFiles)
const key = loadKey()
const chromiumCrx = crx3(chromiumZip, key)

const artifacts = [
  { name: 'browser-bridge-firefox.xpi', data: firefoxZip },
  { name: 'browser-bridge-chromium.zip', data: chromiumZip },
  { name: 'browser-bridge-chromium.crx', data: chromiumCrx },
]

for (const artifact of artifacts) {
  fs.writeFileSync(path.join(RELEASE, artifact.name), artifact.data)
}

const sums = artifacts.map((artifact) => `${sha256(artifact.data)}  ${artifact.name}`).join('\n')
fs.writeFileSync(path.join(RELEASE, 'SHA256SUMS.txt'), `${sums}\n`)
fs.writeFileSync(
  path.join(RELEASE, 'latest.json'),
  `${JSON.stringify(
    {
      version: VERSION,
      builtAt: new Date().toISOString(),
      files: artifacts.map((artifact) => ({ name: artifact.name, size: artifact.data.length, sha256: sha256(artifact.data) })),
    },
    null,
    2,
  )}\n`,
)
const releasesFile = path.join(RELEASE, 'releases.json')
if (!fs.existsSync(releasesFile)) {
  fs.writeFileSync(releasesFile, `${JSON.stringify({ url: '' }, null, 2)}\n`)
}

console.log(`打包完成 v${VERSION}`)
for (const artifact of artifacts) console.log(`  ${artifact.name}  ${Math.round(artifact.data.length / 1024)} KB`)
console.log(`  输出目录 ${RELEASE}`)
