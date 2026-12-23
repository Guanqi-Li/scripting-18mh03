import {
  AVPlayerView, Button, HStack, Image, LazyVStack, Navigation,
  NavigationStack, ProgressView, Rectangle, Script, ScrollView, Spacer,
  Tab as NativeTab, TabView, Text, TextField, VStack, WebView, ZStack,
  useEffect, useMemo, useObservable, useRef, useState,
} from "scripting"
import { Item, apiCall, normalizeItem, thumbUrl } from "./core"
import { decodeSiteImageAsync } from "./aes"
import { decryptorHtml } from "./decryptor"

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
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "加载失败，检查网络后重试"

function hideKeyboard() {
  try {
    (globalThis as { Keyboard?: { hide(): void } }).Keyboard?.hide()
  } catch { /* ignore */ }
}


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


function Card({ item, width, onOpen }: {
  item: Item; width: number; onOpen: (item: Item) => void
}) {
  const pressed = useObservable(false)
  const coverH = Math.round(width * 4 / 3)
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
      </ZStack>
      <Text font="footnote" lineLimit={1} foregroundStyle="primary"
        frame={{ width, alignment: "leading" }}>{item.title}</Text>
      {item.status
        ? <Text font={11} lineLimit={1}
            foregroundStyle={item.statusPink ? ACCENT : "secondaryLabel"}
            frame={{ width, alignment: "leading" }}>
            {item.status}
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
      <HStack key={`row-${index}-${row[0].id}`} spacing={10} alignment="top"
        frame={{ maxWidth: "infinity", alignment: "leading" }}>
        {row.map(item =>
          <Card key={item.id} item={item} width={cardW} onOpen={onOpen} />)}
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
          {!stream && !error && !status ? <ProgressView progressViewStyle="circular" tint="white" /> : null}
          <Text foregroundStyle="white">{error || status}</Text>
        </VStack>}
  </ZStack>
}


let openDetailHandler: ((item: Item) => void) | null = null

// ---------- 板块完整列表（原发现页「更多」） ----------
const SECTIONS = [
  { id: 1, title: "今日热门", icon: "flame.fill" },
  { id: 3, title: "最近更新", icon: "clock.fill" },
  { id: 5, title: "最多点赞", icon: "hand.thumbsup.fill" },
  { id: 2, title: "精彩推荐", icon: "star.fill" },
]

function SectionPage({ sectionId, active }: { sectionId: number; active: boolean }) {
  const items = useObservable<Item[]>([])
  const page = useObservable(0)
  const total = useObservable(0)
  const loading = useObservable(false)
  const error = useObservable("")
  const started = useRef(false)

  async function load(nextPage: number) {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const result = await apiCall("/dramas/section-list",
        { section_id: sectionId, page: nextPage })
      if (result.code !== 200) throw new Error(result.message || "接口返回异常")
      const list = ((result.data?.list ?? []) as any[]).map(normalizeItem)
      items.setValue(nextPage > 1 ? [...items.value, ...list] : list)
      page.setValue(nextPage)
      total.setValue(Number(result.data?.total_count) || items.value.length)
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }
  useEffect(() => {
    if (active && !started.current) {
      started.current = true
      void load(1)
    }
  }, [active])

  const hasMore = items.value.length > 0 && items.value.length < total.value
  return <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
    <LazyVStack alignment="leading" spacing={14}
      padding={{ top: 10, leading: 12, trailing: 12, bottom: 40 }}>
      <StateView loading={loading.value} error={error.value}
        empty={!items.value.length} onRetry={() => void load(1)} />
      {items.value.length
        ? <GridRows items={items.value} cols={3}
            onOpen={item => openDetailHandler?.(item)} />
        : null}
      {hasMore
        ? <Button buttonStyle="plain" action={() => { if (!loading.value) void load(page.value + 1) }}>
            <Text font="footnote" foregroundStyle="secondaryLabel" padding={10}
              frame={{ maxWidth: "infinity", alignment: "center" }}
              onScrollVisibilityChange={{
                threshold: 0.1,
                onChanged: (visible: boolean) => {
                  if (visible && !error.value) void load(page.value + 1)
                },
              }}>
              {loading.value ? "加载中…" : error.value ? "加载失败，点按重试" : "加载更多"}
            </Text>
          </Button>
        : items.value.length
          ? <Text font="footnote" foregroundStyle="secondaryLabel" padding={10}
              frame={{ maxWidth: "infinity", alignment: "center" }}>
              已经到底了
            </Text>
          : null}
    </LazyVStack>
  </ScrollView>
}

// ---------- 详情 / 播放 ----------
type DetailData = {
  title: string
  cover: string
  description: string
  stream: string
  streamStatus: string
  episodes: { no: number; stream: string }[]
}

async function loadDetail(item: Item): Promise<DetailData> {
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
    title: String(subject.title ?? item.title),
    cover: thumbUrl(subject.image) || item.cover,
    description: String(subject.description ?? ""),
    stream,
    streamStatus: stream ? "" : "拉不到播放地址（可能需要登录/VIP）",
    episodes,
  }
}

function DetailView({ initial }: { initial: Item }) {
  const detail = useObservable<DetailData | null>(null)
  const loading = useObservable(false)
  const error = useObservable("")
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
  return <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background={PINK_BG} navigationContainerBackground={PINK_BG}
      tabBarVisibility="hidden"
      navigationTitle="短剧"
      navigationBarTitleDisplayMode="inline">
    <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
      <LazyVStack alignment="leading" spacing={14}
        padding={{ top: 12, leading: 12, trailing: 12, bottom: 40 }}>
        <StateView loading={loading.value} error={error.value} empty={!data}
          onRetry={() => void load()} />
        {data ? <>
          <PlayerBlock key={stream.value} stream={stream.value}
            status={data.streamStatus} />
          <HStack alignment="top" spacing={14}>
            <VStack frame={{ width: 108 }}>
              <RemoteImage url={data.cover} height={144} fill />
            </VStack>
            <VStack alignment="leading" spacing={6}>
              <Text font="headline">{data.title}</Text>
              {initial.category
                ? <Text font="caption" foregroundStyle="secondaryLabel">
                    {initial.category}
                  </Text>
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
        </> : null}
      </LazyVStack>
    </ScrollView>
  </VStack>
}

// ---------- 搜索（只搜短剧） ----------
function SearchView() {
  const dismiss = Navigation.useDismiss()
  const keyword = useObservable("")
  const items = useObservable<Item[]>([])
  const page = useObservable(0)
  const total = useObservable(0)
  const loading = useObservable(false)
  const error = useObservable("")
  const searched = useObservable(false)
  const activeKeyword = useObservable("")
  const history = useObservable<string[]>([])
  const detailItem = useObservable<Item | null>(null)

  useEffect(() => {
    try { history.setValue(Storage.get<string[]>(HISTORY_KEY) ?? []) } catch { /* ignore */ }
  }, [])

  async function search(word: string, nextPage: number) {
    const clean = word.trim()
    if (!clean || loading.value) return
    hideKeyboard()
    if (nextPage === 1) activeKeyword.setValue(clean)
    loading.setValue(true)
    error.setValue("")
    searched.setValue(true)
    try {
      const result = await apiCall("/dramas/search", { keyword: clean, page: nextPage })
      if (result.code !== 200) throw new Error(result.message || "搜索接口异常")
      const list = ((result.data?.list ?? []) as any[]).map(normalizeItem)
      items.setValue(nextPage > 1 ? [...items.value, ...list] : list)
      page.setValue(nextPage)
      total.setValue(Number(result.data?.total_count) || items.value.length)
      if (nextPage === 1) {
        const nextHistory = [clean, ...history.value.filter(entry => entry !== clean)].slice(0, 12)
        history.setValue(nextHistory)
        try { Storage.set(HISTORY_KEY, nextHistory) } catch { /* ignore */ }
      }
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }

  const hasMore = items.value.length > 0 && items.value.length < total.value
  return <NavigationStack>
    <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background={PINK_BG} navigationContainerBackground={PINK_BG}
      tabBarVisibility="hidden"
      navigationTitle="搜索"
      navigationBarTitleDisplayMode="inline"
      navigationDestination={{
        isPresented: detailItem.value != null,
        onChanged: (value: boolean) => { if (!value) detailItem.setValue(null) },
        content: detailItem.value
          ? <DetailView key={detailItem.value.id} initial={detailItem.value} />
          : <Text>加载中…</Text>,
      }}
      toolbar={{
        cancellationAction: <Button title="关闭" action={() => dismiss()} />,
      }}>
      <HStack spacing={8} padding={{ horizontal: 16, vertical: 12 }}
        background="white" clipShape="capsule"
        shadow={{ color: "rgba(244,63,110,0.18)", radius: 8, x: 0, y: 2 }}>
        <Image systemName="magnifyingglass" foregroundStyle={ACCENT} />
        <TextField title="搜索" prompt="搜索短剧…"
          value={keyword.value} onChanged={v => keyword.setValue(v)}
          onSubmit={() => void search(keyword.value, 1)} />
        {keyword.value
          ? <Button buttonStyle="plain" accessibilityLabel="清除"
              action={() => keyword.setValue("")}>
              <Image systemName="xmark.circle.fill" foregroundStyle="tertiaryLabel" />
            </Button>
          : null}
        <Button buttonStyle="plain" action={() => void search(keyword.value, 1)}>
          <Text font="subheadline" foregroundStyle="white"
            padding={{ horizontal: 14, vertical: 6 }}
            background={ACCENT} clipShape="capsule">搜索</Text>
        </Button>
      </HStack>
      <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        <LazyVStack alignment="leading" spacing={14}
          padding={{ top: 10, leading: 12, trailing: 12, bottom: 40 }}>
          {!searched.value && history.value.length
            ? <VStack alignment="leading" spacing={10}>
                <Text font="headline">搜索历史</Text>
                {[0, 4, 8].map(start =>
                  <HStack key={start} spacing={8}>
                    {history.value.slice(start, start + 4).map(word =>
                      <Button key={word} buttonStyle="plain" action={() => {
                        keyword.setValue(word)
                        void search(word, 1)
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
            onRetry={() => void search(activeKeyword.value || keyword.value, 1)} />
          {items.value.length
            ? <GridRows items={items.value} cols={3}
                onOpen={item => detailItem.setValue(item)} />
            : null}
          {hasMore
            ? <Button buttonStyle="plain"
                action={() => { if (!loading.value) void search(activeKeyword.value, page.value + 1) }}>
                <Text font="footnote" foregroundStyle="secondaryLabel" padding={10}
                  frame={{ maxWidth: "infinity", alignment: "center" }}
                  onScrollVisibilityChange={{
                    threshold: 0.1,
                    onChanged: (visible: boolean) => {
                      if (visible && !error.value) void search(activeKeyword.value, page.value + 1)
                    },
                  }}>
                  {loading.value ? "加载中…" : error.value ? "加载失败，点按重试" : "加载更多"}
                </Text>
              </Button>
            : null}
        </LazyVStack>
      </ScrollView>
    </VStack>
  </NavigationStack>
}

// ---------- 根界面：四栏 ----------
function TabPage({ section, active, notice, onSettings }: {
  section: typeof SECTIONS[number]; active: boolean
  notice: string; onSettings: () => void
}) {
  const dismiss = Navigation.useDismiss()
  const detailItem = useObservable<Item | null>(null)
  useEffect(() => {
    if (active) openDetailHandler = item => detailItem.setValue(item)
  }, [active])
  return <NavigationStack>
    <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background={PINK_BG} navigationContainerBackground={PINK_BG}
      navigationTitle="禁漫短剧"
      navigationBarTitleDisplayMode="inline"
      navigationDestination={{
        isPresented: detailItem.value != null,
        onChanged: (value: boolean) => { if (!value) detailItem.setValue(null) },
        content: detailItem.value
          ? <DetailView key={detailItem.value.id} initial={detailItem.value} />
          : <Text>加载中…</Text>,
      }}
      toolbar={{
        cancellationAction: <Button title="退出" action={() => dismiss()} />,
        primaryAction: <HStack spacing={16}>
          <Button accessibilityLabel="搜索" buttonStyle="plain" action={() => {
            void Navigation.present({
              element: <SearchView />,
              modalPresentationStyle: "fullScreen",
            })
          }}>
            <Image systemName="magnifyingglass" />
          </Button>
          <Button accessibilityLabel="设置" buttonStyle="plain" action={onSettings}>
            <Image systemName="gearshape" />
          </Button>
        </HStack>,
      }}>
      {notice
        ? <Text font="caption" foregroundStyle="secondaryLabel"
            padding={{ horizontal: 12, vertical: 6 }}>{notice}</Text>
        : null}
      <SectionPage key={section.id} sectionId={section.id} active={active} />
    </VStack>
  </NavigationStack>
}

function RootView() {
  const selection = useObservable<number>(0)
  const notice = useObservable("")

  async function openSettings() {
    const choice = await Dialog.actionSheet({
      title: "设置 · 版本 2.0.1",
      actions: [{ label: "清理图片缓存", destructive: true }],
    })
    if (choice === 0) {
      await clearImageCache()
      notice.setValue("图片缓存已清理")
      setTimeout(() => notice.setValue(""), 2500)
    }
  }

  return <ZStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
    <DecryptorHost /><DecryptorHost />
    <TabView selection={selection}>
      {SECTIONS.map((section, index) =>
        <NativeTab key={section.id} title={section.title}
          systemImage={section.icon} value={index}>
          <TabPage section={section} active={selection.value === index}
            notice={notice.value} onSettings={() => void openSettings()} />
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
      title: "禁漫短剧",
      message: "脚本界面启动失败，请更新 Scripting 后重试。",
      buttonLabel: "好",
    })
  } finally {
    Script.exit()
  }
}

void main()
