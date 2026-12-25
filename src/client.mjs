// 桌面客户端落盘数据的只读解析：登录会话、模型服务 Key、模型目录、设备序列号与手机号脱敏。
// 这里只碰本地文件与系统自带命令，不发起任何网络请求。

import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CLIENT_AGENT_DIR,
  CLIENT_CONFIG,
  CLIENT_DIR,
  COUPON_AES_KEY,
  WWW,
} from "./constants.mjs";
import { cookieHeader, mergeCookies, normalizeCookies } from "./http.mjs";

/** 会话密钥派生时使用的固定域标签，四元组顺序与客户端一致。 */
const KEY_LABEL = "desktop-account/local-v1";
const ENCRYPTED_PREFIX = "local:";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** 夹具专用固定 nonce；真实会话的 nonce 由客户端每次随机生成。 */
const FIXTURE_NONCE = Buffer.from("0123456789ab", "utf8");
const AGENT_SUBDIRS = CLIENT_AGENT_DIR.split("/").filter(Boolean);
const WMIC_ARGS = ["bios", "get", "serialnumber", "/value"];
const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "(Get-CimInstance Win32_BIOS).SerialNumber",
];

function envValue(env, name) {
  const raw = env?.[name];
  return typeof raw === "string" ? raw.trim() : "";
}

function textOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** 客户端 userData：环境变量优先，否则落在当前用户的 Roaming 目录。 */
export function clientUserDataDir(env = process.env) {
  const override = envValue(env, "SCNET_CLIENT_DIR");
  if (override) return override;
  const roaming = envValue(env, "APPDATA") || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(roaming, CLIENT_DIR);
}

export function clientConfigPath(env = process.env) {
  return path.join(clientUserDataDir(env), CLIENT_CONFIG);
}

/** 客户端 agent 数据目录：环境变量优先，否则 ~/.sclaw/agent。 */
function agentDataDir(env = process.env) {
  const override = envValue(env, "SCNET_AGENT_DIR");
  if (override) return override;
  return path.join(os.homedir(), ...AGENT_SUBDIRS);
}

/**
 * 会话加密密钥：对域标签、userData、baseUrl、userId 的 JSON 数组做 sha256。
 * 客户端只认这四项推导出的字节串，改任何一项都会解不开。
 */
export function sessionKey(userData, baseUrl, userId) {
  const material = JSON.stringify([KEY_LABEL, userData, baseUrl, userId]);
  return createHash("sha256").update(material, "utf8").digest();
}

/**
 * 解开客户端保存的会话：`local:` 前缀加 base64（12 字节 nonce、16 字节 tag、密文），
 * AES-256-GCM。前缀不符、长度不足、认证失败、明文不是 JSON 对象时一律给 null。
 */
export function decryptClientSession(encrypted, { userData, baseUrl, userId } = {}) {
  try {
    if (typeof encrypted !== "string" || !encrypted.startsWith(ENCRYPTED_PREFIX)) return null;
    const blob = Buffer.from(encrypted.slice(ENCRYPTED_PREFIX.length), "base64");
    if (blob.length < NONCE_BYTES + TAG_BYTES + 1) return null;
    const nonce = blob.subarray(0, NONCE_BYTES);
    const seal = blob.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", sessionKey(userData, baseUrl, userId), nonce);
    decipher.setAuthTag(seal);
    const plain = Buffer.concat([decipher.update(blob.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]);
    const parsed = JSON.parse(plain.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 按客户端格式加密一份数据，供测试夹具使用（nonce 固定，结果可复现）。 */
export function encryptClientSession(payload, { userData, baseUrl, userId } = {}) {
  const cipher = createCipheriv("aes-256-gcm", sessionKey(userData, baseUrl, userId), FIXTURE_NONCE);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const blob = Buffer.concat([FIXTURE_NONCE, cipher.getAuthTag(), body]);
  return ENCRYPTED_PREFIX + blob.toString("base64");
}

/**
 * 客户端的 cookies 字段是 `{0: ["jsessionid", "jsessionid=…"], …}`，
 * 也可能直接是字符串或带 value 的对象；统一拼成 Cookie 请求头的值。
 */
export function cookieHeaderOf(cookies) {
  if (typeof cookies === "string") return cookies.trim();
  if (!cookies || typeof cookies !== "object") return "";
  const parts = [];
  for (const item of Object.values(cookies)) {
    const piece = Array.isArray(item) ? item[1] : typeof item === "string" ? item : item?.value;
    if (typeof piece === "string" && piece.trim()) parts.push(piece.trim());
  }
  return parts.join("; ");
}

/** 由加密的 desktopActiveSession 还原会话；任何不可用情形返回 null。 */
function sessionFromActive(userData, file, active) {
  const inner = decryptClientSession(active.encrypted, {
    userData,
    baseUrl: String(active.baseUrl ?? "").trim() || WWW,
    userId: String(active.userId ?? ""),
  });
  const token = textOf(inner?.accessToken);
  if (!inner || !token) return null;
  // Cookie 里的 Token 与登录 JWT 是两个值：原样保留 Cookie，JWT 单独放 jwt 字段。
  const cookies = normalizeCookies(cookieHeaderOf(inner.cookies));
  const header = cookieHeader(cookies);
  return {
    jwt: token,
    cookie: header,
    cookies,
    info: asRecord(inner.userInfo),
    autoLogin: inner.autoLogin ?? null,
    source: "desktopActiveSession",
    file,
  };
}

/**
 * 读客户端磁盘登录态。
 * 新版把会话加密放在 desktopActiveSession 里；解不开或没有令牌时退回顶层的明文 accessToken。
 */
export function readClientSession(env = process.env) {
  const userData = clientUserDataDir(env);
  const file = clientConfigPath(env);
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;

  const active = config.desktopActiveSession;
  if (active && typeof active === "object" && typeof active.encrypted === "string" && active.encrypted) {
    const current = sessionFromActive(userData, file, active);
    if (current) return current;
  }

  const token = textOf(config.accessToken);
  if (!token) return null;
  const cookies = normalizeCookies(cookieHeaderOf(config.cookies));
  const header = cookieHeader(cookies);
  return {
    jwt: token,
    cookie: header,
    cookies,
    info: asRecord(config.userInfo ?? config.cache_user_info),
    autoLogin: null,
    source: "config.accessToken",
    file,
  };
}

/** 从一份凭据 JSON 里取 Key，兼容几种常见存放形状。 */
function apiKeyFrom(parsed) {
  if (!parsed || typeof parsed !== "object") return undefined;
  const scnet = parsed.scnet;
  if (scnet && typeof scnet === "object" && scnet.type === "api_key") {
    const key = textOf(scnet.key);
    if (key) return key;
  }
  const direct = textOf(parsed.key);
  if (direct) return direct;
  for (const value of Object.values(parsed)) {
    if (!value || typeof value !== "object") continue;
    const key = textOf(value.key);
    if (key.startsWith("sk-")) return key;
  }
  return undefined;
}

/** 模型服务凭据目录：显式 dir 优先，其次 SCNET_CREDENTIALS_DIR，最后是 agent 目录下的固定子目录。 */
function credentialDirectory(env, dir) {
  if (typeof dir === "string" && dir.trim()) return dir.trim();
  const override = envValue(env, "SCNET_CREDENTIALS_DIR");
  if (override) return override;
  return path.join(agentDataDir(env), "scnet-credentials");
}

/**
 * 扫描模型服务凭据目录里所有 *.json，返回修改时间最新的一份可用 Key。
 * 目录不存在、没有可用文件或 JSON 损坏都返回 null；单份文件坏掉不影响其它候选。
 */
export function readClientApiKey({ env = process.env, dir } = {}) {
  const directory = credentialDirectory(env, dir);
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue;
    const file = path.join(directory, entry.name);
    let key;
    let modifiedAt;
    try {
      key = apiKeyFrom(JSON.parse(fs.readFileSync(file, "utf8")));
      if (!key) continue;
      modifiedAt = fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    // 同一毫秒并列时按路径定序，保证同样的目录内容总得到同样的结果。
    const newer =
      !best || modifiedAt > best.modifiedAt || (modifiedAt === best.modifiedAt && file < best.file);
    if (newer) best = { key, file, modifiedAt };
  }
  return best;
}

/** 把客户端目录里的一条模型记录裁成白名单字段；id 缺失或空白时丢弃。 */
function catalogEntry(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return undefined;
  const id = raw.id.trim();
  if (!id) return undefined;
  const modalities = Array.isArray(raw.input)
    ? [...new Set(raw.input.filter((item) => item === "text" || item === "image"))]
    : [];
  return {
    id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined,
    input: modalities.length ? modalities : undefined,
    contextWindow: typeof raw.contextWindow === "number" ? raw.contextWindow : undefined,
    maxTokens: typeof raw.maxTokens === "number" ? raw.maxTokens : undefined,
    toolCalling: typeof raw.toolCalling === "boolean" ? raw.toolCalling : undefined,
    thinkingMode: typeof raw.thinkingMode === "string" ? raw.thinkingMode : undefined,
    reasoning: typeof raw.reasoning === "boolean" ? raw.reasoning : undefined,
    priceLabel: typeof raw.priceLabel === "string" ? raw.priceLabel : undefined,
  };
}

/**
 * 读客户端落盘的模型目录（agent 目录下的 models.json → providers.scnet.models）。
 * 只保留白名单字段，按 id 小写去重；读不到或没有可用条目给 undefined。
 */
export function readClientCatalog(env = process.env) {
  const file = path.join(agentDataDir(env), "models.json");
  let document;
  try {
    document = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const list = document?.providers?.scnet?.models;
  if (!Array.isArray(list)) return undefined;
  const models = [];
  const seen = new Set();
  for (const raw of list) {
    const model = catalogEntry(raw);
    if (!model) continue;
    const identity = model.id.toLowerCase();
    if (seen.has(identity)) continue;
    seen.add(identity);
    models.push(model);
  }
  return models.length ? { models } : undefined;
}

/** 执行一条系统命令并取标准输出；命令不存在、超时或退出码非 0 都给空串。 */
function capture(command, args) {
  try {
    const out = execFileSync(command, args, {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return String(out ?? "").trim();
  } catch {
    return "";
  }
}

/**
 * 读 BIOS 序列号：Windows 上先问 wmic，取不到再用 PowerShell 的 CIM 接口。
 * 两条路都失败、或当前不是 Windows，返回空串。
 */
export function serialNumber() {
  if (process.platform !== "win32") return "";
  const wmic = capture("wmic", WMIC_ARGS).replace(/SerialNumber\s*=/i, "").trim();
  if (wmic) return wmic;
  return capture("powershell", POWERSHELL_ARGS);
}

/** 固定券码：AES-128-ECB 加密序列号，输出小写 hex；序列号为空给空串。 */
export function couponCodeForSerial(serial, key = COUPON_AES_KEY) {
  const value = textOf(serial);
  if (!value) return "";
  const cipher = createCipheriv("aes-128-ecb", Buffer.from(String(key ?? ""), "utf8"), null);
  return Buffer.concat([cipher.update(value, "utf8"), cipher.final()]).toString("hex");
}

/** 把手机号抹成 138****1234；已经带星号的脱敏串原样返回，其余给 undefined。 */
export function maskPhone(value) {
  if (typeof value !== "string") return undefined;
  const compact = value.replace(/\s+/g, "");
  if (!compact) return undefined;
  if (/^\d{11}$/.test(compact)) return `${compact.slice(0, 3)}****${compact.slice(-4)}`;
  if (compact.includes("*")) return compact;
  return undefined;
}
