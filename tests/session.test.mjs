// session.mjs 单测：全部注入 fetch 桩，不访问真实网络。

import assert from "node:assert/strict";
import test from "node:test";

import {
  activityApiKey,
  credentialsOf,
  currentUser,
  loginByDesktopToken,
  loginByPasswordAccount,
  loginByPasswordCipher,
  loginBySmsCode,
  renewSession,
  rsaEncryptPassword,
  sendSmsCode,
  sessionFromLogin,
} from "../src/session.mjs";
import { isSessionError, ScnetError } from "../src/http.mjs";

const PHONE = "13800138000";

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const fakeJwt = (exp) => `${b64url({ typ: "JWT" })}.${b64url({ sub: "u1", exp })}.sig`;

function reply(body, { status = 200, cookies = [], text } = {}) {
  const headers = new Headers();
  if (text === undefined) headers.set("content-type", "application/json");
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  const payload = text !== undefined ? text : body === undefined ? "" : JSON.stringify(body);
  return new Response(payload, { status, headers });
}

/** 按顺序匹配 URL 片段的 fetch 桩，同时记录每次请求。 */
function stubFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push({ url: target, init });
    for (const [part, handler] of routes) {
      if (target.includes(part)) return handler(target, init);
    }
    return reply({ code: "404", msg: `没有匹配的桩：${target}` }, { status: 404 });
  };
  return { fetchImpl, calls };
}

// ───────────────────────── RSA 密码加密 ─────────────────────────

test("rsaEncryptPassword：输出 base64 的 512 位密文，每次填充都不同", () => {
  const first = rsaEncryptPassword("s3cret-pass");
  const second = rsaEncryptPassword("s3cret-pass");
  assert.match(first, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(Buffer.from(first, "base64").length, 64);
  assert.ok(first.length > 60);
  assert.notEqual(first, second);
  assert.match(rsaEncryptPassword("中文密码也可以"), /^[A-Za-z0-9+/]+={0,2}$/);
});

// ───────────────────────── 登录响应解析 ─────────────────────────

test("sessionFromLogin：JWT 单独返回，平台 Token Cookie 原样保留", () => {
  const jwt = fakeJwt(1800000000000);
  const out = sessionFromLogin(
    { cookies: { jsessionid: "s1" }, cookie: "jsessionid=s1; Token=stale" },
    { code: "0", data: { "X-Jwt-Access-Token": jwt, id: 42 } },
  );
  assert.equal(out.jwt, jwt);
  assert.equal(out.uid, "42");
  assert.equal(out.cookies.jsessionid, "s1");
  // 平台 Token Cookie 与登录 JWT 可能是两个值；Cookie 不能被 JWT 覆盖。
  assert.equal(out.cookies.Token, "stale");
});

test("sessionFromLogin：token / desktopToken 回退，uid 也读 userId", () => {
  const jwt = fakeJwt(1800000000000);
  const byToken = sessionFromLogin({}, { data: { token: jwt, userId: "u-9" } });
  assert.equal(byToken.jwt, jwt);
  assert.equal(byToken.uid, "u-9");
  assert.deepEqual(byToken.cookies, { Token: jwt });

  const byDesktop = sessionFromLogin(null, { data: { desktopToken: ` ${jwt} ` } });
  assert.equal(byDesktop.jwt, jwt);
  assert.equal(byDesktop.uid, "");
});

test("sessionFromLogin：响应里没有 JWT 时抛 ScnetError", () => {
  assert.throws(
    () => sessionFromLogin({ cookie: "jsessionid=abc" }, { code: "0", data: { id: 1 } }),
    (error) => error instanceof ScnetError && /X-Jwt-Access-Token/.test(error.message),
  );
  assert.throws(() => sessionFromLogin({}, null), ScnetError);
});

// ───────────────────────── 短信登录 ─────────────────────────

test("sendSmsCode：成功后返回平台 Cookie 串", async () => {
  const { fetchImpl, calls } = stubFetch([
    [
      "sendDesktopClientPhoneCode.action",
      () =>
        reply(
          { code: "0", msg: "success" },
          { cookies: ["jsessionid=s-123; Path=/; HttpOnly", "route=r1; Path=/"] },
        ),
    ],
  ]);
  const out = await sendSmsCode(PHONE, { fetchImpl });
  assert.match(out.cookie, /jsessionid=s-123/);
  assert.match(out.cookie, /route=r1/);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sendDesktopClientPhoneCode\.action$/);
  assert.equal(calls[0].init.method, "POST");
  const params = new URLSearchParams(calls[0].init.body);
  assert.equal(params.get("phoneNum"), PHONE);
  // 与官方桌面客户端 axios 实例一致，不带浏览器 Origin/Referer/UA
  assert.equal(calls[0].init.headers.source, "Electron");
  assert.equal(calls[0].init.headers.version, "1.0.0");
  assert.equal(calls[0].init.headers.Origin, undefined);
  assert.equal(calls[0].init.headers.Referer, undefined);
  assert.equal(calls[0].init.headers["User-Agent"], undefined);
});

test("sendSmsCode：200 与空 code 都算成功", async () => {
  for (const body of [{ code: "200" }, {}, { code: "" }]) {
    const { fetchImpl } = stubFetch([["sendDesktopClientPhoneCode.action", () => reply(body)]]);
    const out = await sendSmsCode(PHONE, { fetchImpl });
    assert.equal(out.cookie, "");
  }
});

test("sendSmsCode：失败码抛带平台文案与业务码的 ScnetError", async () => {
  const { fetchImpl } = stubFetch([
    ["sendDesktopClientPhoneCode.action", () => reply({ code: "1005", msg: "发送太频繁，请稍后再试" })],
  ]);
  await assert.rejects(
    () => sendSmsCode(PHONE, { fetchImpl }),
    (error) =>
      error instanceof ScnetError &&
      error.code === "1005" &&
      error.status === 400 &&
      /发送太频繁/.test(error.message),
  );
});

test("sendSmsCode：HTTP 失败时保留状态码", async () => {
  const { fetchImpl } = stubFetch([
    ["sendDesktopClientPhoneCode.action", () => reply({ code: "500", msg: "服务异常" }, { status: 500 })],
  ]);
  await assert.rejects(
    () => sendSmsCode(PHONE, { fetchImpl }),
    (error) => error.status === 500 && error.code === "500" && /服务异常/.test(error.message),
  );
});

test("sendSmsCode：1016 / 1021 / 1022 给出可执行的中文提示", async () => {
  const cases = [
    ["1016", "sending message code failed", /平台短信通道发送失败/],
    ["1021", "too many requests", /5 分钟后重试/],
    ["1022", "phone not found", /手机号不存在/],
  ];
  for (const [code, msg, hint] of cases) {
    const { fetchImpl } = stubFetch([
      ["sendDesktopClientPhoneCode.action", () => reply({ code, msg })],
    ]);
    await assert.rejects(
      () => sendSmsCode(PHONE, { fetchImpl }),
      (error) => error instanceof ScnetError && error.code === code && hint.test(error.message),
    );
  }
});

test("loginBySmsCode：带回 Cookie 提交验证码并建立会话", async () => {
  const jwt = fakeJwt(1800000000000);
  const { fetchImpl, calls } = stubFetch([
    [
      "loginDesktopClientByPhoneCode.action",
      () =>
        reply(
          { code: "0", data: { "X-Jwt-Access-Token": jwt, id: "u-1" } },
          { cookies: ["jsessionid=post-login; Path=/"] },
        ),
    ],
  ]);
  const out = await loginBySmsCode("123456", "jsessionid=s-123", { fetchImpl });
  assert.equal(out.jwt, jwt);
  assert.equal(out.uid, "u-1");
  assert.equal(out.cookies.jsessionid, "post-login");
  assert.equal(out.cookies.Token, jwt);
  const params = new URLSearchParams(calls[0].init.body);
  assert.equal(params.get("messageCode"), "123456");
  assert.equal(params.get("isSevenDaysValidity"), "true");
  assert.equal(calls[0].init.headers.Cookie, "jsessionid=s-123");
});

test("loginBySmsCode：错误码转成 401 风格 ScnetError", async () => {
  const { fetchImpl } = stubFetch([
    ["loginDesktopClientByPhoneCode.action", () => reply({ code: "401", msg: "验证码不正确" })],
  ]);
  await assert.rejects(
    () => loginBySmsCode("000000", "c", { fetchImpl }),
    (error) => error.status === 401 && error.code === "401" && /验证码不正确/.test(error.message),
  );
});

test("loginBySmsCode：平台说成功但缺令牌时仍抛错", async () => {
  const { fetchImpl } = stubFetch([
    ["loginDesktopClientByPhoneCode.action", () => reply({ code: "0", data: {} })],
  ]);
  await assert.rejects(() => loginBySmsCode("123456", "", { fetchImpl }), ScnetError);
});

// ───────────────────────── 账号密码 / 桌面令牌登录 ─────────────────────────

test("loginByPasswordAccount：RSA 加密密码，并把密文一并返回", async () => {
  const jwt = fakeJwt(1800000000000);
  const { fetchImpl, calls } = stubFetch([
    ["loginDesktopClient.action", () => reply({ code: "0", data: { "X-Jwt-Access-Token": jwt, id: 7 } })],
  ]);
  const out = await loginByPasswordAccount("act-user", "my-password", { fetchImpl });
  assert.equal(out.jwt, jwt);
  assert.equal(out.uid, "7");
  assert.match(out.passwordCipher, /^[A-Za-z0-9+/]+={0,2}$/);
  const params = new URLSearchParams(calls[0].init.body);
  assert.equal(params.get("username"), "act-user");
  assert.equal(params.get("password"), out.passwordCipher);
  assert.notEqual(params.get("password"), "my-password");
  assert.equal(params.get("captcha"), "");
  assert.equal(params.get("captchaKey"), "");
  assert.equal(params.get("encrypted"), "true");
  assert.equal(params.get("isSevenDaysValidity"), "true");
});

test("loginByPasswordAccount：1014 文案说明登录名不是手机号并给替代方式", async () => {
  const { fetchImpl } = stubFetch([
    ["loginDesktopClient.action", () => reply({ code: "1014", msg: "user not exist or password not correct" })],
  ]);
  await assert.rejects(
    () => loginByPasswordAccount(PHONE, "pw", { fetchImpl }),
    (error) =>
      error instanceof ScnetError &&
      error.code === "1014" &&
      error.status === 401 &&
      /登录名不是手机号/.test(error.message) &&
      /短信验证码/.test(error.message) &&
      /客户端导入/.test(error.message),
  );
});

test("loginByPasswordAccount：其它失败保留平台原文", async () => {
  const { fetchImpl } = stubFetch([["loginDesktopClient.action", () => reply({ code: "1000", msg: "账号被锁定" })]]);
  await assert.rejects(
    () => loginByPasswordAccount("u", "p", { fetchImpl }),
    (error) => error.code === "1000" && /账号被锁定/.test(error.message),
  );
});

test("loginByDesktopToken：用桌面令牌换新会话", async () => {
  const jwt = fakeJwt(1800000000000);
  const { fetchImpl, calls } = stubFetch([
    ["loginDesktopClientByToken.action", () => reply({ code: "0", data: { token: jwt, userId: 8 } })],
  ]);
  const out = await loginByDesktopToken("desk-token", { fetchImpl });
  assert.equal(out.jwt, jwt);
  assert.equal(out.uid, "8");
  const params = new URLSearchParams(calls[0].init.body);
  assert.equal(params.get("desktopToken"), "desk-token");
  assert.equal(params.get("sensors_anon_id"), "");
});

test("loginByDesktopToken：1015 视为会话过期", async () => {
  const { fetchImpl } = stubFetch([
    ["loginDesktopClientByToken.action", () => reply({ code: "1015", msg: "token is invalid or expired" })],
  ]);
  await assert.rejects(
    () => loginByDesktopToken("old", { fetchImpl }),
    (error) => error.status === 401 && error.code === "1015" && isSessionError(error),
  );
});

test("loginByPasswordCipher：密码直接传密文，不带验证码字段", async () => {
  const jwt = fakeJwt(1800000000000);
  const { fetchImpl, calls } = stubFetch([
    ["loginDesktopClient.action", () => reply({ code: "0", data: { "X-Jwt-Access-Token": jwt, id: 9 } })],
  ]);
  const out = await loginByPasswordCipher("act-user", "CIPHER==", { fetchImpl });
  assert.equal(out.jwt, jwt);
  assert.equal(out.uid, "9");
  const params = new URLSearchParams(calls[0].init.body);
  assert.equal(params.get("username"), "act-user");
  assert.equal(params.get("password"), "CIPHER==");
  assert.equal(params.get("encrypted"), "true");
  assert.equal(params.get("isSevenDaysValidity"), "true");
  assert.equal(params.has("captcha"), false);
  assert.equal(params.has("captchaKey"), false);
});

test("loginByPasswordCipher：平台拒绝时抛 401 风格错误", async () => {
  const { fetchImpl } = stubFetch([
    ["loginDesktopClient.action", () => reply({ code: "1014", msg: "bad credentials" })],
  ]);
  await assert.rejects(
    () => loginByPasswordCipher("u", "CIPHER==", { fetchImpl }),
    (error) => error.status === 401 && error.code === "1014" && /bad credentials/.test(error.message),
  );
});

// ───────────────────────── 当前用户 ─────────────────────────

test("currentUser：吸收 Set-Cookie 与续期 Token，返回用户信息", async () => {
  const oldToken = fakeJwt(1700000000000);
  const newToken = fakeJwt(1800000000000);
  const { fetchImpl, calls } = stubFetch([
    [
      "user/users/current-user-info",
      () =>
        reply(
          { code: "0", data: { id: 42, userName: "alice", mobilephoneNum: "13812341234", token: newToken } },
          { cookies: ["jsessionid=s-new; Path=/"] },
        ),
    ],
  ]);
  const out = await currentUser({ jsessionid: "s-old", Token: oldToken }, { fetchImpl });
  assert.equal(out.user.id, "42");
  assert.equal(out.user.userName, "alice");
  assert.equal(out.user.mobilephoneNum, "13812341234");
  assert.equal(out.cookies.jsessionid, "s-new");
  assert.equal(out.jwt, newToken);
  assert.equal(out.cookies.Token, oldToken);
  const call = calls[0];
  assert.equal(call.init.method, "GET");
  assert.equal(call.init.body, undefined);
  assert.match(call.url, /includeToken=true&refresh=true/);
  assert.equal(call.init.headers.Token, oldToken);
  assert.match(call.init.headers.Cookie, /jsessionid=s-old/);
});

test("currentUser：响应缺 id 时抛非会话错误", async () => {
  const { fetchImpl } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "0", data: { userName: "nobody" } })],
  ]);
  await assert.rejects(
    () => currentUser({ Token: fakeJwt(1800000000000) }, { fetchImpl }),
    (error) => error instanceof ScnetError && error.status === 502 && isSessionError(error) === false,
  );
});

test("currentUser：401 会话错误保持原样", async () => {
  const { fetchImpl } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "401", msg: "用户未登录" }, { status: 401 })],
  ]);
  await assert.rejects(
    () => currentUser({ Token: "old" }, { fetchImpl }),
    (error) => error.signIn === "expired" && isSessionError(error),
  );
});

// ───────────────────────── 活动 API Key ─────────────────────────

test("activityApiKey：成功时返回 key、baseUrl 与吸收后的 Cookie", async () => {
  const { fetchImpl, calls } = stubFetch([
    [
      "createActivityApiKey",
      () =>
        reply(
          { code: "0", data: { apiKey: "sk-abc123", baseUrl: "https://api.scnet.cn/api/llm/v1" } },
          { cookies: ["Token=refreshed; Path=/"] },
        ),
    ],
  ]);
  const out = await activityApiKey({ jsessionid: "s1", Token: "t1" }, { fetchImpl });
  assert.equal(out.key, "sk-abc123");
  assert.equal(out.baseUrl, "https://api.scnet.cn/api/llm/v1");
  assert.equal(out.cookies.Token, "refreshed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, "{}");
});

test("activityApiKey：尚未开通时按 accountStatus → authorize → 重试一次", async () => {
  const events = [];
  let created = 0;
  let authorizeBody = "";
  const { fetchImpl } = stubFetch([
    [
      "createActivityApiKey",
      () => {
        created += 1;
        events.push(`create:${created}`);
        return created === 1
          ? reply({ code: "500", msg: "模型服务尚未开通" })
          : reply({ code: "0", data: { apiKey: "sk-retry-1" } });
      },
    ],
    [
      "/llm/account/config/status",
      () => {
        events.push("status");
        return reply({ code: "0", data: { accountId: "acct-1" } });
      },
    ],
    [
      "/llm/account/config/authorize",
      (_url, init) => {
        events.push("authorize");
        authorizeBody = String(init.body);
        return reply({ code: "0", data: {} });
      },
    ],
  ]);
  const out = await activityApiKey({ Token: "t" }, { fetchImpl });
  assert.equal(out.key, "sk-retry-1");
  assert.deepEqual(events, ["create:1", "status", "authorize", "create:2"]);
  assert.deepEqual(JSON.parse(authorizeBody), { accountId: "acct-1" });
});

test("activityApiKey：accountStatus 无 accountId 时取用户组 Leader", async () => {
  let created = 0;
  let authorizeBody = "";
  const { fetchImpl } = stubFetch([
    [
      "createActivityApiKey",
      () => {
        created += 1;
        return created === 1
          ? reply({ code: "500", msg: "model service not enabled" })
          : reply({ code: "0", data: { apiKey: "sk-leader" } });
      },
    ],
    ["/llm/account/config/status", () => reply({ code: "0", data: {} })],
    [
      "curuser-group-list",
      () =>
        reply({
          code: "0",
          data: [
            { accountId: "first-group", isGroupLeader: "Member" },
            { accountId: "leader-group", isGroupLeader: "Leader" },
          ],
        }),
    ],
    [
      "/llm/account/config/authorize",
      (_url, init) => {
        authorizeBody = String(init.body);
        return reply({ code: "0", data: {} });
      },
    ],
  ]);
  const out = await activityApiKey({ Token: "t" }, { fetchImpl });
  assert.equal(out.key, "sk-leader");
  assert.equal(created, 2);
  assert.deepEqual(JSON.parse(authorizeBody), { accountId: "leader-group" });
});

test("activityApiKey：用户组空时回退 clusterUser 的第一个 accountId", async () => {
  let created = 0;
  let authorizeBody = "";
  const { fetchImpl } = stubFetch([
    [
      "createActivityApiKey",
      () => {
        created += 1;
        return created === 1
          ? reply({ code: "500", msg: "模型服务尚未开通" })
          : reply({ code: "0", data: { apiKey: "sk-cluster" } });
      },
    ],
    ["/llm/account/config/status", () => reply({ code: "0", data: {} })],
    ["curuser-group-list", () => reply({ code: "0", data: [] })],
    [
      "cluster-user-detail",
      () => reply({ code: "0", data: [{ accountId: "cluster-1" }, { accountId: "cluster-2" }] }),
    ],
    [
      "/llm/account/config/authorize",
      (_url, init) => {
        authorizeBody = String(init.body);
        return reply({ code: "0", data: {} });
      },
    ],
  ]);
  const out = await activityApiKey({ Token: "t" }, { fetchImpl });
  assert.equal(out.key, "sk-cluster");
  assert.deepEqual(JSON.parse(authorizeBody), { accountId: "cluster-1" });
});

test("activityApiKey：开通失败被忽略，重试仍失败时抛出平台原话", async () => {
  let created = 0;
  const { fetchImpl, calls } = stubFetch([
    [
      "createActivityApiKey",
      () => {
        created += 1;
        return reply({ code: "500", msg: "模型服务尚未开通" });
      },
    ],
    ["/llm/account/config/status", () => reply({ code: "0", data: { accountId: "acct-9" } })],
    ["/llm/account/config/authorize", () => reply({ code: "500", msg: "开通失败" }, { status: 500 })],
  ]);
  await assert.rejects(
    () => activityApiKey({ Token: "t" }, { fetchImpl }),
    (error) => error instanceof ScnetError && /模型服务尚未开通/.test(error.message),
  );
  assert.equal(created, 2);
  assert.equal(calls.filter((call) => call.url.includes("config/authorize")).length, 1);
});

test("activityApiKey：401 直接抛会话错误，不尝试开通", async () => {
  const { fetchImpl, calls } = stubFetch([
    ["createActivityApiKey", () => reply({ code: "401", msg: "用户未登录" }, { status: 401 })],
    ["/llm/account/config/status", () => reply({ code: "0", data: { accountId: "x" } })],
  ]);
  await assert.rejects(
    () => activityApiKey({ Token: "t" }, { fetchImpl }),
    (error) => error.signIn === "expired" && error.status === 401,
  );
  assert.equal(calls.length, 1);
});

test("activityApiKey：其它业务失败不触自动开通", async () => {
  const { fetchImpl, calls } = stubFetch([
    ["createActivityApiKey", () => reply({ code: "500", msg: "系统繁忙" })],
    ["/llm/account/config/authorize", () => reply({ code: "0", data: {} })],
  ]);
  await assert.rejects(
    () => activityApiKey({ Token: "t" }, { fetchImpl }),
    (error) => error.code === "500" && /系统繁忙/.test(error.message),
  );
  assert.equal(calls.length, 1);
});

test("activityApiKey：apiKey 不是 sk- 开头时判失败", async () => {
  const { fetchImpl } = stubFetch([
    ["createActivityApiKey", () => reply({ code: "0", data: { apiKey: "plain-key" } })],
  ]);
  await assert.rejects(
    () => activityApiKey({ Token: "t" }, { fetchImpl }),
    (error) => error instanceof ScnetError && /sk-/.test(error.message),
  );
  const missing = stubFetch([["createActivityApiKey", () => reply({ code: "0", data: {} })]]);
  await assert.rejects(() => activityApiKey({ Token: "t" }, { fetchImpl: missing.fetchImpl }), ScnetError);
});

// ───────────────────────── 凭据提取 ─────────────────────────

test("credentialsOf：只从 metadata 读取账号与密码密文", () => {
  assert.deepEqual(credentialsOf({ metadata: { username: "u", passwordCipher: "c" } }), {
    username: "u",
    passwordCipher: "c",
  });
  assert.deepEqual(credentialsOf({ metadata: { username: "u" } }), { username: "u", passwordCipher: "" });
  assert.deepEqual(credentialsOf({}), { username: "", passwordCipher: "" });
  assert.deepEqual(credentialsOf(undefined), { username: "", passwordCipher: "" });
  assert.deepEqual(credentialsOf({ metadata: { username: 123, passwordCipher: null } }), {
    username: "123",
    passwordCipher: "",
  });
});

// ───────────────────────── 续期链 ─────────────────────────

test("renewSession 第一档：current-user 续期成功", async () => {
  const oldToken = fakeJwt(1700000000000);
  const newToken = fakeJwt(1800000000000);
  const { fetchImpl, calls } = stubFetch([
    [
      "user/users/current-user-info",
      () => reply({ code: "0", data: { id: 5, token: newToken } }, { cookies: ["jsessionid=s-new; Path=/"] }),
    ],
  ]);
  const out = await renewSession(
    { cookies: { jsessionid: "s-old", Token: oldToken }, credentials: {} },
    { fetchImpl },
  );
  assert.equal(out.via, "current-user");
  assert.equal(out.jwt, newToken);
  assert.equal(out.cookies.Token, oldToken);
  assert.equal(out.cookies.jsessionid, "s-new");
  assert.equal(calls.length, 1);
});

test("renewSession 第二档：current-user 401 后用桌面令牌换新会话", async () => {
  const oldToken = fakeJwt(1700000000000);
  const newToken = fakeJwt(1800000000000);
  let desktopTokenSent = "";
  const { fetchImpl, calls } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "401", msg: "用户未登录" }, { status: 401 })],
    [
      "loginDesktopClientByToken.action",
      (_url, init) => {
        desktopTokenSent = new URLSearchParams(init.body).get("desktopToken");
        return reply({ code: "0", data: { "X-Jwt-Access-Token": newToken } });
      },
    ],
  ]);
  const out = await renewSession(
    { cookies: { jsessionid: "s1", Token: oldToken }, credentials: {} },
    { fetchImpl },
  );
  assert.equal(out.via, "desktop-token");
  assert.equal(out.jwt, newToken);
  assert.equal(desktopTokenSent, oldToken);
  assert.equal(calls.length, 2);
});

test("renewSession 第三档：换票 1015 后用账号密码密文重登", async () => {
  const oldToken = fakeJwt(1700000000000);
  const newToken = fakeJwt(1800000000000);
  let formBody = "";
  const { fetchImpl, calls } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "401" }, { status: 401 })],
    ["loginDesktopClientByToken.action", () => reply({ code: "1015", msg: "token is invalid or expired" })],
    [
      "loginDesktopClient.action",
      (_url, init) => {
        formBody = String(init.body);
        return reply({ code: "0", data: { "X-Jwt-Access-Token": newToken, id: 5 } });
      },
    ],
  ]);
  const out = await renewSession(
    {
      cookies: { jsessionid: "s1", Token: oldToken },
      credentials: { username: "act-user", passwordCipher: "CIPHER" },
    },
    { fetchImpl },
  );
  assert.equal(out.via, "password");
  assert.equal(out.jwt, newToken);
  const params = new URLSearchParams(formBody);
  assert.equal(params.get("username"), "act-user");
  assert.equal(params.get("password"), "CIPHER");
  assert.equal(params.get("encrypted"), "true");
  assert.equal(params.has("captcha"), false);
  assert.equal(calls.length, 3);
});

test("renewSession：没有密码密文且两档都失败时判为 expired", async () => {
  const { fetchImpl } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "401" }, { status: 401 })],
    ["loginDesktopClientByToken.action", () => reply({ code: "1015" })],
  ]);
  await assert.rejects(
    () => renewSession({ cookies: { Token: fakeJwt(1) }, credentials: {} }, { fetchImpl }),
    (error) =>
      error instanceof ScnetError &&
      error.status === 401 &&
      error.code === "401" &&
      error.signIn === "expired" &&
      error.message === "超算互联网登录已失效，请重新登录" &&
      isSessionError(error),
  );
});

test("renewSession：三档全失败判为 expired", async () => {
  const { fetchImpl } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "401" }, { status: 401 })],
    ["loginDesktopClientByToken.action", () => reply({ code: "1015" })],
    ["loginDesktopClient.action", () => reply({ code: "1014", msg: "bad" })],
  ]);
  await assert.rejects(
    () =>
      renewSession(
        { cookies: { Token: fakeJwt(1) }, credentials: { username: "u", passwordCipher: "c" } },
        { fetchImpl },
      ),
    (error) =>
      error instanceof ScnetError &&
      error.signIn === "expired" &&
      error.message === "超算互联网登录已失效，请重新登录",
  );
});

test("renewSession：非会话错误（5xx）不降级，直接抛出", async () => {
  const { fetchImpl, calls } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "500", msg: "服务端繁忙" }, { status: 500 })],
    [
      "loginDesktopClientByToken.action",
      () => reply({ code: "0", data: { "X-Jwt-Access-Token": fakeJwt(1800000000000) } }),
    ],
  ]);
  await assert.rejects(
    () =>
      renewSession(
        { cookies: { Token: fakeJwt(1) }, credentials: { username: "u", passwordCipher: "c" } },
        { fetchImpl },
      ),
    (error) =>
      error instanceof ScnetError &&
      error.status === 500 &&
      error.signIn === undefined &&
      isSessionError(error) === false,
  );
  assert.equal(calls.length, 1);
});

test("renewSession：换票阶段 5xx 同样不继续降级", async () => {
  let passwordCalls = 0;
  const { fetchImpl, calls } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "401" }, { status: 401 })],
    ["loginDesktopClientByToken.action", () => reply({ code: "500", msg: "网关异常" }, { status: 500 })],
    [
      "loginDesktopClient.action",
      () => {
        passwordCalls += 1;
        return reply({ code: "0", data: { "X-Jwt-Access-Token": fakeJwt(1800000000000) } });
      },
    ],
  ]);
  await assert.rejects(
    () =>
      renewSession(
        { cookies: { Token: fakeJwt(1) }, credentials: { username: "u", passwordCipher: "c" } },
        { fetchImpl },
      ),
    (error) => error.status === 500 && isSessionError(error) === false,
  );
  assert.equal(calls.length, 2);
  assert.equal(passwordCalls, 0);
});

test("renewSession：没有 Token 且凭据不完整时判为 expired", async () => {
  const { fetchImpl } = stubFetch([
    ["user/users/current-user-info", () => reply({ code: "401" }, { status: 401 })],
  ]);
  await assert.rejects(
    () => renewSession({ cookies: { jsessionid: "s1" }, credentials: { username: "u" } }, { fetchImpl }),
    (error) => error.signIn === "expired" && error.code === "401",
  );
});
