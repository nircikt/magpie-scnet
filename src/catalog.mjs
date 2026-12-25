// 模型目录：内置元数据、本机客户端目录与网关实时列表，合成 Magpie 需要的两种模型形状。
// 静态 config 用 tool_call + modalities；动态 provider.models 用 toolcall + 五类模态布尔。

import { BASE, DEFAULT_MODEL_ID, THINKING_LEVEL_MAP } from "./constants.mjs";
import { BUILTIN_MODELS } from "./catalog-data.mjs";
import { readClientCatalog } from "./client.mjs";

const CHAT_NPM = "@ai-sdk/openai-compatible";
const GATEWAY_TIMEOUT_MS = 8_000;
/** 平台只认这两种输入模态；其余一律丢弃。 */
const INPUT_MODALITIES = ["text", "image"];
const THINKING_LEVELS = Object.keys(THINKING_LEVEL_MAP);

/** 字符串字段：非字符串一律当空。 */
function textOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** 数值字段：接受数字或数字字符串，布尔/数组/对象/空白串一律 0。 */
function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** 上下文/输出上限：只留正整数，0 表示未知。 */
function positiveInt(value) {
  const parsed = finiteNumber(value);
  return parsed > 0 ? Math.trunc(parsed) : 0;
}

/** 输入模态：只保留 text/image 并去重。 */
function inputList(value) {
  const source = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const out = [];
  for (const item of source) {
    const name = textOf(item).toLowerCase();
    if (INPUT_MODALITIES.includes(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

/** 没有任何元数据时的最小条目：不猜上限、不猜能力。 */
function minimalMeta(id) {
  return {
    id,
    name: id,
    input: ["text"],
    context: 0,
    output: 0,
    toolCalling: false,
    reasoning: false,
    free: false,
  };
}

/** 把默认模型挪到最前，其余保持原顺序。 */
function preferDefault(list) {
  const wanted = DEFAULT_MODEL_ID.toLowerCase();
  const head = list.filter((meta) => String(meta?.id ?? "").toLowerCase() === wanted);
  const rest = list.filter((meta) => String(meta?.id ?? "").toLowerCase() !== wanted);
  return [...head, ...rest];
}

/**
 * 客户端目录条目 → 内部元数据。
 * 只保留白名单字段；id 缺失或不是对象时返回 null。
 */
export function metaFromClient(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = textOf(raw.id);
  if (!id) return null;
  const input = inputList(raw.input);
  const thinkingMode = textOf(raw.thinkingMode);
  return {
    id,
    name: textOf(raw.name) || id,
    input: input.length ? input : ["text"],
    context: positiveInt(raw.contextWindow) || positiveInt(raw.context),
    output: positiveInt(raw.maxTokens) || positiveInt(raw.output),
    toolCalling: raw.toolCalling === true,
    thinkingMode,
    reasoning: raw.reasoning === true,
    free: textOf(raw.priceLabel).toLowerCase() === "free",
  };
}

/** 内置条目 → 内部元数据（内置表用 image 布尔而不是 input 数组）。 */
function builtinMeta(entry) {
  const id = textOf(entry?.id);
  if (!id) return null;
  return {
    id,
    name: id,
    input: entry.image === true ? ["text", "image"] : ["text"],
    context: positiveInt(entry.context),
    output: positiveInt(entry.output),
    // 内置表只收平台已上架的对话模型，工具参数透传是已知能力。
    toolCalling: true,
    reasoning: entry.reasoning === true,
    free: entry.free === true,
  };
}

/**
 * 用客户端元数据覆盖内置元数据。
 * 客户端目录里缺失的字段会以 false/空值出现，所以布尔能力只做升级（true 优先），
 * 数值与文本只在客户端给了有效值时才覆盖，避免把内置已知规格抹成 0。
 */
function overlayMeta(base, extra) {
  const out = { ...base };
  if (extra.name) out.name = extra.name;
  if (extra.input?.length) out.input = extra.input;
  if (extra.context > 0) out.context = extra.context;
  if (extra.output > 0) out.output = extra.output;
  if (extra.toolCalling === true) out.toolCalling = true;
  if (extra.reasoning === true || extra.thinkingMode === "levels") out.reasoning = true;
  if (extra.free === true) out.free = true;
  return out;
}

/**
 * 内置目录 + 本机客户端目录。内置顺序为基，客户端同 id 覆盖并补 name，
 * 客户端多出的 id 追加在后面；默认模型排第一。
 */
export function loadMetaList(env = process.env) {
  const byKey = new Map();
  const order = [];
  const remember = (meta) => {
    const key = meta.id.toLowerCase();
    if (byKey.has(key)) return;
    byKey.set(key, meta);
    order.push(key);
  };

  for (const entry of Array.isArray(BUILTIN_MODELS) ? BUILTIN_MODELS : []) {
    const meta = builtinMeta(entry);
    if (meta) remember(meta);
  }

  let clientRows = [];
  try {
    const catalog = readClientCatalog(env);
    clientRows = Array.isArray(catalog?.models) ? catalog.models : [];
  } catch {
    clientRows = [];
  }

  for (const raw of clientRows) {
    const extra = metaFromClient(raw);
    if (!extra) continue;
    const key = extra.id.toLowerCase();
    const base = byKey.get(key);
    if (base) byKey.set(key, overlayMeta(base, extra));
    else remember(overlayMeta(minimalMeta(extra.id), extra));
  }

  const metas = order.map((key) => {
    const meta = byKey.get(key);
    return {
      id: meta.id,
      name: meta.name || meta.id,
      input: meta.input?.length ? [...meta.input] : ["text"],
      context: meta.context,
      output: meta.output,
      toolCalling: meta.toolCalling === true,
      reasoning: meta.reasoning === true,
      free: meta.free === true,
    };
  });

  // 内置表也拿不到时才兜底默认模型，保证 config 永远有模型可显示。
  if (!metas.length) metas.push(minimalMeta(DEFAULT_MODEL_ID));
  return preferDefault(metas);
}

/**
 * 静态 config.models：tool_call + modalities 形态。
 * limit 只在上下文与输出上限都已知时写；free 才带 tag。
 */
export function buildStaticModels(metas) {
  const out = {};
  for (const meta of Array.isArray(metas) ? metas : []) {
    const id = textOf(meta?.id);
    if (!id) continue;
    const context = positiveInt(meta.context);
    const output = positiveInt(meta.output);
    const input = inputList(meta.input);
    const free = meta.free === true;
    out[id] = {
      id,
      name: textOf(meta.name) || id,
      ...(context > 0 && output > 0 ? { limit: { context, output } } : {}),
      tool_call: meta.toolCalling === true,
      modalities: { input: input.length ? input : ["text"], output: ["text"] },
      reasoning: meta.reasoning === true,
      ...(free ? { free: true, tag: "FREE" } : {}),
    };
  }
  return out;
}

/**
 * 查网关实时模型列表（GET /models）。
 * 任何失败都只返回 { ok:false, error }，不抛异常：目录校验失败不该拖垮本地目录。
 */
export async function fetchGatewayModelIds({
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = GATEWAY_TIMEOUT_MS,
  signal,
} = {}) {
  const key = textOf(apiKey);
  if (!key) return { ok: false, error: "缺少 API Key" };
  const budget = finiteNumber(timeoutMs) > 0 ? finiteNumber(timeoutMs) : GATEWAY_TIMEOUT_MS;
  const timer = AbortSignal.timeout(budget);
  const composed = signal ? AbortSignal.any([signal, timer]) : timer;
  try {
    const response = await fetchImpl(`${BASE}/models`, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: composed,
    });
    if (!response?.ok) return { ok: false, error: `HTTP ${response?.status ?? 0}` };
    const body = await response.json();
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    const ids = [];
    const seen = new Set();
    for (const row of rows) {
      const id = textOf(typeof row === "string" ? row : row?.id);
      if (!id) continue;
      const lower = id.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      ids.push(id);
    }
    if (!ids.length) return { ok: false, error: "网关返回的模型列表为空" };
    return { ok: true, ids };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 从 ids 参数里取出网关 id 列表（接受数组或 fetchGatewayModelIds 的返回值）。 */
function gatewayIdsOf(ids) {
  if (Array.isArray(ids)) return ids;
  if (ids && typeof ids === "object" && ids.ok === true && Array.isArray(ids.ids)) return ids.ids;
  return [];
}

/**
 * 用网关 id 列表裁剪本地元数据。
 * 拿到 ids：只留网关有的模型，顺序同网关；缺元数据的 id 生成最小条目（不编造上限与能力）。
 * 没拿到 ids：原样返回本地列表，默认模型排第一。
 */
export function mergeWithGateway(metas, ids) {
  const list = Array.isArray(metas) ? metas : [];
  const incoming = [];
  const seen = new Set();
  for (const raw of gatewayIdsOf(ids)) {
    const id = textOf(typeof raw === "string" ? raw : raw?.id);
    if (!id) continue;
    const lower = id.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    incoming.push(id);
  }
  if (!incoming.length) return preferDefault(list.map((meta) => ({ ...meta })));

  const byKey = new Map(list.map((meta) => [String(meta?.id ?? "").toLowerCase(), meta]));
  const merged = incoming.map((id) => {
    const known = byKey.get(id.toLowerCase());
    // 以网关的写法为准（上游只认它给的 id），元数据从本地补。
    return known ? { ...known, id } : minimalMeta(id);
  });
  // 默认模型必须排在最前：宿主只展示前若干个模型，不能把 SCNet-Max 挤到列表后面。
  return preferDefault(merged);
}

/** 额度列表里余额大于 0 的模型（小写）集合。 */
export function freeIdsFromCredits(credits) {
  const out = new Set();
  const rows = Array.isArray(credits?.activeList) ? credits.activeList : [];
  for (const row of rows) {
    const model = textOf(row?.model);
    if (!model) continue;
    if (finiteNumber(row?.balance) > 0) out.add(model.toLowerCase());
  }
  return out;
}

/**
 * 动态 provider.models：toolcall + capabilities 五类模态布尔。
 * configured 里已有的 name/api/limit/variants 优先保留；capabilities 始终按元数据重算。
 */
export function buildProviderModels(metas, { configured = {}, freeIds = new Set() } = {}) {
  const out = {};
  const known = configured && typeof configured === "object" ? configured : {};
  const freeSet = new Set();
  if (freeIds && typeof freeIds[Symbol.iterator] === "function") {
    for (const item of freeIds) {
      const name = textOf(item).toLowerCase();
      if (name) freeSet.add(name);
    }
  }

  for (const meta of Array.isArray(metas) ? metas : []) {
    const id = textOf(meta?.id);
    if (!id) continue;
    const base = known[id] && typeof known[id] === "object" ? known[id] : {};
    const context = positiveInt(meta.context);
    const output = positiveInt(meta.output);
    const reasoning = meta.reasoning === true;
    const free = meta.free === true || freeSet.has(id.toLowerCase());
    const limit =
      base.limit && typeof base.limit === "object"
        ? base.limit
        : context > 0 && output > 0
          ? { context, output }
          : undefined;
    const variants =
      base.variants && typeof base.variants === "object"
        ? base.variants
        : reasoning
          ? Object.fromEntries(THINKING_LEVELS.map((level) => [level, {}]))
          : undefined;
    const image = inputList(meta.input).includes("image");

    out[id] = {
      id,
      name: textOf(base.name) || textOf(meta.name) || id,
      api:
        base.api && typeof base.api === "object"
          ? base.api
          : { id, url: BASE, npm: CHAT_NPM },
      ...(limit ? { limit } : {}),
      free,
      ...(free ? { tag: "FREE" } : {}),
      ...(variants ? { variants } : {}),
      capabilities: {
        reasoning,
        attachment: false,
        toolcall: meta.toolCalling === true,
        input: { text: true, image, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
      },
    };
  }
  return out;
}

/**
 * 本地目录 + 网关校验。有 API Key 才查网关；网关失败退回本地列表。
 */
export async function listLiveMetas(
  apiKey,
  { fetchImpl = globalThis.fetch, env = process.env, signal } = {},
) {
  const local = loadMetaList(env);
  const key = textOf(apiKey);
  if (!key) return { metas: local, gateway: { ok: false, error: "缺少 API Key" } };
  const gateway = await fetchGatewayModelIds({ apiKey: key, fetchImpl, signal });
  if (!gateway.ok) return { metas: local, gateway };
  return { metas: mergeWithGateway(local, gateway.ids), gateway };
}
