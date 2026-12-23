# 禁漫短剧

Scripting 脚本，只预览 https://p3.18mh03.cc/ 的短剧：底部原生四栏
（今日热门 / 最近更新 / 最多点赞 / 精彩推荐），每栏是原站短剧发现页
对应板块「更多」里的完整列表，往下翻自动加载下一页。顶部左上角退出，
右上角搜索（只搜短剧）和设置（清缓存、版本）。不带广告，不带登录页。

- 接口：POST api1.mh69.shop 等镜像 `/api/v1/content<path>`，
  AES-128-CBC 加密请求/响应，sign 为 md5(sha256hex(...))，见 `core.ts`。
- 四栏列表走 `/dramas/section-list {section_id, page}`：
  今日热门 1、精彩推荐 2、最近更新 3、最多点赞 5。
- 封面 `.bnc` 加密图走隐藏 WebView 解密 + 本地缓存，见 `aes.ts` / `decryptor.ts`。
- 详情推入、原生右滑返回、底栏隐藏；原生 AVPlayer 播放（不自动播放），
  选集切换只换播放地址。
- 搜索走 `/dramas/search`，带历史记录。
- 需要登录/VIP 的内容会明确显示状态。
