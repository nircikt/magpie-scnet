// catalog 模块单测：全部离线，客户端目录走临时目录，网关走注入的 fetch 桩。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildProviderModels,
  buildStaticModels,
  fetchGatewayModelIds,
  freeIdsFromCredits,
  listLiveMetas,
  loadMetaList,
  mergeWithGateway,
  metaFromClient,
} from "../src/catalog.mjs";
import { BUILTIN_MODELS } from "../src/catalog-data.mjs";
import { BASE, DEFAULT_MODEL_ID } from "../src/constants.mjs";

/** 建一个临时 agent 目录；给了 models 就写 models.json。 */
function agentDir(t, models) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scnet-catalog-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (models !== undefined) {
    const document = { providers: { scnet: { models } } };
    fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify(document), "utf8");
  }
  return dir;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const META_KEYS = [
  "context",
  "free",
  "id",
  "input",
  "name",
  "output",
  "reasoning",
  "toolCalling",
];

test("metaFromClient：白名单映射，丢弃多余字段", () => {
  const meta = metaFromClient({
    id: "  GLM-5.4  ",
    name: "GLM 5.4",
    input: ["text", "image"],
    contextWindow: 1048576,
    maxTokens: 131072,
    toolCalling: true,
    thinkingMode: "levels",
    reasoning: true,
    priceLabel: "free",
    secret: "drop-me",
    extra: { nested: true },
  });
  assert.deepEqual(Object.keys(meta).sort(), [
    "context",
    "free",
    "id",
    "input",
    "name",
    "output",
    "reasoning",
    "thinkingMode",
    "toolCalling",
  ]);
  assert.equal(meta.id, "GLM-5.4");
  assert.equal(meta.name, "GLM 5.4");
  assert.deepEqual(meta.input, ["text", "image"]);
  assert.equal(meta.context, 1048576);
  assert.equal(meta.output, 131072);
  assert.equal(meta.toolCalling, true);
  assert.equal(meta.thinkingMode, "levels");
  assert.equal(meta.reasoning, true);
  assert.equal(meta.free, true);
});

test("metaFromClient：非法条目返回 null", () => {
  assert.equal(metaFromClient(null), null);
  assert.equal(metaFromClient(undefined), null);
  assert.equal(metaFromClient("GLM-5.4"), null);
  assert.equal(metaFromClient([]), null);
  assert.equal(metaFromClient({}), null);
  assert.equal(metaFromClient({ id: "   " }), null);
  assert.equal(metaFromClient({ id: 42 }), null);
});

test("metaFromClient：输入模态过滤去重，缺省为 text", () => {
  assert.deepEqual(metaFromClient({ id: "a", input: ["image", "image", "text", "audio"] }).input, [
    "image",
    "text",
  ]);
  assert.deepEqual(metaFromClient({ id: "a", input: ["audio", "pdf"] }).input, ["text"]);
  assert.deepEqual(metaFromClient({ id: "a" }).input, ["text"]);
  assert.deepEqual(metaFromClient({ id: "a", input: "image" }).input, ["image"]);
});

test("metaFromClient：数值拒绝布尔与空白串，接受数字字符串", () => {
  const rejected = metaFromClient({ id: "a", contextWindow: true, maxTokens: "   " });
  assert.equal(rejected.context, 0);
  assert.equal(rejected.output, 0);
  assert.equal(metaFromClient({ id: "a", contextWindow: [1], maxTokens: { n: 1 } }).context, 0);
  assert.equal(metaFromClient({ id: "a", contextWindow: " 64000 ", maxTokens: "4096" }).context, 64000);
  assert.equal(metaFromClient({ id: "a", contextWindow: " 64000 ", maxTokens: "4096" }).output, 4096);
  assert.equal(metaFromClient({ id: "a", contextWindow: -1, maxTokens: 0 }).context, 0);
});

test("metaFromClient：free 只在 priceLabel 为 free 时成立", () => {
  assert.equal(metaFromClient({ id: "a", priceLabel: "free" }).free, true);
  assert.equal(metaFromClient({ id: "a", priceLabel: "paid" }).free, false);
  assert.equal(metaFromClient({ id: "a" }).free, false);
});

test("loadMetaList：没有客户端目录时给出内置模型，默认模型排第一", (t) => {
  const dir = agentDir(t);
  const metas = loadMetaList({ SCNET_AGENT_DIR: dir });
  assert.equal(BUILTIN_MODELS.length, 30);
  assert.equal(metas.length, BUILTIN_MODELS.length);
  assert.equal(metas[0].id, DEFAULT_MODEL_ID);
  for (const meta of metas) {
    assert.deepEqual(Object.keys(meta).sort(), META_KEYS);
    assert.equal(typeof meta.name, "string");
    assert.ok(meta.name.length > 0);
    assert.ok(Array.isArray(meta.input) && meta.input.length > 0);
    assert.ok(meta.input.every((item) => item === "text" || item === "image"));
    assert.equal(meta.toolCalling, true);
    assert.ok(meta.context > 0 && meta.output > 0);
  }
  const max = metas[0];
  assert.equal(max.free, true);
  assert.equal(max.reasoning, true);
  assert.deepEqual(max.input, ["text", "image"]);
});

test("loadMetaList：客户端目录缺失时仍用内置模型", (t) => {
  const dir = agentDir(t);
  const missing = path.join(dir, "not-there");
  const metas = loadMetaList({ SCNET_AGENT_DIR: missing });
  assert.equal(metas.length, BUILTIN_MODELS.length);
  assert.equal(metas[0].id, DEFAULT_MODEL_ID);
});

test("loadMetaList：客户端同 id 覆盖并补 name，多出的 id 追加，默认模型仍第一", (t) => {
  const dir = agentDir(t, [
    {
      id: "SCNet-Max",
      name: "SCNet-Max 客户端版",
      input: ["text", "image"],
      contextWindow: 200000,
      maxTokens: 8000,
      toolCalling: true,
      thinkingMode: "levels",
      reasoning: false,
      priceLabel: "free",
    },
    {
      id: "Brand-New-1",
      name: "新上架模型",
      input: ["text"],
      contextWindow: 64000,
      maxTokens: 4096,
      toolCalling: true,
      reasoning: true,
      priceLabel: "paid",
    },
  ]);
  const metas = loadMetaList({ SCNET_AGENT_DIR: dir });
  assert.equal(metas.length, BUILTIN_MODELS.length + 1);
  assert.equal(metas[0].id, DEFAULT_MODEL_ID);
  assert.equal(metas[0].name, "SCNet-Max 客户端版");
  assert.equal(metas[0].context, 200000);
  assert.equal(metas[0].output, 8000);
  assert.equal(metas[0].reasoning, true, "thinkingMode=levels 视为支持思考档位");
  assert.equal(metas[0].free, true);

  const added = metas.find((meta) => meta.id === "Brand-New-1");
  assert.ok(added);
  assert.equal(added.name, "新上架模型");
  assert.equal(added.context, 64000);
  assert.equal(added.output, 4096);
  assert.equal(added.toolCalling, true);
  assert.equal(added.reasoning, true);
  assert.equal(added.free, false);
  assert.equal(metas.at(-1).id, "Brand-New-1");
});

test("loadMetaList：客户端缺字段不会抹掉内置已知能力", (t) => {
  const dir = agentDir(t, [{ id: "SCNet-Max", name: "只改了名字" }]);
  const metas = loadMetaList({ SCNET_AGENT_DIR: dir });
  const max = metas[0];
  assert.equal(max.name, "只改了名字");
  assert.equal(max.free, true, "客户端没写 priceLabel 不应把免费标掉");
  assert.equal(max.reasoning, true);
  assert.equal(max.toolCalling, true);
  assert.equal(max.context, 1048576);
  assert.equal(max.output, 131072);
});

test("loadMetaList：客户端 id 大小写不同也按同一条处理", (t) => {
  const dir = agentDir(t, [{ id: "scnet-max", name: "小写 id" }]);
  const metas = loadMetaList({ SCNET_AGENT_DIR: dir });
  assert.equal(metas.length, BUILTIN_MODELS.length);
  assert.equal(metas[0].id, DEFAULT_MODEL_ID);
  assert.equal(metas[0].name, "小写 id");
});

test("buildStaticModels：limit 只在两个上限都已知时写，free 才带 tag", () => {
  const models = buildStaticModels([
    {
      id: "SCNet-Max",
      name: "SCNet-Max",
      input: ["text", "image"],
      context: 1048576,
      output: 131072,
      toolCalling: true,
      reasoning: true,
      free: true,
    },
    {
      id: "Unknown-1",
      name: "Unknown-1",
      input: ["text"],
      context: 0,
      output: 0,
      toolCalling: false,
      reasoning: false,
      free: false,
    },
    {
      id: "Half-1",
      name: "Half-1",
      input: ["text"],
      context: 1000,
      output: 0,
      toolCalling: false,
      reasoning: false,
      free: false,
    },
  ]);

  assert.deepEqual(models["SCNet-Max"], {
    id: "SCNet-Max",
    name: "SCNet-Max",
    limit: { context: 1048576, output: 131072 },
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    reasoning: true,
    free: true,
    tag: "FREE",
  });
  assert.deepEqual(models["Unknown-1"], {
    id: "Unknown-1",
    name: "Unknown-1",
    tool_call: false,
    modalities: { input: ["text"], output: ["text"] },
    reasoning: false,
  });
  assert.equal("limit" in models["Half-1"], false);
  assert.equal("free" in models["Half-1"], false);
  assert.equal("tag" in models["Half-1"], false);
  assert.equal("toolcall" in models["SCNet-Max"], false, "静态 config 用 tool_call");
});

test("buildStaticModels：空输入给空对象，缺 id 的条目跳过", () => {
  assert.deepEqual(buildStaticModels([]), {});
  assert.deepEqual(buildStaticModels(undefined), {});
  assert.deepEqual(buildStaticModels([{ name: "没有 id" }]), {});
});

test("fetchGatewayModelIds：GET /models 带 Bearer，解析 data 数组并去重", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({
      data: [{ id: "SCNet-Max" }, { id: "GLM-5.4" }, { id: "scnet-max" }, { id: "" }, null, { id: 5 }],
    });
  };
  const result = await fetchGatewayModelIds({ apiKey: "sk-test", fetchImpl });
  assert.deepEqual(result, { ok: true, ids: ["SCNet-Max", "GLM-5.4"] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE}/models`);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.authorization, "Bearer sk-test");
  assert.ok(calls[0].init.signal, "必须带超时信号");
});

test("fetchGatewayModelIds：顶层数组与字符串行也接受", async () => {
  const fetchImpl = async () => jsonResponse(["A", "B", "A"]);
  assert.deepEqual(await fetchGatewayModelIds({ apiKey: "sk-test", fetchImpl }), {
    ok: true,
    ids: ["A", "B"],
  });
});

test("fetchGatewayModelIds：HTTP 失败、空列表、缺 key、网络异常都返回 ok:false", async () => {
  const unauthorized = await fetchGatewayModelIds({
    apiKey: "sk-test",
    fetchImpl: async () => jsonResponse({ error: "nope" }, 401),
  });
  assert.equal(unauthorized.ok, false);
  assert.match(unauthorized.error, /401/);

  const empty = await fetchGatewayModelIds({
    apiKey: "sk-test",
    fetchImpl: async () => jsonResponse({ data: [] }),
  });
  assert.equal(empty.ok, false);
  assert.ok(empty.error.length > 0);

  let called = 0;
  const noKey = await fetchGatewayModelIds({
    apiKey: "   ",
    fetchImpl: async () => {
      called += 1;
      return jsonResponse({ data: [{ id: "x" }] });
    },
  });
  assert.equal(noKey.ok, false);
  assert.equal(called, 0, "没有 key 不应发请求");

  const broken = await fetchGatewayModelIds({
    apiKey: "sk-test",
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED");
    },
  });
  assert.equal(broken.ok, false);
  assert.match(broken.error, /ECONNREFUSED/);
});

test("fetchGatewayModelIds：超时后返回 ok:false", async () => {
  const hanging = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  const result = await fetchGatewayModelIds({ apiKey: "sk-test", fetchImpl: hanging, timeoutMs: 20 });
  assert.equal(result.ok, false);
  assert.match(result.error, /abort/i);
});

test("mergeWithGateway：只留网关 id，默认模型排第一，缺元数据的 id 不编造能力", () => {
  const metas = [
    { id: "SCNet-Max", name: "SCNet-Max", input: ["text", "image"], context: 1048576, output: 131072, toolCalling: true, reasoning: true, free: true },
    { id: "GLM-5.4", name: "GLM-5.4", input: ["text", "image"], context: 1048576, output: 131072, toolCalling: true, reasoning: false, free: false },
  ];
  const merged = mergeWithGateway(metas, ["GLM-5.4", "Mystery-9", "SCNet-Max", "glm-5.4"]);
  assert.deepEqual(merged.map((meta) => meta.id), ["SCNet-Max", "GLM-5.4", "Mystery-9"]);
  assert.equal(merged[0].context, 1048576, "已知模型保留元数据");
  assert.equal(merged[1].free, false);
  assert.deepEqual(merged[2], {
    id: "Mystery-9",
    name: "Mystery-9",
    input: ["text"],
    context: 0,
    output: 0,
    toolCalling: false,
    reasoning: false,
    free: false,
  });
  assert.equal(merged[0].free, true);
});

test("mergeWithGateway：ids 为空或失败时返回本地列表，默认模型排第一", () => {
  const metas = [
    { id: "GLM-5.4", name: "GLM-5.4", input: ["text"], context: 1, output: 1, toolCalling: true, reasoning: false, free: false },
    { id: "SCNet-Max", name: "SCNet-Max", input: ["text"], context: 1, output: 1, toolCalling: true, reasoning: true, free: true },
  ];
  for (const ids of [[], undefined, null, { ok: false, error: "HTTP 500" }]) {
    const merged = mergeWithGateway(metas, ids);
    assert.deepEqual(merged.map((meta) => meta.id), ["SCNet-Max", "GLM-5.4"]);
    assert.equal(merged.length, 2);
  }
  assert.deepEqual(mergeWithGateway(metas, { ok: true, ids: ["GLM-5.4"] }).map((m) => m.id), ["GLM-5.4"]);
});

test("freeIdsFromCredits：只收余额大于 0 的模型，小写去重", () => {
  const ids = freeIdsFromCredits({
    activeList: [
      { model: "SCNet-Max", balance: 3000 },
      { model: "scnet-max", balance: "100" },
      { model: "GLM-5.4", balance: 0 },
      { model: "Qwen4-Max", balance: -5 },
      { model: "Kimi-K3", balance: "0" },
      { model: "", balance: 10 },
      { balance: 10 },
      null,
    ],
  });
  assert.ok(ids instanceof Set);
  assert.deepEqual([...ids].sort(), ["scnet-max"]);
  assert.equal(freeIdsFromCredits(undefined).size, 0);
  assert.equal(freeIdsFromCredits({ activeList: "nope" }).size, 0);
});

test("buildProviderModels：capabilities 五类模态布尔，顶层用 toolcall 拼写", () => {
  const models = buildProviderModels([
    {
      id: "SCNet-Max",
      name: "SCNet-Max",
      input: ["text", "image"],
      context: 1048576,
      output: 131072,
      toolCalling: true,
      reasoning: true,
      free: true,
    },
  ]);
  const model = models["SCNet-Max"];
  assert.equal(model.id, "SCNet-Max");
  assert.equal(model.name, "SCNet-Max");
  assert.deepEqual(model.api, { id: "SCNet-Max", url: BASE, npm: "@ai-sdk/openai-compatible" });
  assert.deepEqual(model.limit, { context: 1048576, output: 131072 });
  assert.equal(model.free, true);
  assert.equal(model.tag, "FREE");
  assert.deepEqual(Object.keys(model.variants), ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(model.capabilities, {
    reasoning: true,
    attachment: false,
    toolcall: true,
    input: { text: true, image: true, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  });
  assert.equal("tool_call" in model, false, "动态 provider.models 不写 tool_call");
  assert.equal("toolcall" in model, false, "顶层不写 toolcall，能力在 capabilities 里");
});

test("buildProviderModels：free 来自 meta 或额度集合（大小写不敏感）", () => {
  const metas = [
    { id: "SCNet-Max", name: "SCNet-Max", input: ["text"], context: 10, output: 10, toolCalling: true, reasoning: false, free: true },
    { id: "GLM-5.4", name: "GLM-5.4", input: ["text"], context: 10, output: 10, toolCalling: true, reasoning: false, free: false },
    { id: "Qwen4-Max", name: "Qwen4-Max", input: ["text"], context: 10, output: 10, toolCalling: true, reasoning: false, free: false },
  ];
  const models = buildProviderModels(metas, { freeIds: new Set(["glm-5.4"]) });
  assert.equal(models["SCNet-Max"].free, true);
  assert.equal(models["SCNet-Max"].tag, "FREE");
  assert.equal(models["GLM-5.4"].free, true);
  assert.equal(models["GLM-5.4"].tag, "FREE");
  assert.equal(models["Qwen4-Max"].free, false);
  assert.equal("tag" in models["Qwen4-Max"], false);
});

test("buildProviderModels：未知模型不编造上限、工具与推理能力", () => {
  const models = buildProviderModels([
    { id: "Mystery-9", name: "Mystery-9", input: ["text"], context: 0, output: 0, toolCalling: false, reasoning: false, free: false },
  ]);
  const model = models["Mystery-9"];
  assert.equal("limit" in model, false);
  assert.equal("variants" in model, false);
  assert.equal(model.capabilities.toolcall, false);
  assert.equal(model.capabilities.reasoning, false);
  assert.equal(model.capabilities.input.image, false);
  assert.equal(model.capabilities.input.text, true);
});

test("buildProviderModels：configured 的 name/api/limit/variants 优先，capabilities 仍重算", () => {
  const metas = [
    { id: "SCNet-Max", name: "SCNet-Max", input: ["text", "image"], context: 1048576, output: 131072, toolCalling: true, reasoning: true, free: true },
  ];
  const configured = {
    "SCNet-Max": {
      name: "自定义名称",
      api: { id: "SCNet-Max", url: "https://gateway.example/v1", npm: "@ai-sdk/openai-compatible" },
      limit: { context: 123, output: 45 },
      variants: { high: {} },
      capabilities: { reasoning: false, toolcall: false, input: { text: true } },
    },
  };
  const model = buildProviderModels(metas, { configured })["SCNet-Max"];
  assert.equal(model.name, "自定义名称");
  assert.equal(model.api.url, "https://gateway.example/v1");
  assert.deepEqual(model.limit, { context: 123, output: 45 });
  assert.deepEqual(model.variants, { high: {} });
  assert.deepEqual(model.capabilities, {
    reasoning: true,
    attachment: false,
    toolcall: true,
    input: { text: true, image: true, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  });
});

test("buildProviderModels：空输入给空对象，缺 id 的条目跳过", () => {
  assert.deepEqual(buildProviderModels([]), {});
  assert.deepEqual(buildProviderModels(undefined), {});
  assert.deepEqual(buildProviderModels([{ name: "没有 id" }]), {});
});

test("listLiveMetas：没有 API Key 时只给本地目录，不发请求", async (t) => {
  const dir = agentDir(t);
  let called = 0;
  const result = await listLiveMetas("", {
    env: { SCNET_AGENT_DIR: dir },
    fetchImpl: async () => {
      called += 1;
      return jsonResponse({ data: [{ id: "SCNet-Max" }] });
    },
  });
  assert.equal(called, 0);
  assert.equal(result.gateway.ok, false);
  assert.equal(result.metas.length, BUILTIN_MODELS.length);
  assert.equal(result.metas[0].id, DEFAULT_MODEL_ID);
});

test("listLiveMetas：有 API Key 时按网关列表裁剪", async (t) => {
  const dir = agentDir(t);
  const result = await listLiveMetas("sk-test", {
    env: { SCNET_AGENT_DIR: dir },
    fetchImpl: async () => jsonResponse({ data: [{ id: "GLM-5.4" }, { id: "Mystery-9" }] }),
  });
  assert.equal(result.gateway.ok, true);
  assert.deepEqual(result.gateway.ids, ["GLM-5.4", "Mystery-9"]);
  assert.deepEqual(result.metas.map((meta) => meta.id), ["GLM-5.4", "Mystery-9"]);
  assert.equal(result.metas[0].context, 1048576);
  assert.equal(result.metas[1].context, 0);
  assert.equal(result.metas[1].toolCalling, false);
});

test("listLiveMetas：网关失败时退回本地目录", async (t) => {
  const dir = agentDir(t);
  const result = await listLiveMetas("sk-test", {
    env: { SCNET_AGENT_DIR: dir },
    fetchImpl: async () => jsonResponse({ error: "boom" }, 500),
  });
  assert.equal(result.gateway.ok, false);
  assert.match(result.gateway.error, /500/);
  assert.equal(result.metas.length, BUILTIN_MODELS.length);
  assert.equal(result.metas[0].id, DEFAULT_MODEL_ID);
});
