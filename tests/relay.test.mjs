// relay 模块测试：全部注入 fetch 桩，不触真实网络。
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  rewriteRequestBody,
  createRetryFetch,
  withInterruptionAwareBody,
  createScnetFetch,
} from "../src/relay.mjs";
import {
  BASE,
  DEFAULT_MODEL_ID,
  EMPTY_QUOTA_MESSAGE,
  FREE_CREDIT_EMPTY_CODE,
} from "../src/constants.mjs";

const CHAT_URL = `${BASE}/chat/completions`;
const INTERRUPT_PREFIX = "SCNet stream ended before completion (upstream gateway interrupted the response). ";
const INTERRUPT_MSG = "The response stream was interrupted (request_id: req-42)";

// —— 测试夹具 ——

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sseResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
}

/** 把整段文本按固定字节数切块喂进流，模拟真实分片（可切断多字节字符）。 */
function byteChunkedSse(text, size = 7, headers = {}) {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
}

/** 记录每次调用的 fetch 桩；handler 可以是响应工厂或固定响应。 */
function recordingFetch(handler) {
  const calls = [];
  const impl = async (input, init) => {
    calls.push({ input, init });
    return typeof handler === "function" ? handler(input, init, calls.length) : handler;
  };
  impl.calls = calls;
  return impl;
}

const contentFrame = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
const finishFrame = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;
const doneFrame = "data: [DONE]\n\n";
const errorFrame = (message) => `data: ${JSON.stringify({ error: { message, type: "invalid_request_error" } })}\n\n`;

// ============================================================
describe("rewriteRequestBody", () => {
  test("max_completion_tokens 折叠为 max_tokens", () => {
    const { bodyText } = rewriteRequestBody(JSON.stringify({ model: "m", max_completion_tokens: 256 }), {});
    const payload = JSON.parse(bodyText);
    assert.equal(payload.max_tokens, 256);
    assert.equal("max_completion_tokens" in payload, false);
  });

  test("已有 max_tokens 时保留原值，只删旧字段", () => {
    const { bodyText } = rewriteRequestBody(JSON.stringify({ max_tokens: 10, max_completion_tokens: 256 }), {});
    const payload = JSON.parse(bodyText);
    assert.equal(payload.max_tokens, 10);
    assert.equal("max_completion_tokens" in payload, false);
  });

  test("max_tokens 为 null 时用 max_completion_tokens 补上", () => {
    const { bodyText } = rewriteRequestBody(JSON.stringify({ max_tokens: null, max_completion_tokens: 32 }), {});
    assert.equal(JSON.parse(bodyText).max_tokens, 32);
  });

  test("x-magpie-effort 映射 reasoning_effort 并从返回头里剥掉", () => {
    const original = new Headers({ "x-magpie-effort": "high" });
    const { bodyText, headers } = rewriteRequestBody(JSON.stringify({ model: "m" }), original);
    assert.equal(JSON.parse(bodyText).reasoning_effort, "high");
    assert.equal(headers.get("x-magpie-effort"), null);
    assert.notEqual(headers, original);
    assert.equal(original.get("x-magpie-effort"), "high"); // 传入对象不被改动
  });

  test("effort=off 映射成 none", () => {
    const { bodyText } = rewriteRequestBody(JSON.stringify({ model: "m" }), { "x-magpie-effort": "off" });
    assert.equal(JSON.parse(bodyText).reasoning_effort, "none");
  });

  test("body 里 reasoning_effort=off 无头时也归一成 none", () => {
    const { bodyText } = rewriteRequestBody(JSON.stringify({ reasoning_effort: "off" }), {});
    assert.equal(JSON.parse(bodyText).reasoning_effort, "none");
  });

  test("未知 effort 值不注入，但 body 的 off 仍归一", () => {
    const { bodyText } = rewriteRequestBody(JSON.stringify({ reasoning_effort: "off" }), { "x-magpie-effort": "bogus" });
    assert.equal(JSON.parse(bodyText).reasoning_effort, "none");
  });

  test("非法 JSON 原样返回，头仍剥掉内部字段", () => {
    const text = "{not json";
    const { bodyText, headers } = rewriteRequestBody(text, { "x-magpie-effort": "low" });
    assert.equal(bodyText, text);
    assert.equal(headers.get("x-magpie-effort"), null);
  });

  test("数组 JSON 不改写", () => {
    const text = JSON.stringify([{ max_completion_tokens: 5 }]);
    assert.equal(rewriteRequestBody(text, {}).bodyText, text);
  });

  test("标量 JSON 不改写", () => {
    assert.equal(rewriteRequestBody("42", {}).bodyText, "42");
  });

  test("无需改写时 bodyText 原引用返回", () => {
    const text = JSON.stringify({ model: "m", max_tokens: 5 });
    assert.equal(rewriteRequestBody(text, {}).bodyText, text);
  });

  test("undefined body 与缺省 headers 安全", () => {
    const { bodyText, headers } = rewriteRequestBody(undefined, undefined);
    assert.equal(bodyText, undefined);
    assert.ok(headers instanceof Headers);
  });
});

// ============================================================
describe("createRetryFetch", () => {
  test("5xx + invalid_request_error 无 code → api_error，保留状态、删失效头", async () => {
    const fetchImpl = recordingFetch(() =>
      jsonResponse({ error: { type: "invalid_request_error", message: "boom" }, extra: 1 }, 503, {
        "content-length": "123",
        "content-encoding": "gzip",
        "transfer-encoding": "chunked",
      }),
    );
    const out = await createRetryFetch({ fetchImpl })(CHAT_URL, { method: "POST", body: "{}" });
    assert.equal(out.status, 503);
    const body = await out.json();
    assert.equal(body.error.type, "api_error");
    assert.equal(body.error.message, "boom");
    assert.equal(body.extra, 1);
    assert.equal(out.headers.get("content-length"), null);
    assert.equal(out.headers.get("content-encoding"), null);
    assert.equal(out.headers.get("transfer-encoding"), null);
    assert.match(out.headers.get("content-type"), /application\/json/);
  });

  test("5xx 已知抖动码 10008/10009 归一", async () => {
    for (const code of ["10008", "10009"]) {
      const fetchImpl = recordingFetch(() => jsonResponse({ error: { type: "invalid_request_error", code } }, 502));
      const out = await createRetryFetch({ fetchImpl })(CHAT_URL, { method: "POST", body: "{}" });
      assert.equal((await out.json()).error.type, "api_error");
    }
  });

  test("5xx 未知 code 原样返回", async () => {
    const original = jsonResponse({ error: { type: "invalid_request_error", code: "99999" } }, 500);
    const out = await createRetryFetch({ fetchImpl: recordingFetch(original) })(CHAT_URL, { method: "POST", body: "{}" });
    assert.strictEqual(out, original);
  });

  test("5xx 但 type 非 invalid_request_error 原样返回", async () => {
    const original = jsonResponse({ error: { type: "api_error" } }, 500);
    const out = await createRetryFetch({ fetchImpl: recordingFetch(original) })(CHAT_URL, { method: "POST", body: "{}" });
    assert.strictEqual(out, original);
  });

  test("10013 与 5xx 的替换路径都会取消原始响应体", async () => {
    const makeOversized = (payload, status) => {
      const state = { cancelled: false };
      const text = JSON.stringify({ ...payload, pad: "x".repeat(64 * 1024) });
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text)); // 单块超限且不 close，保持可取消
        },
        cancel() {
          state.cancelled = true;
        },
      });
      return { response: new Response(stream, { status, headers: { "content-type": "application/json" } }), state };
    };

    const a = makeOversized({ error: { code: "10013", message: "bad (request_id: r1)" } }, 400);
    const outA = await createRetryFetch({ fetchImpl: recordingFetch(() => a.response) })(CHAT_URL, {
      method: "POST",
      body: "{}",
    });
    assert.equal(outA.status, 500);
    assert.equal(a.state.cancelled, true);

    const b = makeOversized({ error: { type: "invalid_request_error", message: "boom" } }, 503);
    const outB = await createRetryFetch({ fetchImpl: recordingFetch(() => b.response) })(CHAT_URL, {
      method: "POST",
      body: "{}",
    });
    assert.equal(outB.status, 503);
    assert.equal(b.state.cancelled, true);
  });

  test("400 invalid_request_error（非 10013）原样返回", async () => {
    const original = jsonResponse({ error: { type: "invalid_request_error", code: "10001" } }, 400);
    const out = await createRetryFetch({ fetchImpl: recordingFetch(original) })(CHAT_URL, { method: "POST", body: "{}" });
    assert.strictEqual(out, original);
  });

  test("非 JSON 错误体原样返回", async () => {
    const original = new Response("<html>gateway error</html>", { status: 502, headers: { "content-type": "text/html" } });
    const out = await createRetryFetch({ fetchImpl: recordingFetch(original) })(CHAT_URL, { method: "POST", body: "{}" });
    assert.strictEqual(out, original);
  });

  test("2xx JSON 原样返回", async () => {
    const original = jsonResponse({ ok: true }, 200);
    const out = await createRetryFetch({ fetchImpl: recordingFetch(original) })(CHAT_URL, { method: "POST", body: "{}" });
    assert.strictEqual(out, original);
  });

  test("400 + 10013 首次改写成 500 并保留 request_id", async () => {
    const fetchImpl = recordingFetch(() =>
      jsonResponse({ error: { code: "10013", message: "Invalid parameter (request_id: abc123)" } }, 400),
    );
    const out = await createRetryFetch({ fetchImpl })(CHAT_URL, { method: "POST", body: JSON.stringify({ a: 1 }) });
    assert.equal(out.status, 500);
    const body = await out.json();
    assert.equal(body.error.type, "api_error");
    assert.equal(body.error.code, "10013");
    assert.equal(body.error.message, "SCNet transient parameter rejection (code 10013); retrying once. request_id: abc123");
  });

  test("400 + 10013 同体二次原样 400，异体可再自愈", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { code: "10013", message: "bad" } }, 400));
    const retry = createRetryFetch({ fetchImpl });
    const body = JSON.stringify({ a: 1 });
    assert.equal((await retry(CHAT_URL, { method: "POST", body })).status, 500);
    assert.equal((await retry(CHAT_URL, { method: "POST", body })).status, 400);
    assert.equal((await retry(CHAT_URL, { method: "POST", body: JSON.stringify({ a: 2 }) })).status, 500);
  });

  test("10013 记忆窗口：恰好 10 分钟仍拦截，超过后可再自愈", async () => {
    let t = 0;
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { code: "10013", message: "bad" } }, 400));
    const retry = createRetryFetch({ fetchImpl, now: () => t });
    const body = JSON.stringify({ a: 1 });
    assert.equal((await retry(CHAT_URL, { method: "POST", body })).status, 500);
    t = 10 * 60 * 1000; // 恰好窗口边界，未超过
    assert.equal((await retry(CHAT_URL, { method: "POST", body })).status, 400);
    t = 10 * 60 * 1000 + 1; // 超过窗口
    assert.equal((await retry(CHAT_URL, { method: "POST", body })).status, 500);
  });

  test("invalidParamRetry=false 时 10013 永不改写", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { code: "10013", message: "bad" } }, 400));
    const retry = createRetryFetch({ fetchImpl, invalidParamRetry: false });
    assert.equal((await retry(CHAT_URL, { method: "POST", body: "{}" })).status, 400);
  });

  test("空请求体不做 10013 自愈", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { code: "10013", message: "bad" } }, 400));
    const retry = createRetryFetch({ fetchImpl });
    assert.equal((await retry(CHAT_URL, { method: "POST" })).status, 400);
  });

  test("记忆表上限 128：最旧条目被淘汰后可再自愈", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { code: "10013", message: "bad" } }, 400));
    const retry = createRetryFetch({ fetchImpl, now: () => 0 });
    const bodyOf = (i) => JSON.stringify({ i });
    for (let i = 0; i < 129; i += 1) {
      assert.equal((await retry(CHAT_URL, { method: "POST", body: bodyOf(i) })).status, 500);
    }
    // 第 0 个已被淘汰 → 可再自愈；第 128 个仍在表内 → 拦截
    assert.equal((await retry(CHAT_URL, { method: "POST", body: bodyOf(0) })).status, 500);
    assert.equal((await retry(CHAT_URL, { method: "POST", body: bodyOf(128) })).status, 400);
  });

  test("onNormalize 收到归一信息，抛错不影响转发", async () => {
    const seen = [];
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { type: "invalid_request_error", message: "x" } }, 503));
    const out = await createRetryFetch({
      fetchImpl,
      onNormalize: (info) => {
        seen.push(info);
        throw new Error("callback boom");
      },
    })(CHAT_URL, { method: "POST", body: "{}" });
    assert.equal(out.status, 503);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].status, 503);
    assert.equal(seen[0].invalidParamRetry, false);
  });

  test("2xx SSE 经 retryFetch 也做中断改写", async () => {
    const fetchImpl = recordingFetch(() => sseResponse(contentFrame("hi") + errorFrame(INTERRUPT_MSG)));
    const out = await createRetryFetch({ fetchImpl })(CHAT_URL, { method: "POST", body: "{}" });
    assert.match(await out.text(), /SCNet stream ended before completion/);
  });

  test("缺少 fetch 实现时构造即抛错", () => {
    assert.throws(() => createRetryFetch({ fetchImpl: null }), /fetch/);
  });

  test("底层 fetch 网络错误向上抛出", async () => {
    const fetchImpl = async () => {
      throw new Error("net down");
    };
    await assert.rejects(createRetryFetch({ fetchImpl })(CHAT_URL, {}), /net down/);
  });
});

// ============================================================
describe("withInterruptionAwareBody", () => {
  test("正常流逐字节不变（含注释/event/工具/推理/[DONE]）", async () => {
    const text =
      ": ping\n\n" +
      "event: message\n" + contentFrame("你好") +
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: "t1" }] } }] })}\n\n` +
      finishFrame + doneFrame;
    const out = withInterruptionAwareBody(byteChunkedSse(text, 5));
    assert.equal(await out.text(), text);
  });

  test("已见正文且无终止帧时中断 error 帧被改写", async () => {
    const events = [];
    const text = contentFrame("hi") + errorFrame(INTERRUPT_MSG);
    const out = withInterruptionAwareBody(sseResponse(text), (info) => events.push(info));
    const result = await out.text();
    assert.ok(result.startsWith(contentFrame("hi")));
    assert.ok(result.includes(INTERRUPT_PREFIX + INTERRUPT_MSG));
    assert.equal(events.length, 1);
    assert.equal(events[0].message, INTERRUPT_MSG);
    assert.equal(events[0].rewritten, INTERRUPT_PREFIX + INTERRUPT_MSG);
  });

  test("终止帧之前的首帧错误不改写", async () => {
    const text = errorFrame(INTERRUPT_MSG);
    const out = withInterruptionAwareBody(sseResponse(text));
    assert.equal(await out.text(), text);
  });

  test("已见 [DONE] 后的中断帧不改写", async () => {
    const text = contentFrame("hi") + doneFrame + errorFrame(INTERRUPT_MSG);
    const out = withInterruptionAwareBody(sseResponse(text));
    assert.equal(await out.text(), text);
  });

  test("已见 finish_reason 后的中断帧不改写", async () => {
    const text = contentFrame("hi") + finishFrame + errorFrame(INTERRUPT_MSG);
    const out = withInterruptionAwareBody(sseResponse(text));
    assert.equal(await out.text(), text);
  });

  test("空串 finish_reason 不算终止，中断仍改写", async () => {
    const emptyFinish = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "" }] })}\n\n`;
    const text = contentFrame("hi") + emptyFinish + errorFrame(INTERRUPT_MSG);
    const out = withInterruptionAwareBody(sseResponse(text));
    assert.match(await out.text(), /SCNet stream ended before completion/);
  });

  test("CRLF 正常流逐字节不变", async () => {
    const text = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\r\n\r\n` +
      `data: [DONE]\r\n\r\n`;
    const out = withInterruptionAwareBody(byteChunkedSse(text, 6));
    assert.equal(await out.text(), text);
  });

  test("CRLF 中断帧改写且保留行尾 \\r", async () => {
    const content = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\r\n\r\n`;
    const err = `data: ${JSON.stringify({ error: { message: INTERRUPT_MSG } })}\r\n\r\n`;
    const out = withInterruptionAwareBody(sseResponse(content + err));
    const result = await out.text();
    assert.ok(result.startsWith(content));
    const secondFrame = result.slice(content.length);
    assert.match(secondFrame, /^data: \{.*\}\r\n\r\n$/); // CRLF 分隔符保留
    const parsed = JSON.parse(secondFrame.slice(6, secondFrame.indexOf("\r\n")));
    assert.equal(parsed.error.message, INTERRUPT_PREFIX + INTERRUPT_MSG);
  });

  test("CRLF 多行帧改写保留 data 行尾 \\r", async () => {
    const content = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\r\n\r\n`;
    const err = `data: ${JSON.stringify({ error: { message: INTERRUPT_MSG } })}\r\nid: 7\r\n\r\n`;
    const out = withInterruptionAwareBody(sseResponse(content + err));
    const second = (await out.text()).slice(content.length);
    const firstLineEnd = second.indexOf("\n");
    assert.equal(second[firstLineEnd - 1], "\r"); // data 行尾 \r 保留
    assert.ok(second.includes("\nid: 7\r\n\r\n"));
    const parsed = JSON.parse(second.slice(6, firstLineEnd - 1));
    assert.equal(parsed.error.message, INTERRUPT_PREFIX + INTERRUPT_MSG);
  });

  test("非 JSON 数据帧视为已见内容，后续中断被改写", async () => {
    const text = "data: not-json\n\n" + errorFrame(INTERRUPT_MSG);
    const out = withInterruptionAwareBody(sseResponse(text));
    assert.match(await out.text(), /SCNet stream ended before completion/);
  });

  test("字符串形式 error 也被改写", async () => {
    const text = contentFrame("hi") + `data: ${JSON.stringify({ error: INTERRUPT_MSG })}\n\n`;
    const out = withInterruptionAwareBody(sseResponse(text));
    const result = await out.text();
    assert.ok(result.includes(INTERRUPT_PREFIX + INTERRUPT_MSG));
  });

  test("仅工具调用也算已见内容", async () => {
    const tools = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: "t" }] } }] })}\n\n`;
    const out = withInterruptionAwareBody(sseResponse(tools + errorFrame(INTERRUPT_MSG)));
    assert.match(await out.text(), /SCNet stream ended before completion/);
  });

  test("多行 data 错误帧合并改写并保留 event 行", async () => {
    const errJson = JSON.stringify({ error: { message: INTERRUPT_MSG } });
    const frame = `event: error\ndata: ${errJson.slice(0, 9)}\ndata: ${errJson.slice(9)}\n\n`;
    const out = withInterruptionAwareBody(sseResponse(contentFrame("hi") + frame));
    const result = await out.text();
    assert.ok(result.includes("event: error\n"));
    assert.ok(result.includes(INTERRUPT_PREFIX + INTERRUPT_MSG));
  });

  test("EOF 残留帧（无结尾分隔符）在 flush 里被改写", async () => {
    const text = contentFrame("hi") + `data: ${JSON.stringify({ error: { message: INTERRUPT_MSG } })}`;
    const out = withInterruptionAwareBody(sseResponse(text));
    assert.match(await out.text(), /SCNet stream ended before completion/);
  });

  test("超过 1MiB 无分隔符的帧原样放行，后续帧仍正常处理", async () => {
    const huge = "x".repeat(1024 * 1024 + 16);
    const tail = contentFrame("hi") + errorFrame(INTERRUPT_MSG);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(huge)); // 单块超限，先原样吐出
        controller.enqueue(encoder.encode(tail));
        controller.close();
      },
    });
    const res = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    const result = await withInterruptionAwareBody(res).text();
    assert.ok(result.startsWith(huge));
    assert.ok(result.includes(INTERRUPT_PREFIX + INTERRUPT_MSG));
  });

  test("重建响应删掉 content-length/content-encoding/transfer-encoding", () => {
    const res = sseResponse(contentFrame("hi"), {
      "content-length": "999",
      "content-encoding": "gzip",
      "transfer-encoding": "chunked",
      "x-keep": "1",
    });
    const out = withInterruptionAwareBody(res);
    assert.equal(out.headers.get("content-length"), null);
    assert.equal(out.headers.get("content-encoding"), null);
    assert.equal(out.headers.get("transfer-encoding"), null);
    assert.equal(out.headers.get("x-keep"), "1");
  });

  test("无 body 的响应原样返回", () => {
    const res = new Response(null, { status: 204 });
    assert.strictEqual(withInterruptionAwareBody(res), res);
  });

  test("onInterrupt 抛错不影响流", async () => {
    const out = withInterruptionAwareBody(sseResponse(contentFrame("hi") + errorFrame(INTERRUPT_MSG)), () => {
      throw new Error("log boom");
    });
    assert.match(await out.text(), /SCNet stream ended before completion/);
  });

  test("中断文案大小写与 has been 变体都识别", async () => {
    for (const msg of ["response stream interrupted", "Response Stream Has Been Interrupted", "response stream was interrupted"]) {
      const out = withInterruptionAwareBody(sseResponse(contentFrame("hi") + errorFrame(msg)));
      assert.match(await out.text(), /SCNet stream ended before completion/);
    }
  });
});

// ============================================================
describe("createScnetFetch", () => {
  test("非 chat 路径直接 400 且不调用上游", async () => {
    const fetchImpl = recordingFetch(() => {
      throw new Error("不应调用上游");
    });
    const out = await createScnetFetch({ fetchImpl, key: "sk-test" })(`${BASE}/models`, { method: "GET" });
    assert.equal(out.status, 400);
    assert.equal((await out.json()).error.message, "SCNet 仅支持 Chat Completions 请求");
    assert.equal(fetchImpl.calls.length, 0);
  });

  test("注入 Bearer 并剥掉 cookie/x-api-key/x-goog-api-key/content-length", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ ok: true }));
    await createScnetFetch({ fetchImpl, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      headers: {
        Cookie: "jsessionid=abc",
        "x-api-key": "k",
        "x-goog-api-key": "g",
        "content-length": "5",
        accept: "application/json",
      },
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    const headers = fetchImpl.calls[0].init.headers;
    assert.equal(headers.get("authorization"), "Bearer sk-test");
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("x-api-key"), null);
    assert.equal(headers.get("x-goog-api-key"), null);
    assert.equal(headers.get("content-length"), null);
    assert.equal(headers.get("accept"), "application/json");
    assert.equal(fetchImpl.calls[0].init.redirect, "error");
  });

  test("请求体改写与 effort 头端到端生效", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ ok: true }));
    await createScnetFetch({ fetchImpl, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      headers: { "x-magpie-effort": "medium" },
      body: JSON.stringify({ model: "SCNet-Max", max_completion_tokens: 5 }),
    });
    const sent = JSON.parse(fetchImpl.calls[0].init.body);
    assert.equal(sent.max_tokens, 5);
    assert.equal("max_completion_tokens" in sent, false);
    assert.equal(sent.reasoning_effort, "medium");
    assert.equal(fetchImpl.calls[0].init.headers.get("x-magpie-effort"), null);
  });

  test("Request 输入：保留 method/body/headers/signal 并改写", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ ok: true }));
    const req = new Request(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "a=b" },
      body: JSON.stringify({ model: "SCNet-Max", max_completion_tokens: 7 }),
    });
    await createScnetFetch({ fetchImpl, key: "sk-test" })(req);
    const init = fetchImpl.calls[0].init;
    assert.equal(init.method, "POST");
    assert.equal(init.signal, req.signal);
    assert.equal(init.headers.get("cookie"), null);
    assert.equal(init.headers.get("authorization"), "Bearer sk-test");
    assert.equal(JSON.parse(init.body).max_tokens, 7);
  });

  test("init 优先于 Request 的 headers/body/signal", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ ok: true }));
    const ac = new AbortController();
    const req = new Request(CHAT_URL, {
      method: "POST",
      headers: { "x-from": "request" },
      body: JSON.stringify({ model: "from-request" }),
    });
    const initBody = JSON.stringify({ model: "from-init" });
    await createScnetFetch({ fetchImpl, key: "sk-test" })(req, {
      headers: { "x-from": "init" },
      body: initBody,
      signal: ac.signal,
    });
    const sent = fetchImpl.calls[0].init;
    assert.equal(sent.headers.get("x-from"), "init");
    assert.equal(sent.body, initBody);
    assert.equal(sent.signal, ac.signal);
  });

  test("URL 对象输入可正常转发", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ ok: true }));
    const out = await createScnetFetch({ fetchImpl, key: "sk-test" })(new URL(CHAT_URL), {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.equal(out.status, 200);
    assert.equal(String(fetchImpl.calls[0].input), CHAT_URL);
  });

  test("SCNet-Max 402 配额失败映射 429 + SCNET_FREE_CREDIT_EMPTY", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { code: "QUOTA_EXCEEDED", message: "quota exceeded" } }, 402));
    const out = await createScnetFetch({ fetchImpl, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "scnet-max" }),
    });
    assert.equal(out.status, 429);
    const body = await out.json();
    assert.equal(body.error.type, "insufficient_quota");
    assert.equal(body.error.code, FREE_CREDIT_EMPTY_CODE);
    assert.equal(body.error.message, EMPTY_QUOTA_MESSAGE);
  });

  test("SCNet-Max 裸 402（非 JSON 体）也按配额映射", async () => {
    const fetchImpl = recordingFetch(() => new Response("payment required", { status: 402, headers: { "content-type": "text/plain" } }));
    const out = await createScnetFetch({ fetchImpl, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.equal(out.status, 429);
    assert.equal((await out.json()).error.code, FREE_CREDIT_EMPTY_CODE);
  });

  test("配额映射会取消原始响应体（有界读取超大错误体）", async () => {
    let cancelled = false;
    const big = JSON.stringify({ error: { code: "QUOTA_EXCEEDED", message: "x".repeat(200 * 1024) } });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big)); // 不 close，保持可取消
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = recordingFetch(() => new Response(stream, { status: 402, headers: { "content-type": "application/json" } }));
    const out = await createScnetFetch({ fetchImpl, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.equal(out.status, 429);
    assert.equal(cancelled, true);
  });

  test("其它模型的 402 同样映射 429（额度包按模型发放）", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { message: "Insufficient Balance" } }, 402));
    const out = await createScnetFetch({ fetchImpl, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.4" }),
    });
    assert.equal(out.status, 429);
    const body = await out.json();
    assert.equal(body.error.type, "insufficient_quota");
    assert.equal(body.error.code, FREE_CREDIT_EMPTY_CODE);
    assert.equal(body.error.message, EMPTY_QUOTA_MESSAGE);
  });

  test("无 model 字段的 402 也按配额映射", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { code: "QUOTA_EXCEEDED" } }, 402));
    const out = await createScnetFetch({ fetchImpl, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(out.status, 429);
    assert.equal((await out.json()).error.code, FREE_CREDIT_EMPTY_CODE);
  });

  test("SCNet-Max 401 不做配额映射", async () => {
    const original = jsonResponse({ error: { code: "QUOTA_EXCEEDED" } }, 401);
    const out = await createScnetFetch({ fetchImpl: recordingFetch(original), key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.strictEqual(out, original);
    assert.equal(out.status, 401);
  });

  test("SCNet-Max 400 非配额错误原样返回", async () => {
    const original = jsonResponse({ error: { type: "invalid_request_error", code: "10001", message: "bad" } }, 400);
    const out = await createScnetFetch({ fetchImpl: recordingFetch(original), key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.strictEqual(out, original);
  });

  test("SCNet-Max 5xx 抖动经 retryFetch 归一为 api_error", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { type: "invalid_request_error", message: "boom" } }, 500));
    const out = await createScnetFetch({ fetchImpl, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.equal(out.status, 500);
    assert.equal((await out.json()).error.type, "api_error");
  });

  test("10013 端到端只自愈一次", async () => {
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { code: "10013", message: "bad (request_id: r9)" } }, 400));
    const scnet = createScnetFetch({ fetchImpl, key: "sk-test" });
    const body = JSON.stringify({ model: "SCNet-Max", messages: [] });
    assert.equal((await scnet(CHAT_URL, { method: "POST", body })).status, 500);
    assert.equal((await scnet(CHAT_URL, { method: "POST", body })).status, 400);
  });

  test("2xx SSE 中断端到端改写，正常流逐字节不变", async () => {
    const interrupted = recordingFetch(() => sseResponse(contentFrame("hi") + errorFrame(INTERRUPT_MSG)));
    const out1 = await createScnetFetch({ fetchImpl: interrupted, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.match(await out1.text(), /SCNet stream ended before completion/);

    const normalText = contentFrame("hi") + finishFrame + doneFrame;
    const normal = recordingFetch(() => sseResponse(normalText));
    const out2 = await createScnetFetch({ fetchImpl: normal, key: "sk-test" })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.equal(await out2.text(), normalText);
  });

  test("onLog 收到归一与中断事件", async () => {
    const logs = [];
    const onLog = (level, message) => logs.push(`${level}:${message}`);
    const fetchImpl = recordingFetch(() => jsonResponse({ error: { type: "invalid_request_error", message: "x" } }, 503));
    await createScnetFetch({ fetchImpl, key: "sk-test", onLog })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    assert.ok(logs.some((line) => line.includes("归一")));

    const sseFetch = recordingFetch(() => sseResponse(contentFrame("hi") + errorFrame(INTERRUPT_MSG)));
    const out = await createScnetFetch({ fetchImpl: sseFetch, key: "sk-test", onLog })(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "SCNet-Max" }),
    });
    await out.text();
    assert.ok(logs.some((line) => line.includes("中断")));
  });

  test("缺少 fetch 实现时构造即抛错", () => {
    assert.throws(() => createScnetFetch({ fetchImpl: null, key: "sk-test" }), /fetch/);
  });
});
