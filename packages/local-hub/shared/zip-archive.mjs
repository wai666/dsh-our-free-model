import fs from 'node:fs/promises'
import path from 'node:path'
import { createWriteStream } from 'node:fs'
import { createInflateRaw } from 'node:zlib'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fail } from '../contracts.mjs'

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50
const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()
function crc32(bytes, crc = 0xffffffff) {
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8)
  return crc >>> 0
}
function safeMember(raw) {
  if (!raw || raw.length > 240 || raw.includes('\\') || raw.startsWith('/')
    || /^[A-Za-z]:/.test(raw) || /[\u0000-\u001f\u007f\ufffd<>:"|?*]/.test(raw)) fail('LH_STORAGE_UNSAFE')
  const directory = raw.endsWith('/')
  const value = directory ? raw.slice(0, -1) : raw
  if (!value || value.split('/').length > 32 || value.split('/').some(part => !part || part === '.' || part === '..'
    || part.startsWith('-') || /[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\\.|$)/i.test(part))) fail('LH_STORAGE_UNSAFE')
  return { name: value, directory }
}
async function readAt(handle, size, offset) {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(offset) || offset < 0) fail('LH_STORAGE_UNSAFE')
  const out = Buffer.alloc(size)
  const { bytesRead } = await handle.read(out, 0, size, offset)
  if (bytesRead !== size) fail('LH_STORAGE_UNSAFE')
  return out
}
async function directoryInfo(handle, fileSize) {
  const length = Math.min(fileSize, 22 + 0xffff)
  const tail = await readAt(handle, length, fileSize - length)
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== EOCD) continue
    const comment = tail.readUInt16LE(i + 20)
    if (i + 22 + comment !== tail.length) continue
    const disk = tail.readUInt16LE(i + 4), centralDisk = tail.readUInt16LE(i + 6)
    const diskEntries = tail.readUInt16LE(i + 8), entries = tail.readUInt16LE(i + 10)
    const size = tail.readUInt32LE(i + 12), offset = tail.readUInt32LE(i + 16)
    if (disk || centralDisk || diskEntries !== entries || entries === 0xffff || size === 0xffffffff || offset === 0xffffffff) fail('LH_NOT_SUPPORTED', 400)
    if (!entries || offset + size !== fileSize - length + i || size > 16 * 1024 * 1024) fail('LH_STORAGE_UNSAFE')
    return { entries, size, offset }
  }
  fail('LH_STORAGE_UNSAFE')
}
function crcVerifier(expectedSize, expectedCrc) {
  let crc = 0xffffffff, size = 0
  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length
      if (size > expectedSize) return callback(Object.assign(new Error('ZIP size limit'), { code: 'LH_STORAGE_UNSAFE' }))
      crc = crc32(chunk, crc)
      callback(null, chunk)
    },
  })
  stream.verify = () => {
    if (size !== expectedSize || ((crc ^ 0xffffffff) >>> 0) !== expectedCrc) fail('LH_STORAGE_UNSAFE')
  }
  return stream
}
function registerPath(map, name, directory) {
  const folded = name.toLowerCase()
  const existing = map.get(folded)
  if (existing && (existing.explicit || !directory)) fail('LH_STORAGE_UNSAFE')
  map.set(folded, { directory, explicit: true })
  const parts = name.split('/')
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join('/').toLowerCase()
    const prior = map.get(parent)
    if (prior && !prior.directory) fail('LH_STORAGE_UNSAFE')
    if (!prior) map.set(parent, { directory: true, explicit: false })
  }
}
function validateExtraFields(extra) {
  const seen = new Set()
  let offset = 0
  while (offset < extra.length) {
    if (offset + 4 > extra.length) fail('LH_STORAGE_UNSAFE')
    const id = extra.readUInt16LE(offset), length = extra.readUInt16LE(offset + 2)
    offset += 4
    if (offset + length > extra.length || seen.has(id) || id === 0x0001 || id === 0x7075) fail('LH_STORAGE_UNSAFE')
    seen.add(id)
    offset += length
  }
}
async function parse(handle, info, fileSize, limits) {
  if (info.entries > limits.maxFiles) fail('LH_STORAGE_UNSAFE')
  const bytes = await readAt(handle, info.size, info.offset)
  const entries = [], paths = new Map(), ranges = []
  let cursor = 0, total = 0
  for (let i = 0; i < info.entries; i++) {
    if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== CENTRAL) fail('LH_STORAGE_UNSAFE')
    const madeBy = bytes.readUInt16LE(cursor + 4), flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10), crc = bytes.readUInt32LE(cursor + 16)
    const compressed = bytes.readUInt32LE(cursor + 20), size = bytes.readUInt32LE(cursor + 24)
    const nameLength = bytes.readUInt16LE(cursor + 28), extraLength = bytes.readUInt16LE(cursor + 30)
    const commentLength = bytes.readUInt16LE(cursor + 32), disk = bytes.readUInt16LE(cursor + 34)
    const attrs = bytes.readUInt32LE(cursor + 38), localOffset = bytes.readUInt32LE(cursor + 42)
    const end = cursor + 46 + nameLength + extraLength + commentLength
    if (end > bytes.length || !nameLength || disk || size === 0xffffffff || compressed === 0xffffffff || localOffset === 0xffffffff) fail('LH_NOT_SUPPORTED', 400)
    const allowedFlags = 0x0808 | (method === 8 ? 0x0006 : 0)
    if ((method !== 0 && method !== 8) || (flags & ~allowedFlags) !== 0) {
      // Report only numeric ZIP metadata; retain fail-closed behavior.
      if (process.env.GITHUB_ACTIONS === 'true') console.error('ZIP unsupported metadata', { method, flags, allowedFlags })
      fail('LH_NOT_SUPPORTED', 400)
    }
    if (method === 0 && compressed !== size) fail('LH_STORAGE_UNSAFE')
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength)
    const centralExtra = bytes.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength)
    validateExtraFields(centralExtra)
    if (!(flags & 0x0800) && nameBytes.some(byte => byte > 0x7f)) fail('LH_NOT_SUPPORTED', 400)
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes)
    const { name, directory } = safeMember(raw)
    registerPath(paths, name, directory)
    const host = madeBy >>> 8, mode = attrs >>> 16, type = mode & 0xf000
    if (host === 3 && type && type !== 0x8000 && type !== 0x4000) fail('LH_STORAGE_UNSAFE')
    if (type === 0x4000 && !directory) fail('LH_STORAGE_UNSAFE')
    if (directory && type && type !== 0x4000) fail('LH_STORAGE_UNSAFE')
    if (directory && (size !== 0 || compressed !== 0)) fail('LH_STORAGE_UNSAFE')
    total += size
    if (size > limits.maxBytes || total > limits.maxBytes || total > fileSize * limits.maxRatio) fail('LH_STORAGE_UNSAFE')
    const local = await readAt(handle, 30, localOffset)
    if (local.readUInt32LE(0) !== LOCAL || local.readUInt16LE(6) !== flags || local.readUInt16LE(8) !== method) fail('LH_STORAGE_UNSAFE')
    const localCrc = local.readUInt32LE(14), localCompressed = local.readUInt32LE(18), localSize = local.readUInt32LE(22)
    const localNameLength = local.readUInt16LE(26), localExtraLength = local.readUInt16LE(28)
    const descriptor = Boolean(flags & 8)
    if (localNameLength !== nameLength) fail('LH_STORAGE_UNSAFE')
    if (descriptor) {
      if ((localCrc !== 0 && localCrc !== crc) || (localCompressed !== 0 && localCompressed !== compressed) || (localSize !== 0 && localSize !== size)) fail('LH_STORAGE_UNSAFE')
    } else if (localCrc !== crc || localCompressed !== compressed || localSize !== size) fail('LH_STORAGE_UNSAFE')
    const localName = await readAt(handle, localNameLength, localOffset + 30)
    if (!localName.equals(nameBytes)) fail('LH_STORAGE_UNSAFE')
    const localExtra = await readAt(handle, localExtraLength, localOffset + 30 + localNameLength)
    validateExtraFields(localExtra)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressed
    if (dataEnd > info.offset || dataEnd > fileSize) fail('LH_STORAGE_UNSAFE')
    let recordEnd = dataEnd
    if (descriptor) {
      // ZIP32 descriptor: CRC and both sizes, optionally preceded by signature.
      // Reject ambiguous layouts rather than guessing; ZIP64 remains unsupported.
      const available = Math.min(16, info.offset - dataEnd)
      if (available < 12) fail('LH_STORAGE_UNSAFE')
      const d = await readAt(handle, available, dataEnd)
      const matches = offset => d.length >= offset + 12 && d.readUInt32LE(offset) === crc && d.readUInt32LE(offset + 4) === compressed && d.readUInt32LE(offset + 8) === size
      const plain = matches(0)
      const signed = d.readUInt32LE(0) === 0x08074b50 && matches(4)
      if (plain === signed) fail('LH_STORAGE_UNSAFE')
      recordEnd += signed ? 16 : 12
    }
    ranges.push([localOffset, recordEnd])
    entries.push({ name, directory, method, crc, compressed, size, dataStart })
    cursor = end
  }
  if (cursor !== bytes.length || entries.length > limits.maxFiles) fail('LH_STORAGE_UNSAFE')
  ranges.sort((a, b) => a[0] - b[0])
  for (let i = 1; i < ranges.length; i++) if (ranges[i][0] < ranges[i - 1][1]) fail('LH_STORAGE_UNSAFE')
  if (!entries.some(entry => !entry.directory)) fail('LH_STORAGE_UNSAFE')
  return entries
}

/** Extract ZIP members into the caller's fresh quarantine directory only. */
export async function extractZipToStage({ archivePath, stage, maxFiles, maxBytes, maxRatio, signal }) {
  const limits = { maxFiles, maxBytes, maxRatio }
  const before = await fs.lstat(archivePath)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) fail('LH_STORAGE_UNSAFE')
  const handle = await fs.open(archivePath, 'r')
  let totalBytes = 0
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.nlink !== 1) fail('LH_STORAGE_UNSAFE')
    const info = await directoryInfo(handle, before.size)
    const entries = await parse(handle, info, before.size, limits)
    for (const entry of entries) {
      if (signal?.aborted) fail('LH_CANCELLED')
      const target = path.resolve(stage, ...entry.name.split('/'))
      if (!target.startsWith(path.resolve(stage) + path.sep)) fail('LH_STORAGE_UNSAFE')
      if (entry.directory) {
        await fs.mkdir(target, { recursive: true, mode: 0o700 })
        continue
      }
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      const verifier = crcVerifier(entry.size, entry.crc)
      try {
        if (entry.compressed === 0) {
          await fs.writeFile(target, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
          verifier.verify()
        } else {
          const output = createWriteStream(target, { flags: 'wx', mode: 0o600 })
          const input = handle.createReadStream({ start: entry.dataStart, end: entry.dataStart + entry.compressed - 1, autoClose: false })
          const streams = entry.method === 8 ? [input, createInflateRaw(), verifier, output] : [input, verifier, output]
          await pipeline(...streams, { signal })
          verifier.verify()
        }
        const written = await fs.open(target, 'r')
        try { await written.sync() } finally { await written.close() }
        totalBytes += entry.size
        if (totalBytes > maxBytes) fail('LH_STORAGE_UNSAFE')
      } catch (error) {
        await fs.rm(target, { force: true }).catch(() => {})
        if (signal?.aborted) fail('LH_CANCELLED')
        if (error?.code?.startsWith?.('LH_')) throw error
        fail('LH_STORAGE_UNSAFE')
      }
    }
    const after = await fs.lstat(archivePath)
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) fail('LH_STORAGE_UNSAFE')
    return { entries: entries.map(({ name, directory, size }) => ({ name, directory, size })), bytes: totalBytes }
  } finally { await handle.close() }
}
