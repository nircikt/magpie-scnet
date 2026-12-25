// benefits 模块单测：全部注入 fetch 桩，零真实网络、零磁盘/BIOS 访问。

import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";

import { ACX, ACX_PATH, COUPON_AES_KEY, FIXED_COUPONS } from "../src/constants.mjs";
import {
  buildUsage,
  claimActivityOnce,
  claimDaily,
  fetchCreditStatistics,
  fetchPublishedActivities,
  fetchRedeemStatuses,
  isDailyTokenActivity,
  isQuotaFailure,
  parseClaimedStatus,
  parsePlatformTimestamp,
  redeemFixedCoupons,
} from "../src/benefits.mjs";

const COOKIES = { Token: "test-jwt", jsessionid: "test-session" };
const URL_OF = Object.fromEntries(Object.entries(ACX_PATH).map(([name, path]) => [name, `${ACX}${path}`]));

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const okData = (data) => jsonRes({ code: 0, data });
const errCode = (code, msg = "平台错误") => jsonRes({ code, msg });
const http401 = () => jsonRes({ code: 401, msg: "登录失效" }, 401);

/** 记录每次请求（url/method/headers/body），按 URL 路由到处理函数。 */
function stubFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const record = {
      url: String(url),
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(record);
    const handler = routes[record.url];
    if (!handler) throw new Error(`测试桩未覆盖的请求：${record.method} ${record.url}`);
    // 静态 Response 每次克隆一份，避免多次命中同一路由时 body 被重复读取。
    return typeof handler === "function" ? handler(record, calls.length) : handler.clone();
  };
  return { impl, calls };
}

const callsTo = (calls, url) => calls.filter((call) => call.url === url);

// ---------- parsePlatformTimestamp ----------

test("parsePlatformTimestamp：无时区串按东八区解析", () => {
  const expected = Date.parse("2026-12-15T23:59:59+08:00");
  assert.equal(parsePlatformTimestamp("2026-12-15 23:59:59"), expected);
  assert.equal(parsePlatformTimestamp("2026-12-15T23:59:59"), expected);
  assert.equal(parsePlatformTimestamp("  2026-12-15 23:59:59  "), expected);
  assert.equal(parsePlatformTimestamp("2026-12-15 23:59:59.500"), expected + 500);
});

test("parsePlatformTimestamp：带时区原样解析，非法输入 undefined", () => {
  assert.equal(parsePlatformTimestamp("2026-12-15T23:59:59Z"), Date.parse("2026-12-15T23:59:59Z"));
  assert.equal(parsePlatformTimestamp("2026-12-15T23:59:59+09:00"), Date.parse("2026-12-15T23:59:59+09:00"));
  for (const bad of ["", "   ", "不是时间", "2026-13-45 99:99:99", null, undefined, 123, true, {}]) {
    assert.equal(parsePlatformTimestamp(bad), undefined);
  }
});

// ---------- parseClaimedStatus ----------

test("parseClaimedStatus：布尔直返，对象只认 0/20", () => {
  assert.equal(parseClaimedStatus(true), true);
  assert.equal(parseClaimedStatus(false), false);
  assert.equal(parseClaimedStatus({ status: 0 }), false);
  assert.equal(parseClaimedStatus({ status: 20 }), true);
  assert.equal(parseClaimedStatus({ status: 5 }), undefined);
  assert.equal(parseClaimedStatus({ status: "20" }), undefined);
  assert.equal(parseClaimedStatus(null), undefined);
  assert.equal(parseClaimedStatus("20"), undefined);
});

// ---------- isQuotaFailure ----------

test("isQuotaFailure：错误码（大小写不敏感）、402、文案命中", () => {
  for (const code of ["QUOTA", "account_quota", "Quota_Exceeded", "ACCOUNT_QUOTA_EXCEEDED"]) {
    assert.equal(isQuotaFailure({ code }), true);
  }
  assert.equal(isQuotaFailure({ status: 402 }), true);
  for (const message of [
    "Insufficient Balance",
    "quota exceeded",
    "out of credit",
    "Payment Required",
    "account in arrears",
    "账户余额不足",
    "已欠费",
    "免费额度已用尽",
    "额度不足",
    "无可用额度",
  ]) {
    assert.equal(isQuotaFailure({ message }), true);
  }
});

test("isQuotaFailure：无关错误与非对象不命中", () => {
  assert.equal(isQuotaFailure({ code: "OTHER", status: 400, message: "bad request" }), false);
  assert.equal(isQuotaFailure({ status: "402" }), false);
  assert.equal(isQuotaFailure(null), false);
  assert.equal(isQuotaFailure("余额不足"), false);
  assert.equal(isQuotaFailure({}), false);
});

// ---------- isDailyTokenActivity ----------

test("isDailyTokenActivity：badge/标题/描述三路识别", () => {
  assert.equal(isDailyTokenActivity({ hasResource: true, badge: "每日领取" }), true);
  assert.equal(isDailyTokenActivity({ hasResource: true, name: "每日免费 Token 大放送" }), true);
  assert.equal(isDailyTokenActivity({ hasResource: true, title: "每日积分奖励" }), true);
  assert.equal(isDailyTokenActivity({ hasResource: true, description: "SCNet-Max 每日领取 3000 万" }), true);
  assert.equal(isDailyTokenActivity({ hasResource: true, description: "scnet-max 免费领取" }), true);
});

test("isDailyTokenActivity：无资源或促销活动不识别", () => {
  assert.equal(isDailyTokenActivity({ hasResource: false, badge: "每日" }), false);
  assert.equal(isDailyTokenActivity({ hasResource: true, name: "双十一狂欢", description: "充值返利" }), false);
  assert.equal(isDailyTokenActivity({ hasResource: true, name: "每日公告" }), false);
  assert.equal(isDailyTokenActivity(null), false);
});

// ---------- fetchCreditStatistics ----------

test("fetchCreditStatistics：严格解析、汇总与 SCNet-Max 单列", async () => {
  const { impl, calls } = stubFetch({
    [URL_OF.accountStatus]: okData({ accountId: "acc-1" }),
    [URL_OF.creditList]: okData({
      list: [
        { status: "enable", resourceId: "SCNet-Max", balance: "1000000", purchaseCount: 30000000, expireTime: "2026-12-24 23:59:59" },
        { status: "enable", resourceId: "scnet-max", balance: 0, purchaseCount: "10000000", expireTime: "2026-12-20 23:59:59" },
        { status: "disable", resourceId: "SCNet-Max", balance: 999, purchaseCount: 999 },
        { status: "enable", resourceId: "GLM-5.3-Flash", balance: true, purchaseCount: 100 },
        { status: "enable", resourceId: "X", balance: -5, purchaseCount: 100 },
        { status: "enable", resourceId: "Y", balance: 7, purchaseCount: "   " },
        { status: "enable", resourceId: "  ", balance: 2, purchaseCount: 10, expireTime: "2026-12-25 00:00:00" },
      ],
    }),
  });
  const res = await fetchCreditStatistics(COOKIES, { fetchImpl: impl });
  assert.equal(res.ok, true);
  const credits = res.credits;
  assert.equal(credits.activeList.length, 3);
  assert.equal(credits.activeList[2].model, "未知模型");
  assert.equal(credits.activeList[0].expireTime, "2026-12-24 23:59:59");
  assert.equal(credits.totalBalance, 1000002);
  assert.equal(credits.totalPurchaseCount, 40000010);
  assert.equal(credits.totalUsed, 39000008);
  assert.equal(credits.scnetMaxBalance, 1000000);
  // 余额为 0 的更早到期包不参与最早到期
  assert.equal(credits.earliestScnetMaxExpiryMs, Date.parse("2026-12-24T23:59:59+08:00"));

  const statCall = callsTo(calls, URL_OF.creditList)[0];
  assert.equal(statCall.method, "POST");
  assert.deepEqual(statCall.body, { accountId: "acc-1" });
  assert.equal(statCall.headers.Token, "test-jwt");
  assert.equal(callsTo(calls, URL_OF.accountStatus)[0].method, "GET");
});

test("fetchCreditStatistics：平台现行 records 形态与 list 同样解析", async () => {
  const { impl } = stubFetch({
    [URL_OF.accountStatus]: okData({ accountId: "acc-r" }),
    [URL_OF.creditList]: okData({
      total: 2,
      records: [
        { status: "enable", resourceId: "SCNet-Max", balance: "500", purchaseCount: 30000000 },
        { status: "enable", resourceId: "GLM-5.3-Flash", balance: 10, purchaseCount: 100 },
      ],
    }),
  });
  const res = await fetchCreditStatistics(COOKIES, { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.equal(res.credits.activeList.length, 2);
  assert.equal(res.credits.totalBalance, 510);
  assert.equal(res.credits.scnetMaxBalance, 500);
});

test("fetchCreditStatistics：accountId 回退链（组长优先 → 第一个 → 集群用户）", async () => {
  const leaderStub = stubFetch({
    [URL_OF.accountStatus]: errCode(500, "状态接口不可用"),
    [URL_OF.groupList]: okData([
      { isGroupLeader: "Member", accountId: "m-1" },
      { isGroupLeader: "Leader", accountId: "lead-9" },
    ]),
    [URL_OF.creditList]: okData({ list: [] }),
  });
  await fetchCreditStatistics(COOKIES, { fetchImpl: leaderStub.impl });
  assert.deepEqual(callsTo(leaderStub.calls, URL_OF.creditList)[0].body, { accountId: "lead-9" });

  const firstStub = stubFetch({
    [URL_OF.accountStatus]: okData({}),
    [URL_OF.groupList]: okData([{ isGroupLeader: "Member", accountId: "m-1" }]),
    [URL_OF.creditList]: okData({ list: [] }),
  });
  await fetchCreditStatistics(COOKIES, { fetchImpl: firstStub.impl });
  assert.deepEqual(callsTo(firstStub.calls, URL_OF.creditList)[0].body, { accountId: "m-1" });

  const clusterStub = stubFetch({
    [URL_OF.accountStatus]: errCode(500),
    [URL_OF.groupList]: okData([]),
    [URL_OF.clusterUser]: okData([{ accountId: "c-3" }]),
    [URL_OF.creditList]: okData({ list: [] }),
  });
  await fetchCreditStatistics(COOKIES, { fetchImpl: clusterStub.impl });
  assert.deepEqual(callsTo(clusterStub.calls, URL_OF.creditList)[0].body, { accountId: "c-3" });
});

test("fetchCreditStatistics：三来源都失败时如实报告", async () => {
  const { impl } = stubFetch({
    [URL_OF.accountStatus]: errCode(500),
    [URL_OF.groupList]: errCode(500),
    [URL_OF.clusterUser]: errCode(500),
  });
  const res = await fetchCreditStatistics(COOKIES, { fetchImpl: impl });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "rejected");
});

test("fetchCreditStatistics：401 立即 expired，不再继续回退", async () => {
  const { impl, calls } = stubFetch({ [URL_OF.accountStatus]: http401() });
  const res = await fetchCreditStatistics(COOKIES, { fetchImpl: impl });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "expired");
  assert.equal(calls.length, 1);
});

test("fetchCreditStatistics：code 1015 也算会话失效", async () => {
  const { impl } = stubFetch({ [URL_OF.accountStatus]: errCode(1015, "token 失效") });
  const res = await fetchCreditStatistics(COOKIES, { fetchImpl: impl });
  assert.equal(res.reason, "expired");
});

test("fetchCreditStatistics：无会话 / list 非数组 / 网络异常", async () => {
  const noSession = await fetchCreditStatistics(undefined, { fetchImpl: () => assert.fail("不应发请求") });
  assert.equal(noSession.reason, "no-session");

  const badShape = stubFetch({
    [URL_OF.accountStatus]: okData({ accountId: "acc-1" }),
    [URL_OF.creditList]: okData({ list: "不是数组" }),
  });
  const invalid = await fetchCreditStatistics(COOKIES, { fetchImpl: badShape.impl });
  assert.equal(invalid.reason, "invalid-response");

  const down = () => {
    throw new TypeError("fetch failed");
  };
  const broken = stubFetch({
    [URL_OF.accountStatus]: down,
    [URL_OF.groupList]: down,
    [URL_OF.clusterUser]: down,
  });
  const network = await fetchCreditStatistics(COOKIES, { fetchImpl: broken.impl });
  assert.equal(network.reason, "network");
  assert.match(network.error, /fetch failed/);
});

test("fetchCreditStatistics：空 list 合法，汇总为 0", async () => {
  const { impl } = stubFetch({
    [URL_OF.accountStatus]: okData({ accountId: "acc-1" }),
    [URL_OF.creditList]: okData({ list: [] }),
  });
  const res = await fetchCreditStatistics(COOKIES, { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.deepEqual(res.credits.activeList, []);
  assert.equal(res.credits.totalBalance, 0);
  assert.equal(res.credits.scnetMaxBalance, 0);
  assert.equal(res.credits.earliestScnetMaxExpiryMs, undefined);
});

// ---------- buildUsage ----------

test("buildUsage：聚合、百分比、display 与 balance 文案", () => {
  const usage = buildUsage({
    activeList: [
      { model: "SCNet-Max", balance: 10000000, purchaseCount: 30000000, expireTime: "2026-12-24 23:59:59" },
      { model: "scnet-max", balance: 0, purchaseCount: 10000000, expireTime: "2026-12-20 23:59:59" },
      { model: "GLM-5.3-Flash", balance: 90000000, purchaseCount: 100000000, expireTime: "2026-12-31 23:59:59" },
      { model: "Zero-Total", balance: 5, purchaseCount: 0 },
    ],
  });
  assert.equal(usage.windows.length, 3);
  const [summary, max, glm] = usage.windows;
  assert.equal(summary.name, "免费额度合计");
  assert.equal(summary.aside, true);
  assert.equal(summary.used, 28.57);
  assert.equal(summary.amount, 100000000);
  assert.equal(summary.limit, 140000000);
  assert.equal(summary.unit, "tokens");
  assert.equal(summary.display, "100,000,000 / 140,000,000 tokens · 剩余 71.43%");
  assert.equal(summary.runsOutAt, "2026-12-24T15:59:59.000Z");

  assert.equal(max.name, "SCNet-Max 免费额度");
  assert.deepEqual(max.models, ["SCNet-Max"]);
  assert.equal(max.used, 75);
  assert.equal(max.amount, 10000000);
  assert.equal(max.limit, 40000000);
  assert.equal(max.display, "10,000,000 / 40,000,000 tokens · 剩余 25%");
  assert.equal(max.runsOutAt, "2026-12-24T15:59:59.000Z");
  assert.equal(max.aside, undefined);

  assert.equal(glm.used, 10);
  assert.equal(glm.runsOutAt, "2026-12-31T15:59:59.000Z");
  assert.equal(usage.balance, "可用 1 亿 / 1.4 亿（已用 4000 万）");
});

test("buildUsage：合计最前、SCNet-Max 优先于 used 降序", () => {
  const usage = buildUsage({
    activeList: [
      { model: "A-Hot", balance: 0, purchaseCount: 100 },
      { model: "SCNet-Max", balance: 50, purchaseCount: 100 },
      { model: "B-Cool", balance: 90, purchaseCount: 100 },
    ],
  });
  assert.deepEqual(
    usage.windows.map((w) => w.name),
    ["免费额度合计", "SCNet-Max 免费额度", "A-Hot 免费额度", "B-Cool 免费额度"],
  );
  assert.deepEqual(
    usage.windows.slice(1).map((w) => w.used),
    [50, 100, 10],
  );
});

test("buildUsage：百分比钳制 0-100，无到期省略 runsOutAt", () => {
  const usage = buildUsage({
    activeList: [
      { model: "Over", balance: 200, purchaseCount: 100 },
      { model: "Dry", balance: 0, purchaseCount: 100 },
    ],
  });
  const over = usage.windows.find((w) => w.name === "Over 免费额度");
  const dry = usage.windows.find((w) => w.name === "Dry 免费额度");
  assert.equal(over.used, 0);
  assert.equal(dry.used, 100);
  assert.equal(over.runsOutAt, undefined);
  assert.equal(dry.runsOutAt, undefined);
});

test("buildUsage：空输入返回空窗口与空文案", () => {
  for (const input of [null, undefined, {}, { activeList: [] }, { activeList: [{ model: "X", balance: 1, purchaseCount: 0 }] }]) {
    assert.deepEqual(buildUsage(input), { windows: [], balance: "" });
  }
});

// ---------- fetchPublishedActivities ----------

const dailyRecord = {
  marketActivityId: "act-1",
  activityName: "每日免费领 Token",
  activityGoals: "每天 3000 万",
  plainActivityContent: "SCNet-Max 每日领取",
  contentLinkExtra: "每日",
  contentLinkExtra2: "次日刷新",
  activityTime: "2026-12-01 00:00:00",
  endTime: "2026-12-31 23:59:59",
  hasResource: true,
  eligible: true,
  status: "enable",
};

test("fetchPublishedActivities：分页聚合、过滤与去重", async () => {
  const { impl, calls } = stubFetch({
    [URL_OF.activities]: (record) => {
      if (record.body.page === 1) {
        return okData({
          pages: 2,
          records: [
            dailyRecord,
            { ...dailyRecord, marketActivityId: "promo", activityName: "双十一狂欢", contentLinkExtra: "", plainActivityContent: "充值返利" },
            { ...dailyRecord },
            { ...dailyRecord, marketActivityId: "off", status: "disable" },
          ],
        });
      }
      return okData({
        pages: 2,
        records: [
          { ...dailyRecord, marketActivityId: "act-2", activityName: "每日签到", contentLinkExtra: "", activityGoals: "", plainActivityContent: "scnet-max 每日领取" },
        ],
      });
    },
  });
  const res = await fetchPublishedActivities(COOKIES, { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.deepEqual(res.activities.map((a) => a.id), ["act-1", "act-2"]);
  const first = res.activities[0];
  assert.equal(first.name, "每日免费领 Token");
  assert.equal(first.title, "每天 3000 万");
  assert.equal(first.description, "SCNet-Max 每日领取");
  assert.equal(first.badge, "每日");
  assert.equal(first.notice, "次日刷新");
  assert.equal(first.startTime, "2026-12-01 00:00:00");
  assert.equal(first.endTime, "2026-12-31 23:59:59");
  assert.equal(first.hasResource, true);
  assert.equal(first.eligible, true);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.page, 1);
  assert.equal(calls[1].body.page, 2);
  assert.equal(calls[0].body.size, 20);
  assert.equal(calls[0].body.activityType, "clientActivity");
  assert.equal(calls[0].body.status, "enable");
  assert.equal(calls[0].body.timeType, "activityTime");
});

test("fetchPublishedActivities：pages 异常大也最多 10 页", async () => {
  const { impl, calls } = stubFetch({
    [URL_OF.activities]: okData({ pages: 999, records: [] }),
  });
  const res = await fetchPublishedActivities(COOKIES, { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 10);
});

test("fetchPublishedActivities：records 非数组 / 401 / 无会话", async () => {
  const bad = stubFetch({ [URL_OF.activities]: okData({ records: null }) });
  assert.equal((await fetchPublishedActivities(COOKIES, { fetchImpl: bad.impl })).reason, "invalid-response");

  const expired = stubFetch({ [URL_OF.activities]: http401() });
  assert.equal((await fetchPublishedActivities(COOKIES, { fetchImpl: expired.impl })).reason, "expired");

  assert.equal((await fetchPublishedActivities({}, { fetchImpl: () => assert.fail("不应发请求") })).reason, "no-session");
});

// ---------- fetchRedeemStatuses ----------

test("fetchRedeemStatuses：批量一次拿全，去重入参", async () => {
  const { impl, calls } = stubFetch({
    [URL_OF.redeemStatus]: okData({
      activityStatusList: [
        { activityCode: "a", status: 20 },
        { activityCode: "b", status: 0 },
        { activityCode: "不在请求里", status: 20 },
      ],
    }),
  });
  const res = await fetchRedeemStatuses(COOKIES, ["a", "b", "a", "  "], { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.equal(res.statuses.get("a"), true);
  assert.equal(res.statuses.get("b"), false);
  assert.equal(res.statuses.size, 2);
  assert.equal(res.errors.size, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { activityCodeList: ["a", "b"], activityCode: "a" });
});

test("fetchRedeemStatuses：批量缺失逐个单查补齐（两种单查形状）", async () => {
  const { impl, calls } = stubFetch({
    [URL_OF.redeemStatus]: (record) => {
      if (record.body.activityCodeList) {
        return okData({ activityStatusList: [{ activityCode: "a", status: 20 }] });
      }
      if (record.body.activityCode === "b") return okData({ status: 0 });
      return okData({ activityStatusList: [{ activityCode: "c", status: 20 }] });
    },
  });
  const res = await fetchRedeemStatuses(COOKIES, ["a", "b", "c"], { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.deepEqual([...res.statuses.entries()], [["a", true], ["b", false], ["c", true]]);
  assert.equal(calls.length, 3);
});

test("fetchRedeemStatuses：批量被拒仍走单查，单查失败记 errors", async () => {
  const { impl } = stubFetch({
    [URL_OF.redeemStatus]: (record) => {
      if (record.body.activityCodeList) return errCode(500, "批量接口维护");
      if (record.body.activityCode === "a") return okData({ status: 0 });
      return errCode(500, "单查也失败");
    },
  });
  const res = await fetchRedeemStatuses(COOKIES, ["a", "b"], { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.equal(res.statuses.get("a"), false);
  assert.equal(res.statuses.has("b"), false);
  assert.match(res.errors.get("b"), /单查也失败/);
});

test("fetchRedeemStatuses：单查会话失效整体失败；空入参零请求", async () => {
  const { impl } = stubFetch({
    [URL_OF.redeemStatus]: (record) => (record.body.activityCodeList ? okData({ activityStatusList: [] }) : http401()),
  });
  const res = await fetchRedeemStatuses(COOKIES, ["a"], { fetchImpl: impl });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "expired");

  const empty = await fetchRedeemStatuses(COOKIES, [], { fetchImpl: () => assert.fail("不应发请求") });
  assert.equal(empty.ok, true);
  assert.equal(empty.statuses.size, 0);
});

test("fetchRedeemStatuses：批量返回单对象时落到对应活动", async () => {
  const { impl } = stubFetch({
    [URL_OF.redeemStatus]: (record) =>
      record.body.activityCodeList ? okData({ activityCode: "a", status: 20 }) : okData({ status: 0 }),
  });
  const res = await fetchRedeemStatuses(COOKIES, ["a", "b"], { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.equal(res.statuses.get("a"), true);
  assert.equal(res.statuses.get("b"), false);
});

// ---------- claimActivityOnce ----------

const GIFT_CONFIG = JSON.stringify([{ modelName: "SCNet-Max", tokenAmount: 30000000, validTime: "2026-12-24" }]);

test("claimActivityOnce：claim 后状态确认到账才算 claimed，并带礼包摘要", async () => {
  const { impl, calls } = stubFetch({
    [URL_OF.claim]: okData({ giftConfig: GIFT_CONFIG }),
    [URL_OF.redeemStatus]: okData({ status: 20 }),
  });
  const res = await claimActivityOnce(COOKIES, "act-1", { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.equal(res.outcome, "claimed");
  assert.equal(res.giftSummary, "SCNet-Max 3000 万 tokens（至 2026-12-24）");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { activityCode: "act-1" });
  assert.equal(calls[1].url, URL_OF.redeemStatus);
  assert.deepEqual(calls[1].body, { activityCode: "act-1" });
});

test("claimActivityOnce：claim 被拒且状态仍未领 → rejected", async () => {
  const { impl } = stubFetch({
    [URL_OF.claim]: errCode(500, "今日已领完"),
    [URL_OF.redeemStatus]: okData({ status: 0 }),
  });
  const res = await claimActivityOnce(COOKIES, "act-1", { fetchImpl: impl });
  assert.equal(res.ok, false);
  assert.equal(res.outcome, "rejected");
  assert.match(res.error, /今日已领完/);
});

test("claimActivityOnce：claim 成功但状态未确认 → unconfirmed（固定文案）", async () => {
  const { impl } = stubFetch({
    [URL_OF.claim]: okData({}),
    [URL_OF.redeemStatus]: okData({ status: 0 }),
  });
  const res = await claimActivityOnce(COOKIES, "act-1", { fetchImpl: impl });
  assert.equal(res.ok, false);
  assert.equal(res.outcome, "unconfirmed");
  assert.equal(res.error, "领取请求已提交，但暂未确认到账，请稍后刷新查看");
});

test("claimActivityOnce：确认时会话失效 → failed；claim 即 401 不再确认", async () => {
  const verifyExpired = stubFetch({
    [URL_OF.claim]: okData({}),
    [URL_OF.redeemStatus]: http401(),
  });
  const res = await claimActivityOnce(COOKIES, "act-1", { fetchImpl: verifyExpired.impl });
  assert.equal(res.outcome, "failed");
  assert.equal(verifyExpired.calls.length, 2);

  const claimExpired = stubFetch({ [URL_OF.claim]: http401() });
  const early = await claimActivityOnce(COOKIES, "act-1", { fetchImpl: claimExpired.impl });
  assert.equal(early.outcome, "failed");
  assert.equal(claimExpired.calls.length, 1);
});

test("claimActivityOnce：claim 网络抖动但状态已到账 → claimed", async () => {
  const { impl } = stubFetch({
    [URL_OF.claim]: () => {
      throw new TypeError("fetch failed");
    },
    [URL_OF.redeemStatus]: okData({ status: 20 }),
  });
  const res = await claimActivityOnce(COOKIES, "act-1", { fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.equal(res.outcome, "claimed");
});

test("claimActivityOnce：无效活动 ID 直接 failed，零请求", async () => {
  const res = await claimActivityOnce(COOKIES, "   ", { fetchImpl: () => assert.fail("不应发请求") });
  assert.equal(res.ok, false);
  assert.equal(res.outcome, "failed");
});

// ---------- redeemFixedCoupons ----------

/** 测试内按同一规格独立计算期望 couponCode，验证请求体接线。 */
function expectedCouponCode(serial) {
  const cipher = createCipheriv("aes-128-ecb", Buffer.from(COUPON_AES_KEY, "utf8"), null);
  return Buffer.concat([cipher.update(serial, "utf8"), cipher.final()]).toString("hex");
}

test("redeemFixedCoupons：序列号券带加密码，1001 按 already 成功", async () => {
  const { impl, calls } = stubFetch({
    [URL_OF.redeemCoupon]: (record) =>
      record.body.activityCode === FIXED_COUPONS[0].activityCode ? okData({}) : errCode(1001, "已领过"),
  });
  const results = await redeemFixedCoupons(COOKIES, { serial: "SN-TEST-123", fetchImpl: impl });
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], { activityCode: FIXED_COUPONS[0].activityCode, ok: true, already: false, message: "已领取" });
  assert.equal(results[1].ok, true);
  assert.equal(results[1].already, true);
  assert.match(results[1].message, /1001/);
  assert.equal(calls[0].body.couponCode, expectedCouponCode("SN-TEST-123"));
  assert.equal(calls[1].body.couponCode, "");
});

test("redeemFixedCoupons：非 1001 错误按失败报告", async () => {
  const { impl } = stubFetch({
    [URL_OF.redeemCoupon]: (record) =>
      record.body.activityCode === FIXED_COUPONS[0].activityCode ? errCode(500, "券不存在") : okData({}),
  });
  const results = await redeemFixedCoupons(COOKIES, { serial: "SN-TEST-123", fetchImpl: impl });
  assert.equal(results[0].ok, false);
  assert.equal(results[0].already, false);
  assert.match(results[0].message, /券不存在/);
  assert.equal(results[1].ok, true);
});

test("redeemFixedCoupons：空序列号跳过序列号券，无序列号券照常", async () => {
  const { impl, calls } = stubFetch({ [URL_OF.redeemCoupon]: okData({}) });
  const results = await redeemFixedCoupons(COOKIES, { serial: "", fetchImpl: impl });
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /BIOS 序列号/);
  assert.equal(results[1].ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.activityCode, FIXED_COUPONS[1].activityCode);
});

// ---------- claimDaily ----------

/** 每日流程组合桩：活动列表 + 状态（claim 后翻转）+ 固定券。 */
function dailyStub({ claimedAfter = true, couponMode = "1001", eligible = true, records } = {}) {
  const state = { claimed: false };
  const activity = { ...dailyRecord, eligible };
  const { impl, calls } = stubFetch({
    [URL_OF.activities]: okData({ pages: 1, records: records ?? [activity] }),
    [URL_OF.redeemStatus]: () => okData({ status: state.claimed ? 20 : 0 }),
    [URL_OF.claim]: () => {
      if (claimedAfter) state.claimed = true;
      return okData({ giftConfig: GIFT_CONFIG });
    },
    [URL_OF.redeemCoupon]: () => (couponMode === "1001" ? errCode(1001, "已领过") : couponMode === "ok" ? okData({}) : errCode(500, "券服务异常")),
  });
  return { impl, calls, state };
}

test("claimDaily：无会话 → ineligible", async () => {
  const res = await claimDaily(undefined, { fetchImpl: () => assert.fail("不应发请求") });
  assert.equal(res.outcome, "ineligible");
});

test("claimDaily：活动列表拉取失败 → failed（会话过期文案可触发宿主续期）", async () => {
  const { impl } = stubFetch({ [URL_OF.activities]: http401() });
  const res = await claimDaily(COOKIES, { fetchImpl: impl, serial: "SN-TEST" });
  assert.equal(res.outcome, "failed");
  assert.match(res.message, /过期/);
});

test("claimDaily：活动到账 + 固定券 1001 → claimed，消息含活动名与礼包摘要", async () => {
  const { impl, calls } = dailyStub({});
  const res = await claimDaily(COOKIES, { fetchImpl: impl, serial: "SN-TEST" });
  assert.equal(res.outcome, "claimed");
  assert.match(res.message, /每日免费领 Token/);
  assert.match(res.message, /SCNet-Max 3000 万 tokens（至 2026-12-24）/);
  assert.match(res.message, /固定券/);
  assert.equal(callsTo(calls, URL_OF.claim).length, 1);
  const couponCalls = callsTo(calls, URL_OF.redeemCoupon);
  assert.equal(couponCalls.length, 2);
  assert.equal(couponCalls[0].body.couponCode, expectedCouponCode("SN-TEST"));
});

test("claimDaily：活动未确认到账 → 整体 failed（固定券 1001 不救场）", async () => {
  const { impl } = dailyStub({ claimedAfter: false });
  const res = await claimDaily(COOKIES, { fetchImpl: impl, serial: "SN-TEST" });
  assert.equal(res.outcome, "failed");
  assert.match(res.message, /暂未确认到账/);
});

test("claimDaily：固定券真失败（非 1001）→ 整体 failed", async () => {
  const { impl } = dailyStub({ couponMode: "error", records: [] });
  const res = await claimDaily(COOKIES, { fetchImpl: impl, serial: "SN-TEST" });
  assert.equal(res.outcome, "failed");
  assert.match(res.message, /券服务异常/);
});

test("claimDaily：全部已领（活动 20 + 固定券 1001）→ done，不再 claim", async () => {
  const { impl, calls, state } = dailyStub({});
  state.claimed = true;
  const res = await claimDaily(COOKIES, { fetchImpl: impl, serial: "SN-TEST" });
  assert.equal(res.outcome, "done");
  assert.match(res.message, /今日已领取/);
  assert.equal(callsTo(calls, URL_OF.claim).length, 0);
});

test("claimDaily：无活动 + 固定券已领过 → done；固定券新领 → claimed", async () => {
  const quiet = dailyStub({ records: [] });
  const done = await claimDaily(COOKIES, { fetchImpl: quiet.impl, serial: "SN-TEST" });
  assert.equal(done.outcome, "done");
  assert.match(done.message, /没有可参与的每日活动/);

  const won = dailyStub({ records: [], couponMode: "ok" });
  const claimed = await claimDaily(COOKIES, { fetchImpl: won.impl, serial: "SN-TEST" });
  assert.equal(claimed.outcome, "claimed");
  assert.match(claimed.message, /固定券已领取 2 张/);
});

test("claimDaily：eligible=false 的活动不领取", async () => {
  const { impl, calls } = dailyStub({ eligible: false });
  const res = await claimDaily(COOKIES, { fetchImpl: impl, serial: "SN-TEST" });
  assert.equal(res.outcome, "done");
  assert.equal(callsTo(calls, URL_OF.claim).length, 0);
  assert.match(res.message, /不可参与/);
});

test("claimDaily：状态查询失败的活动计入失败 → failed", async () => {
  const { impl } = stubFetch({
    [URL_OF.activities]: okData({ pages: 1, records: [dailyRecord] }),
    [URL_OF.redeemStatus]: errCode(500, "状态接口异常"),
    [URL_OF.redeemCoupon]: errCode(1001, "已领过"),
  });
  const res = await claimDaily(COOKIES, { fetchImpl: impl, serial: "SN-TEST" });
  assert.equal(res.outcome, "failed");
  assert.match(res.message, /每日免费领 Token/);
  assert.match(res.message, /状态接口异常/);
});
