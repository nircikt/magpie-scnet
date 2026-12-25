import assert from "node:assert/strict";
import test from "node:test";
import { ScnetPlugin } from "../index.mjs";

const API = "https://api.scnet.cn/api/llm/v1";
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const fakeJwt = (expireAt) => `h.${b64url({ sub: "u", expireTime: expireAt })}.s`;
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const router = (routes) => async (input, init = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input?.url ?? String(input));
  for (const [needle, handler] of Object.entries(routes)) {
    if (url.includes(needle)) return handler(url, init);
  }
  return json({ code: "404", msg: `no route ${url}` }, 404);
};

const usageRoutes = {
  "/acx/llm/account/config/status": () => json({ code: "0", data: { accountId: "acc-1" } }),
  "/acx/charge/account/llmapi/resource/list/statistics": () =>
    json({
      code: "0",
      data: {
        list: [
          { status: "enable", resourceId: "SCNet-Max", balance: 100, purchaseCount: 1000, expireTime: "2026-12-31 23:59:59" },
          { status: "enable", resourceId: "GLM-5.4", balance: 5, purchaseCount: 10, expireTime: "2026-12-31" },
          { status: "disable", resourceId: "Qwen4-Max", balance: 999, purchaseCount: 1000, expireTime: "2026-12-31" },
        ],
      },
    }),
};

const sessionAuth = () => ({
  type: "oauth",
  access: "sk-live",
  cookies: { jsessionid: "js", Token: fakeJwt(Date.now() + 3600_000) },
  accountId: "acc-1",
  metadata: {},
});

test("config：未登录也有静态模型，SCNet-Max 带完整能力", async () => {
  const plugin = await ScnetPlugin({}, { fetch: async () => { throw new Error("不应发网络请求"); } });
  const cfg = {};
  await plugin.config(cfg);
  const provider = cfg.provider.scnet;
  assert.equal(provider.name, "超算互联网");
  assert.equal(provider.api, API);
  const model = provider.models["SCNet-Max"];
  assert.ok(model);
  assert.equal(model.tool_call, true);
  assert.deepEqual(model.modalities.input, ["text", "image"]);
  assert.deepEqual(model.modalities.output, ["text"]);
  assert.equal(model.reasoning, true);
  assert.ok(model.limit.context > 0);
  assert.equal(Object.keys(provider.models)[0], "SCNet-Max");
  assert.ok(Object.keys(provider.models).length >= 30);
});

test("provider.models：合并网关列表、补齐能力边界、标 FREE", async () => {
  const fetchImpl = router({
    "/api/llm/v1/models": () => json({ data: [{ id: "GLM-5.4" }, { id: "SCNet-Max" }, { id: "Brand-New" }] }),
    ...usageRoutes,
  });
  const plugin = await ScnetPlugin({}, { fetch: fetchImpl });
  const out = await plugin.provider.models({ models: {} }, { auth: sessionAuth() });
  assert.ok(out["SCNet-Max"]);
  assert.equal(out["SCNet-Max"].free, true);
  assert.equal(out["SCNet-Max"].tag, "FREE");
  assert.equal(out["SCNet-Max"].capabilities.input.text, true);
  assert.equal(out["SCNet-Max"].capabilities.input.image, true);
  assert.equal(out["SCNet-Max"].capabilities.output.text, true);
  assert.ok(out["GLM-5.4"].free);
  assert.equal(out["Brand-New"].free, false);
  assert.equal(out["Brand-New"].capabilities.toolcall, false);
  assert.equal(out["Brand-New"].capabilities.input.image, false);
  assert.equal(out["Brand-New"].limit, undefined);
});

test("provider.models：未登录返回静态目录", async () => {
  const plugin = await ScnetPlugin({}, { fetch: async () => { throw new Error("不应发网络请求"); } });
  const out = await plugin.provider.models({ models: {} }, {});
  assert.ok(out["SCNet-Max"]);
  assert.equal(out["SCNet-Max"].api.url, API);
});

test("usage：按模型汇总、合计窗口 aside、缓存生效", async () => {
  let creditCalls = 0;
  const fetchImpl = router({
    "/acx/llm/account/config/status": usageRoutes["/acx/llm/account/config/status"],
    "/acx/charge/account/llmapi/resource/list/statistics": (url, init) => {
      creditCalls += 1;
      return usageRoutes["/acx/charge/account/llmapi/resource/list/statistics"](url, init);
    },
  });
  const plugin = await ScnetPlugin({}, { fetch: fetchImpl });
  const auth = sessionAuth();
  const u = await plugin.auth.usage(async () => auth);
  assert.ok(u.windows.length >= 3);
  const total = u.windows.find((w) => w.name === "免费额度合计");
  assert.equal(total.aside, true);
  assert.equal(total.limit, 1010);
  assert.equal(total.amount, 105);
  assert.ok(Math.abs(total.used - (905 / 1010) * 100) < 0.01);
  const max = u.windows.find((w) => Array.isArray(w.models) && w.models.includes("SCNet-Max"));
  assert.equal(max.limit, 1000);
  assert.equal(max.amount, 100);
  assert.ok(Math.abs(max.used - 90) < 0.01);
  assert.match(max.runsOutAt, /^2026-12-31T/);
  assert.match(u.balance, /可用/);
  assert.equal("signIn" in u, false);
  assert.ok(!u.windows.some((w) => w.models?.includes("Qwen4-Max")));
  const before = creditCalls;
  await plugin.auth.usage(async () => auth);
  assert.equal(creditCalls, before, "60 秒内应命中缓存");
});

test("usage：纯 API Key 账号明确提示看不到明细", async () => {
  const plugin = await ScnetPlugin({}, { fetch: async () => json({ code: "404" }, 404) });
  const u = await plugin.auth.usage(async () => ({ type: "api", key: "sk-only" }));
  assert.deepEqual(u.windows, []);
  assert.match(u.error, /纯 API Key/);
  assert.equal(u.signIn, "kept");
});

test("checkin：活动领取、复查到账、固定券 1001 不算失败", async () => {
  let redeemed = false;
  const fetchImpl = router({
    "/acx/operation/market/activity/published/list": () =>
      json({
        code: "0",
        data: {
          records: [
            {
              marketActivityId: "A1",
              activityName: "每日免费领 3000 万 Tokens",
              status: "enable",
              hasResource: true,
              eligible: true,
              contentLinkExtra: "每日",
            },
          ],
          pages: 1,
        },
      }),
    "/acx/market/coupon/redeem-status": () =>
      json({ code: "0", data: { activityStatusList: [{ activityCode: "A1", status: redeemed ? 20 : 0 }] } }),
    "/acx/market/coupon/claim-and-redeem": () => {
      redeemed = true;
      return json({
        code: "0",
        data: { giftConfig: JSON.stringify([{ modelName: "SCNet-Max", tokenAmount: 30000000, validTime: "2026-12-31" }]) },
      });
    },
    "/acx/market/coupon/activity/redeem": () => json({ code: "1001", msg: "已领取" }),
  });
  const plugin = await ScnetPlugin({}, { fetch: fetchImpl });
  const r = await plugin.auth.checkin(async () => sessionAuth());
  assert.equal(r.outcome, "claimed");
  assert.match(r.message, /SCNet-Max/);
  assert.equal(redeemed, true);
});

test("账号密码登录：authorize 秒回，callback 完成登录并保存密码密文", async () => {
  const fresh = fakeJwt(Date.now() + 3600_000);
  let loginCalls = 0;
  const fetchImpl = router({
    "/ac/api/auth/loginDesktopClient.action": () => {
      loginCalls += 1;
      return json({ code: "0", data: { "X-Jwt-Access-Token": fresh, id: 42 } });
    },
    "/acx/llm/api-key/createActivityApiKey": () => json({ code: "0", data: { apiKey: "sk-abc" } }),
  });
  const plugin = await ScnetPlugin({}, { fetch: fetchImpl });
  const method = plugin.auth.methods.find((m) => m.label.includes("密码"));
  const step = await method.authorize({ username: "someone", password: "pw" });
  assert.equal(step.method, "auto");
  assert.equal(loginCalls, 0, "authorize 阶段不应发登录请求");
  const out = await step.callback();
  assert.equal(out.type, "success");
  assert.equal(out.access, "sk-abc");
  assert.ok(out.metadata.passwordCipher);
  assert.equal(out.cookies.Token, fresh);
  assert.ok(out.expires > Date.now());
  assert.equal(loginCalls, 1);
});

test("短信登录：发码 → 输码 → 换活动 Key", async () => {
  const fresh = fakeJwt(Date.now() + 3600_000);
  let sentPhone = "";
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("sendDesktopClientPhoneCode")) {
      sentPhone = new URLSearchParams(String(init.body)).get("phoneNum");
      return new Response(JSON.stringify({ code: "0", msg: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": "jsessionid=js1; Path=/" },
      });
    }
    if (url.includes("loginDesktopClientByPhoneCode")) {
      return json({ code: "0", data: { "X-Jwt-Access-Token": fresh, id: 7 } });
    }
    if (url.includes("createActivityApiKey")) return json({ code: "0", data: { apiKey: "sk-sms" } });
    return json({ code: "404", msg: url }, 404);
  };
  const plugin = await ScnetPlugin({}, { fetch: fetchImpl });
  const method = plugin.auth.methods.find((m) => m.label.includes("短信"));
  const step = await method.authorize({ phone: "13800138000" });
  assert.equal(step.method, "code");
  assert.equal(sentPhone, "13800138000");
  const out = await step.callback("123456");
  assert.equal(out.type, "success");
  assert.equal(out.access, "sk-sms");
  assert.equal(out.cookies.Token, fresh);
});

test("refresh：续期链成功并换新活动 Key，返回值不带 type", async () => {
  const fresh = fakeJwt(Date.now() + 3600_000);
  const cookieToken = fakeJwt(Date.now() - 1000);
  const fetchImpl = router({
    "/acx/user/users/current-user-info": () => json({ code: "0", data: { token: fresh, id: 42 } }),
    "/acx/llm/api-key/createActivityApiKey": () => json({ code: "0", data: { apiKey: "sk-new" } }),
  });
  const plugin = await ScnetPlugin({}, { fetch: fetchImpl });
  const out = await plugin.auth.refresh({
    type: "oauth",
    access: "sk-old",
    cookies: { jsessionid: "js", Token: cookieToken },
    jwt: cookieToken,
    metadata: {},
  });
  assert.equal(out.access, "sk-new");
  assert.equal(out.jwt, fresh);
  assert.equal(out.cookies.Token, cookieToken);
  assert.ok(out.expires > Date.now());
  assert.equal("type" in out, false);
});

test("loader：注入 Bearer、改写请求体、剥离调用方 Cookie", async () => {
  const seen = {};
  const fetchImpl = async (input, init = {}) => {
    seen.url = String(input);
    seen.headers = new Headers(init.headers);
    seen.body = JSON.parse(String(init.body));
    return json({ choices: [] });
  };
  const plugin = await ScnetPlugin({}, { fetch: fetchImpl });
  const got = await plugin.auth.loader(async () => ({ type: "api", key: "sk-live" }));
  assert.equal(got.baseURL, API);
  assert.equal(got.apiKey, "sk-live");
  assert.equal(typeof got.fetch, "function");
  const response = await got.fetch(`${API}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: "leak=1",
      "x-api-key": "leak",
      "x-magpie-effort": "off",
    },
    body: JSON.stringify({ model: "SCNet-Max", max_completion_tokens: 50, reasoning_effort: "off", messages: [] }),
  });
  assert.equal(response.status, 200);
  assert.equal(seen.headers.get("authorization"), "Bearer sk-live");
  assert.equal(seen.headers.get("cookie"), null);
  assert.equal(seen.headers.get("x-api-key"), null);
  assert.equal(seen.body.max_tokens, 50);
  assert.equal(seen.body.max_completion_tokens, undefined);
  assert.equal(seen.body.reasoning_effort, "none");
});

test("loader.fetch：SCNet-Max 配额不足映射 429 SCNET_FREE_CREDIT_EMPTY", async () => {
  const fetchImpl = async () => json({ error: { message: "Insufficient Balance", type: "invalid_request_error" } }, 402);
  const plugin = await ScnetPlugin({}, { fetch: fetchImpl });
  const got = await plugin.auth.loader(async () => ({ type: "api", key: "sk-live" }));
  const response = await got.fetch(`${API}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "SCNet-Max", messages: [] }),
  });
  assert.equal(response.status, 429);
  const body = await response.json();
  assert.equal(body.error.code, "SCNET_FREE_CREDIT_EMPTY");
  assert.equal(body.error.type, "insufficient_quota");
});

test("methods：提供五种登录入口", async () => {
  const plugin = await ScnetPlugin({}, { fetch: async () => json({ code: "0" }) });
  const labels = plugin.auth.methods.map((m) => m.label).join(" | ");
  assert.match(labels, /短信/);
  assert.match(labels, /密码/);
  assert.match(labels, /Cookie/);
  assert.match(labels, /客户端/);
  assert.match(labels, /API Key/);
  assert.equal(plugin.auth.methods.length, 5);
  assert.equal(plugin.provider.id, "scnet");
});
