# 浏览器 1v1 视频会议

一个无需注册、使用会议码入会的浏览器会议应用。默认只使用麦克风，不会请求摄像头；需要时可主动共享屏幕。支持静音、页面内断线重连，以及 WebRTC ICE 重连。

## 启动

```bash
npm install
npm start
```

打开 `http://localhost:3000`。

部署到服务器时需要使用 HTTPS；浏览器通常只允许在 HTTPS 或 `localhost` 上访问摄像头和麦克风。

## 使用方式

1. 一方点击“创建会议”，复制会议码。
2. 另一方输入会议码并点击“加入会议”。
3. 双方允许浏览器使用麦克风；共享屏幕时，再从浏览器选择要共享的屏幕或窗口。

访客无需注册或安装应用，只要能打开会议网页、输入会议码并确认即可加入；浏览器会请求麦克风权限。房间保留 24 小时，用户连接中断时保留 5 分钟的短暂重连窗口。服务器每 20 秒发送 WebSocket ping，浏览器每 15 秒发送应用心跳，网络恢复后会自动尝试重连。网络延迟和可用性受访客与坐席的网络状况影响，无法保证绝对零延迟或永不掉线。

## 坐席与后台

- 坐席登录：`/seat.html`
- 后台管理：`/admin.html`
- 默认坐席账号为 `seat1` 到 `seat10`，初始密码与账号相同，会议码为 `100001` 到 `100010`
- 默认管理员账号密码均为 `admin`

生产环境请设置 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD` 环境变量。坐席数据与会议状态保存在进程内，重启服务会重置。

### 提高通话接通率

默认使用 STUN 进行直连。生产环境建议配置 TURN 中继；访客不需要手动设置：

```bash
TURN_URLS=turn:turn.example.com:3478,turns:turn.example.com:5349 \
TURN_USERNAME=your-turn-username \
TURN_CREDENTIAL=your-turn-credential \
npm start
```

TURN 凭据会提供给浏览器用于建立媒体连接。建议使用支持短期凭据的 TURN 服务，并使用 HTTPS 部署。服务器进程需由 systemd、容器平台或进程管理器配置为自动启动和异常重启；应用心跳不能代替服务器进程守护，也不能保证设备休眠或网络中断时通话持续。

## 部署到 Railway

仓库包含 `railway.json` 部署配置。登录 [Railway](https://railway.com/)，选择 **New Project → Deploy from GitHub repo**，授权 GitHub 后导入 `toyotacn/toyota` 仓库并选择 `refactored-garbanzo` 分支。Railway 会运行 `npm ci`、`npm start` 并通过 `/health` 检查服务。

首次部署前，在服务的 **Variables** 中设置 `NODE_ENV=production`、`ADMIN_USERNAME`、至少 12 位的 `ADMIN_PASSWORD`，以及至少 8 位的 `SEAT_INITIAL_PASSWORD`。如有 TURN 服务，再设置 `TURN_URLS`、`TURN_USERNAME`、`TURN_CREDENTIAL`。然后在 **Settings → Networking** 生成公网域名；访客使用根地址，坐席页加 `/seat.html`，后台加 `/admin.html`。Railway 服务支持常驻进程和 WebSocket；实例与用量可能产生费用，请在部署界面确认当前计划和价格。

当前坐席配置、会话和房间状态保存在内存中；进程重启后会重置为初始坐席账号、密码和会议码。生产使用前若需要保留后台修改，应增加持久化数据库。

## 网络要求

应用使用公共 STUN 服务进行 NAT 穿透。复杂企业网络或对称 NAT 下可能无法直连；生产部署建议配置 TURN 服务。