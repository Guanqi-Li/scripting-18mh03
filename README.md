# 禁漫天堂（18mh03）

Scripting 脚本，按 https://p3.18mh03.cc/ 的布局预览内容：底部四栏
（二次元 / 小说 / 短剧 / 视频），二次元内含漫画 / 动漫 / COS&写真切换，
右上角搜索与设置（清缓存、版本）。不带广告，不带登录页。

- 接口：POST api1.mh69.shop 等镜像 `/api/v1/content<path>`，
  AES-128-CBC 加密请求/响应，sign 为 md5(sha256hex(...))，见 `core.ts`。
- 封面 `.bnc` 加密图走隐藏 WebView 解密 + 本地缓存，见 `aes.ts` / `reader.ts`。
- 详情推入、原生右滑返回；漫画/小说沉浸式 WebView 阅读器；
  短剧/视频原生 AVPlayer 播放（不自动播放）。
- 小说正文：章节内联 `content` 直接用；否则拉 `txt` 并按
  Base64 + AES-128-CBC（与站点 CBC 图片同一套密钥/IV）解密。
- 漫画章节图读 `data.item.imgs`，`chapter_id` 传章节 `id`；
  `is_pay != 1` 的锁定章明确提示需要解锁/VIP。
- 动漫走 `/videos/home {is_dm:1}`（视频页 `is_dm:0`），
  视频页含抖阴切换，走 `/videos/library-list {type:"douyin"}`。
- 需要登录/VIP 的内容会明确显示状态。
