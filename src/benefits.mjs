// 免费额度与每日福利：平台时间/领取状态解析、额度统计、用量窗口、活动领取与固定券兑换。
// 网络一律走 src/http.mjs 的 acx（或注入的 fetchImpl），本模块不自建请求逻辑。

import { createCipheriv } from "node:crypto";
import { ACX_PATH, COUPON_AES_KEY, DEFAULT_MODEL_ID, FIXED_COUPONS } from "./constants.mjs";
import { ScnetError, acx, isSessionError, normalizeCookies } from "./http.mjs";

const CREDIT_TIMEOUT_MS = 15_000;
const ACTIVITY_TIMEOUT_MS = 20_000;
const ACTIVITY_PAGE_SIZE = 20;
const MAX_ACTIVITY_PAGES = 10;

/** 严格数值：只认有限 number 或非空数字字符串；布尔/数组/对象/空白一律拒绝。 */
function strictNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** 非负数值：负数按无效处理。 */
function nonNegative(value) {
  const parsed = strictNumber(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function cleanText(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** accountId 之类的标量统一成去空白字符串；null/undefined 得空串。 */
function idText(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

const round2 = (n) => Math.round(n * 100) / 100;
const clampPercent = (n) => Math.max(0, Math.min(100, round2(n)));
const grouped = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");

/** 大数口语化：亿保留两位、万保留一位，去掉无意义的小数零。 */
function humanTokens(n) {
  const value = Number(n) || 0;
  if (value >= 1e8) return `${(value / 1e8).toFixed(2).replace(/\.?0+$/, "")} 亿`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1).replace(/\.0$/, "")} 万`;
  return String(value);
}

/** 礼包数量的口语化（整数万/亿），用于领取结果摘要。 */
function giftTokens(n) {
  if (n >= 1e8) return `${(n / 1e8).toFixed(n % 1e8 ? 1 : 0)} 亿`;
  if (n >= 1e4) return `${Math.round(n / 1e4)} 万`;
  return String(n);
}

/**
 * 平台时间串 → 毫秒。`YYYY-MM-DD HH:mm:ss`（或 T 分隔、可带小数秒）不带时区，
 * 平台口径是东八区；带时区/其它可解析格式原样交给 Date.parse。解析不了返回 undefined。
 */
export function parsePlatformTimestamp(raw) {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  const zoneless = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text);
  const ms = Date.parse(zoneless ? `${text.replace(" ", "T")}+08:00` : text);
  return Number.isFinite(ms) ? ms : undefined;
}

/** 领取状态条目：布尔直返；对象只认 status 0（未领）/ 20（已领），其余 undefined。 */
export function parseClaimedStatus(entry) {
  if (typeof entry === "boolean") return entry;
  if (!entry || typeof entry !== "object") return undefined;
  if (entry.status === 0) return false;
  if (entry.status === 20) return true;
  return undefined;
}

const QUOTA_CODES = new Set(["QUOTA", "ACCOUNT_QUOTA", "QUOTA_EXCEEDED", "ACCOUNT_QUOTA_EXCEEDED"]);
const QUOTA_MESSAGE =
  /insufficient balance|quota exceeded|out of credit|payment required|arrears|余额不足|欠费|免费额度已用尽|额度不足|无可用额度/i;

/** 上游错误是否表示额度/余额耗尽（错误码、402 或文案任一命中）。 */
export function isQuotaFailure(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (QUOTA_CODES.has(String(obj.code ?? "").toUpperCase())) return true;
  if (obj.status === 402) return true;
  return QUOTA_MESSAGE.test(String(obj.message ?? ""));
}

/**
 * 是否是「每日免费领 Token」活动：按语义特征识别，不写死活动 ID，
 * 平台换期换 ID 也不受影响；促销类活动一律排除。
 */
export function isDailyTokenActivity(activity) {
  if (!activity || typeof activity !== "object" || activity.hasResource !== true) return false;
  const badge = String(activity.badge ?? "");
  const heading = `${String(activity.name ?? "")} ${String(activity.title ?? "")}`;
  const desc = String(activity.description ?? "");
  if (badge.includes("每日")) return true;
  if (heading.includes("每日") && (/token/i.test(heading) || heading.includes("免费") || heading.includes("积分"))) {
    return true;
  }
  return /scnet-max/i.test(desc) && (desc.includes("每日") || desc.includes("领取"));
}

/**
 * acx 的结果化包装：成功 {ok:true,data}；失败按性质分桶
 * no-session / expired / rejected（平台明确错误码）/ invalid-response（信封不可用）/ network。
 */
async function callPlatform(cookies, path, { method = "POST", body, fetchImpl, signal, timeoutMs } = {}) {
  if (!normalizeCookies(cookies)) return { ok: false, reason: "no-session", error: "还没有平台登录会话" };
  try {
    const { data } = await acx(cookies, path, { method, body, fetchImpl, signal, timeoutMs });
    return { ok: true, data };
  } catch (error) {
    if (isSessionError(error)) {
      return { ok: false, reason: "expired", error: "平台登录会话已过期，请重新登录" };
    }
    if (error instanceof ScnetError) {
      const code = String(error.code ?? "");
      return {
        ok: false,
        reason: code ? "rejected" : "invalid-response",
        code,
        error: error.message,
      };
    }
    return { ok: false, reason: "network", error: error instanceof Error ? error.message : String(error) };
  }
}

/** accountId 三级来源：账号状态 → 用户组（组长优先）→ 集群用户；会话失效立即中止。 */
async function resolveAccountId(cookies, opts) {
  let lastFailure;

  const status = await callPlatform(cookies, ACX_PATH.accountStatus, { ...opts, method: "GET" });
  if (!status.ok) {
    if (status.reason === "expired" || status.reason === "no-session") return status;
    lastFailure = status;
  } else {
    const id = idText(status.data?.accountId);
    if (id) return { ok: true, accountId: id };
  }

  const groups = await callPlatform(cookies, ACX_PATH.groupList, { ...opts, method: "GET" });
  if (!groups.ok) {
    if (groups.reason === "expired" || groups.reason === "no-session") return groups;
    lastFailure = groups;
  } else {
    const rows = Array.isArray(groups.data) ? groups.data : [];
    const leader = rows.find((row) => row && row.isGroupLeader === "Leader") ?? rows[0];
    const id = idText(leader?.accountId);
    if (id) return { ok: true, accountId: id };
  }

  const cluster = await callPlatform(cookies, ACX_PATH.clusterUser, { ...opts, method: "GET" });
  if (!cluster.ok) {
    if (cluster.reason === "expired" || cluster.reason === "no-session") return cluster;
    lastFailure = cluster;
  } else {
    const rows = Array.isArray(cluster.data) ? cluster.data : [];
    const id = idText(rows[0]?.accountId);
    if (id) return { ok: true, accountId: id };
  }

  return lastFailure ?? { ok: false, reason: "invalid-response", error: "三个来源都读不到账号 ID" };
}

/**
 * 免费额度统计：只收 status==="enable" 且数值合法（非负、拒布尔/空白）的行，
 * 汇总总量/余量，并单列默认模型（SCNet-Max）的余量与最早到期（只算余额>0 的包）。
 */
export async function fetchCreditStatistics(cookies, { fetchImpl, signal, timeoutMs = CREDIT_TIMEOUT_MS } = {}) {
  if (!normalizeCookies(cookies)) return { ok: false, reason: "no-session", error: "还没有平台登录会话" };
  const opts = { fetchImpl, signal, timeoutMs };
  const account = await resolveAccountId(cookies, opts);
  if (!account.ok) return account;

  const stat = await callPlatform(cookies, ACX_PATH.creditList, {
    ...opts,
    method: "POST",
    body: { accountId: account.accountId },
  });
  if (!stat.ok) return stat;
  // 平台现行返回把额度包放在 records；旧版/兼容形态用 list，两者都认。
  const rows = Array.isArray(stat.data?.records)
    ? stat.data.records
    : Array.isArray(stat.data?.list)
      ? stat.data.list
      : null;
  if (!rows) {
    return { ok: false, reason: "invalid-response", error: "免费额度统计缺少 records/list 数组" };
  }

  const activeList = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || row.status !== "enable") continue;
    const balance = nonNegative(row.balance);
    const purchaseCount = nonNegative(row.purchaseCount);
    if (balance === undefined || purchaseCount === undefined) continue;
    activeList.push({
      model: cleanText(row.resourceId) || "未知模型",
      balance,
      purchaseCount,
      expireTime: cleanText(row.expireTime),
    });
  }

  const target = DEFAULT_MODEL_ID.trim().toLowerCase();
  let totalBalance = 0;
  let totalPurchaseCount = 0;
  let scnetMaxBalance = 0;
  let earliestScnetMaxExpiryMs;
  for (const item of activeList) {
    totalBalance += item.balance;
    totalPurchaseCount += item.purchaseCount;
    if (item.model.trim().toLowerCase() !== target) continue;
    scnetMaxBalance += item.balance;
    if (item.balance > 0) {
      const ms = parsePlatformTimestamp(item.expireTime);
      if (ms !== undefined && (earliestScnetMaxExpiryMs === undefined || ms < earliestScnetMaxExpiryMs)) {
        earliestScnetMaxExpiryMs = ms;
      }
    }
  }

  return {
    ok: true,
    credits: {
      activeList,
      totalBalance,
      totalPurchaseCount,
      totalUsed: Math.max(0, totalPurchaseCount - totalBalance),
      scnetMaxBalance,
      earliestScnetMaxExpiryMs,
    },
  };
}

/** 一条用量窗口：used 是已用百分比（0-100），amount 剩余、limit 总量。 */
function usageWindow(name, left, total, earliestMs, extra = {}) {
  const used = clampPercent(total > 0 ? (100 * (total - left)) / total : 0);
  const amount = Math.max(0, Math.round(left));
  const limit = Math.max(1, Math.round(total));
  return {
    name,
    ...extra,
    unit: "tokens",
    used,
    amount,
    limit,
    display: `${grouped(amount)} / ${grouped(limit)} tokens · 剩余 ${round2(100 - used)}%`,
    ...(earliestMs !== undefined && earliestMs > 0 ? { runsOutAt: new Date(earliestMs).toISOString() } : {}),
  };
}

/**
 * 额度统计 → 用量卡片窗口（纯函数）。按模型小写聚合多批发放，
 * 合计窗口 aside 置顶，SCNet-Max 次之，其余按已用百分比降序。
 */
export function buildUsage(credits) {
  const rows = Array.isArray(credits?.activeList) ? credits.activeList : [];
  const groups = new Map();
  for (const row of rows) {
    const purchase = nonNegative(row?.purchaseCount);
    if (purchase === undefined || purchase <= 0) continue;
    const balance = nonNegative(row?.balance) ?? 0;
    const label = cleanText(row?.model) || "未知模型";
    const key = label.toLowerCase();
    let group = groups.get(key);
    if (!group) {
      group = { label, key, balance: 0, purchase: 0, earliestMs: undefined };
      groups.set(key, group);
    }
    group.balance += balance;
    group.purchase += purchase;
    if (balance > 0) {
      const ms = parsePlatformTimestamp(row?.expireTime);
      if (ms !== undefined && (group.earliestMs === undefined || ms < group.earliestMs)) group.earliestMs = ms;
    }
  }
  if (!groups.size) return { windows: [], balance: "" };

  const target = DEFAULT_MODEL_ID.trim().toLowerCase();
  let totalLeft = 0;
  let totalAll = 0;
  let earliestAll;
  for (const group of groups.values()) {
    totalLeft += group.balance;
    totalAll += group.purchase;
    if (group.earliestMs !== undefined && (earliestAll === undefined || group.earliestMs < earliestAll)) {
      earliestAll = group.earliestMs;
    }
  }

  const perModel = [...groups.values()].sort((a, b) => {
    const aDefault = a.key === target;
    const bDefault = b.key === target;
    if (aDefault !== bDefault) return aDefault ? -1 : 1;
    const usedOf = (g) => clampPercent(g.purchase > 0 ? (100 * (g.purchase - g.balance)) / g.purchase : 0);
    return usedOf(b) - usedOf(a);
  });

  const windows = [
    usageWindow("免费额度合计", totalLeft, totalAll, earliestAll, { aside: true }),
    ...perModel.map((g) => usageWindow(`${g.label} 免费额度`, g.balance, g.purchase, g.earliestMs, { models: [g.label] })),
  ];
  const usedAll = Math.max(0, totalAll - totalLeft);
  return {
    windows,
    balance: `可用 ${humanTokens(totalLeft)} / ${humanTokens(totalAll)}（已用 ${humanTokens(usedAll)}）`,
  };
}

/** 平台活动记录 → 展示用安全字段；只收启用中且带活动 ID 的记录。 */
function normalizeActivity(record) {
  if (!record || typeof record !== "object") return undefined;
  const id = cleanText(record.marketActivityId);
  if (!id || record.status !== "enable") return undefined;
  return {
    id,
    name: cleanText(record.activityName) || id,
    title: cleanText(record.activityGoals) || cleanText(record.activityName) || id,
    description: cleanText(record.plainActivityContent),
    badge: cleanText(record.contentLinkExtra),
    notice: cleanText(record.contentLinkExtra2),
    startTime: cleanText(record.activityTime),
    endTime: cleanText(record.endTime),
    hasResource: record.hasResource === true,
    eligible: record.eligible === true,
    eligibilityReason: cleanText(record.eligibilityReason),
  };
}

/** 拉取启用中的每日 Token 活动：分页聚合（最多 10 页）、语义过滤、按 ID 去重。 */
export async function fetchPublishedActivities(cookies, { fetchImpl, signal, timeoutMs = ACTIVITY_TIMEOUT_MS } = {}) {
  const activities = [];
  const seen = new Set();
  for (let page = 1; page <= MAX_ACTIVITY_PAGES; page += 1) {
    const res = await callPlatform(cookies, ACX_PATH.activities, {
      method: "POST",
      body: {
        activityName: "",
        activityType: "clientActivity",
        createBy: "",
        endTime: "",
        page,
        size: ACTIVITY_PAGE_SIZE,
        startTime: "",
        status: "enable",
        timeType: "activityTime",
      },
      fetchImpl,
      signal,
      timeoutMs,
    });
    if (!res.ok) return res;
    if (!Array.isArray(res.data?.records)) {
      return { ok: false, reason: "invalid-response", error: "活动列表缺少 records 数组" };
    }
    for (const raw of res.data.records) {
      const item = normalizeActivity(raw);
      if (!item || seen.has(item.id) || !isDailyTokenActivity(item)) continue;
      seen.add(item.id);
      activities.push(item);
    }
    const pages = Number(res.data?.pages);
    if (!Number.isFinite(pages) || pages <= 0 || page >= pages) break;
  }
  return { ok: true, activities };
}

/** 单活动领取状态查询：兼容 activityStatusList 数组与单对象两种返回形状。 */
async function querySingleStatus(cookies, id, opts) {
  const res = await callPlatform(cookies, ACX_PATH.redeemStatus, {
    ...opts,
    method: "POST",
    body: { activityCode: id },
  });
  if (!res.ok) return res;
  const data = res.data;
  if (data && typeof data === "object" && Array.isArray(data.activityStatusList)) {
    const match = data.activityStatusList.find((row) => cleanText(row?.activityCode) === id);
    const claimed = parseClaimedStatus(match);
    if (claimed === undefined) return { ok: false, reason: "invalid-response", error: `活动 ${id} 的领取状态缺失` };
    return { ok: true, claimed };
  }
  const code = cleanText(data?.activityCode);
  if (code && code !== id) {
    return { ok: false, reason: "invalid-response", error: "领取状态与请求的活动不一致" };
  }
  const claimed = parseClaimedStatus(data);
  if (claimed === undefined) return { ok: false, reason: "invalid-response", error: `无法解析活动 ${id} 的领取状态` };
  return { ok: true, claimed };
}

/**
 * 批量查领取状态：先一次批量请求，缺失的逐个单查补齐；
 * 会话失效立即整体失败，其它单查失败记入 errors 不拖垮整批。
 */
export async function fetchRedeemStatuses(cookies, ids, { fetchImpl, signal, timeoutMs = ACTIVITY_TIMEOUT_MS } = {}) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map(cleanText).filter(Boolean))];
  const statuses = new Map();
  const errors = new Map();
  if (!wanted.length) return { ok: true, statuses, errors };
  const opts = { fetchImpl, signal, timeoutMs };

  const batch = await callPlatform(cookies, ACX_PATH.redeemStatus, {
    ...opts,
    method: "POST",
    body: { activityCodeList: wanted, activityCode: wanted[0] },
  });
  if (!batch.ok) {
    if (batch.reason === "expired" || batch.reason === "no-session") return batch;
  } else {
    const data = batch.data;
    if (data && typeof data === "object" && Array.isArray(data.activityStatusList)) {
      const allowed = new Set(wanted);
      for (const row of data.activityStatusList) {
        const code = cleanText(row?.activityCode);
        const claimed = parseClaimedStatus(row);
        if (code && allowed.has(code) && claimed !== undefined) statuses.set(code, claimed);
      }
    } else {
      const claimed = parseClaimedStatus(data);
      if (claimed !== undefined) {
        const code = cleanText(data?.activityCode);
        statuses.set(code && wanted.includes(code) ? code : wanted[0], claimed);
      }
    }
  }

  for (const id of wanted.filter((item) => !statuses.has(item))) {
    const single = await querySingleStatus(cookies, id, opts);
    if (single.ok) {
      statuses.set(id, single.claimed);
    } else if (single.reason === "expired" || single.reason === "no-session") {
      return single;
    } else {
      errors.set(id, single.error || "查询领取状态失败");
    }
  }
  return { ok: true, statuses, errors };
}

/** 领取返回的 giftConfig（JSON 字符串数组）→ 中文摘要。 */
function giftSummaryOf(data) {
  let list;
  try {
    list = JSON.parse(typeof data?.giftConfig === "string" ? data.giftConfig : "[]");
  } catch {
    list = [];
  }
  if (!Array.isArray(list)) return "";
  const parts = [];
  for (const gift of list) {
    if (!gift || typeof gift !== "object") continue;
    const amount = nonNegative(gift.tokenAmount);
    if (amount === undefined) continue;
    const model = cleanText(gift.modelName) || "未知模型";
    const until = cleanText(gift.validTime) || "时间未知";
    parts.push(`${model} ${giftTokens(amount)} tokens（至 ${until}）`);
  }
  return parts.join("、");
}

/**
 * 领取单个活动：claim 之后必须用状态查询确认到账才算 claimed；
 * 拒绝且状态仍未领 → rejected；确认时会话失效 → failed；其余 → unconfirmed。
 */
export async function claimActivityOnce(cookies, activityId, { fetchImpl, signal, timeoutMs = ACTIVITY_TIMEOUT_MS } = {}) {
  const id = cleanText(activityId);
  if (!id || id.length > 128) return { ok: false, outcome: "failed", error: "无效的活动 ID" };
  const opts = { fetchImpl, signal, timeoutMs };

  const claim = await callPlatform(cookies, ACX_PATH.claim, { ...opts, method: "POST", body: { activityCode: id } });
  if (!claim.ok && (claim.reason === "expired" || claim.reason === "no-session")) {
    return { ok: false, outcome: "failed", error: claim.error };
  }

  const verify = await querySingleStatus(cookies, id, opts);
  if (verify.ok && verify.claimed === true) {
    const gift = claim.ok ? giftSummaryOf(claim.data) : "";
    return { ok: true, outcome: "claimed", ...(gift ? { giftSummary: gift } : {}) };
  }
  if (!claim.ok && claim.reason === "rejected" && verify.ok && verify.claimed === false) {
    return { ok: false, outcome: "rejected", error: claim.error || "领取被拒绝" };
  }
  if (!verify.ok && (verify.reason === "expired" || verify.reason === "no-session")) {
    return { ok: false, outcome: "failed", error: verify.error };
  }
  return {
    ok: false,
    outcome: "unconfirmed",
    error: claim.ok ? "领取请求已提交，但暂未确认到账，请稍后刷新查看" : claim.error || "领取请求已提交，但暂未确认到账，请稍后刷新查看",
  };
}

/** 序列号券的 couponCode：AES-128-ECB(序列号, 固定 key) 的 hex；空序列号得空串。 */
function couponCodeOf(serial) {
  const text = String(serial ?? "").trim();
  if (!text) return "";
  const cipher = createCipheriv("aes-128-ecb", Buffer.from(COUPON_AES_KEY, "utf8"), null);
  return Buffer.concat([cipher.update(text, "utf8"), cipher.final()]).toString("hex");
}

/** BIOS 序列号惰性取自客户端模块；模块不可用/读取失败都按空串降级，不抛错。 */
async function biosSerial() {
  try {
    const { serialNumber } = await import("./client.mjs");
    return String(serialNumber() ?? "");
  } catch {
    return "";
  }
}

/**
 * 每日固定券逐张兑换：平台 code 1001 表示已领过/当前不可领，按成功（already）计，
 * 不算失败；需要序列号的券读不到序列号时跳过并如实报告。
 */
export async function redeemFixedCoupons(cookies, { serial, fetchImpl, signal, timeoutMs = ACTIVITY_TIMEOUT_MS } = {}) {
  const deviceSerial = serial ?? (await biosSerial());
  const results = [];
  for (const coupon of FIXED_COUPONS) {
    const couponCode = coupon.needsSerial ? couponCodeOf(deviceSerial) : "";
    if (coupon.needsSerial && !couponCode) {
      results.push({
        activityCode: coupon.activityCode,
        ok: false,
        already: false,
        message: "读不到 BIOS 序列号，跳过序列号券",
      });
      continue;
    }
    const res = await callPlatform(cookies, ACX_PATH.redeemCoupon, {
      method: "POST",
      body: { activityCode: coupon.activityCode, couponCode },
      fetchImpl,
      signal,
      timeoutMs,
    });
    if (res.ok) {
      results.push({ activityCode: coupon.activityCode, ok: true, already: false, message: "已领取" });
    } else if (res.code === "1001") {
      results.push({ activityCode: coupon.activityCode, ok: true, already: true, message: "已领过或当前不可领（1001）" });
    } else {
      results.push({ activityCode: coupon.activityCode, ok: false, already: false, message: res.error || "领取失败" });
    }
  }
  return results;
}

/**
 * 每日福利总入口：可参与的每日活动逐条领取（状态已领的跳过）+ 固定券。
 * 任一子项失败（1001 除外）整体 outcome 必须是 failed，让宿主当天继续重试；
 * 全部已完成/无可领活动 → done；确有到账 → claimed；无会话 → ineligible。
 */
export async function claimDaily(cookies, { fetchImpl, serial, signal, timeoutMs } = {}) {
  if (!normalizeCookies(cookies)) {
    return { outcome: "ineligible", message: "福利领取需要平台登录会话（短信、密码或客户端导入登录）" };
  }
  const opts = { fetchImpl, signal, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };

  const listed = await fetchPublishedActivities(cookies, opts);
  if (!listed.ok) return { outcome: "failed", message: `活动列表读取失败：${listed.error}` };

  const eligible = listed.activities.filter((activity) => activity.eligible === true);
  const claimedParts = [];
  const failures = [];
  let alreadyCount = 0;

  if (eligible.length) {
    const statusRes = await fetchRedeemStatuses(cookies, eligible.map((activity) => activity.id), opts);
    if (!statusRes.ok) return { outcome: "failed", message: `活动领取状态查询失败：${statusRes.error}` };
    for (const activity of eligible) {
      const claimed = statusRes.statuses.get(activity.id);
      if (claimed === true) {
        alreadyCount += 1;
        continue;
      }
      if (claimed === undefined) {
        failures.push(`${activity.name}：${statusRes.errors.get(activity.id) || "领取状态未知"}`);
        continue;
      }
      const res = await claimActivityOnce(cookies, activity.id, opts);
      if (res.ok && res.outcome === "claimed") {
        claimedParts.push(res.giftSummary ? `${activity.name}（${res.giftSummary}）` : activity.name);
      } else {
        failures.push(`${activity.name}：${res.error || res.outcome}`);
      }
    }
  }

  const coupons = await redeemFixedCoupons(cookies, { ...opts, serial });
  const couponWon = coupons.filter((item) => item.ok && !item.already);
  const couponAlready = coupons.filter((item) => item.ok && item.already);
  for (const item of coupons.filter((entry) => !entry.ok)) {
    failures.push(`固定券 ${item.activityCode}：${item.message}`);
  }

  const parts = [];
  if (!listed.activities.length) parts.push("当前没有可参与的每日活动");
  else if (!eligible.length) parts.push(`${listed.activities.length} 项活动当前不可参与`);
  if (claimedParts.length) parts.push(`已领取 ${claimedParts.length} 项活动：${claimedParts.join("；")}`);
  if (alreadyCount) parts.push(`${alreadyCount} 项活动今日已领取`);
  if (couponWon.length) parts.push(`固定券已领取 ${couponWon.length} 张`);
  if (couponAlready.length) parts.push(`固定券 ${couponAlready.length} 张已领过`);
  if (failures.length) parts.push(`失败 ${failures.length} 项：${failures.join("；")}`);

  const outcome = failures.length ? "failed" : claimedParts.length || couponWon.length ? "claimed" : "done";
  return { outcome, message: parts.join(" | ") };
}
