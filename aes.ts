// AES-128 解密（ECB / CBC），纯 JS 无依赖。
// 站点图片是加密的：.bnc 为 AES-128-ECB + PKCS7，老图床为 AES-128-CBC + NoPadding，
// 密钥均为 16 个 ASCII 字符按原样取字节（见站点 bnc_image.js / lazyload.js）。

const SBOX = new Uint8Array(256)
const INV_SBOX = new Uint8Array(256)
const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]

function gfMul(a: number, b: number): number {
  let result = 0
  while (b) {
    if (b & 1) result ^= a
    a = (a << 1) ^ (a & 0x80 ? 0x1b : 0)
    a &= 0xff
    b >>= 1
  }
  return result
}

for (let i = 0; i < 256; i++) {
  let inverse = 0
  if (i !== 0) {
    inverse = 1
    for (let e = 0; e < 254; e++) inverse = gfMul(inverse, i)
  }
  let s = inverse
  for (let r = 0; r < 4; r++) {
    inverse = ((inverse << 1) | (inverse >> 7)) & 0xff
    s ^= inverse
  }
  s = (s ^ 0x63) & 0xff
  SBOX[i] = s
  INV_SBOX[s] = i
}

function expandKey(key: Uint8Array): Uint8Array {
  const roundKeys = new Uint8Array(176)
  roundKeys.set(key.subarray(0, 16))
  for (let i = 16; i < 176; i += 4) {
    let t0 = roundKeys[i - 4]
    let t1 = roundKeys[i - 3]
    let t2 = roundKeys[i - 2]
    let t3 = roundKeys[i - 1]
    if (i % 16 === 0) {
      const rotated = [SBOX[t1], SBOX[t2], SBOX[t3], SBOX[t0]]
      t0 = rotated[0] ^ RCON[i / 16 - 1]
      t1 = rotated[1]
      t2 = rotated[2]
      t3 = rotated[3]
    }
    roundKeys[i] = roundKeys[i - 16] ^ t0
    roundKeys[i + 1] = roundKeys[i - 15] ^ t1
    roundKeys[i + 2] = roundKeys[i - 14] ^ t2
    roundKeys[i + 3] = roundKeys[i - 13] ^ t3
  }
  return roundKeys
}

const MUL: Record<number, Uint8Array> = {}
for (const factor of [9, 11, 13, 14]) {
  MUL[factor] = Uint8Array.from({ length: 256 }, (_, i) => gfMul(i, factor))
}

const stateBuf = new Uint8Array(16)
const copyBuf = new Uint8Array(16)
function decryptBlock(block: Uint8Array, roundKeys: Uint8Array): Uint8Array {
  const state = stateBuf
  state.set(block)
  const addRoundKey = (round: number) => {
    for (let i = 0; i < 16; i++) state[i] ^= roundKeys[round * 16 + i]
  }
  addRoundKey(10)
  for (let round = 9; round >= 1; round--) {
    // InvShiftRows
    const copy = copyBuf
    copy.set(state)
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        state[col * 4 + row] = copy[((col - row + 4) % 4) * 4 + row]
      }
    }
    // InvSubBytes
    for (let i = 0; i < 16; i++) state[i] = INV_SBOX[state[i]]
    addRoundKey(round)
    // InvMixColumns
    for (let col = 0; col < 4; col++) {
      const a = state[col * 4]
      const b = state[col * 4 + 1]
      const c = state[col * 4 + 2]
      const d = state[col * 4 + 3]
      state[col * 4] = MUL[14][a] ^ MUL[11][b] ^ MUL[13][c] ^ MUL[9][d]
      state[col * 4 + 1] = MUL[9][a] ^ MUL[14][b] ^ MUL[11][c] ^ MUL[13][d]
      state[col * 4 + 2] = MUL[13][a] ^ MUL[9][b] ^ MUL[14][c] ^ MUL[11][d]
      state[col * 4 + 3] = MUL[11][a] ^ MUL[13][b] ^ MUL[9][c] ^ MUL[14][d]
    }
  }
  const copy = copyBuf
  copy.set(state)
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      state[col * 4 + row] = copy[((col - row + 4) % 4) * 4 + row]
    }
  }
  for (let i = 0; i < 16; i++) state[i] = INV_SBOX[state[i]]
  addRoundKey(0)
  return state
}

const asciiBytes = (text: string) =>
  Uint8Array.from(text.split("").map(char => char.charCodeAt(0) & 0xff))

export function aesEcbDecrypt(data: Uint8Array, keyText: string): Uint8Array {
  const roundKeys = expandKey(asciiBytes(keyText))
  const out = new Uint8Array(data.length)
  for (let offset = 0; offset + 16 <= data.length; offset += 16) {
    out.set(decryptBlock(data.subarray(offset, offset + 16), roundKeys), offset)
  }
  return out
}

export function aesCbcDecrypt(
  data: Uint8Array, keyText: string, ivText: string,
): Uint8Array {
  const roundKeys = expandKey(asciiBytes(keyText))
  let previous = asciiBytes(ivText)
  const out = new Uint8Array(data.length)
  for (let offset = 0; offset + 16 <= data.length; offset += 16) {
    const block = data.subarray(offset, offset + 16)
    const plain = decryptBlock(block, roundKeys)
    for (let i = 0; i < 16; i++) plain[i] ^= previous[i]
    out.set(plain, offset)
    previous = new Uint8Array(block)
  }
  return out
}

function isPlainImage(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false
  const [a, b, c, d] = bytes
  return (a === 0xff && b === 0xd8) || // JPEG
    (a === 0x89 && b === 0x50 && c === 0x4e && d === 0x47) || // PNG
    (a === 0x47 && b === 0x49 && c === 0x46) || // GIF
    (a === 0x52 && b === 0x49 && c === 0x46 && d === 0x46) // WebP/RIFF
}

function stripPkcs7(bytes: Uint8Array): Uint8Array {
  if (!bytes.length) return bytes
  const pad = bytes[bytes.length - 1]
  if (pad < 1 || pad > 16 || pad > bytes.length) return bytes
  for (let i = bytes.length - pad; i < bytes.length; i++) {
    if (bytes[i] !== pad) return bytes
  }
  return bytes.subarray(0, bytes.length - pad)
}

/** 按站点规则把下载到的图片字节还原成明文图片字节。 */
export function decodeSiteImage(url: string, bytes: Uint8Array): Uint8Array {
  if (isPlainImage(bytes)) return bytes
  if (/\.bnc(\?|$)/i.test(url)) {
    return stripPkcs7(aesEcbDecrypt(bytes, "525202f9149e061d"))
  }
  const plain = aesCbcDecrypt(bytes, "f5d965df75336270", "97b60394abc2fbe1")
  return isPlainImage(plain) ? plain : bytes
}

const yieldToUI = () => new Promise<void>(resolve => setTimeout(resolve, 0))

/** 分片解密：每解 32KB 让出一次主线程，加载时滑动不卡。 */
export async function decodeSiteImageAsync(
  url: string, bytes: Uint8Array,
): Promise<Uint8Array> {
  if (isPlainImage(bytes)) return bytes
  const isBnc = /\.bnc(\?|$)/i.test(url)
  const roundKeys = expandKey(asciiBytes(isBnc ? "525202f9149e061d" : "f5d965df75336270"))
  let previous = isBnc ? null : asciiBytes("97b60394abc2fbe1")
  const out = new Uint8Array(bytes.length)
  for (let offset = 0; offset + 16 <= bytes.length; offset += 16) {
    const block = bytes.subarray(offset, offset + 16)
    const plain = decryptBlock(block, roundKeys)
    if (previous) {
      for (let i = 0; i < 16; i++) plain[i] ^= previous[i]
      previous = new Uint8Array(block)
    }
    out.set(plain, offset)
    if (offset > 0 && offset % 2048 === 0) await yieldToUI()
  }
  if (isBnc) return stripPkcs7(out)
  return isPlainImage(out) ? out : bytes
}

/** 原生解密（node:crypto 的 AES 由系统实现，速度是纯 JS 的几十倍）。不可用时返回 null。 */
let nativeCrypto: Promise<unknown> | null = null
export async function decodeSiteImageNative(url: string, bytes: Uint8Array): Promise<Uint8Array | null> {
  if (isPlainImage(bytes)) return bytes
  try {
    if (!nativeCrypto) {
      nativeCrypto = import("node:crypto").catch(() => null)
    }
    const crypto = await nativeCrypto as null | {
      createDecipheriv(algo: string, key: Uint8Array, iv: Uint8Array | null): {
        setAutoPadding(auto: boolean): void
        update(data: Uint8Array): Uint8Array
        final(): Uint8Array
      }
    }
    const isBnc = /\.bnc(\?|$)/i.test(url)
    const decipher = isBnc
      ? crypto.createDecipheriv("aes-128-ecb", asciiBytes("525202f9149e061d"), null)
      : crypto.createDecipheriv("aes-128-cbc", asciiBytes("f5d965df75336270"), asciiBytes("97b60394abc2fbe1"))
    if (!isBnc) decipher.setAutoPadding(false)
    const head = decipher.update(bytes)
    const tail = decipher.final()
    const out = new Uint8Array(head.length + tail.length)
    out.set(head)
    out.set(tail, head.length)
    if (!isPlainImage(out)) {
      ;(globalThis as { __18mhNative?: string }).__18mhNative = "原生结果无效"
      return null
    }
    ;(globalThis as { __18mhNative?: string }).__18mhNative = "原生"
    return out
  } catch (error) {
    ;(globalThis as { __18mhNative?: string }).__18mhNative =
      `JS:${error instanceof Error ? error.message : String(error)}`
    return null
  }
}

// AES-128 加密（接口请求用）：CBC + PKCS7
const MUL2 = new Uint8Array(256)
const MUL3 = new Uint8Array(256)
for (let i = 0; i < 256; i++) { MUL2[i] = gfMul(i, 2); MUL3[i] = gfMul(i, 3) }
function encryptBlock(block: Uint8Array, roundKeys: Uint8Array): Uint8Array {
  const state = new Uint8Array(16)
  state.set(block)
  const addRoundKey = (round: number) => {
    for (let i = 0; i < 16; i++) state[i] ^= roundKeys[round * 16 + i]
  }
  addRoundKey(0)
  for (let round = 1; round <= 10; round++) {
    for (let i = 0; i < 16; i++) state[i] = SBOX[state[i]]
    const copy = new Uint8Array(state)
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        state[col * 4 + row] = copy[((col + row) % 4) * 4 + row]
      }
    }
    if (round < 10) {
      for (let col = 0; col < 4; col++) {
        const a = state[col * 4], b = state[col * 4 + 1], c = state[col * 4 + 2], d = state[col * 4 + 3]
        state[col * 4] = MUL2[a] ^ MUL3[b] ^ c ^ d
        state[col * 4 + 1] = a ^ MUL2[b] ^ MUL3[c] ^ d
        state[col * 4 + 2] = a ^ b ^ MUL2[c] ^ MUL3[d]
        state[col * 4 + 3] = MUL3[a] ^ b ^ c ^ MUL2[d]
      }
    }
    addRoundKey(round)
  }
  return state
}
export function aesCbcEncrypt(data: Uint8Array, keyText: string, ivText: string): Uint8Array {
  const roundKeys = expandKey(asciiBytes(keyText))
  const pad = 16 - (data.length % 16)
  const padded = new Uint8Array(data.length + pad)
  padded.set(data)
  padded.fill(pad, data.length)
  const out = new Uint8Array(padded.length)
  let previous = asciiBytes(ivText)
  for (let offset = 0; offset < padded.length; offset += 16) {
    const block = new Uint8Array(16)
    for (let i = 0; i < 16; i++) block[i] = padded[offset + i] ^ previous[i]
    const cipher = encryptBlock(block, roundKeys)
    out.set(cipher, offset)
    previous = cipher
  }
  return out
}
export function stripPkcs7Bytes(bytes: Uint8Array): Uint8Array {
  return stripPkcs7(bytes)
}
