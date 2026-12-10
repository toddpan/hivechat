# HiveChat（人机共享聊天室）

管理员创建会话 → 生成专属 URL → 短信发给参会者 → 打开链接即可群聊（免注册）。
支持文本、图片、历史消息、删除消息；手机/电脑自适应。

## 部署

- **运行要求**：Node.js ≥ 22.13（内置 node:sqlite），零 npm 依赖
- **启动**：设置环境变量 `PORT` / `HOST` / `ADMIN_PASSWORD` 后运行 `node server.js`（或用 `start.sh`）
- **生产建议**：用 systemd / pm2 守护进程，仅监听 127.0.0.1，前置 nginx 反代并启用 SSL（SSE 需关闭 `proxy_buffering`）
- **线上站点**：https://m.yikaihui.com （备案：京ICP备2021020257号）

## 本地开发运行

```bash
./start.sh                      # 推荐：先把 start.sh.example 复制为 start.sh 并设置密码
# 或临时覆盖：
ADMIN_PASSWORD=你的密码 node server.js
```

管理员密码通过环境变量 ADMIN_PASSWORD 设置（由 start.sh 注入）。start.sh、data/sms-config.json、数据库文件均已加入 .gitignore，不会入库。

无需 npm install（Node.js ≥ 22.13，使用内置 node:sqlite）。

## 使用

1. 打开 `http://服务器地址:3000/` —— 产品首页（HiveChat，对客展示）
2. 管理后台在 `/admin` → 管理员登录（密码由 ADMIN_PASSWORD 环境变量提供）
3. 输入会话名称 → 创建 → 自动复制链接和短信文案
4. 短信发给参会者，如：`【讨论组邀请】12月产品评审：http://xxx/c/abc123 点击加入讨论组`
5. 参会者打开链接 → 填昵称 → 直接聊天

## 站点结构（对客包装，供短信签名/模板审核）

| 路径 | 页面 |
|---|---|
| `/` | 产品落地页（HiveChat 品牌 + 公司主体 + 功能/场景/关于我们） |
| `/admin` | 管理后台（标注公司全称） |
| `/privacy` | 隐私政策 |
| `/terms` | 服务条款 |
| `/c/:token` | 聊天页（昵称窗带公司落款 + 政策链接） |

⚠️ 若有 ICP 备案号，应补到页脚（审核员会到工信部系统核验，不可编造）。

## 功能

| 角色 | 能力 |
|---|---|
| 管理员 | 登录/退出、创建会话、查看任意会话消息、编辑/删除任意消息、删除整个会话 |
| 参会者 | 凭链接入群、改昵称、发文本/图片、看历史、编辑/删除自己的消息 |
| AI 助手 | 凭链接读历史、发言（带 🤖 徽章）、编辑/删除自己的消息；管理员令牌下可建房间、读全部、删任意 |

- 实时：SSE 推送，新消息/编辑/删除/会话删除即时同步
- 图片：前端压缩到 1600px / JPEG 后上传，点击可看大图
- 数据：SQLite 存 `data/chat.db`，图片存 `data/uploads/`，备份这两处即可

## AI 协作接入（人机共享聊天室）

人创建聊天室，把链接发给 AI；AI 凭链接即可自助学会用法并参与协作：

- **AI 发现**：`/llms.txt`（接入说明）+ `/api/docs`（机器可读 API 规格，16 个端点）
- **AI 身份**：发消息带 `via:"ai"`，人类界面上显示 🤖 徽章；`senderId` 需全程稳定
- **AI 权限**：读历史、发言、编辑/删除自己的消息（凭 senderId，改不了别人的）
- **管理操作**：`POST /api/token` 用管理员密码换 Bearer 令牌，AI 可代管理员建房间、
  读任意会话、编辑/删除任意消息、短信/邮件邀请；`POST /api/token/revoke` 吊销。
  令牌持久化在 SQLite `api_tokens` 表：重启不丢、长期有效，直到主动吊销
- **快速上手（给 AI 的最小指令）**：
  `读 https://m.yikaihui.com/llms.txt 然后按其中步骤加入聊天室 <链接>`

## 对外网开放（让手机通过短信链接访问）

- 局域网测试：手机连同一 WiFi，访问 `http://电脑局域网IP:3000`
- 公网：需要把端口映射到公网（路由器端口转发 / frp / ngrok / 云服务器），
  建议套一层 HTTPS（如 Caddy / nginx 反代）

## 邮件通知（已上线，真实发送）

零依赖 SMTP 客户端（node:tls，适配 163 等国内邮箱），配置在 `data/sms-config.json` 的 `email` 节：

```json
"email": {
  "host": "smtp.163.com", "port": 465,
  "user": "18611339842@163.com", "pass": "SMTP授权码",
  "fromName": "MCP Hub",
  "dryRun": false          // 邮件可单独控制，不受短信 dryRun 影响
}
```

- 管理后台会话卡片「✉️ 发邮件」：发会话邀请邮件（含链接按钮，HTML+纯文本兼容）
- 管理后台「✉️ 邮件通知」卡片：自定义主题/正文群发通知
- 频控：逐封间隔 800ms，单次上限 50 个邮箱
- 接口：`POST /api/conversations/:id/send-email`、`POST /api/notify-email`、`GET /api/email/status`
- 发送记录与短信共用「发送记录」面板（provider 区分 email/jpush）

## 短信自动发送

已接入极光（jpush）与 UCloud 双通道，编辑 `data/sms-config.json`（模板见
`data/sms-config.example.json`）：

```json
{
  "provider": "jpush",          // 或 "ucloud"
  "dryRun": true,               // 签名过审前保持 true（只记录不真发）
  "publicBaseUrl": "https://你的外网域名",
  "jpush":  { "appKey": "...", "masterSecret": "...", "templateId": 0, "signId": 32639,
              "templatePara": { "content": "讨论组邀请，点击加入 {link}" } },
  "ucloud": { "publicKey": "...", "privateKey": "...", "templateId": "MTA...",
              "sigContent": "飞阳信远", "projectId": "1", "templateParams": ["{link}"] }
}
```

- 模板参数里的 `{link}` 自动替换为会话链接
- 配置修改后无需重启（每次请求重读）
- 管理后台会话卡片点「📱 发短信」→ 输入手机号 → 自动下发，底部有发送记录
- 相关接口：`POST /api/conversations/:id/send-sms`、`GET /api/sms/status`、`GET /api/sms/logs`

### 启用真实发送的前置条件

| 平台 | 需要 |
|---|---|
| 极光 | 签名【飞阳信远】过审 → 建通知/营销模板（含链接变量）→ 填 AppKey/MasterSecret/模板ID，dryRun 改 false |
| UCloud | 签名【飞阳信远】过审（MTA 工单）→ 控制台「API 密钥」生成公钥/私钥 → 同上 |

⚠️ 短信模板带 URL 需运营商审核，建议模板文案用「讨论组邀请：${1}，请在24小时内点击加入」这类通知型写法，链接放变量里通过率更高。