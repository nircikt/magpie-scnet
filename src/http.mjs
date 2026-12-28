// 低层 HTTP：错误模型、Cookie 归一、表单登录请求与 /acx 平台调用。

import { ACX, UA, WWW } from "./constants.mjs";

export class ScnetError extends Error {
  constructor(message, { status = 0, code = "", signIn = "" } = {}) {
    super(message);
    this.name = "ScnetError";
    this.status = status;
    this.code = String(code ?? "");
    if (signIn) this.signIn = signIn;
  }
}

/** 平台判定会话失效的几种表现：HTTP 401、业务 code 401/1015。 */
export function isSessionError(error) {
  if (!error) return false;
  if (error.signIn === "expired") return true;
  const code = String(error.code ?? "");
  return error.status === 401 || code === "401" || code === "1015";
}

function splitSetCookie(raw) {
  const first = String(raw).split(";")[0];
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name || !value) return null;
  if (/max-age\s*=\s*0/i.test(String(raw))) return null;
  return { name, value };
}

/** 从响应头里挑出平台会话需要的 Cookie（jsessionid 与 Token）。 */
export function pickSessionCookies(headers) {
  const out = {};
  const list = typeof headers?.getSetCookie === "function" ? headers.getSetCookie() : [];
  for (const raw of list) {
    const item = splitSetCookie(raw);
    if (!item) continue;
    const lower = item.name.toLowerCase();
    if (lower === "jsessionid") out.jsessionid = item.value;
    else if (lower === "token") out.Token = item.value;
  }
  return out;
}

/** Cookie 对象 → Cookie 请求头。 */
export function cookieHeader(cookies) {
  if (typeof cookies === "string") return cookies.trim();
  if (!cookies || typeof cookies !== "object") return "";
  return ["jsessionid", "Token"]
    .map((name) => (typeof cookies[name] === "string" && cookies[name] ? `${name}=${cookies[name]}` : ""))
    .filter(Boolean)
    .join("; ");
}

/**
 * 接受 Cookie 对象、完整 Cookie 请求头、`a=b; c=d` 或单个 Token 值，统一成
 * `{ jsessionid?, Token? }`。没有可用值返回 undefined。
 */
export function normalizeCookies(input) {
  if (typeof input === "string") {
    const cleaned = input.trim().replace(/^cookie\s*:\s*/i, "").replace(/^['"]|['"]$/g, "").trim();
    if (!cleaned) return undefined;
    if (!cleaned.includes("=") && !cleaned.includes(";")) return { Token: cleaned };
    const parsed = {};
    for (const part of cleaned.split(";")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const name = part.slice(0, eq).trim().toLowerCase();
      const value = part.slice(eq + 1).trim();
      if (!value) continue;
      if (name === "jsessionid") parsed.jsessionid = value;
      else if (name === "token") parsed.Token = value;
    }
    return Object.keys(parsed).length ? parsed : undefined;
  }
  if (!input || typeof input !== "object") return undefined;
  const out = {};
  for (const key of Object.keys(input)) {
    const lower = key.toLowerCase();
    const value = input[key];
    if (typeof value !== "string" || !value.trim() || value.length >= 4096) continue;
    if (lower === "jsessionid") out.jsessionid = value.trim();
    else if (lower === "token") out.Token = value.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

export function mergeCookies(...sources) {
  const out = {};
  for (const source of sources) {
    const normalized = normalizeCookies(source);
    if (normalized) Object.assign(out, normalized);
  }
  return Object.keys(out).length ? out : undefined;
}

function signalFor(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 网页端表单接口（发验证码、登录）。返回 body 与 Set-Cookie。
 */
export async function postForm(
  url,
  params,
  { cookie = "", signal, timeoutMs = 20000, fetchImpl = globalThis.fetch } = {},
) {
  // 与官方桌面客户端的 axios 实例一致：只带表单类型与 Electron 标识，
  // 不带浏览器 Origin/Referer/UA，否则会被平台当成网页请求而拒绝下发短信。
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    source: "Electron",
    version: "1.0.0",
    ...(cookie ? { Cookie: cookie } : {}),
  };
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: new URLSearchParams(params).toString(),
    signal: signalFor(signal, timeoutMs),
    redirect: "manual",
  });
  const text = await res.text();
  const allCookies = (typeof res.headers?.getSetCookie === "function" ? res.headers.getSetCookie() : [])
    .map((raw) => splitSetCookie(raw))
    .filter(Boolean)
    .map((item) => `${item.name}=${item.value}`)
    .join("; ");
  return {
    status: res.status,
    ok: res.ok,
    json: tryJson(text),
    text,
    cookie: allCookies,
    cookies: pickSessionCookies(res.headers),
  };
}

/**
 * 平台 /acx 调用：Token 头带网页会话，Cookie 带 jsessionid。
 * 成功返回 { data, cookies }，cookies 已吸收响应里续期的值；失败抛 ScnetError。
 */
export async function acx(
  cookies,
  path,
  { method = "POST", body, signal, timeoutMs = 25000, fetchImpl = globalThis.fetch, token } = {},
) {
  const valid = normalizeCookies(cookies);
  // 平台要求 Cookie 里带网页会话的 Token Cookie，请求头 Token 才放登录 JWT；
  // 两者可能不是同一个值，调用方可以用 token 显式传 JWT。
  const headerToken = String(token ?? valid?.Token ?? "").trim();
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": UA,
    source: "Electron",
    version: "1.0.0",
    Origin: WWW,
    Referer: `${WWW}/`,
    ...(headerToken ? { Token: headerToken } : {}),
    ...(cookieHeader(valid) ? { Cookie: cookieHeader(valid) } : {}),
  };
  const res = await fetchImpl(`${ACX}${path}`, {
    method,
    headers,
    ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    signal: signalFor(signal, timeoutMs),
    redirect: "manual",
  });
  const text = await res.text();
  const json = tryJson(text);
  const code = json && json.code !== undefined && json.code !== null ? String(json.code) : "";
  if (res.status === 401 || code === "401" || code === "1015") {
    throw new ScnetError(json?.msg ?? json?.message ?? "超算互联网登录已失效", {
      status: 401,
      code: code || "401",
      signIn: "expired",
    });
  }
  const okCode = !code || code === "0" || code === "200";
  if (!res.ok || !okCode || !json) {
    throw new ScnetError(`${path}：${json?.msg ?? json?.message ?? text.slice(0, 120)}`, {
      status: res.ok ? 502 : res.status,
      code,
    });
  }
  return {
    data: json?.data ?? null,
    cookies: mergeCookies(valid, pickSessionCookies(res.headers)),
  };
}

/** 有界读取响应体文本（错误体/诊断用），超过上限即取消读取。 */
export async function readTextLimited(response, limit = 64 * 1024) {
  const reader = response?.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    return text.length > limit ? text.slice(0, limit) : text;
  }
  const decoder = new TextDecoder();
  let out = "";
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      out += decoder.decode(value, { stream: true });
      if (total > limit) {
        // tee 出来的克隆分支单独 cancel 要等另一分支也取消才 resolve；这里不 await，
        // 由调用方随后取消原始响应体，否则会与 response.clone() 互等成死锁。
        reader.cancel().catch(() => {});
        break;
      }
    }
    out += decoder.decode();
  } catch {
    /* 截断读取保留已得内容 */
  }
  return out;
}
