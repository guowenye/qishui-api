# TuneFreeNext 汽水登录分析

样本为 Android 4.3.9 build 13 Universal，SHA-256 为 `4032b78e158d47e44a7ff6fa31a733e74a8a8cd09bd8d06796966d0311cd8cc3`。登录逻辑位于 Flutter ARM64 的 `libapp.so`。下表由 Dart 快照字符串、对象池引用和 ARM64 调用点交叉核对，偏移仅适用于该样本。未获取用户会话或进行在线授权。

| 调用点 | 上游请求 | 作用 |
|---|---|---|
| `0x9a9414` | GET `open.douyin.com/oauth/get_qrcode/` | 读取二维码和轮询 token，页面提示抖音扫码 |
| `0x6beb38` | GET `open.douyin.com/oauth/check_qrcode/` | 轮询状态，确认后读取 code 或 auth_code |
| `0x6becc4` | GET `open.qishui.com/api/luna/v1/platform/access/code/get/` | 换取 access_code、open_id 或 open_uid、expires_time |
| `0x6ec2c0` | POST `open-client.douyin.com/passport/open/get_access_ticket/` | 表单换票，处理服务端返回的票据与客户端证书 |
| `0x6c06b8` | POST `open.douyin.com/api/luna/v1/platform/me/info/` | 读取 data.my_info 并校验账号 |
| `0x9aa6dc` | GET `open.qishui.com/api/luna/v1/platform/access/code/refresh/` | 使用当前 access_code 续期，沿用会话设备和密钥，再换票并核对账号 |

`0xb34804` 的 client/token/get 属于内容请求，未出现在上述扫码链路。样本的 `QsAccount`、`QsGuard` 和 `QsClient` 分别对应账号、票据与请求逻辑。服务实现见 [carAuth.js](../src/carAuth.js) 和 [lunaTicket.js](../src/lunaTicket.js)。

## 登录逻辑还原

下列伪代码按调用关系整理，省略了 Flutter 界面、异常分支和应用登记值。变量名由分析时补充。

```text
启动扫码
  qr = 获取二维码(应用登记参数, 授权范围)
  显示(qr.qrcode)
  登录上下文 = 新建上下文(qr.token, 本次设备标识, 本次密钥对)

轮询(登录上下文)
  状态 = 检查二维码(应用登记参数, token, 当前毫秒时间)
  如果状态不是 confirmed，返回状态
  授权 = 换取授权码(状态.code 或 状态.auth_code, 设备参数)
  凭据 = 换票(授权.access_code, 授权.open_id 或 授权.open_uid, 登录上下文)
  账号 = 查询本人(凭据).data.my_info
  保存凭据及账号标识，返回账号摘要

刷新(已有凭据)
  授权 = 刷新授权码(已有凭据.accessCode, 原设备参数)
  凭据 = 换票(授权.access_code, 授权.open_id 或已有凭据.openId, 原登录上下文)
  账号 = 查询本人(凭据).data.my_info
  核对账号标识后更新凭据
```

样本的二维码页面还检查了 `qrcode_index_url` 的协议和主机。当前 HTTP 接口只提供二维码图片。样本有凭据存储逻辑，本项目沿用进程内会话。刷新由调用方在过期前显式触发。

## 本地实现与验收范围

- 使用服务端配置的应用登记信息。每个二维码使用独立随机 state，存在回传值时校验。只向调用方返回本地随机标识。没有移植样本的应用登记值或持久化凭据。
- 用 Node WebCrypto 生成本次授权的密钥，以标准 PKCS#10 请求证书。响应通过 HTTPS 获取，检查证书公钥及有效期。本地退出接口仅清除当前进程内的会话。
- 离线测试通过临时签发的测试证书验证实际请求签名，并覆盖并发刷新、账号变更、证书不匹配及退出竞态。真实上游的应用权限、扫码交互和票据接受情况仍待验证。
