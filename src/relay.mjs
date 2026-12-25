// 转发层：Chat Completions 请求改写、上游瞬时错误归一、SSE 中断帧改写。
// 原则：可自愈的抖动给宿主一次重试机会；正常请求与正常流的字节一律不动。

import {
  BASE,
  DEFAULT_MODEL_ID,
  EMPTY_QUOTA_MESSAGE,
  FREE_CREDIT_EMPTY_CODE,
  THINKING_LEVEL_MAP,
} from "./constants.mjs";
import { readTextLimited } from "./http.mjs";
import { isQuotaFailure } from "./benefits.mjs";

/** 本 provider 唯一放行的端点。 */
const CHAT_ENDPOINT = `${BASE}/chat/completions`;
/** 错误体诊断读取上限，防止异常响应把内存吃光。 */
const ERROR_BODY_LIMIT = 64 * 1024;
/** 10013 一次性自愈的记忆窗口与表容量。 */
const PARAM_HEAL_WINDOW_MS = 10 * 60 * 1000;
const PARAM_HEAL_TABLE_LIMIT = 128;
/** 单个 SSE 帧允许积压的上限；超过就原样放行，宁可放弃改写也不无限缓冲。 */
const FRAME_BUFFER_LIMIT = 1024 * 1024;

const TRANSIENT_PARAM_CODE = "10013";
const TRANSIENT_SERVER_CODES = new Set(["10008", "10009"]);
const INTERRUPTED_MESSAGE_RE = /response stream (?:was |has been )?interrupted/i;
const REQUEST_ID_RE = /\(request_id:\s*([^)]+)\)/i;
const INTERRUPT_PREFIX = "SCNet stream ended before completion (upstream gateway interrupted the response). ";

/** 重建响应时必须去掉的头：body 已重新编码，长度与压缩描述全部失效。 */
const STALE_RESPONSE_HEADERS = ["content-length", "content-encoding", "transfer-encoding"];
/** 转发前必须剥掉的请求头：鉴权只认 Bearer，体积由 fetch 自己计算。 */
const STRIP_REQUEST_HEADERS = ["content-length", "cookie", "x-api-key", "x-goog-api-key"];

/** 解析出 JSON 对象（数组、标量、非法 JSON 一律返回 null）。 */
function parseJsonObject(text) {
  if (typeof text !== "string" || !text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 复制响应头并去掉失效的长度/压缩头，标记为 JSON。 */
function jsonHeadersOf(source) {
  const headers = new Headers(source ?? undefined);
  for (const name of STALE_RESPONSE_HEADERS) headers.delete(name);
  headers.set("content-type", "application/json; charset=utf-8");
  return headers;
}

function rebuildJson(response, payload, status = response.status, statusText = response.statusText) {
  return new Response(JSON.stringify(payload), {
    status,
    statusText,
    headers: jsonHeadersOf(response.headers),
  });
}

/** 从 string / URL / Request 里取出用于签名的 URL 文本。 */
function urlTextOf(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return String(input?.url ?? "");
}

/** FNV-1a 32 位：只给「URL + 请求体」做记忆键，不留存内容本身。 */
function bodySignature(url, bodyText) {
  if (!bodyText) return "";
  const text = `${url}\u0000${bodyText}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

/**
 * 请求体改写：
 * - `max_completion_tokens` 折叠成上游认识的 `max_tokens`（已有 max_tokens 时只删旧字段）；
 * - `x-magpie-effort` 头映射成 `reasoning_effort`；上游不认 "off"，统一写 "none"。
 * 返回的 headers 一定是新 Headers（不改动传入对象），且已剥掉内部头 x-magpie-effort；
 * bodyText 只在真的发生改写时才重新序列化，否则原引用返回。
 */
export function rewriteRequestBody(bodyText, headers) {
  const nextHeaders = new Headers(headers ?? undefined);
  const effort = nextHeaders.get("x-magpie-effort");
  nextHeaders.delete("x-magpie-effort");

  const payload = parseJsonObject(bodyText);
  if (!payload) return { bodyText, headers: nextHeaders };

  let changed = false;
  if (payload.max_completion_tokens !== undefined) {
    if (payload.max_tokens === undefined || payload.max_tokens === null) {
      payload.max_tokens = payload.max_completion_tokens;
    }
    delete payload.max_completion_tokens;
    changed = true;
  }
  if (effort && Object.hasOwn(THINKING_LEVEL_MAP, effort)) {
    payload.reasoning_effort = THINKING_LEVEL_MAP[effort];
    changed = true;
  }
  if (payload.reasoning_effort === "off") {
    payload.reasoning_effort = "none";
    changed = true;
  }
  return { bodyText: changed ? JSON.stringify(payload) : bodyText, headers: nextHeaders };
}

/** 5xx 却自称参数错误：只归一已知抖动形状，未知错误码不动。 */
function isTransientServerError(status, body) {
  if (!(status >= 500)) return false;
  const error = body?.error;
  if (!error || typeof error !== "object") return false;
  if (error.type !== "invalid_request_error") return false;
  if (error.code === undefined || error.code === null || error.code === "") return true;
  return TRANSIENT_SERVER_CODES.has(String(error.code));
}

/** 找 buffer 里最早的帧分隔符；width 是分隔符自身长度（2 或 4）。 */
function frameBoundary(buffer) {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) return null;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { at: crlf, width: 4 };
  return { at: lf, width: 2 };
}

/**
 * 给 2xx 的 SSE 响应包一层「中断感知」body：
 * 只有已经见过正文/工具调用/推理内容、且还没见过终止帧（[DONE] 或非空 finish_reason）时，
 * 才把「response stream … interrupted」的 error 帧 message 加上可重试的说明前缀；
 * 其余帧（含正常分片、注释、event 行、CRLF 分隔符）逐字节透传。
 */
export function withInterruptionAwareBody(response, onInterrupt) {
  if (!response.body) return response;

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let sawContent = false;
  let sawTerminal = false;

  /** 检查一个完整帧（不含结尾分隔符），必要时返回改写后的帧。 */
  function inspectFrame(frame) {
    if (!frame.trim()) return frame;
    const lines = frame.split("\n");
    const dataRows = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].startsWith("data:")) dataRows.push(i);
    }
    if (!dataRows.length) return frame;

    const payload = dataRows.map((i) => lines[i].slice(5).trim()).join("\n").trim();
    if (payload === "[DONE]") {
      sawTerminal = true;
      return frame;
    }

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // 非 JSON 的数据帧不动，但保守视为已见内容，避免把中断帧误判成首帧。
      if (payload) sawContent = true;
      return frame;
    }

    const error = parsed?.error;
    if (error !== undefined && error !== null) {
      const message = typeof error === "string" ? error : error.message;
      if (!sawContent || sawTerminal || typeof message !== "string" || !INTERRUPTED_MESSAGE_RE.test(message)) {
        return frame;
      }
      const rewritten = `${INTERRUPT_PREFIX}${message}`;
      const next = typeof error === "string"
        ? { ...parsed, error: rewritten }
        : { ...parsed, error: { ...error, message: rewritten } };
      try {
        onInterrupt?.({ message, rewritten });
      } catch {
        /* 观测回调失败不影响流 */
      }
      // 多行 data 合并成一行；CRLF 流里行尾的 \r 必须保留。
      const first = dataRows[0];
      const cr = lines[first].endsWith("\r") ? "\r" : "";
      lines[first] = `data: ${JSON.stringify(next)}${cr}`;
      return lines.filter((line, i) => i === first || !dataRows.includes(i)).join("\n");
    }

    const choice = parsed?.choices?.[0];
    const finish = choice?.finish_reason;
    if (finish !== undefined && finish !== null && finish !== "") sawTerminal = true;
    if (!sawContent) {
      const delta = choice?.delta;
      const hasText = delta && (delta.content || delta.reasoning_content || delta.reasoning);
      const hasTools = delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
      if (hasText || hasTools) sawContent = true;
    }
    return frame;
  }

  const relay = new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      for (;;) {
        const boundary = frameBoundary(pending);
        if (!boundary) break;
        const frame = pending.slice(0, boundary.at);
        const separator = pending.slice(boundary.at, boundary.at + boundary.width);
        pending = pending.slice(boundary.at + boundary.width);
        controller.enqueue(encoder.encode(inspectFrame(frame) + separator));
      }
      // 非标准分隔符的流：积压超限就原样吐出，防止长回答在内存里无限堆积。
      if (pending.length > FRAME_BUFFER_LIMIT) {
        controller.enqueue(encoder.encode(pending));
        pending = "";
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending) {
        controller.enqueue(encoder.encode(inspectFrame(pending)));
        pending = "";
      }
    },
  });

  // 调用方提前放弃读取时 pipeTo 会拒绝；兜住它，别变成 unhandledRejection。
  response.body.pipeTo(relay.writable).catch(() => {});

  const headers = new Headers(response.headers);
  for (const name of STALE_RESPONSE_HEADERS) headers.delete(name);
  return new Response(relay.readable, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * 构造「重试友好」的 fetch 包装：
 * 1. 5xx + invalid_request_error（无 code 或已知抖动码）→ 归一成 api_error，宿主才会重试；
 * 2. 400 + 10013 → 同一请求体在 10 分钟窗口内只改写成 500 一次，再犯原样透传；
 * 3. 2xx 的 SSE → 交给 withInterruptionAwareBody 处理中断帧。
 * 其余响应（含非 JSON 错误页）原样返回，错误体读取有界。
 */
export function createRetryFetch({
  fetchImpl = globalThis.fetch,
  now = Date.now,
  onNormalize,
  onInterrupt,
  invalidParamRetry = true,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("缺少可用的 fetch 实现，无法转发 SCNet 请求");
  }
  const clock = typeof now === "function" ? now : Date.now;
  /** 请求体签名 → 上次自愈时间。 */
  const healedAt = new Map();

  const notify = (info) => {
    try {
      onNormalize?.(info);
    } catch {
      /* 观测回调失败不影响转发 */
    }
  };

  /** 同一签名只放行一次自愈；顺带清理过期条目并限制表容量。 */
  function claimParamHeal(signature) {
    if (!invalidParamRetry || !signature) return false;
    const at = clock();
    for (const [key, time] of healedAt) {
      if (at - time > PARAM_HEAL_WINDOW_MS) healedAt.delete(key);
    }
    if (healedAt.has(signature)) return false;
    healedAt.set(signature, at);
    while (healedAt.size > PARAM_HEAL_TABLE_LIMIT) {
      const oldest = healedAt.keys().next().value;
      if (oldest === undefined) break;
      healedAt.delete(oldest);
    }
    return true;
  }

  return async function retryFetch(input, init) {
    const signature = bodySignature(urlTextOf(input), typeof init?.body === "string" ? init.body : "");
    const response = await fetchImpl(input, init);

    if (response.ok) {
      const contentType = response.headers.get("content-type") ?? "";
      return contentType.includes("text/event-stream") ? withInterruptionAwareBody(response, onInterrupt) : response;
    }

    let raw;
    try {
      raw = await readTextLimited(response.clone(), ERROR_BODY_LIMIT);
    } catch {
      return response;
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      // 网关 HTML 错误页之类的非 JSON 体：保持原样，交给上层按状态码处理。
      return response;
    }

    const error = body?.error;
    const code = error?.code === undefined || error?.code === null ? "" : String(error.code);
    if (response.status === 400 && code === TRANSIENT_PARAM_CODE && claimParamHeal(signature)) {
      notify({
        status: response.status,
        code: TRANSIENT_PARAM_CODE,
        message: typeof error?.message === "string" ? error.message : undefined,
        invalidParamRetry: true,
      });
      const requestId = REQUEST_ID_RE.exec(String(error?.message ?? ""))?.[1];
      const message =
        "SCNet transient parameter rejection (code 10013); retrying once." +
        (requestId ? ` request_id: ${requestId}` : "");
      const rebuilt = rebuildJson(
        response,
        { ...body, error: { ...error, type: "api_error", code: TRANSIENT_PARAM_CODE, message } },
        500,
        "Transient parameter rejection",
      );
      // 替换响应前释放原始 body：错误体只读了一部分，留下半开的流会占着上游连接。
      await response.body?.cancel().catch(() => {});
      return rebuilt;
    }

    if (!isTransientServerError(response.status, body)) return response;
    notify({
      status: response.status,
      code: typeof error?.code === "string" ? error.code : undefined,
      message: typeof error?.message === "string" ? error.message : undefined,
      invalidParamRetry: false,
    });
    const rebuilt = rebuildJson(response, { ...body, error: { ...error, type: "api_error" } });
    await response.body?.cancel().catch(() => {});
    return rebuilt;
  };
}

/**
 * SCNet 专用 fetch：只放行 chat/completions，注入 Bearer、剥掉无关鉴权头，
 * 合并 Request/init 两个来源的 headers/body/signal（init 优先），
 * 再经请求改写与重试包装转发；SCNet-Max 的配额类失败统一映射成 429 免费额度耗尽。
 */
export function createScnetFetch({ fetchImpl = globalThis.fetch, key, onLog } = {}) {
  const log = (level, message) => {
    try {
      onLog?.(level, message);
    } catch {
      /* 日志失败不影响转发 */
    }
  };
  const upstream = createRetryFetch({
    fetchImpl,
    onNormalize: (info) =>
      log("info", `上游错误已归一：status=${info.status} code=${info.code ?? "-"}${info.invalidParamRetry ? "（10013 一次性自愈）" : ""}`),
    onInterrupt: (info) => log("warn", `SSE 中断帧已改写：${info.message}`),
  });
  const apiKey = String(key ?? "").trim();

  return async function scnetFetch(input, init) {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : input);
    if (`${url.origin}${url.pathname}` !== CHAT_ENDPOINT) {
      return Response.json({ error: { message: "SCNet 仅支持 Chat Completions 请求" } }, { status: 400 });
    }

    const headers = new Headers(init?.headers ?? request?.headers);
    headers.set("authorization", `Bearer ${apiKey}`);
    for (const name of STRIP_REQUEST_HEADERS) headers.delete(name);
    const signal = init?.signal ?? request?.signal;
    const rawBody = init?.body ?? (request?.body ? await request.text() : undefined);

    const model = parseJsonObject(rawBody)?.model;
    const isDefaultModel = typeof model === "string" && model.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase();
    const rewritten = rewriteRequestBody(rawBody, headers);

    const response = await upstream(url, {
      ...init,
      method: init?.method ?? request?.method ?? "POST",
      headers: rewritten.headers,
      signal,
      body: rewritten.bodyText,
      redirect: "error",
    });

    if (isDefaultModel && !response.ok && response.status !== 401) {
      let errorBody = null;
      try {
        errorBody = JSON.parse(await readTextLimited(response.clone(), ERROR_BODY_LIMIT));
      } catch {
        /* 非 JSON 错误体不参与配额判定（402 状态本身仍是配额信号） */
      }
      if (isQuotaFailure({ ...errorBody?.error, status: response.status })) {
        await response.body?.cancel().catch(() => {});
        return Response.json(
          { error: { type: "insufficient_quota", code: FREE_CREDIT_EMPTY_CODE, message: EMPTY_QUOTA_MESSAGE } },
          { status: 429 },
        );
      }
    }
    return response;
  };
}