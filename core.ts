// p3.18mh03.cc 接口层：AES-128-CBC 加密请求/解密响应，sign = md5(sha256hex(...))
import { aesCbcDecrypt, aesCbcEncrypt, stripPkcs7Bytes } from "./aes"

const API_KEY = "SMbjla1x2mHvUgHP"
const API_IV = "FWBHy0o2ZkxTOnzc"
export const API_HOSTS = [
  "https://api1.mh69.shop", "https://api2.mh69.shop",
  "https://api1.jm99.shop", "https://api2.jm99.shop",
  "https://api1.mh99.shop", "https://api2.mh99.shop",
]
let hostIndex = 0

const utf8 = (text: string) => new TextEncoder().encode(text)
const fromUtf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(binary)
}
function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text.replace(/\s/g, ""))
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}

// --- SHA-256（纯 JS） ---
const SHA_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]
export function sha256Hex(text: string): string {
  const bytes = utf8(text)
  const bitLength = bytes.length * 8
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 4, bitLength >>> 0)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000))
  let h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const w = new Uint32Array(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let chunk = 0; chunk < paddedLength; chunk += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(chunk + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (hh + s1 + ch + SHA_K[i] + w[i]) | 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) | 0
      hh = g; g = f; f = e; e = (d + temp1) | 0
      d = c; c = b; b = a; a = (temp1 + temp2) | 0
    }
    h = h.map((value, i) => (value + [a, b, c, d, e, f, g, hh][i]) | 0)
  }
  return h.map(value => (value >>> 0).toString(16).padStart(8, "0")).join("")
}

// --- MD5（纯 JS） ---
export function md5Hex(text: string): string {
  const bytes = utf8(text)
  const bitLength = bytes.length * 8
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, bitLength >>> 0, true)
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true)
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ]
  const K = Array.from({ length: 64 }, (_, i) =>
    Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000))
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476
  const leftRotate = (x: number, n: number) => (x << n) | (x >>> (32 - n))
  for (let chunk = 0; chunk < paddedLength; chunk += 64) {
    const m = Array.from({ length: 16 }, (_, i) => view.getUint32(chunk + i * 4, true))
    let a = a0, b = b0, c = c0, d = d0
    for (let i = 0; i < 64; i++) {
      let f: number, g: number
      if (i < 16) { f = (b & c) | (~b & d); g = i }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16 }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16 }
      else { f = c ^ (b | ~d); g = (7 * i) % 16 }
      const temp = d
      d = c
      c = b
      b = (b + leftRotate((a + f + K[i] + m[g]) | 0, S[i])) | 0
      a = temp
    }
    a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0
  }
  return [a0, b0, c0, d0].map(value =>
    [0, 8, 16, 24].map(shift => ((value >>> shift) & 0xff).toString(16).padStart(2, "0")).join("")
  ).join("")
}

export type ApiResult = {
  code: number
  message?: string
  needLogin?: boolean
  data?: any
}

export async function apiCall(path: string, params: Record<string, unknown> = {}): Promise<ApiResult> {
  const data = bytesToBase64(aesCbcEncrypt(utf8(JSON.stringify(params)), API_KEY, API_IV))
  const timestamp = String(Math.floor(Date.now() / 1000))
  const sign = md5Hex(sha256Hex(
    `_ver=v0&client=pwa&data=${data}&timestamp=${timestamp}${API_KEY}`))
  const body = `_ver=v0&client=pwa&timestamp=${timestamp}` +
    `&data=${encodeURIComponent(data)}&sign=${sign}`
  let lastError: unknown = null
  for (let attempt = 0; attempt < API_HOSTS.length; attempt++) {
    const host = API_HOSTS[(hostIndex + attempt) % API_HOSTS.length]
    try {
      const response = await fetch(`${host}/api/v1/content${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Origin": "https://p3.18mh03.cc",
          "Referer": "https://p3.18mh03.cc/",
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1",
        },
        body,
      })
      if (!response.ok) throw new Error(`站点返回 ${response.status}`)
      const raw = typeof (response as { data?: unknown }).data === "function"
        ? await (response as {
            data(): Promise<{ toRawString(enc?: string): string | null; toDecodedString(enc?: string): string }>
          }).data().catch(() => null)
        : null
      const text = raw?.toRawString("utf-8") ?? raw?.toDecodedString("utf8") ??
        await response.text()
      const envelope = JSON.parse(text) as { data?: string; errcode?: number }
      if (!envelope.data) throw new Error("响应没有 data")
      const plain = stripPkcs7Bytes(aesCbcDecrypt(base64ToBytes(envelope.data), API_KEY, API_IV))
      const result = JSON.parse(fromUtf8(plain)) as ApiResult
      hostIndex = (hostIndex + attempt) % API_HOSTS.length
      return result
    } catch (caught) {
      lastError = caught
    }
  }
  throw lastError instanceof Error ? lastError : new Error("接口请求失败，稍后再试")
}

// --- 数据归一化 ---
export type Kind = "comic" | "novel" | "drama" | "video" | "picture"
export type Item = {
  kind: Kind
  id: string
  title: string
  cover: string
  badge: string
  category: string
  status: string
  statusPink: boolean
  meta: string
  raw: any
}
export type Section = {
  id: string
  title: string
  items: Item[]
  morePath: string
  moreParams: Record<string, unknown>
  randPath: string
  randParams: Record<string, unknown>
}
export type Tab = {
  id: number
  name: string
  apiList: string
  params: Record<string, unknown>
  showStyle: number
}

export function thumbUrl(value: unknown): string {
  if (typeof value !== "string" || !value) return ""
  if (value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as Record<string, string>
      return parsed["360"] || parsed["720"] || parsed.ori || ""
    } catch { return "" }
  }
  return value.startsWith("http") ? value : `https://xi.imkrq.com${value}`
}

function formatCount(value: unknown): string {
  const count = Number(value) || 0
  if (count >= 10000) return `${(count / 10000).toFixed(1)}万`
  return String(count)
}
export function formatDuration(seconds: unknown): string {
  const total = Number(seconds) || 0
  if (!total) return ""
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return `${minutes}:${String(rest).padStart(2, "0")}`
}

export function normalizeItem(kind: Kind, raw: any): Item {
  const isEnd = Number(raw.is_end) === 1
  const chapters = Number(raw.chapter_count ?? raw.chapter_total ?? raw.total) || 0
  let status = ""
  let statusPink = false
  if (kind === "comic" || kind === "novel") {
    status = isEnd ? "已完结" : `连载中${chapters ? ` · 第${chapters}${kind === "comic" ? "话" : "章"}` : ""}`
    statusPink = !isEnd
  } else if (kind === "drama") {
    status = isEnd ? `已完结 · 全${chapters}集` : `更新至第${chapters}集`
    statusPink = !isEnd
  }
  const category = String(raw.category_title ?? raw.tags ?? "").split(",")[0] ?? ""
  const vip = Number(raw.coins) > 0 || Number(raw.is_pay) === 1 ||
    (Array.isArray(raw.pay_types) && raw.pay_types.includes(1))
  return {
    kind,
    id: String(raw.id),
    title: String(raw.name ?? raw.title ?? ""),
    cover: thumbUrl(raw.thumbnail ?? raw.image ?? raw.cover_thumb ?? raw.thumb ?? raw.cover),
    badge: vip ? "VIP" : "",
    category,
    status,
    statusPink,
    meta: kind === "video"
      ? `${formatCount(raw.real_view ?? raw.view_count)}观看`
      : kind === "picture"
        ? `${formatCount(raw.favorites)}收藏`
        : "",
    raw,
  }
}

export function normalizeTabs(list: any[]): Tab[] {
  return (list ?? [])
    .filter(entry => entry.api_list && entry.params_list)
    .map(entry => ({
      id: Number(entry.id),
      name: String(entry.name),
      apiList: String(entry.api_list).replace(/^content/, ""),
      params: entry.params_list as Record<string, unknown>,
      showStyle: Number(entry.show_style) || 0,
    }))
}

export function normalizeSections(kind: Kind, list: any[]): Section[] {
  return (list ?? [])
    .filter(entry => Array.isArray(entry.list))
    .map(entry => ({
      id: String(entry.id),
      title: String(entry.title ?? entry.name ?? ""),
      items: (entry.list as any[]).map(raw => normalizeItem(kind, raw)),
      morePath: String(entry.more_api ?? "").replace(/^content/, ""),
      moreParams: (entry.api_params ?? {}) as Record<string, unknown>,
      randPath: String(entry.rand_api ?? "").replace(/^content/, ""),
      randParams: (entry.rand_params ?? {}) as Record<string, unknown>,
    }))
    .filter(section => section.title && section.items.length)
}
