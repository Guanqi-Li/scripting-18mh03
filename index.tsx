import {
  AVPlayerView, Button, HStack, Image, Label, LazyVStack, Navigation,
  NavigationStack, Picker, ProgressView, Rectangle, Script, ScrollView, Spacer,
  Tab as NativeTab, TabView, Text, TextField, VStack, WebView, ZStack,
  useEffect, useMemo, useObservable, useRef, useState,
} from "scripting"
import {
  Item, Kind, Section, Tab, apiCall, formatDuration,
  normalizeItem, normalizeSections, normalizeTabs, thumbUrl,
} from "./core"
import { aesCbcDecrypt, decodeSiteImageAsync, stripPkcs7Bytes } from "./aes"
import { decryptorHtml, readerHtml } from "./reader"

// Animation / Transition / withAnimation / AVPlayer / Dialog / Storage 都是运行时全局
type Anim = unknown
type ThumbImage = { width: number; height: number }
const runtime = globalThis as {
  Animation?: { easeOut(duration?: number): Anim }
  Transition?: { opacity(): unknown }
  withAnimation?: (animation: Anim, body: () => void) => Promise<void>
  AVPlayer?: new () => {
    setSource(url: string): boolean
    play(): void
    pause(): void
    stop(): void
    dispose(): void
    rate: number
    onReadyToPlay?: () => void
    onError?: (message: string) => void
  }
  UIImage?: { fromData(data: unknown): ThumbImage | null; fromFile?(path: string): ThumbImage | null }
  Data?: {
    fromUint8Array(bytes: Uint8Array): { toBase64String(): string }
    fromBase64String?(b64: string): { toUint8Array(): Uint8Array | null } | null
  }
  Device?: { screen: { width: number } }
  FileManager?: {
    documentsDirectory: string
    exists(path: string): Promise<boolean>
    existsSync?(path: string): boolean
    createDirectory(path: string, intermediate?: boolean): Promise<void>
    writeAsBytes(path: string, bytes: Uint8Array): Promise<void>
    remove(path: string): Promise<void>
  }
}
const easeOut = (duration: number): Anim | undefined => {
  try { return runtime.Animation?.easeOut(duration) } catch { return undefined }
}
function animate(body: () => void) {
  try {
    const anim = easeOut(0.25)
    if (runtime.withAnimation && anim) { void runtime.withAnimation(anim, body); return }
  } catch { /* fall through */ }
  body()
}
const screenWidth = () => runtime.Device?.screen.width ?? 390
const ACCENT = "#f43f6e"
const PINK_BG = "#fff0f4"
const HISTORY_KEY = "18mh03.searchHistory.v1"
const PROGRESS_KEY = "18mh03.progress.v1"
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "加载失败，检查网络后重试"

function hideKeyboard() {
  try {
    (globalThis as { Keyboard?: { hide(): void } }).Keyboard?.hide()
  } catch { /* ignore */ }
}

// ---------- 图片：下载 -> 解密（隐藏网页优先）-> 落盘缓存 -> 显示 ----------
type LoadedImage = { path: string; width: number; height: number; image?: ThumbImage }
const imageCache = new Map<string, LoadedImage>()
const imageInflight = new Map<string, Promise<LoadedImage | null>>()
let imageActive = 0
const imageWaiters: { url: string; resolve: () => void }[] = []
function boostImage(url: string) {
  const index = imageWaiters.findIndex(waiter => waiter.url === url)
  if (index > 0) imageWaiters.unshift(imageWaiters.splice(index, 1)[0])
}
function cacheDir(): string | null {
  const docs = runtime.FileManager?.documentsDirectory
  return docs ? `${docs}/18mh03-image-cache` : null
}
function cacheBase(url: string): string | null {
  const dir = cacheDir()
  if (!dir) return null
  let hash = 5381
  for (let i = 0; i < url.length; i++) hash = ((hash << 5) + hash + url.charCodeAt(i)) >>> 0
  return `${dir}/${hash.toString(16)}-${url.length}`
}
const IMAGE_EXTS = ["png", "jpg", "webp", "gif"]
const diskMiss = new Set<string>()
function sniffExt(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png"
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg"
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "gif"
  return "webp"
}
function cachedFilePath(url: string): string | null {
  if (diskMiss.has(url)) return null
  const base = cacheBase(url)
  if (!base || !runtime.FileManager?.existsSync) return null
  for (const ext of IMAGE_EXTS) {
    const path = `${base}.${ext}`
    try { if (runtime.FileManager.existsSync(path)) return path } catch { /* ignore */ }
  }
  diskMiss.add(url)
  return null
}
let cacheDirReady: Promise<void> | null = null
function ensureCacheDir(): Promise<void> {
  if (!cacheDirReady) {
    cacheDirReady = (async () => {
      const dir = cacheDir()
      if (dir && runtime.FileManager && !(await runtime.FileManager.exists(dir))) {
        await runtime.FileManager.createDirectory(dir, true)
      }
    })().catch(() => {})
  }
  return cacheDirReady
}
async function clearImageCache(): Promise<void> {
  imageCache.clear()
  diskMiss.clear()
  const dir = cacheDir()
  if (dir && runtime.FileManager) {
    try { await runtime.FileManager.remove(dir) } catch { /* already gone */ }
  }
  cacheDirReady = null
}

type WebController = {
  addScriptMessageHandler(name: string, handler: (params: unknown) => unknown): Promise<void>
  loadHTML(html: string, baseURL?: string): Promise<boolean>
  evaluateJavaScript(js: string): Promise<unknown>
  dispose(): void
}
const decryptorReadySet = new Set<WebController>()
let decryptorRound = 0
let decryptSeq = 0
const decryptPending = new Map<string, (plain: Uint8Array | null) => void>()
function decryptViaWeb(url: string, bytes: Uint8Array): Promise<Uint8Array | null> {
  const pool = [...decryptorReadySet]
  if (!pool.length || !runtime.Data) return Promise.resolve(null)
  const decryptor = pool[decryptorRound++ % pool.length]
  const id = `d${++decryptSeq}`
  return new Promise(resolve => {
    const timer = setTimeout(() => { decryptPending.delete(id); resolve(null) }, 8000)
    decryptPending.set(id, plain => { clearTimeout(timer); resolve(plain) })
    try {
      const b64 = runtime.Data!.fromUint8Array(bytes).toBase64String()
      void decryptor.evaluateJavaScript(
        `window.__decrypt(${JSON.stringify(id)}, ${JSON.stringify(url)}, ${JSON.stringify(b64)}); return true`)
        .catch(() => { decryptPending.delete(id); clearTimeout(timer); resolve(null) })
    } catch {
      decryptPending.delete(id); clearTimeout(timer); resolve(null)
    }
  })
}
function DecryptorHost() {
  const controller = useMemo(() => {
    try {
      return new (globalThis as { WebViewController: new () => WebController }).WebViewController()
    } catch { return null }
  }, [])
  useEffect(() => {
    if (!controller) return
    void (async () => {
      await controller.addScriptMessageHandler("decryptor", (raw: unknown) => {
        const msg = raw as { id?: string; data?: string; ready?: boolean }
        if (msg.ready) { decryptorReadySet.add(controller); return true }
        if (msg.id) {
          const resolve = decryptPending.get(msg.id)
          decryptPending.delete(msg.id)
          if (resolve) {
            let plain: Uint8Array | null = null
            if (msg.data && runtime.Data?.fromBase64String) {
              try { plain = runtime.Data.fromBase64String(msg.data)?.toUint8Array() ?? null }
              catch { plain = null }
            }
            resolve(plain)
          }
        }
        return true
      })
      await controller.loadHTML(decryptorHtml())
    })()
    return () => {
      decryptorReadySet.delete(controller)
      try { controller.dispose() } catch { /* ignore */ }
    }
  }, [])
  if (!controller) return null
  return <WebView controller={controller} opacity={0} frame={{ width: 1, height: 1 }} />
}

let decryptActive = 0
const decryptWaiters: (() => void)[] = []
async function decryptImage(url: string, bytes: Uint8Array): Promise<Uint8Array> {
  const viaWeb = await decryptViaWeb(url, bytes)
  if (viaWeb) return viaWeb
  if (decryptActive >= 1) await new Promise<void>(resolve => decryptWaiters.push(resolve))
  decryptActive++
  try {
    return decodeSiteImageAsync(url, bytes)
  } finally {
    decryptActive--
    decryptWaiters.shift()?.()
  }
}

async function loadImage(url: string): Promise<LoadedImage | null> {
  const cached = imageCache.get(url)
  if (cached) return cached
  const onDisk = cachedFilePath(url)
  if (onDisk) {
    const loaded: LoadedImage = { path: onDisk, width: 0, height: 0 }
    try { loaded.image = runtime.UIImage?.fromFile?.(onDisk) ?? undefined } catch { /* ignore */ }
    imageCache.set(url, loaded)
    return loaded
  }
  const inflight = imageInflight.get(url)
  if (inflight) return inflight
  const task = (async () => {
    if (imageActive >= 6) await new Promise<void>(resolve => imageWaiters.push({ url, resolve }))
    imageActive++
    try {
      const response = await fetch(url, {
        headers: { "Referer": "https://p3.18mh03.cc/" },
      })
      if (!response.ok) return null
      const data = await (response as {
        data(): Promise<{ toUint8Array(): Uint8Array | null }>
      }).data()
      const bytes = data.toUint8Array()
      if (!bytes) return null
      const plain = await decryptImage(url, bytes)
      const base = cacheBase(url)
      if (!base || !runtime.FileManager) return null
      const path = `${base}.${sniffExt(plain)}`
      void ensureCacheDir()
        .then(() => runtime.FileManager!.writeAsBytes(path, plain))
        .catch(() => {})
      diskMiss.delete(url)
      const loaded: LoadedImage = { path, width: 0, height: 0 }
      const plainData = runtime.Data?.fromUint8Array(plain)
      const image = plainData ? runtime.UIImage?.fromData(plainData) : null
      if (image) {
        loaded.image = image
        loaded.width = image.width
        loaded.height = image.height
      }
      imageCache.set(url, loaded)
      return loaded
    } catch {
      return null
    } finally {
      imageActive--
      imageWaiters.shift()?.resolve()
      imageInflight.delete(url)
    }
  })()
  imageInflight.set(url, task)
  return task
}

function ImagePlaceholder({ height, failed }: { height: number; failed?: boolean }) {
  return <ZStack frame={{ maxWidth: "infinity", height, alignment: "center" }}
    clipShape={{ type: "rect", cornerRadius: 8 }}>
    <Rectangle fill="rgba(244,63,110,0.08)"
      frame={{ maxWidth: "infinity", height, alignment: "center" }} />
    <VStack spacing={4}>
      {failed
        ? <Image systemName="photo" foregroundStyle="secondaryLabel" font="title3" />
        : <ProgressView />}
      <Text font={10} foregroundStyle="secondaryLabel">
        {failed ? "加载失败，点按重试" : "加载中"}
      </Text>
    </VStack>
  </ZStack>
}

function RemoteImage({ url, height, fill }: { url: string; height: number; fill?: boolean }) {
  const initial = useMemo(() => {
    const cached = imageCache.get(url)
    if (cached) return cached
    const path = cachedFilePath(url)
    if (!path) return null
    const loaded: LoadedImage = { path, width: 0, height: 0 }
    try { loaded.image = runtime.UIImage?.fromFile?.(path) ?? undefined } catch { /* ignore */ }
    imageCache.set(url, loaded)
    return loaded
  }, [url])
  const image = useObservable<LoadedImage | null>(initial)
  const failed = useObservable(false)
  const started = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  function startLoad() {
    if (started.current || image.value || timer.current) return
    timer.current = setTimeout(() => {
      timer.current = null
      if (started.current) return
      started.current = true
      void loadImage(url).then(loaded => {
        if (loaded) image.setValue(loaded)
        else failed.setValue(true)
      })
    }, 200)
  }
  useEffect(() => {
    const fallback = setTimeout(() => startLoad(), 900)
    return () => clearTimeout(fallback)
  }, [])
  if (!url) return <ImagePlaceholder height={height} failed />
  if (!image.value && failed.value) {
    return <Button buttonStyle="plain" action={() => {
      failed.setValue(false)
      started.current = false
      startLoad()
    }}>
      <ImagePlaceholder height={height} failed />
    </Button>
  }
  if (!image.value) return <ZStack onScrollVisibilityChange={{
      threshold: 0.1,
      onChanged: (visible: boolean) => { if (visible) { boostImage(url); startLoad() } },
    }}>
    <ImagePlaceholder height={height} />
  </ZStack>
  return image.value.image
    ? <Image image={image.value.image} resizable
        scaleToFill={fill} scaleToFit={!fill}
        frame={{ maxWidth: "infinity", height, alignment: "center" }}
        clipShape={{ type: "rect", cornerRadius: 8 }} />
    : <Image key={image.value.path} filePath={image.value.path} resizable
        scaleToFill={fill} scaleToFit={!fill}
        frame={{ maxWidth: "infinity", height, alignment: "center" }}
        clipShape={{ type: "rect", cornerRadius: 8 }} />
}

// ---------- 卡片 ----------
function Card({ item, width, onOpen }: {
  item: Item; width: number; onOpen: (item: Item) => void
}) {
  const pressed = useObservable(false)
  const isVideo = item.kind === "video"
  const coverH = isVideo ? Math.round(width * 9 / 16) : Math.round(width * 4 / 3)
  const duration = isVideo ? formatDuration(item.raw.duration) : ""
  return <Button buttonStyle="plain" action={() => {
    pressed.setValue(true)
    setTimeout(() => { pressed.setValue(false); onOpen(item) }, 130)
  }}>
    <VStack alignment="leading" spacing={4} frame={{ width }}
      background={pressed.value ? "rgba(120,120,128,0.18)" : "rgba(0,0,0,0)"}
      clipShape={{ type: "rect", cornerRadius: 10 }}
      scaleEffect={pressed.value ? 0.96 : 1}
      opacity={pressed.value ? 0.8 : 1}
      animation={{ animation: easeOut(0.15), value: pressed.value }}>
      <ZStack alignment="topTrailing" frame={{ width, height: coverH }}>
        <RemoteImage url={item.cover} height={coverH} fill />
        {item.badge
          ? <Text font={10} foregroundStyle="#7a5a12"
              padding={{ horizontal: 6, vertical: 2 }}
              background="#f3d98b" clipShape="capsule">{item.badge}</Text>
          : null}
      </ZStack>
      <ZStack alignment="bottomLeading" frame={{ width, height: 0 }}>
        {item.category
          ? <Text font={10} foregroundStyle="white"
              padding={{ horizontal: 6, vertical: 2 }}
              background="rgba(244,63,110,0.75)" clipShape="capsule"
              offset={{ x: 4, y: -22 }}>{item.category}</Text>
          : null}
        {duration
          ? <Text font={10} foregroundStyle="white"
              padding={{ horizontal: 6, vertical: 2 }}
              background="rgba(0,0,0,0.55)" clipShape="capsule"
              offset={{ x: width - 44, y: -22 }}>{duration}</Text>
          : null}
      </ZStack>
      <Text font="footnote" lineLimit={1} foregroundStyle="primary"
        frame={{ width, alignment: "leading" }}>{item.title}</Text>
      {item.status || item.meta
        ? <Text font={11} lineLimit={1}
            foregroundStyle={item.statusPink ? ACCENT : "secondaryLabel"}
            frame={{ width, alignment: "leading" }}>
            {item.status || item.meta}
          </Text>
        : null}
    </VStack>
  </Button>
}

function GridRows({ items, cols, onOpen }: {
  items: Item[]; cols: number; onOpen: (item: Item) => void
}) {
  const cardW = Math.floor((screenWidth() - 24 - (cols - 1) * 10) / cols)
  const rows: Item[][] = []
  for (let i = 0; i < items.length; i += cols) rows.push(items.slice(i, i + cols))
  return <>
    {rows.map((row, index) =>
      <HStack key={`row-${index}-${row[0].kind}/${row[0].id}`} spacing={10} alignment="top"
        frame={{ maxWidth: "infinity", alignment: "leading" }}>
        {row.map(item =>
          <Card key={`${item.kind}/${item.id}`} item={item} width={cardW} onOpen={onOpen} />)}
      </HStack>)}
  </>
}

function StateView({ loading, error, empty, onRetry }: {
  loading: boolean; error: string; empty: boolean; onRetry: () => void
}) {
  if (loading && empty) {
    return <VStack spacing={10} padding={32} frame={{ maxWidth: "infinity" }}>
      <ProgressView />
      <Text font="footnote" foregroundStyle="secondaryLabel">加载中…</Text>
    </VStack>
  }
  if (error && empty) {
    return <VStack spacing={10} padding={32} frame={{ maxWidth: "infinity" }}>
      <Text font="footnote" foregroundStyle="secondaryLabel">{error}</Text>
      <Button title="重试" action={onRetry} />
    </VStack>
  }
  if (!loading && empty) {
    return <Text font="footnote" foregroundStyle="secondaryLabel"
      padding={32} frame={{ maxWidth: "infinity", alignment: "center" }}>
      没有内容（可能需要登录/VIP）
    </Text>
  }
  return null
}

let openDetailHandler: ((item: Item) => void) | null = null

function SectionBlock({ kind, section, cols }: {
  kind: Kind; section: Section; cols: number
}) {
  const items = useObservable<Item[]>(section.items)
  const busy = useObservable(false)
  const showAll = useObservable(false)
  const visible = showAll.value ? items.value : items.value.slice(0, cols * 3)
  async function refresh() {
    if (busy.value || !section.randPath) return
    busy.setValue(true)
    try {
      const result = await apiCall(section.randPath, section.randParams)
      const list = result.data?.list as any[] | undefined
      if (list?.length) items.setValue(list.map(raw => normalizeItem(kind, raw)))
    } catch { /* keep current */ }
    busy.setValue(false)
  }
  async function more() {
    if (!section.morePath) { showAll.setValue(true); return }
    if (showAll.value) { showAll.setValue(false); return }
    showAll.setValue(true)
    if (busy.value) return
    busy.setValue(true)
    try {
      const result = await apiCall(section.morePath,
        { ...section.moreParams, page: 1 })
      const list = result.data?.list as any[] | undefined
      if (list?.length) items.setValue(list.map(raw => normalizeItem(kind, raw)))
    } catch { /* keep current */ }
    busy.setValue(false)
  }
  return <VStack alignment="leading" spacing={10}>
    <HStack frame={{ maxWidth: "infinity" }}>
      <Text font="headline">{section.title}</Text>
      <Spacer />
      <Button buttonStyle="plain" action={() => void more()}>
        <Text font="footnote" foregroundStyle="secondaryLabel">
          {showAll.value ? "收起 ‹" : "更多 ›"}
        </Text>
      </Button>
    </HStack>
    <GridRows items={visible} cols={cols}
      onOpen={item => openDetailHandler?.(item)} />
    {section.randPath
      ? <Button buttonStyle="plain" frame={{ maxWidth: "infinity" }}
          action={() => void refresh()}>
          <Text font="footnote" foregroundStyle={ACCENT}
            padding={{ horizontal: 28, vertical: 7 }}
            background="rgba(0,0,0,0)"
            clipShape={{ type: "rect", cornerRadius: 999 }}>
            {busy.value ? "换一换…" : "↻ 换一换"}
          </Text>
        </Button>
      : null}
  </VStack>
}

// ---------- 频道页（分类标签 + 板块/列表） ----------
type ChannelConfig = {
  kind: Kind
  homePath: string
  homeParams?: Record<string, unknown>
  cols: number
  skipFirstTab?: boolean
}
const channelCache = new Map<string, {
  tabs: Tab[]; sections: Section[]; items: Item[]; tabId: number; page: number
}>()

function ChannelPage({ config, active }: { config: ChannelConfig; active: boolean }) {
  const cacheKey = `${config.kind}:${config.homePath}:` +
    JSON.stringify(config.homeParams ?? {})
  const cached = channelCache.get(cacheKey)
  const tabs = useObservable<Tab[]>(cached?.tabs ?? [])
  const tabId = useObservable(cached?.tabId ?? 0)
  const sections = useObservable<Section[]>(cached?.sections ?? [])
  const items = useObservable<Item[]>(cached?.items ?? [])
  const page = useObservable(cached?.page ?? 1)
  const loading = useObservable(false)
  const error = useObservable("")
  const started = useRef(!!cached)

  async function loadTab(tab: Tab, nextPage = 1, append = false) {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const result = await apiCall(tab.apiList, { ...tab.params, page: nextPage })
      if (result.code !== 200) throw new Error(result.message || "接口返回异常")
      const list = (result.data?.list ?? []) as any[]
      const isSections = list.length > 0 && Array.isArray(list[0].list)
      if (isSections) {
        sections.setValue(normalizeSections(config.kind, list))
        items.setValue([])
      } else {
        const normalized = list.map(raw => normalizeItem(config.kind, raw))
        items.setValue(append ? [...items.value, ...normalized] : normalized)
        sections.setValue([])
      }
      page.setValue(nextPage)
      channelCache.set(cacheKey, {
        tabs: tabs.value, sections: sections.value, items: items.value,
        tabId: tab.id, page: nextPage,
      })
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }

  async function start() {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const result = await apiCall(config.homePath, config.homeParams ?? {})
      if (result.code !== 200) throw new Error(result.message || "接口返回异常")
      const normalized = normalizeTabs(result.data?.list ?? [])
      tabs.setValue(normalized)
      const first = normalized[0]
      if (first) {
        tabId.setValue(first.id)
        loading.setValue(false)
        await loadTab(first)
        return
      }
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }

  useEffect(() => {
    if (active && !started.current) {
      started.current = true
      void start()
    }
  }, [active])

  const currentTab = tabs.value.find(tab => tab.id === tabId.value)
  const empty = !sections.value.length && !items.value.length
  return <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
    {tabs.value.length
      ? <ScrollView axes="horizontal" scrollIndicator="never">
          <HStack spacing={8} padding={{ horizontal: 12, vertical: 8 }}>
            {tabs.value.map(tab =>
              <Button key={tab.id} buttonStyle="plain" action={() => {
                if (tab.id === tabId.value) return
                animate(() => tabId.setValue(tab.id))
                sections.setValue([])
                items.setValue([])
                void loadTab(tab)
              }}>
                <Text font="subheadline"
                  foregroundStyle={tab.id === tabId.value ? "white" : "primary"}
                  padding={{ horizontal: 14, vertical: 6 }}
                  background={tab.id === tabId.value ? ACCENT : "rgba(255,255,255,0.75)"}
                  clipShape="capsule"
                  animation={{ animation: easeOut(0.18), value: tabId.value }}>
                  {tab.name}
                </Text>
              </Button>)}
          </HStack>
        </ScrollView>
      : null}
    <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      onScrollVisibilityChange={{
        threshold: 0.1,
        onChanged: () => {},
      }}>
      <LazyVStack alignment="leading" spacing={18}
        padding={{ top: 6, leading: 12, trailing: 12, bottom: 110 }}>
        <StateView loading={loading.value} error={error.value} empty={empty}
          onRetry={() => currentTab ? void loadTab(currentTab) : void start()} />
        {sections.value.map(section =>
          <SectionBlock key={`${tabId.value}-${section.id}`} kind={config.kind}
            section={section} cols={config.cols} />)}
        {items.value.length
          ? <GridRows items={items.value} cols={config.cols}
              onOpen={item => openDetailHandler?.(item)} />
          : null}
        {items.value.length && currentTab
          ? <Button buttonStyle="plain" frame={{ maxWidth: "infinity" }}
              action={() => void loadTab(currentTab, page.value + 1, true)}>
              <Text font="footnote" foregroundStyle={ACCENT} padding={10}>
                {loading.value ? "加载中…" : "加载更多"}
              </Text>
            </Button>
          : null}
      </LazyVStack>
    </ScrollView>
  </VStack>
}

// ---------- 短剧页（发现板块 / 列表） ----------
function DramaPage({ active }: { active: boolean }) {
  const mode = useObservable<"discover" | "list">("discover")
  const sections = useObservable<Section[]>([])
  const items = useObservable<Item[]>([])
  const page = useObservable(1)
  const loading = useObservable(false)
  const error = useObservable("")
  const started = useRef(false)

  async function loadDiscover() {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const result = await apiCall("/dramas/discover", {})
      if (result.code !== 200) throw new Error(result.message || "接口返回异常")
      sections.setValue(normalizeSections("drama", result.data?.sections ?? []))
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }
  async function loadList(nextPage = 1, append = false) {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const result = await apiCall("/dramas/list", { page: nextPage })
      if (result.code !== 200) throw new Error(result.message || "接口返回异常")
      const list = ((result.data?.list ?? []) as any[])
        .map(raw => normalizeItem("drama", raw))
      items.setValue(append ? [...items.value, ...list] : list)
      page.setValue(nextPage)
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }
  useEffect(() => {
    if (active && !started.current) {
      started.current = true
      void loadDiscover()
    }
  }, [active])

  const empty = mode.value === "discover" ? !sections.value.length : !items.value.length
  return <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
    <Segmented value={mode.value}
      options={[["discover", "发现"], ["list", "短剧"]] as const}
      onPick={value => {
        animate(() => mode.setValue(value))
        if (value === "list" && !items.value.length) void loadList()
        if (value === "discover" && !sections.value.length) void loadDiscover()
      }} />
    <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
      <LazyVStack alignment="leading" spacing={18}
        padding={{ top: 6, leading: 12, trailing: 12, bottom: 110 }}>
        <StateView loading={loading.value} error={error.value} empty={empty}
          onRetry={() => mode.value === "discover" ? void loadDiscover() : void loadList()} />
        {mode.value === "discover"
          ? sections.value.map(section =>
              <SectionBlock key={section.id} kind="drama" section={section} cols={3} />)
          : <>
              <GridRows items={items.value} cols={3}
                onOpen={item => openDetailHandler?.(item)} />
              {items.value.length
                ? <Button buttonStyle="plain" frame={{ maxWidth: "infinity" }}
                    action={() => void loadList(page.value + 1, true)}>
                    <Text font="footnote" foregroundStyle={ACCENT} padding={10}>
                      {loading.value ? "加载中…" : "加载更多"}
                    </Text>
                  </Button>
                : null}
            </>}
      </LazyVStack>
    </ScrollView>
  </VStack>
}

// ---------- 播放器（原生 controller，无自动播放） ----------
function PlayerBlock({ stream, status }: { stream: string; status: string }) {
  const pipStatus = useObservable()
  const [player, setPlayer] = useState<InstanceType<NonNullable<typeof runtime.AVPlayer>> | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    if (!stream || !runtime.AVPlayer) return
    let alive = true
    const av = new runtime.AVPlayer()
    av.onError = message => { if (alive) setError(message || "播放失败") }
    void (async () => {
      try {
        const audio = (globalThis as { SharedAudioSession?: {
          setCategory(c: string, o: string[]): Promise<void>; setActive(a: boolean): Promise<void>
        } }).SharedAudioSession
        await audio?.setCategory("playback", [])
        await audio?.setActive(true)
      } catch { /* ignore */ }
      if (!alive) return
      if (!av.setSource(stream)) { setError("没有可播放的地址"); return }
      setPlayer(av)
    })()
    return () => {
      alive = false
      setPlayer(null)
      try { av.stop(); av.dispose() } catch { /* ignore */ }
    }
  }, [stream])
  return <ZStack frame={{ width: screenWidth() - 24, height: 220 }}
    background={{ style: "black", shape: { type: "rect", cornerRadius: 10 } }}
    clipShape={{ type: "rect", cornerRadius: 10 }}>
    {player
      ? <AVPlayerView player={player} pipStatus={pipStatus}
          renderingMode="controller" showsPlaybackControls
          frame={{ maxWidth: "infinity", maxHeight: "infinity" }} />
      : <VStack spacing={8} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
          {!stream && !error ? <ProgressView progressViewStyle="circular" tint="white" /> : null}
          <Text foregroundStyle="white">{error || status}</Text>
        </VStack>}
  </ZStack>
}

// ---------- 阅读器 ----------
type ChapterEntry = {
  n: number; label: string; chapterId: string
  txt?: string; content?: string
}

function saveProgress(item: Item, chapter: ChapterEntry) {
  try {
    const all = Storage.get<Record<string, number>>(PROGRESS_KEY) ?? {}
    all[`${item.kind}:${item.id}`] = chapter.n
    Storage.set(PROGRESS_KEY, all)
  } catch { /* ignore */ }
}
function readProgress(item: Item): number {
  try {
    const all = Storage.get<Record<string, number>>(PROGRESS_KEY) ?? {}
    return all[`${item.kind}:${item.id}`] ?? 0
  } catch { return 0 }
}

async function fetchChapterContent(item: Item, chapter: ChapterEntry):
  Promise<{ urls?: string[]; text?: string }> {
  if (item.kind === "comic") {
    const result = await apiCall("/comics/chapter-detail",
      { chapter_id: chapter.chapterId, comic_id: item.id })
    if (result.code !== 200) throw new Error(result.message || "章节接口异常")
    // 原站前端从 data.item（或 data 本身）读 imgs/is_pay，不是 data.detail
    const detail = result.data?.item ?? result.data?.detail ?? result.data ?? {}
    if (detail.is_pay != null && Number(detail.is_pay) !== 1) {
      throw new Error("这一章需要解锁/VIP，游客看不了")
    }
    const imgs = (detail.imgs ?? []) as any[]
    const urls = imgs.map(entry =>
      typeof entry === "string" ? entry : thumbUrl(entry.img_url ?? entry.url ?? entry))
      .filter(Boolean)
    if (!urls.length) throw new Error("这一章没有返回图片（可能需要登录/VIP）")
    return { urls }
  }
  // 小说：详情章节里有内联 content 就直接用（原站前端同此逻辑）
  if (chapter.content?.trim()) return { text: chapter.content }
  if (!chapter.txt) throw new Error("这一章没有正文地址（可能需要登录/VIP）")
  const txtUrl = chapter.txt.startsWith("http")
    ? chapter.txt : `https://xi.imkrq.com${chapter.txt}`
  const response = await fetch(txtUrl, {
    headers: { "Referer": "https://p3.18mh03.cc/" },
  })
  if (!response.ok) throw new Error(`正文拉取失败 ${response.status}`)
  const raw = await (response as {
    data(): Promise<{ toRawString(enc?: string): string | null; toDecodedString(enc?: string): string }>
  }).data().catch(() => null)
  const text = raw?.toRawString("utf-8") ?? raw?.toDecodedString("utf8") ??
    await response.text()
  const compact = text.trim().replace(/\s/g, "")
  if (/^[A-Za-z0-9+/=]+$/.test(compact) && compact.length > 100) {
    // txt 是 Base64(AES-128-CBC 密文)，密钥/IV 与站点 CBC 图片同一套（见 aes.ts）
    const binary = atob(compact)
    const cipher = Uint8Array.from(binary, char => char.charCodeAt(0))
    const plain = stripPkcs7Bytes(aesCbcDecrypt(
      cipher, "f5d965df75336270", "97b60394abc2fbe1"))
    const decoded = new TextDecoder().decode(plain)
    if (!decoded.trim() || decoded.includes("\uFFFD")) {
      throw new Error("正文解密失败（可能需要登录/VIP）")
    }
    return { text: decoded }
  }
  return { text }
}

function WebReaderView({ item, chapters, chapter, onBack }: {
  item: Item
  chapters: ChapterEntry[]
  chapter: ChapterEntry
  onBack: () => void
}) {
  const controller = useMemo(() => new (globalThis as {
    WebViewController: new () => WebController
  }).WebViewController(), [])
  useEffect(() => {
    let alive = true
    void (async () => {
      await controller.addScriptMessageHandler("reader", async (raw: unknown) => {
        const msg = raw as { id?: string; op?: string; n?: number }
        let result: unknown = { ok: true }
        try {
          if (msg.op === "chapter") {
            const target = chapters.find(entry => entry.n === msg.n)
            if (!target) throw new Error("章节不存在")
            result = await fetchChapterContent(item, target)
          } else if (msg.op === "progress") {
            const target = chapters.find(entry => entry.n === msg.n)
            if (target) saveProgress(item, target)
          } else if (msg.op === "close") {
            onBack()
          }
        } catch (caught) {
          result = { error: errorText(caught) }
        }
        if (alive && msg.id) {
          try {
            await controller.evaluateJavaScript(
              `window.__reply(${JSON.stringify(msg.id)}, ${JSON.stringify(result)}); return true`)
          } catch { /* page gone */ }
        }
        return true
      })
      const current = Math.max(0, chapters.findIndex(entry => entry.n === chapter.n))
      await controller.loadHTML(readerHtml({
        title: item.title,
        kind: item.kind,
        chapters: chapters.map(entry => ({ n: entry.n, label: entry.label })),
        current,
      }), "https://p3.18mh03.cc/")
    })()
    return () => { alive = false; try { controller.dispose() } catch { /* ignore */ } }
  }, [])
  return <WebView controller={controller} background="#ffffff"
    frame={{ maxWidth: "infinity", maxHeight: "infinity" }} />
}

// ---------- 详情 ----------
type DetailData = {
  title: string
  cover: string
  author: string
  description: string
  category: string
  chapters: ChapterEntry[]
  stream: string
  streamStatus: string
  episodes: { no: number; stream: string }[]
  pictures: string[]
}

async function loadDetail(item: Item): Promise<DetailData> {
  const base: DetailData = {
    title: item.title, cover: item.cover, author: "", description: "",
    category: item.category, chapters: [], stream: "",
    streamStatus: "正在拉播放地址…", episodes: [], pictures: [],
  }
  if (item.kind === "comic" || item.kind === "novel") {
    const path = item.kind === "comic" ? "/comics/detail" : "/novels/detail"
    const result = await apiCall(path, { id: Number(item.id) })
    if (result.code !== 200) throw new Error(result.message || "详情接口异常")
    const detail = result.data?.detail ?? result.data?.item ?? {}
    let chapterList = (result.data?.chapters ?? []) as any[]
    if (item.kind === "comic" && !chapterList.length) {
      const chaptersResult = await apiCall("/comics/chapters-list",
        { comic_id: item.id, page: 1, limit: 500 })
      chapterList = (chaptersResult.data?.list ?? []) as any[]
    }
    return {
      ...base,
      title: String(detail.name ?? item.title),
      cover: thumbUrl(detail.thumbnail) || item.cover,
      author: String(detail.author ?? ""),
      description: String(detail.description ?? ""),
      category: String(detail.category_title ?? item.category),
      chapters: chapterList.map((entry, index) => ({
        n: Number(entry.chapter) || index + 1,
        label: String(entry.name ?? `第${index + 1}章`),
        // 漫画 chapter-detail 的 chapter_id 传的是章节 id（原站前端同此），
        // 不是 chapter_id 字段；小说用 chapter_id 字段
        chapterId: String(item.kind === "comic"
          ? entry.id ?? entry.chapter_id
          : entry.chapter_id ?? entry.id),
        txt: entry.txt ? String(entry.txt) : undefined,
        content: entry.content ? String(entry.content) : undefined,
      })),
    }
  }
  if (item.kind === "drama") {
    const result = await apiCall("/dramas/detail", { id: Number(item.id) })
    if (result.code !== 200) throw new Error(result.message || "详情接口异常")
    const subject = result.data?.subject ?? {}
    const episodes = ((result.data?.episodes?.list ?? []) as any[]).map(entry => ({
      no: Number(entry.no) || 0,
      stream: String(entry.play_url?.encrypt_url ?? ""),
    }))
    const stream = String(result.data?.current_episode?.play_url?.encrypt_url ??
      episodes[0]?.stream ?? "")
    return {
      ...base,
      title: String(subject.title ?? item.title),
      cover: thumbUrl(subject.image) || item.cover,
      description: String(subject.description ?? ""),
      stream,
      streamStatus: stream ? "" : "拉不到播放地址（可能需要登录/VIP）",
      episodes,
    }
  }
  if (item.kind === "video") {
    const result = await apiCall("/videos/detail", { id: Number(item.id) })
    if (result.code !== 200) throw new Error(result.message || "详情接口异常")
    const detail = result.data?.item ?? {}
    const stream = String(detail.m3u8 ?? detail.full_m3u8 ??
      detail.play_url?.encrypt_url ?? "")
    return {
      ...base,
      title: String(detail.title ?? item.title),
      cover: thumbUrl(detail.cover_thumb) || item.cover,
      description: String(detail.description ?? ""),
      category: String(detail.category_title ?? item.category),
      stream,
      streamStatus: stream ? "" : "拉不到播放地址（可能需要登录/VIP）",
    }
  }
  const result = await apiCall("/pictures/detail", { id: Number(item.id) })
  if (result.code !== 200) throw new Error(result.message || "详情接口异常")
  const detail = result.data?.detail ?? result.data?.item ?? {}
  const related = (result.data?.related ?? []) as any[]
  return {
    ...base,
    title: String(detail.title ?? detail.name ?? item.title),
    cover: thumbUrl(detail.thumb) || item.cover,
    description: String(detail.desc ?? ""),
    category: String(detail.category_title ?? item.category),
    pictures: related.map(entry => thumbUrl(entry.img_url)).filter(Boolean),
  }
}

function DetailView({ initial }: { initial: Item }) {
  const detail = useObservable<DetailData | null>(null)
  const loading = useObservable(false)
  const error = useObservable("")
  const chapter = useObservable<ChapterEntry | null>(null)
  const range = useObservable(0)
  const episodeNo = useObservable(1)
  const stream = useObservable("")

  async function load() {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const data = await loadDetail(initial)
      detail.setValue(data)
      stream.setValue(data.stream)
      if (data.episodes.length) episodeNo.setValue(data.episodes[0].no)
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }
  useEffect(() => { void load() }, [])

  const data = detail.value
  const chapters = data?.chapters ?? []
  const ranges = Math.ceil(chapters.length / 100)
  const visibleChapters = chapters.slice(range.value * 100, range.value * 100 + 100)
  const progress = readProgress(initial)
  const progressChapter = chapters.find(entry => entry.n === progress)
  const kindTitle = { comic: "漫画", novel: "小说", drama: "短剧", video: "视频", picture: "写真" }[initial.kind]

  return <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background={PINK_BG} navigationContainerBackground={PINK_BG}
      tabBarVisibility="hidden"
      navigationTitle={kindTitle}
      navigationBarTitleDisplayMode="inline"
      navigationDestination={{
        isPresented: chapter.value != null && !!data,
        onChanged: (value: boolean) => { if (!value) chapter.setValue(null) },
        content: chapter.value && data
          ? <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
              background="white"
              navigationTitle={chapter.value.label}
              navigationBarTitleDisplayMode="inline"
              toolbarVisibility={{ visibility: "hidden", bars: ["navigationBar"] }}
              tabBarVisibility="hidden"
              statusBarHidden
              persistentSystemOverlays="hidden"
              ignoresSafeArea>
              <WebReaderView key={chapter.value.chapterId} item={initial}
                chapters={chapters} chapter={chapter.value}
                onBack={() => animate(() => chapter.setValue(null))} />
            </VStack>
          : <Text>加载中…</Text>,
      }}>
    <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
      <LazyVStack alignment="leading" spacing={14}
        padding={{ top: 12, leading: 12, trailing: 12, bottom: 40 }}>
        <StateView loading={loading.value} error={error.value} empty={!data}
          onRetry={() => void load()} />
        {data ? <>
          {initial.kind === "drama" || initial.kind === "video"
            ? <PlayerBlock key={stream.value} stream={stream.value}
                status={data.streamStatus} />
            : null}
          <HStack alignment="top" spacing={14}>
            <VStack frame={{ width: 108 }}>
              <RemoteImage url={data.cover} height={144} fill />
            </VStack>
            <VStack alignment="leading" spacing={6}>
              <Text font="headline">{data.title}</Text>
              {data.author
                ? <Text font="subheadline" foregroundStyle={ACCENT}>{data.author}</Text>
                : null}
              {data.category
                ? <Text font="caption" foregroundStyle="secondaryLabel">{data.category}</Text>
                : null}
              {initial.status
                ? <Text font="caption"
                    foregroundStyle={initial.statusPink ? ACCENT : "secondaryLabel"}>
                    {initial.status}
                  </Text>
                : null}
            </VStack>
          </HStack>
          {data.description
            ? <VStack alignment="leading" spacing={6} padding={12}
                background="rgba(255,255,255,0.8)"
                clipShape={{ type: "rect", cornerRadius: 10 }}>
                <Text font="subheadline" foregroundStyle={ACCENT}>作品简介</Text>
                <Text font="footnote" foregroundStyle="secondaryLabel">
                  {data.description}
                </Text>
              </VStack>
            : null}
          {data.episodes.length
            ? <VStack alignment="leading" spacing={10}>
                <Text font="headline">选集</Text>
                {Array.from({ length: Math.ceil(data.episodes.length / 5) }, (_, row) =>
                  <HStack key={row} spacing={8}>
                    {data.episodes.slice(row * 5, row * 5 + 5).map(episode =>
                      <Button key={episode.no} buttonStyle="plain" action={() => {
                        episodeNo.setValue(episode.no)
                        stream.setValue(episode.stream)
                      }}>
                        <Text font="footnote"
                          foregroundStyle={episode.no === episodeNo.value ? "white" : "primary"}
                          frame={{ width: (screenWidth() - 24 - 32) / 5, height: 36 }}
                          background={episode.no === episodeNo.value
                            ? ACCENT : "rgba(120,120,128,0.16)"}
                          clipShape={{ type: "rect", cornerRadius: 8 }}>
                          {`第${episode.no}集`}
                        </Text>
                      </Button>)}
                  </HStack>)}
              </VStack>
            : null}
          {chapters.length
            ? <VStack alignment="leading" spacing={10}>
                <Button buttonStyle="plain" frame={{ maxWidth: "infinity" }}
                  action={() => chapter.setValue(progressChapter ?? chapters[0])}>
                  <Text font="headline" foregroundStyle="white"
                    frame={{ maxWidth: "infinity", height: 46 }}
                    background={ACCENT}
                    clipShape={{ type: "rect", cornerRadius: 12 }}>
                    {progressChapter
                      ? `继续阅读 · ${progressChapter.label}`
                      : "开始阅读"}
                  </Text>
                </Button>
                <Text font="headline">目录</Text>
                {ranges > 1
                  ? <ScrollView axes="horizontal" scrollIndicator="never">
                      <HStack spacing={8}>
                        {Array.from({ length: ranges }, (_, index) =>
                          <Button key={index} buttonStyle="plain"
                            action={() => range.setValue(index)}>
                            <Text font="footnote"
                              foregroundStyle={range.value === index ? "white" : "primary"}
                              padding={{ horizontal: 12, vertical: 6 }}
                              background={range.value === index
                                ? ACCENT : "rgba(255,255,255,0.8)"}
                              clipShape="capsule">
                              {`${index * 100 + 1}-${Math.min(chapters.length, index * 100 + 100)}`}
                            </Text>
                          </Button>)}
                      </HStack>
                    </ScrollView>
                  : null}
                {visibleChapters.map(entry =>
                  <Button key={entry.chapterId} buttonStyle="plain"
                    frame={{ maxWidth: "infinity" }}
                    action={() => chapter.setValue(entry)}>
                    <HStack spacing={8}
                      padding={{ horizontal: 12, vertical: 11 }}
                      frame={{ maxWidth: "infinity" }}
                      background="rgba(255,255,255,0.8)"
                      clipShape={{ type: "rect", cornerRadius: 10 }}>
                      <Text font="subheadline" lineLimit={1}
                        foregroundStyle={entry.n === progress ? ACCENT : "primary"}>
                        {entry.label}
                      </Text>
                      <Spacer />
                    </HStack>
                  </Button>)}
              </VStack>
            : null}
          {data.pictures.length
            ? <VStack alignment="leading" spacing={10}>
                <Text font="headline">图集</Text>
                {data.pictures.map((url, index) =>
                  <RemoteImage key={`${index}-${url}`} url={url}
                    height={Math.round((screenWidth() - 24) * 4 / 3)} fill />)}
              </VStack>
            : null}
        </> : null}
      </LazyVStack>
    </ScrollView>
  </VStack>
}

// ---------- 搜索 ----------
const SEARCH_KINDS: { kind: Kind; label: string; path: string }[] = [
  { kind: "comic", label: "漫画", path: "/comics/search" },
  { kind: "novel", label: "小说", path: "/novels/search" },
  { kind: "drama", label: "短剧", path: "/dramas/search" },
  { kind: "video", label: "视频", path: "/search/mv" },
]
function SearchView({ notice, onSettings, onExit }: {
  notice: string; onSettings: () => void; onExit: () => void
}) {
  const keyword = useObservable("")
  const [keywordText, setKeywordText] = [keyword.value, (v: string) => keyword.setValue(v)]
  const kind = useObservable<Kind>("comic")
  const items = useObservable<Item[]>([])
  const page = useObservable(1)
  const loading = useObservable(false)
  const error = useObservable("")
  const searched = useObservable(false)
  const history = useObservable<string[]>([])
  const detailItem = useObservable<Item | null>(null)

  useEffect(() => {
    try { history.setValue(Storage.get<string[]>(HISTORY_KEY) ?? []) } catch { /* ignore */ }
  }, [])

  async function search(word: string, searchKind: Kind, nextPage: number) {
    const clean = word.trim()
    if (!clean || loading.value) return
    hideKeyboard()
    loading.setValue(true)
    error.setValue("")
    searched.setValue(true)
    try {
      const config = SEARCH_KINDS.find(entry => entry.kind === searchKind)!
      const result = await apiCall(config.path, { keyword: clean, page: nextPage })
      if (result.code !== 200) throw new Error(result.message || "搜索接口异常")
      const list = ((result.data?.list ?? []) as any[])
        .map(raw => normalizeItem(searchKind, raw))
      items.setValue(nextPage > 1 ? [...items.value, ...list] : list)
      page.setValue(nextPage)
      const nextHistory = [clean, ...history.value.filter(entry => entry !== clean)].slice(0, 12)
      history.setValue(nextHistory)
      try { Storage.set(HISTORY_KEY, nextHistory) } catch { /* ignore */ }
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }

  return <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background={PINK_BG} navigationContainerBackground={PINK_BG}
      navigationBarVisibility="hidden"
      navigationDestination={{
        isPresented: detailItem.value != null,
        onChanged: (value: boolean) => { if (!value) detailItem.setValue(null) },
        content: detailItem.value
          ? <DetailView key={`${detailItem.value.kind}/${detailItem.value.id}`}
              initial={detailItem.value} />
          : <Text>加载中…</Text>,
      }}>
      <HStack spacing={10} padding={{ horizontal: 12, top: 12, bottom: 10 }}>
        <Button buttonStyle="plain" frame={{ maxWidth: "infinity" }} action={onSettings}>
          <HStack spacing={6} frame={{ maxWidth: "infinity" }}
            padding={{ vertical: 10 }} background="rgba(255,255,255,0.85)"
            clipShape={{ type: "rect", cornerRadius: 12 }}>
            <Image systemName="gearshape" foregroundStyle={ACCENT} />
            <Text font="subheadline">设置 · 版本 1.0.5</Text>
          </HStack>
        </Button>
        <Button buttonStyle="plain" frame={{ maxWidth: "infinity" }} action={onExit}>
          <HStack spacing={6} frame={{ maxWidth: "infinity" }}
            padding={{ vertical: 10 }} background="rgba(255,255,255,0.85)"
            clipShape={{ type: "rect", cornerRadius: 12 }}>
            <Image systemName="xmark.circle" foregroundStyle={ACCENT} />
            <Text font="subheadline">退出脚本</Text>
          </HStack>
        </Button>
      </HStack>
      <HStack spacing={8} padding={{ horizontal: 16, vertical: 12 }}
        background="white" clipShape="capsule"
        shadow={{ color: "rgba(244,63,110,0.18)", radius: 8, x: 0, y: 2 }}>
        <Image systemName="magnifyingglass" foregroundStyle={ACCENT} />
        <TextField title="搜索" prompt="搜索漫画、小说、短剧、视频…"
          value={keywordText} onChanged={setKeywordText}
          onSubmit={() => void search(keyword.value, kind.value, 1)} />
        {keyword.value
          ? <Button buttonStyle="plain" accessibilityLabel="清除"
              action={() => keyword.setValue("")}>
              <Image systemName="xmark.circle.fill" foregroundStyle="tertiaryLabel" />
            </Button>
          : null}
        <Button buttonStyle="plain"
          action={() => void search(keyword.value, kind.value, 1)}>
          <Text font="subheadline" foregroundStyle="white"
            padding={{ horizontal: 14, vertical: 6 }}
            background={ACCENT} clipShape="capsule">搜索</Text>
        </Button>
      </HStack>
      {notice
        ? <Text font="caption" foregroundStyle="secondaryLabel"
            padding={{ horizontal: 12, top: 6 }}>{notice}</Text>
        : null}
      <HStack spacing={8} padding={{ horizontal: 12, vertical: 8 }}>
        {SEARCH_KINDS.map(entry =>
          <Button key={entry.kind} buttonStyle="plain" action={() => {
            animate(() => kind.setValue(entry.kind))
            if (keyword.value.trim()) void search(keyword.value, entry.kind, 1)
          }}>
            <Text font="subheadline"
              foregroundStyle={kind.value === entry.kind ? "white" : "primary"}
              padding={{ horizontal: 14, vertical: 6 }}
              background={kind.value === entry.kind ? ACCENT : "rgba(255,255,255,0.8)"}
              clipShape="capsule">
              {entry.label}
            </Text>
          </Button>)}
      </HStack>
      <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        <LazyVStack alignment="leading" spacing={14}
          padding={{ top: 6, leading: 12, trailing: 12, bottom: 40 }}>
          {!searched.value && history.value.length
            ? <VStack alignment="leading" spacing={10}>
                <Text font="headline">搜索历史</Text>
                {[0, 4, 8].map(start =>
                <HStack key={start} spacing={8}>
                  {history.value.slice(start, start + 4).map(word =>
                    <Button key={word} buttonStyle="plain" action={() => {
                      keyword.setValue(word)
                      void search(word, kind.value, 1)
                    }}>
                      <Text font="footnote" padding={{ horizontal: 12, vertical: 6 }}
                        background="rgba(255,255,255,0.85)" clipShape="capsule">
                        {word}
                      </Text>
                    </Button>)}
                </HStack>)}
              </VStack>
            : null}
          <StateView loading={loading.value} error={error.value}
            empty={searched.value && !items.value.length}
            onRetry={() => void search(keyword.value, kind.value, 1)} />
          {items.value.length
            ? <GridRows items={items.value} cols={kind.value === "video" ? 2 : 3}
                onOpen={item => detailItem.setValue(item)} />
            : null}
          {items.value.length
            ? <Button buttonStyle="plain" frame={{ maxWidth: "infinity" }}
                action={() => void search(keyword.value, kind.value, page.value + 1)}>
                <Text font="footnote" foregroundStyle={ACCENT} padding={10}>
                  {loading.value ? "加载中…" : "加载更多"}
                </Text>
              </Button>
            : null}
        </LazyVStack>
      </ScrollView>
    </VStack>
  }


// 原生分段控件（短切换）
function Segmented<T extends string>({ value, options, onPick }: {
  value: T; options: readonly (readonly [T, string])[]; onPick: (v: T) => void
}) {
  return <Picker title="" value={value} pickerStyle="segmented"
    onChanged={(next: T) => { if (next !== value) onPick(next) }}
    padding={{ horizontal: 16, vertical: 8 }}>
    {options.map(([v, label]) => <Text key={v} tag={v}>{label}</Text>)}
  </Picker>
}

// ---------- 二次元页（漫画/动漫/COS&写真） ----------
function AcgPage({ active }: { active: boolean }) {
  const sub = useObservable<"comic" | "anime" | "picture">("comic")
  return <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
    <Segmented value={sub.value}
      options={[["comic", "漫画"], ["anime", "动漫"], ["picture", "COS&写真"]] as const}
      onPick={value => animate(() => sub.setValue(value))} />
    {sub.value === "comic"
      ? <ChannelPage key="comic" active={active}
          config={{ kind: "comic", homePath: "/comics/home", cols: 3 }} />
      : sub.value === "picture"
        ? <ChannelPage key="picture" active={active}
            config={{ kind: "picture", homePath: "/pictures/home", cols: 3 }} />
        : <ChannelPage key="anime" active={active}
            config={{ kind: "video", homePath: "/videos/home",
              homeParams: { is_dm: 1 }, cols: 2 }} />}
  </VStack>
}

// ---------- 视频页（视频/抖阴切换） ----------
function VideoPage({ active }: { active: boolean }) {
  const sub = useObservable<"video" | "douyin">("video")
  const dyItems = useObservable<Item[]>([])
  const dyPage = useObservable(1)
  const dyLoading = useObservable(false)
  const dyError = useObservable("")

  async function loadDouyin(nextPage = 1, append = false) {
    if (dyLoading.value) return
    dyLoading.setValue(true)
    dyError.setValue("")
    try {
      const result = await apiCall("/videos/library-list",
        { page: nextPage, limit: 20, type: "douyin" })
      if (result.code !== 200) throw new Error(result.message || "接口返回异常")
      const list = ((result.data?.list ?? []) as any[])
        .map(raw => normalizeItem("video", raw))
      dyItems.setValue(append ? [...dyItems.value, ...list] : list)
      dyPage.setValue(nextPage)
    } catch (caught) {
      dyError.setValue(errorText(caught))
    } finally {
      dyLoading.setValue(false)
    }
  }

  return <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
    <Segmented value={sub.value}
      options={[["video", "视频"], ["douyin", "抖阴"]] as const}
      onPick={value => {
        animate(() => sub.setValue(value))
        if (value === "douyin" && !dyItems.value.length) void loadDouyin()
      }} />
    {sub.value === "video"
      ? <ChannelPage key="video" active={active}
          config={{ kind: "video", homePath: "/videos/home",
            homeParams: { is_dm: 0 }, cols: 2 }} />
      : <ScrollView key="douyin" frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
          <LazyVStack alignment="leading" spacing={14}
            padding={{ top: 6, leading: 12, trailing: 12, bottom: 110 }}>
            <StateView loading={dyLoading.value} error={dyError.value}
              empty={!dyItems.value.length} onRetry={() => void loadDouyin()} />
            <GridRows items={dyItems.value} cols={2}
              onOpen={item => openDetailHandler?.(item)} />
            {dyItems.value.length
              ? <Button buttonStyle="plain" frame={{ maxWidth: "infinity" }}
                  action={() => void loadDouyin(dyPage.value + 1, true)}>
                  <Text font="footnote" foregroundStyle={ACCENT} padding={10}>
                    {dyLoading.value ? "加载中…" : "加载更多"}
                  </Text>
                </Button>
              : null}
          </LazyVStack>
        </ScrollView>}
  </VStack>
}

// ---------- 根界面：五栏 ----------
type RootTab = "acg" | "novel" | "drama" | "video" | "search"
const ROOT_TABS: { key: RootTab; title: string; icon: string }[] = [
  { key: "acg", title: "二次元", icon: "book.fill" },
  { key: "novel", title: "小说", icon: "text.book.closed.fill" },
  { key: "drama", title: "短剧", icon: "film.fill" },
  { key: "video", title: "视频", icon: "play.rectangle.fill" },
  { key: "search", title: "搜索", icon: "magnifyingglass" },
]

function TabPage({ active, children }: { active: boolean; children: any }) {
  const detailItem = useObservable<Item | null>(null)
  useEffect(() => {
    if (active) openDetailHandler = item => detailItem.setValue(item)
  }, [active])
  return <NavigationStack>
    <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background={PINK_BG} navigationContainerBackground={PINK_BG}
      navigationBarVisibility="hidden"
      navigationDestination={{
        isPresented: detailItem.value != null,
        onChanged: (value: boolean) => { if (!value) detailItem.setValue(null) },
        content: detailItem.value
          ? <DetailView key={`${detailItem.value.kind}/${detailItem.value.id}`}
              initial={detailItem.value} />
          : <Text>加载中…</Text>,
      }}>
      {children}
    </VStack>
  </NavigationStack>
}

function RootView() {
  const dismiss = Navigation.useDismiss()
  const selection = useObservable<number>(0)
  const notice = useObservable("")

  async function openSettings() {
    const choice = await Dialog.actionSheet({
      title: "设置 · 版本 1.0.5",
      actions: [{ label: "清理图片缓存", destructive: true }],
    })
    if (choice === 0) {
      await clearImageCache()
      notice.setValue("图片缓存已清理")
      setTimeout(() => notice.setValue(""), 2500)
    }
  }

  const pages = [
    <AcgPage active={selection.value === 0} />,
    <ChannelPage key="novel" active={selection.value === 1}
      config={{ kind: "novel", homePath: "/novels/home", cols: 3 }} />,
    <DramaPage active={selection.value === 2} />,
    <VideoPage active={selection.value === 3} />,
    <SearchView notice={notice.value} onSettings={() => void openSettings()}
      onExit={() => dismiss()} />,
  ]
  return <ZStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
    <DecryptorHost /><DecryptorHost />
    <TabView selection={selection}>
      {ROOT_TABS.map((tab, index) =>
        <NativeTab key={tab.key} title={tab.title} systemImage={tab.icon} value={index}>
          <TabPage active={selection.value === index}>
            {pages[index]}
          </TabPage>
        </NativeTab>)}
    </TabView>
  </ZStack>
}

async function main() {
  try {
    await Navigation.present({
      element: <RootView />,
      modalPresentationStyle: "fullScreen",
    })
  } catch {
    await Dialog.alert({
      title: "禁漫天堂",
      message: "脚本界面启动失败，请更新 Scripting 后重试。",
      buttonLabel: "好",
    })
  } finally {
    Script.exit()
  }
}

void main()
