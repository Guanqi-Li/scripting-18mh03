# 禁漫天堂（18mh03）

Scripting 脚本，按 https://p3.18mh03.cc/ 的布局预览内容：底部四栏
（二次元 / 小说 / 短剧 / 视频），二次元内含漫画 / 动漫 / COS&写真切换，
右上角搜索与设置（清缓存、版本）。不带广告，不带登录页。

- 接口：POST api1.mh69.shop 等镜像 `/api/v1/content<path>`，
  AES-128-CBC 加密请求/响应，sign 为 md5(sha256hex(...))，见 `core.ts`。
- 封面 `.bnc` 加密图走隐藏 WebView 解密 + 本地缓存，见 `aes.ts` / `reader.ts`。
- 详情推入、原生右滑返回；漫画/小说沉浸式 WebView 阅读器；
  短剧/视频原生 AVPlayer 播放（不自动播放）。
- 需要登录/VIP 的内容（部分漫画章节图、小说正文等）会明确显示状态。
