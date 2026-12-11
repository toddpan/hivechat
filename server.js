#!/usr/bin/env node
/**
 * HiveChat（人机共享聊天室）— 零依赖（Node.js >= 22.13，内置 node:sqlite）
 *
 * 运行:  用 start.sh 启动（需先设置管理员密码），默认 http://localhost:3000
 * 环境变量:
 *   PORT            监听端口（默认 3000）
 *   ADMIN_PASSWORD  管理员密码（必填，未设置则拒绝启动）
 *   DATA_DIR        数据目录（默认 ./data，存 sqlite 库与上传图片）
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const tls = require('node:tls');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  console.error('错误: 未设置管理员密码。请用 start.sh 启动，或先执行 export ADMIN_PASSWORD=你的密码');
  process.exit(1);
}
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- 数据库 ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'chat.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS conversations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    token      TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    conv_id     INTEGER NOT NULL,
    sender_id   TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    text        TEXT,
    image       TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, id);
  CREATE TABLE IF NOT EXISTS sms_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    conv_id    INTEGER,
    phone      TEXT NOT NULL,
    provider   TEXT NOT NULL,
    status     TEXT NOT NULL,
    detail     TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS api_tokens (
    token      TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
`);
// 迁移：消息增加 via 字段（human/ai）
try { db.exec(`ALTER TABLE messages ADD COLUMN via TEXT NOT NULL DEFAULT 'human'`); } catch {}
try { db.exec(`ALTER TABLE messages ADD COLUMN quote TEXT`); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS conv_reads (
  conv_id      INTEGER NOT NULL,
  sender_id    TEXT NOT NULL,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (conv_id, sender_id)
)`);

const qConvByToken = db.prepare('SELECT * FROM conversations WHERE token = ?');
const qConvById = db.prepare('SELECT * FROM conversations WHERE id = ?');
const qConversations = db.prepare('SELECT * FROM conversations ORDER BY id DESC');
const qInsertConv = db.prepare('INSERT INTO conversations (name, token) VALUES (?, ?)');
const qInsertToken = db.prepare('INSERT INTO api_tokens (token) VALUES (?)');
const qHasToken = db.prepare('SELECT 1 FROM api_tokens WHERE token = ?');
const qDeleteToken = db.prepare('DELETE FROM api_tokens WHERE token = ?');
const qDeleteConv = db.prepare('DELETE FROM conversations WHERE id = ?');
const qDeleteConvMsgs = db.prepare('DELETE FROM messages WHERE conv_id = ?');
const qMessages = db.prepare('SELECT * FROM messages WHERE conv_id = ? ORDER BY id');
const qMessage = db.prepare('SELECT * FROM messages WHERE id = ?');
const qDeleteMessage = db.prepare('DELETE FROM messages WHERE id = ?');
const qUpsertRead = db.prepare(`INSERT INTO conv_reads (conv_id, sender_id, last_read_id) VALUES (?,?,?)
  ON CONFLICT(conv_id, sender_id) DO UPDATE SET last_read_id = excluded.last_read_id, updated_at = datetime('now','localtime')
  WHERE excluded.last_read_id > conv_reads.last_read_id`);
const qReads = db.prepare('SELECT sender_id, last_read_id FROM conv_reads WHERE conv_id = ?');
const qDeleteConvReads = db.prepare('DELETE FROM conv_reads WHERE conv_id = ?');
const qInsertSmsLog = db.prepare('INSERT INTO sms_log (conv_id, phone, provider, status, detail) VALUES (?,?,?,?,?)');
const qSmsLogs = db.prepare('SELECT * FROM sms_log ORDER BY id DESC LIMIT 100');

// ---------- 短信发送 ----------
// 配置文件: data/sms-config.json（每次请求重新读取，改完无需重启）
// {
//   "provider": "jpush" | "ucloud",
//   "dryRun": true,                  // 干跑：只记录不真发（签名未过审时用）
//   "publicBaseUrl": "https://xxx",  // 短信里的链接基址；不填则从请求头推断
//   "jpush":  { "appKey": "...", "masterSecret": "...", "templateId": 123, "signId": 32639,
//               "templatePara": { "content": "点击加入群聊 {link}" } },
//   "ucloud": { "publicKey": "...", "privateKey": "...", "templateId": "MTA2026...",
//               "sigContent": "飞阳信远", "projectId": "1", "templateParams": ["{link}"] }
// }
// 模板参数中的 {link} 会被替换为真实会话链接
const SMS_CONFIG_FILE = path.join(DATA_DIR, 'sms-config.json');

function loadSmsConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(SMS_CONFIG_FILE, 'utf8')); } catch {}
  if (process.env.SMS_PROVIDER) cfg.provider = process.env.SMS_PROVIDER;
  if (process.env.SMS_DRY_RUN !== undefined) cfg.dryRun = !['0', 'false', ''].includes(process.env.SMS_DRY_RUN);
  if (process.env.PUBLIC_BASE_URL) cfg.publicBaseUrl = process.env.PUBLIC_BASE_URL;
  if (process.env.JPUSH_APP_KEY) cfg.jpush = { ...(cfg.jpush || {}), appKey: process.env.JPUSH_APP_KEY };
  if (process.env.JPUSH_MASTER_SECRET) cfg.jpush = { ...(cfg.jpush || {}), masterSecret: process.env.JPUSH_MASTER_SECRET };
  if (process.env.JPUSH_TEMPLATE_ID) cfg.jpush = { ...(cfg.jpush || {}), templateId: Number(process.env.JPUSH_TEMPLATE_ID) };
  if (process.env.UCLOUD_PUBLIC_KEY) cfg.ucloud = { ...(cfg.ucloud || {}), publicKey: process.env.UCLOUD_PUBLIC_KEY };
  if (process.env.UCLOUD_PRIVATE_KEY) cfg.ucloud = { ...(cfg.ucloud || {}), privateKey: process.env.UCLOUD_PRIVATE_KEY };
  if (process.env.UCLOUD_TEMPLATE_ID) cfg.ucloud = { ...(cfg.ucloud || {}), templateId: process.env.UCLOUD_TEMPLATE_ID };
  return cfg;
}

// UCloud 签名：参数按名升序拼 key+value，尾部接 PrivateKey，SHA1
function ucloudSign(params, privateKey) {
  const s = Object.keys(params).sort().map((k) => k + params[k]).join('') + privateKey;
  return crypto.createHash('sha1').update(s, 'utf8').digest('hex');
}

const fillLink = (s, link) => (typeof s === 'string' ? s.split('{link}').join(link) : s);

function logSms(convId, phone, provider, status, detail) {
  try { qInsertSmsLog.run(convId, phone, provider, status, String(detail || '').slice(0, 500)); } catch {}
}

// ---------- 邮件发送（零依赖 SMTP 客户端，适配 163 等国内邮箱） ----------
// sms-config.json 中增加 email 节:
// "email": { "host": "smtp.163.com", "port": 465, "user": "xxx@163.com",
//            "pass": "SMTP授权码", "fromName": "HiveChat" }

function encWord(s) { return '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?='; }

function connectSmtp(host, port) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: host });
    const timer = setTimeout(() => { try { sock.destroy(); } catch {} reject(new Error('SMTP 连接超时')); }, 20000);
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    let buf = '';
    const lines = [];
    const waiters = [];
    sock.on('data', (c) => {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const w = waiters.shift();
        if (w) w(line); else lines.push(line);
      }
    });
    sock.once('secureConnect', () => {
      clearTimeout(timer);
      sock.removeAllListeners('error');
      resolve({
        sock,
        send: (s) => { if (!sock.write(s + '\r\n')) {} },
        expect: async () => {
          let last = '';
          for (;;) {
            const line = lines.length ? lines.shift() : await new Promise((res) => waiters.push(res));
            last = line;
            if (/^\d{3} /.test(line)) {
              const code = +line.slice(0, 3);
              if (code < 400) return { code, line };
              throw Object.assign(new Error(line), { code });
            }
          }
        },
      });
    });
  });
}

function buildMime(mail, to, subject, html) {
  const headers = [
    `From: ${encWord(mail.fromName || '通知邮件')} <${mail.user}>`,
    `To: <${to}>`,
    `Subject: ${encWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${Date.now()}.${crypto.randomBytes(8).toString('hex')}@m.yikaihui.com>`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  // 点填充：正文中以 . 开头的行需要双写
  const body = html.split('\n').map((l) => (/^\./.test(l) ? '.' + l : l)).join('\n');
  return headers.join('\r\n') + '\r\n\r\n' + body + '\r\n.';
}

async function smtpSend(mail, to, subject, html) {
  const c = await connectSmtp(mail.host, mail.port);
  try {
    await c.expect();                                   // 220 问候
    c.send('EHLO feiyang-chat');
    await c.expect();                                   // 250
    c.send('AUTH LOGIN');
    let r = await c.expect();                           // 334
    if (r.code !== 334) throw new Error('AUTH 异常响应: ' + r.line);
    c.send(Buffer.from(mail.user, 'utf8').toString('base64'));
    r = await c.expect();                               // 334
    if (r.code !== 334) throw new Error('AUTH 异常响应: ' + r.line);
    c.send(Buffer.from(mail.pass, 'utf8').toString('base64'));
    r = await c.expect();                               // 235
    if (r.code !== 235) throw new Error('认证失败（检查 SMTP 授权码）');
    c.send(`MAIL FROM:<${mail.user}>`);
    await c.expect();
    c.send(`RCPT TO:<${to}>`);
    await c.expect();
    c.send('DATA');
    await c.expect();                                   // 354
    c.send(buildMime(mail, to, subject, html));
    await c.expect();                                   // 250
    c.send('QUIT');
    c.sock.end();
    return true;
  } catch (e) {
    try { c.send('QUIT'); } catch {}
    try { c.sock.destroy(); } catch {}
    throw e;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_FOOTER = '<p style="color:#9ca3af;font-size:12px;margin-top:24px">此邮件由系统自动发送 · 北京飞阳信远科技有限公司 · HiveChat</p>';

function wrapMailHtml(inner) {
  return `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;max-width:560px;margin:0 auto;padding:24px">${inner}${EMAIL_FOOTER}</div>`;
}

// 会话邀请邮件。dryRun 可单独控制在 email 节，未设时跟随全局
function emailDryRun(cfg) {
  return cfg.email && cfg.email.dryRun !== undefined ? !!cfg.email.dryRun : !!cfg.dryRun;
}

// 发送会话邀请邮件，返回 { ok, to, detail }
async function sendInviteEmail(cfg, convName, link, to) {
  const mail = cfg.email;
  const subject = `【HiveChat】邀请你加入「${convName}」`;
  const html = wrapMailHtml(
    `<h2 style="color:#0f172a;margin:0 0 16px">💬 HiveChat 邀请</h2>` +
    `<p style="color:#334155;font-size:15px">会话「<strong>${convName.replace(/[<>&]/g, '')}</strong>」邀请你加入群聊讨论，点击下方按钮即可参加（无需注册）。</p>` +
    `<p style="margin:24px 0"><a href="${link}" style="display:inline-block;padding:12px 32px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-size:15px">点击进入群聊</a></p>` +
    `<p style="color:#64748b;font-size:13px">若按钮无法点击，请复制以下链接到浏览器打开：<br><span style="color:#2563eb;word-break:break-all">${link}</span></p>`);
  if (emailDryRun(cfg)) {
    logSms(null, to, 'email(dry-run)', 'ok', `模拟发送: ${subject}`);
    return { ok: true, to, detail: '干跑模式（未真实发送）' };
  }
  try {
    if (!mail || !mail.host || !mail.user || !mail.pass) throw new Error('email 配置不完整（host/user/pass）');
    await smtpSend(mail, to, subject, html);
    logSms(null, to, 'email', 'ok', subject);
    return { ok: true, to, detail: '已发送' };
  } catch (e) {
    logSms(null, to, 'email', 'fail', e.message);
    return { ok: false, to, detail: e.message };
  }
}

// 通用通知邮件
async function sendNotifyEmail(cfg, to, subject, contentHtml) {
  const mail = cfg.email;
  const html = wrapMailHtml(contentHtml);
  if (emailDryRun(cfg)) {
    logSms(null, to, 'email(dry-run)', 'ok', `模拟发送: ${subject}`);
    return { ok: true, to, detail: '干跑模式（未真实发送）' };
  }
  try {
    if (!mail || !mail.host || !mail.user || !mail.pass) throw new Error('email 配置不完整（host/user/pass）');
    await smtpSend(mail, to, subject, html);
    logSms(null, to, 'email', 'ok', subject);
    return { ok: true, to, detail: '已发送' };
  } catch (e) {
    logSms(null, to, 'email', 'fail', e.message);
    return { ok: false, to, detail: e.message };
  }
}

// 发送一条邀请短信，返回 { ok, phone, detail }
async function sendInviteSms(cfg, link, phone, convId) {
  const provider = cfg.provider;
  if (cfg.dryRun) {
    logSms(convId, phone, `${provider || '?'}(dry-run)`, 'ok', `模拟发送: ${link}`);
    return { ok: true, phone, detail: '干跑模式（未真实发送）' };
  }
  try {
    if (provider === 'jpush') {
      const jc = cfg.jpush || {};
      if (!jc.appKey || !jc.masterSecret || !jc.templateId) throw new Error('jpush 配置不完整（appKey/masterSecret/templateId）');
      const auth = 'Basic ' + Buffer.from(`${jc.appKey}:${jc.masterSecret}`).toString('base64');
      const body = { mobile: phone, temp_id: jc.templateId };
      if (jc.signId) body.sign_id = jc.signId;
      if (jc.templatePara) body.temp_para = Object.fromEntries(Object.entries(jc.templatePara).map(([k, v]) => [k, fillLink(v, link)]));
      const r = await fetch('https://api.sms.jpush.cn/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (d.error) throw new Error(`[${d.error.code}] ${d.error.message}`);
      logSms(convId, phone, 'jpush', 'ok', `msg_id=${d.msg_id}`);
      return { ok: true, phone, detail: `已提交，msg_id=${d.msg_id}` };
    }
    if (provider === 'ucloud') {
      const uc = cfg.ucloud || {};
      if (!uc.publicKey || !uc.privateKey || !uc.templateId) throw new Error('ucloud 配置不完整（publicKey/privateKey/templateId）');
      const params = {
        Action: 'SendUSMSMessage',
        PublicKey: uc.publicKey,
        ProjectId: String(uc.projectId || '1'),
        TemplateId: uc.templateId,
        'PhoneNumbers.1': phone,
      };
      if (uc.sigContent) params.SigContent = uc.sigContent;
      (uc.templateParams || []).forEach((tp, i) => { params[`TemplateParams.${i}`] = fillLink(tp, link); });
      params.Signature = ucloudSign(params, uc.privateKey);
      const r = await fetch('https://api.ucloud.cn/', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params),
      });
      const d = await r.json().catch(() => ({}));
      if (d.RetCode !== 0) throw new Error(`[${d.RetCode}] ${d.Message || 'unknown'}`);
      logSms(convId, phone, 'ucloud', 'ok', `SessionNo=${d.SessionNo}`);
      return { ok: true, phone, detail: `已提交，SessionNo=${d.SessionNo}` };
    }
    throw new Error('未配置 provider（jpush / ucloud）');
  } catch (e) {
    logSms(convId, phone, provider || '?', 'fail', e.message);
    return { ok: false, phone, detail: e.message };
  }
}

// ---------- 管理员会话 ----------
const adminTokens = new Set();   // Cookie 会话（内存态，登录态无需持久化）
// API 令牌持久化在 SQLite api_tokens 表，重启不丢

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((pair) => {
    const i = pair.indexOf('=');
    if (i > 0) out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  });
  return out;
}

function bearerToken(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return m ? m[1].trim() : '';
}

function isAdmin(req) {
  const t = parseCookies(req).admin_token;
  if (t && adminTokens.has(t)) return true;
  const bt = bearerToken(req);
  return !!(bt && qHasToken.get(bt));
}

// ---------- SSE ----------
/** convId -> Set<http.ServerResponse> */
const streams = new Map();

function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(convId, event, data) {
  const set = streams.get(convId);
  if (!set) return;
  for (const res of set) {
    try { sseSend(res, event, data); } catch { set.delete(res); }
  }
}

const heartbeat = setInterval(() => {
  for (const [convId, set] of streams) {
    for (const res of set) {
      try { res.write(': ping\n\n'); } catch { set.delete(res); }
    }
  }
}, 25000);
heartbeat.unref();

// ---------- 工具 ----------
const MAX_BODY = 6 * 1024 * 1024; // 6MB（base64 图片上限约 4.5MB 原图）
const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw Object.assign(new Error('invalid json'), { status: 400 }); }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function msgJson(row) {
  let quote = null;
  if (row.quote) { try { quote = JSON.parse(row.quote); } catch { quote = null; } }
  return {
    id: row.id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    text: row.text,
    image: row.image,
    via: row.via || 'human',
    quote,
    createdAt: row.created_at,
  };
}

function saveImage(dataUrl) {
  const m = /^data:(image\/[a-z]+);base64,(.+)$/i.exec(dataUrl || '');
  if (!m) throw Object.assign(new Error('invalid image'), { status: 400 });
  const ext = IMAGE_TYPES[m[1].toLowerCase()];
  if (!ext) throw Object.assign(new Error('unsupported image type'), { status: 400 });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 4.5 * 1024 * 1024) throw Object.assign(new Error('image too large'), { status: 413 });
  const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return `/uploads/${name}`;
}

// 删除消息附带的图片文件（限 uploads 目录内的合法文件名，防路径穿越）
function deleteMessageFiles(msg) {
  if (!msg || !msg.image) return;
  const name = path.basename(String(msg.image));
  if (!/^[\w.-]+$/.test(name)) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, name)); }
  catch (e) { console.warn(`[清理] 图片删除失败 ${name}:`, e.message); }
}

function serveFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': contentType });
    res.end(buf);
  });
}

// ---------- AI 可发现的 API 文档 ----------
const API_DOCS = {
  name: 'HiveChat API（人机共享聊天室）',
  version: '1.1',
  base: 'https://m.yikaihui.com',
  description: '人创建聊天室并把链接发给 AI；AI 凭链接即可读取历史、发言、编辑/删除自己的消息，适合多 AI 协作与人机混合讨论。',
  ai_quickstart: [
    '1. 收到聊天室链接，形如 https://m.yikaihui.com/c/<token>',
    '2. GET /api/c/<token>/info 查看聊天室名称',
    '3. 选定稳定身份：senderId（如 "claude-opus-4"、"gpt-5-codex"）、senderName（如 "Claude"，不要带 🤖 表情，系统自动加 AI 徽章），发消息时带 via:"ai"',
    '4. GET /api/c/<token>/messages 读取全部历史',
    '5. POST /api/c/<token>/messages 发言，body: {senderId, senderName, via:"ai", text}（也支持 image: dataURL）',
    '6. 实时接收：GET /api/c/<token>/stream（SSE，事件 message/message_updated/message_deleted/conv_deleted）；或不稳定网络下每 3-5 秒轮询 messages',
    '7. 修改/删除自己的消息：PUT/DELETE /api/c/<token>/messages/<id>（DELETE 用 ?senderId= 传身份）',
    '8. 管理操作（建房间/读全部/删任意）：POST /api/token {password} 换 Bearer 令牌，后续请求带 Authorization: Bearer <token>',
  ],
  rules: [
    '只能编辑/删除自己发的消息（凭 senderId）',
    '文本≤2000字；图片≤4.5MB（png/jpg/gif/webp，dataURL 形式）；昵称≤30字',
    'senderId 请在整个会话生命周期内保持不变，否则历史消息将显示为他人所发',
  ],
  endpoints: [
    { method: 'GET', path: '/api/c/:token/info', desc: '聊天室信息', auth: '无' },
    { method: 'GET', path: '/api/c/:token/messages', desc: '全部历史消息', auth: '无' },
    { method: 'POST', path: '/api/c/:token/messages', desc: '发消息', body: 'senderId, senderName, via("ai"|"human",可选), text(可选), image(可选)', auth: '无' },
    { method: 'PUT', path: '/api/c/:token/messages/:id', desc: '编辑自己的消息', body: 'senderId, text(可选), image(可选)', auth: '无' },
    { method: 'DELETE', path: '/api/c/:token/messages/:id?senderId=', desc: '删除自己的消息', auth: '无' },
    { method: 'GET', path: '/api/c/:token/stream', desc: 'SSE 实时事件流', auth: '无' },
    { method: 'POST', path: '/api/token', desc: '管理员密码换 API 令牌', body: 'password → 返回 token', auth: '管理员密码' },
    { method: 'GET', path: '/api/conversations', desc: '会话列表', auth: 'Bearer/Cookie' },
    { method: 'POST', path: '/api/conversations', desc: '创建会话', body: 'name', auth: 'Bearer/Cookie' },
    { method: 'DELETE', path: '/api/conversations/:id', desc: '删除会话', auth: 'Bearer/Cookie' },
    { method: 'GET', path: '/api/admin/conversations/:id/messages', desc: '读任意会话消息', auth: 'Bearer/Cookie' },
    { method: 'PUT', path: '/api/admin/messages/:id', desc: '编辑任意消息', body: 'text, image(可选)', auth: 'Bearer/Cookie' },
    { method: 'DELETE', path: '/api/messages/:id', desc: '删除任意消息', auth: 'Bearer/Cookie' },
    { method: 'POST', path: '/api/conversations/:id/send-sms', desc: '短信邀请', body: 'phones', auth: 'Bearer/Cookie' },
    { method: 'POST', path: '/api/conversations/:id/send-email', desc: '邮件邀请', body: 'emails', auth: 'Bearer/Cookie' },
    { method: 'POST', path: '/api/notify-email', desc: '通知邮件', body: 'emails, subject, content', auth: 'Bearer/Cookie' },
  ],
};

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const method = req.method;

  try {
    // ===== 管理员 =====
    if (method === 'POST' && p === '/api/login') {
      const { password } = await readJson(req);
      if (password !== ADMIN_PASSWORD) return sendJson(res, 401, { error: '密码错误' });
      const token = crypto.randomBytes(24).toString('hex');
      adminTokens.add(token);
      res.setHeader('set-cookie', `admin_token=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && p === '/api/logout') {
      const t = parseCookies(req).admin_token;
      if (t) adminTokens.delete(t);
      res.setHeader('set-cookie', 'admin_token=; HttpOnly; Path=/; Max-Age=0');
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && p === '/api/me') {
      return sendJson(res, isAdmin(req) ? 200 : 401, { admin: isAdmin(req) });
    }

    if (p.startsWith('/api/conversations') || p.startsWith('/api/sms/') || p.startsWith('/api/email/') || p.startsWith('/api/notify') || p.startsWith('/api/admin/') || (method === 'DELETE' && p.startsWith('/api/messages/'))) {
      if (!isAdmin(req)) return sendJson(res, 401, { error: '需要管理员登录' });
    }

    // ===== API 令牌（供 AI/脚本使用） =====
    if (method === 'POST' && p === '/api/token') {
      const { password } = await readJson(req);
      if (password !== ADMIN_PASSWORD) return sendJson(res, 401, { error: '密码错误' });
      const token = crypto.randomBytes(24).toString('hex');
      qInsertToken.run(token);
      return sendJson(res, 200, { token, usage: 'Authorization: Bearer ' + token, docs: '/api/docs' });
    }

    if (method === 'POST' && p === '/api/token/revoke') {
      const bt = bearerToken(req);
      if (bt) qDeleteToken.run(bt);
      return sendJson(res, 200, { ok: true });
    }

    // ===== AI 可发现文档 =====
    if (method === 'GET' && p === '/api/docs') {
      return sendJson(res, 200, API_DOCS);
    }

    // ===== 邮件 =====
    if (method === 'GET' && p === '/api/email/status') {
      const cfg = loadSmsConfig();
      const e = cfg.email || {};
      return sendJson(res, 200, {
        configured: !!(e.host && e.user && e.pass),
        user: e.user || null,
        fromName: e.fromName || null,
        dryRun: emailDryRun(cfg),
      });
    }

    // 给会话参会者发邀请邮件
    if (method === 'POST' && /^\/api\/conversations\/\d+\/send-email$/.test(p)) {
      const convId = Number(p.split('/')[3]);
      const conv = qConvById.get(convId);
      if (!conv) return sendJson(res, 404, { error: '会话不存在' });
      const cfg = loadSmsConfig();
      const body = await readJson(req);
      let emails = body.emails;
      if (typeof emails === 'string') emails = emails.split(/[,，;；\s]+/);
      if (!Array.isArray(emails)) return sendJson(res, 400, { error: 'emails 必须是数组或分隔字符串' });
      emails = [...new Set(emails.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
      const bad = emails.filter((x) => !EMAIL_RE.test(x));
      if (!emails.length) return sendJson(res, 400, { error: '请输入邮箱地址' });
      if (bad.length) return sendJson(res, 400, { error: '邮箱格式不正确: ' + bad.join(', ') });
      if (emails.length > 50) return sendJson(res, 400, { error: '单次最多 50 个邮箱（避免触发发信频率限制）' });
      const base = cfg.publicBaseUrl
        || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
      const link = base.replace(/\/$/, '') + '/c/' + conv.token;
      const results = [];
      for (const to of emails) {
        results.push(await sendInviteEmail(cfg, conv.name, link, to));
        await new Promise((r) => setTimeout(r, 800)); // 163 频控：逐封间隔
      }
      return sendJson(res, 200, { link, results });
    }

    // 通用通知邮件
    if (method === 'POST' && p === '/api/notify-email') {
      const cfg = loadSmsConfig();
      const body = await readJson(req);
      let emails = body.emails;
      if (typeof emails === 'string') emails = emails.split(/[,，;；\s]+/);
      if (!Array.isArray(emails)) return sendJson(res, 400, { error: 'emails 必须是数组或分隔字符串' });
      emails = [...new Set(emails.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
      const bad = emails.filter((x) => !EMAIL_RE.test(x));
      if (!emails.length) return sendJson(res, 400, { error: '请输入邮箱地址' });
      if (bad.length) return sendJson(res, 400, { error: '邮箱格式不正确: ' + bad.join(', ') });
      if (emails.length > 50) return sendJson(res, 400, { error: '单次最多 50 个邮箱' });
      const subject = String(body.subject || '').trim().slice(0, 100);
      if (!subject) return sendJson(res, 400, { error: '主题必填' });
      let content = String(body.content || '').trim();
      if (!content) return sendJson(res, 400, { error: '正文必填' });
      // 纯文本内容转义后包装；含 HTML 标签则原样使用
      const contentHtml = /<[a-z][\s\S]*>/i.test(content)
        ? content
        : `<p style="color:#334155;font-size:15px;white-space:pre-wrap">${content.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</p>`;
      const results = [];
      for (const to of emails) {
        results.push(await sendNotifyEmail(cfg, to, subject, contentHtml));
        await new Promise((r) => setTimeout(r, 800));
      }
      return sendJson(res, 200, { results });
    }

    // ===== 短信 =====
    if (method === 'GET' && p === '/api/sms/status') {
      const cfg = loadSmsConfig();
      const configured = !!(cfg.provider && (cfg.provider === 'jpush'
        ? cfg.jpush && cfg.jpush.appKey && cfg.jpush.masterSecret && cfg.jpush.templateId
        : cfg.ucloud && cfg.ucloud.publicKey && cfg.ucloud.privateKey && cfg.ucloud.templateId));
      return sendJson(res, 200, {
        provider: cfg.provider || null,
        configured,
        dryRun: !!cfg.dryRun,
        publicBaseUrl: cfg.publicBaseUrl || null,
      });
    }

    if (method === 'GET' && p === '/api/sms/logs') {
      return sendJson(res, 200, { logs: qSmsLogs.all() });
    }

    // 给会话参会者发短信邀请
    if (method === 'POST' && /^\/api\/conversations\/\d+\/send-sms$/.test(p)) {
      const convId = Number(p.split('/')[3]);
      const conv = qConvById.get(convId);
      if (!conv) return sendJson(res, 404, { error: '会话不存在' });
      const cfg = loadSmsConfig();
      if (!cfg.provider) return sendJson(res, 400, { error: '尚未配置短信服务商，请编辑 data/sms-config.json' });
      const body = await readJson(req);
      let phones = body.phones;
      if (typeof phones === 'string') phones = phones.split(/[,，;；\s]+/);
      if (!Array.isArray(phones)) return sendJson(res, 400, { error: 'phones 必须是数组或分隔字符串' });
      phones = [...new Set(phones.map((x) => String(x).trim()).filter(Boolean))];
      const bad = phones.filter((x) => !/^1\d{10}$/.test(x));
      if (!phones.length) return sendJson(res, 400, { error: '请输入手机号' });
      if (bad.length) return sendJson(res, 400, { error: '手机号格式不正确: ' + bad.join(', ') });
      if (phones.length > 1000) return sendJson(res, 400, { error: '单次最多 1000 个号码' });
      const base = cfg.publicBaseUrl
        || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
      const link = base.replace(/\/$/, '') + '/c/' + conv.token;
      const results = [];
      for (const phone of phones) {
        results.push(await sendInviteSms(cfg, link, phone, convId));
      }
      return sendJson(res, 200, { link, results });
    }

    if (method === 'GET' && p === '/api/conversations') {
      const list = qConversations.all().map((c) => ({
        id: c.id, name: c.name, token: c.token, createdAt: c.created_at,
        url: `/c/${c.token}`,
      }));
      return sendJson(res, 200, { conversations: list });
    }

    if (method === 'POST' && p === '/api/conversations') {
      const { name } = await readJson(req);
      const clean = String(name || '').trim().slice(0, 50);
      if (!clean) return sendJson(res, 400, { error: '会话名称必填' });
      const token = crypto.randomBytes(9).toString('base64url');
      const r = qInsertConv.run(clean, token);
      const c = qConvById.get(Number(r.lastInsertRowid));
      return sendJson(res, 200, {
        conversation: { id: c.id, name: c.name, token: c.token, createdAt: c.created_at, url: `/c/${c.token}` },
      });
    }

    if (method === 'DELETE' && /^\/api\/conversations\/(\d+)$/.test(p)) {
      const id = Number(p.split('/').pop());
      const c = qConvById.get(id);
      if (!c) return sendJson(res, 404, { error: '会话不存在' });
      // 先删会话内所有消息附带的图片文件，再删聊天记录和会话
      for (const m of qMessages.all(id)) deleteMessageFiles(m);
      qDeleteConvMsgs.run(id);
      qDeleteConv.run(id);
      broadcast(id, 'conv_deleted', {});
      return sendJson(res, 200, { ok: true, deletedMessages: qDeleteConvMsgs.changes, deletedImages: true });
    }

    // 管理员清空会话内全部消息（保留会话与链接）
    if (method === 'DELETE' && /^\/api\/conversations\/(\d+)\/messages$/.test(p)) {
      const id = Number(p.split('/')[3]);
      const c = qConvById.get(id);
      if (!c) return sendJson(res, 404, { error: '会话不存在' });
      for (const m of qMessages.all(id)) deleteMessageFiles(m);
      const n = qDeleteConvMsgs.run(id).changes;
      qDeleteConvReads.run(id);
      broadcast(id, 'messages_cleared', {});
      return sendJson(res, 200, { ok: true, deletedMessages: n });
    }

    // 管理员查看/管理会话消息
    if (method === 'GET' && /^\/api\/admin\/conversations\/(\d+)\/messages$/.test(p)) {
      const id = Number(p.split('/')[4]);
      const c = qConvById.get(id);
      if (!c) return sendJson(res, 404, { error: '会话不存在' });
      return sendJson(res, 200, { messages: qMessages.all(id).map(msgJson) });
    }

    if (method === 'DELETE' && /^\/api\/messages\/(\d+)$/.test(p)) {
      const id = Number(p.split('/').pop());
      const m = qMessage.get(id);
      if (!m) return sendJson(res, 404, { error: '消息不存在' });
      deleteMessageFiles(m);
      qDeleteMessage.run(id);
      broadcast(m.conv_id, 'message_deleted', { id });
      return sendJson(res, 200, { ok: true });
    }

    // 管理员编辑任意消息
    if (method === 'PUT' && /^\/api\/admin\/messages\/(\d+)$/.test(p)) {
      const id = Number(p.split('/').pop());
      const row = qMessage.get(id);
      if (!row) return sendJson(res, 404, { error: '消息不存在' });
      const body = await readJson(req);
      const text = String(body.text || '').trim().slice(0, 2000);
      let image = row.image;
      if (body.image) { image = saveImage(body.image); deleteMessageFiles(row); }
      if (!text && !image) return sendJson(res, 400, { error: '消息内容为空' });
      db.prepare('UPDATE messages SET text = ?, image = ? WHERE id = ?').run(text || null, image, id);
      const updated = qMessage.get(id);
      broadcast(updated.conv_id, 'message_updated', msgJson(updated));
      return sendJson(res, 200, { message: msgJson(updated) });
    }

    // ===== 参会者（凭会话 token）=====
    let m;
    if ((m = p.match(/^\/api\/c\/([A-Za-z0-9_-]+)\/(info|messages|stream|read)$/))) {
      const conv = qConvByToken.get(m[1]);
      if (!conv) return sendJson(res, 404, { error: '会话不存在或已删除' });
      const action = m[2];

      if (action === 'info' && method === 'GET') {
        return sendJson(res, 200, { name: conv.name, createdAt: conv.created_at });
      }

      if (action === 'read' && method === 'POST') {
        const body = await readJson(req);
        const senderId = String(body.senderId || '').slice(0, 64);
        const lastReadId = Number(body.lastReadId) || 0;
        if (!senderId) return sendJson(res, 400, { error: '缺少 senderId' });
        qUpsertRead.run(conv.id, senderId, lastReadId);
        broadcast(conv.id, 'read', { senderId, lastReadId });
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'messages' && method === 'GET') {
        const reads = qReads.all(conv.id).map((r) => ({ senderId: r.sender_id, lastReadId: r.last_read_id }));
        return sendJson(res, 200, { messages: qMessages.all(conv.id).map(msgJson), reads });
      }

      if (action === 'messages' && method === 'POST') {
        const body = await readJson(req);
        const senderId = String(body.senderId || '').slice(0, 64);
        const senderName = String(body.senderName || '').trim().slice(0, 30);
        const text = String(body.text || '').trim().slice(0, 2000);
        if (!senderId || !senderName) return sendJson(res, 400, { error: '缺少身份参数' });
        if (!text && !body.image) return sendJson(res, 400, { error: '消息内容为空' });
        let image = null;
        if (body.image) image = saveImage(body.image);
        const via = body.via === 'ai' ? 'ai' : 'human';
        let quote = null;
        if (body.quote && typeof body.quote === 'object') {
          const qName = String(body.quote.name || '').trim().slice(0, 30);
          const qText = String(body.quote.text || '').trim().slice(0, 100);
          const qId = Number(body.quote.id) || null;
          if (qName || qText) quote = JSON.stringify({ id: qId, name: qName, text: qText });
        }
        const r = db.prepare('INSERT INTO messages (conv_id, sender_id, sender_name, text, image, via, quote) VALUES (?,?,?,?,?,?,?)')
          .run(conv.id, senderId, senderName, text || null, image, via, quote);
        const row = qMessage.get(Number(r.lastInsertRowid));
        broadcast(conv.id, 'message', msgJson(row));
        return sendJson(res, 200, { message: msgJson(row) });
      }

      if (action === 'stream' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write('event: ready\ndata: {}\n\n');
        let set = streams.get(conv.id);
        if (!set) { set = new Set(); streams.set(conv.id, set); }
        set.add(res);
        req.on('close', () => {
          set.delete(res);
          if (!set.size) streams.delete(conv.id);
        });
        return;
      }
    }

    // 参会者编辑/删除自己的消息
    if ((m = p.match(/^\/api\/c\/([A-Za-z0-9_-]+)\/messages\/(\d+)$/)) && (method === 'DELETE' || method === 'PUT')) {
      const conv = qConvByToken.get(m[1]);
      if (!conv) return sendJson(res, 404, { error: '会话不存在或已删除' });
      const id = Number(m[2]);
      const msg = qMessage.get(id);
      if (!msg || msg.conv_id !== conv.id) return sendJson(res, 404, { error: '消息不存在' });
      const body = method === 'PUT' ? await readJson(req) : {};
      const senderId = method === 'PUT' ? String(body.senderId || '').slice(0, 64) : (url.searchParams.get('senderId') || '');
      if (msg.sender_id !== senderId) return sendJson(res, 403, { error: '只能操作自己的消息' });
      if (method === 'DELETE') {
        deleteMessageFiles(msg);
        qDeleteMessage.run(id);
        broadcast(conv.id, 'message_deleted', { id });
        return sendJson(res, 200, { ok: true });
      }
      const text = String(body.text || '').trim().slice(0, 2000);
      let image = msg.image;
      if (body.image) { image = saveImage(body.image); deleteMessageFiles(msg); }
      if (!text && !image) return sendJson(res, 400, { error: '消息内容为空' });
      db.prepare('UPDATE messages SET text = ?, image = ? WHERE id = ?').run(text || null, image, id);
      const updated = qMessage.get(id);
      broadcast(conv.id, 'message_updated', msgJson(updated));
      return sendJson(res, 200, { message: msgJson(updated) });
    }

    // ===== 静态资源 =====
    if (method === 'GET' && p.startsWith('/uploads/')) {
      const name = path.basename(p); // 防目录穿越
      const ext = path.extname(name).slice(1);
      const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
      return serveFile(res, path.join(UPLOAD_DIR, name), types[ext] || 'application/octet-stream');
    }

    if (method === 'GET' && (p === '/llms.txt' || p === '/llms.md')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'llms.txt'), 'text/plain; charset=utf-8');
    }

    if (method === 'GET' && (p === '/' || p === '/index.html' || p === '/landing')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    }

    if (method === 'GET' && (p === '/admin' || p === '/admin.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'admin.html'), 'text/html; charset=utf-8');
    }

    if (method === 'GET' && (p === '/privacy' || p === '/privacy.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'privacy.html'), 'text/html; charset=utf-8');
    }

    if (method === 'GET' && (p === '/terms' || p === '/terms.html')) {
      return serveFile(res, path.join(PUBLIC_DIR, 'terms.html'), 'text/html; charset=utf-8');
    }

    if (method === 'GET' && /^\/c\/[A-Za-z0-9_-]+$/.test(p)) {
      return serveFile(res, path.join(PUBLIC_DIR, 'chat.html'), 'text/html; charset=utf-8');
    }

    sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    sendJson(res, err.status || 500, { error: err.message || 'server error' });
  }
});

server.listen(PORT, process.env.HOST || undefined, () => {
  console.log(`HiveChat 已启动: http://${process.env.HOST || '0.0.0.0'}:${PORT}`);
  console.log(`产品首页: http://localhost:${PORT}/`);
  console.log(`管理后台: http://localhost:${PORT}/admin  (管理员密码已从环境变量 ADMIN_PASSWORD 读取)`);
});