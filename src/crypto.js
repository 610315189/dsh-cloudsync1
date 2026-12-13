import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const MAGIC = Buffer.from('DSHCS1\x00', 'utf8')
const SALT_LEN = 16
const IV_LEN = 12
const TAG_LEN = 16
const KEY_LEN = 32

function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, KEY_LEN, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
}

/**
 * Encrypt a UTF-8/JSON payload into a self-describing binary packet.
 * Format: MAGIC | salt(16) | iv(12) | tag(16) | ciphertext
 */
export function encryptPayload(plainText, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('同步口令至少 8 个字符')
  }
  const salt = randomBytes(SALT_LEN)
  const iv = randomBytes(IV_LEN)
  const key = deriveKey(passphrase, salt)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const cipherText = Buffer.concat([cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([MAGIC, salt, iv, tag, cipherText])
}

/** Decrypt a packet produced by encryptPayload; verifies magic and auth tag. */
export function decryptPayload(buffer, passphrase) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (buf.length < MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN) throw new Error('同步包已损坏：长度不足')
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('不是有效的 DSH 同步包（magic 不匹配）')
  let off = MAGIC.length
  const salt = buf.subarray(off, off + SALT_LEN); off += SALT_LEN
  const iv = buf.subarray(off, off + IV_LEN); off += IV_LEN
  const tag = buf.subarray(off, off + TAG_LEN); off += TAG_LEN
  const cipherText = buf.subarray(off)
  const key = deriveKey(passphrase, salt)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(cipherText), decipher.final()])
  return plain.toString('utf8')
}

const BIN_MAGIC = Buffer.from('DSHWSP1\x00', 'utf8')

/**
 * Encrypt arbitrary bytes (not just UTF-8 text) into a self-describing packet.
 * Format: MAGIC | salt(16) | iv(12) | tag(16) | ciphertext
 */
export function encryptBytes(plain, passphrase) {
  if (!Buffer.isBuffer(plain)) throw new Error('encryptBytes expects a Buffer')
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('同步口令至少 8 个字符')
  }
  const salt = randomBytes(SALT_LEN)
  const iv = randomBytes(IV_LEN)
  const key = deriveKey(passphrase, salt)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const cipherText = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([BIN_MAGIC, salt, iv, cipher.getAuthTag(), cipherText])
}

/** Decrypt bytes produced by encryptBytes; verifies magic and auth tag. */
export function decryptBytes(buffer, passphrase) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (buf.length < BIN_MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN) throw new Error('安装包已损坏：长度不足')
  if (!buf.subarray(0, BIN_MAGIC.length).equals(BIN_MAGIC)) throw new Error('不是有效的 DSH 工作区安装包（magic 不匹配）')
  let off = BIN_MAGIC.length
  const salt = buf.subarray(off, off + SALT_LEN); off += SALT_LEN
  const iv = buf.subarray(off, off + IV_LEN); off += IV_LEN
  const tag = buf.subarray(off, off + TAG_LEN); off += TAG_LEN
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(buf.subarray(off)), decipher.final()])
}

/** Constant-time equality for short digests (used by tests). */
export function equalDigest(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8')
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}
