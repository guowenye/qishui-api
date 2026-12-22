# 汽水音乐原生 HTTP API

Node.js 服务，保留可以直接通过 HTTP 调用的汽水车机开放接口、公开元数据接口、抖音扫码登录、歌单读取和音频解析。项目不启动 Android 模拟器，也不依赖外部签名器。

## 运行

需要 Node.js 18 或更高版本。

```powershell
npm.cmd ci --ignore-scripts
$env:HOST = '127.0.0.1'
npm.cmd start
```

默认 `QISHUI_AUTH_MODE=car`。登录参数来自 [src/carRegistration.js](src/carRegistration.js)，它只包含公开的开放平台 client key、包名和证书指纹。需要使用自己登记的应用时，在 `.env` 中同时填写完整的 `QISHUI_CAR_*` 覆盖项。 `tfn` 是同一 HTTP 登录流程的兼容名称，`pc` 保留原 PC Cookie 兼容模式。

## 登录流程

1. `GET /auth/qrcode` 获取 PNG Data URL，以及可选的抖音 `aweme://authorizedy` 授权深链。
2. 用抖音扫一扫确认二维码。
3. 每秒调用 `POST /auth/qrcode/status`，正文为 `{"token":"..."}`。
4. 读取 `data.auth.sessionid`，使用 `POST /auth/me`、`POST /auth/refresh` 和 `POST /auth/logout`。

会话、密钥和票据只保存在当前 Node 进程内。服务重启后需要重新扫码。 `refresh` 会重新换票并核对账号 ID。真实流程分析记录在 [docs/tfn-login.md](docs/tfn-login.md)。

## 原生接口

- 搜索。 `/search`、`/search/mixed`、`/search/playlist`、`/search/artist` 和 `/search/video` 直接使用汽水车机开放接口。 `/search/categories` 和 `/search/suggest` 也使用车机接口。
- 公开元数据。 `/search?source_strategy=public_candidates`、`/search/album`、`/playlist/import`、`/playlist/detail`、`/track/detail`、`/song/detail`、`/lyric` 和 `/comment`。
- 推荐和内容。 `/open/home` 自动获取匿名应用令牌，`/discover`、`/discover/mix`、`/recommend/playlist`、`/radio/list`、`/radio/tracks`、`/feed/mode` 和 `/feed/mode/guidance`。
- 账号。 `/me/playlists` 和 `/me/collection/mixed` 支持本服务生成的 car/tfn 会话。
- 视频。 `/video/detail` 使用经过认证的 PC HTTP 接口。
- 歌单 Feed。 `/playlist/feed/media` 在可用时直连，并在首屏无上下文时回退到公开歌单详情。
- 分享。 `/share/resolve` 识别歌曲、歌单和视频链接。
- 音频。 `/audio/info`、`/download/url`、`/download/file`、`/decrypt/spade` 和 `/audio/decrypt`。

响应统一为 `{code, message, data, trace_id}`。长 ID 必须作为字符串传递。上游业务拒绝返回 HTTP 502，并把安全的业务码放在 `data.status_code`。

完整路由声明见 `/api/capabilities` 和 [openapi.json](openapi.json)。

## 已移除

项目已经移除 MuMu 搜索、Frida/ADB 桥接、手机版搜索签名入口、需要 App 播放上下文的实验性 Feed 接口，以及模拟器测试样本。OpenAPI 文件只声明当前模块目录中存在的路由。

## 测试

```powershell
npm.cmd test
npm.cmd run check:public
npm.cmd run check:http
```

`npm test` 是离线测试。 `check:public` 和 `check:http` 会访问公开上游，结果会受上游风控和业务状态影响。

## 许可

车机登录参数和票据流程参考 [qishui-car](docs/LICENSE-qishui-car.txt) 的 MIT 许可内容。项目仅用于本人账号的协议互操作和接口测试，请遵守平台服务条款与当地法律。
