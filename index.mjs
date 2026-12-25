// 超算互联网（SCNet）Magpie provider 入口：只做装配，协议细节在 src/。

import {
  BASE,
  KEY_TTL_MS,
  PROVIDER,
  PROVIDER_NAME,
  SESSION_TTL_MS,
  WWW,
} from "./src/constants.mjs";
import { ICON } from "./src/icon.mjs";
import { isSessionError, normalizeCookies } from "./src/http.mjs";
import { jwtExpiryMs } from "./src/tokens.mjs";
import {
  activityApiKey,
  credentialsOf,
  currentUser,
  loginByPasswordAccount,
  loginBySmsCode,
  renewSession,
  sendSmsCode,
} from "./src/session.mjs";
import { maskPhone, readClientApiKey, readClientSession } from "./src/client.mjs";
import { buildStaticModels, buildProviderModels, freeIdsFromCredits, listLiveMetas, loadMetaList } from "./src/catalog.mjs";
import { buildUsage, claimDaily, fetchCreditStatistics } from "./src/benefits.mjs";
import { createScnetFetch } from "./src/relay.mjs";

const REFRESH_LEAD_MS = 5 * 60_000;
const USAGE_SUCCESS_TTL_MS = 60_000;
const USAGE_FAILURE_TTL_MS = 5_000;
const CHECKIN_COOLDOWN_MS = 30 * 60_000;

function keyOf(auth) {
  if (!auth || typeof auth !== "object") return "";
  const raw = auth.type === "api" ? auth.key : (auth.access ?? auth.key);
  return typeof raw === "string" ? raw.trim() : "";
}

function cookiesOf(auth) {
  return normalizeCookies(auth?.cookies);
}

function jwtOf(auth) {
  const raw = auth?.jwt ?? auth?.token;
  return typeof raw === "string" ? raw.trim() : "";
}

function expiryOf(jwt) {
  const exp = jwtExpiryMs(jwt);
  return exp > 0 ? exp : Date.now() + SESSION_TTL_MS;
}

function cacheKeyOf(auth, cookies) {
  // 只用凭据的哈希做键，避免把令牌原文长期留在内存键里。
  let hash = 0x811c9dc5;
  const text = `${auth?.accountId ?? auth?.uid ?? ""}\u0000${cookies?.jsessionid ?? ""}\u0000${cookies?.Token ?? ""}`;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}

export const ScnetPlugin = async ({ client } = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch;

  const log = (level, message) => {
    try {
      client?.app?.log?.({ body: { service: PROVIDER, level, message } });
    } catch {
      /* 日志失败不影响主流程 */
    }
  };

  const persistAuth = async (record) => {
    try {
      await client?.auth?.set?.({ path: { id: PROVIDER }, body: record });
    } catch (e) {
      log("warn", `登录态写回失败：${e?.message ?? e}`);
    }
  };

  const successRecord = ({ key, cookies, jwt, uid, metadata, accountId }) => {
    const validCookies = normalizeCookies(cookies);
    const validJwt = String(jwt ?? "").trim();
    return {
      type: "success",
      access: key,
      refresh: "",
      expires: validJwt ? expiryOf(validJwt) : Date.now() + KEY_TTL_MS,
      accountId: String(accountId || uid || "scnet"),
      uid: String(uid || ""),
      ...(validCookies ? { cookies: validCookies } : {}),
      ...(validJwt ? { jwt: validJwt } : {}),
      metadata: metadata ?? {},
    };
  };

  /** 网页会话 → 活动 API Key → 登录成功记录。 */
  const finishWebLogin = async (session, metadata, accountId) => {
    const ensured = await activityApiKey(session.cookies, { fetchImpl });
    const cookies = normalizeCookies(ensured.cookies) ?? normalizeCookies(session.cookies);
    return successRecord({
      key: ensured.key,
      cookies,
      jwt: ensured.jwt || session.jwt,
      uid: session.uid,
      metadata,
      accountId,
    });
  };

  /** 会话失效时就地续一次；失败返回 null。 */
  const renewCookies = async (auth) => {
    const cookies = cookiesOf(auth);
    const jwt = jwtOf(auth);
    if (!cookies?.Token && !jwt) return null;
    try {
      const renewed = await renewSession({ cookies, jwt, credentials: credentialsOf(auth) }, { fetchImpl });
      const ensured = await activityApiKey(renewed.cookies, { fetchImpl, jwt: renewed.jwt });
      const nextCookies = normalizeCookies(ensured.cookies) ?? normalizeCookies(renewed.cookies);
      const next = {
        ...auth,
        access: ensured.key,
        cookies: nextCookies,
        jwt: ensured.jwt || renewed.jwt,
        expires: expiryOf(ensured.jwt || renewed.jwt),
      };
      await persistAuth(next);
      log("info", `登录续期成功（${renewed.via}）`);
      return { auth: next, cookies: nextCookies, jwt: next.jwt };
    } catch (e) {
      log("warn", `登录续期失败：${e?.message ?? e}`);
      return null;
    }
  };

  const usageCache = new Map();
  const checkinMemo = new Map();

  const methods = [
    {
      type: "oauth",
      label: "手机号 + 短信验证码",
      prompts: [
        {
          type: "text",
          key: "phone",
          message: "手机号（中国大陆 11 位）",
          placeholder: "13800000000",
          validate: (value) => (/^1\d{10}$/.test(String(value ?? "").replace(/[^\d]/g, "")) ? undefined : "请填写 11 位手机号"),
        },
      ],
      async authorize(inputs) {
        let phone;
        try {
          phone = String(inputs?.phone ?? "").replace(/[^\d]/g, "");
          if (!/^1\d{10}$/.test(phone)) throw new Error("请填写 11 位手机号");
        } catch (e) {
          return { type: "failed", error: String(e?.message ?? e) };
        }
        let sent;
        try {
          sent = await sendSmsCode(phone, { fetchImpl });
          log("info", `验证码已发送（尾号 ${phone.slice(-4)}）`);
        } catch (e) {
          return { type: "failed", error: String(e?.message ?? e) };
        }
        return {
          url: "",
          method: "code",
          instructions: `验证码已发送至 ${phone.slice(0, 3)}****${phone.slice(-4)}，输入 6 位数字完成登录。短信登录不能静默续期，长期使用建议选择「账号 + 密码」。`,
          async callback(code) {
            const value = String(typeof code === "string" ? code : (code?.code ?? code?.value ?? "")).trim();
            if (!/^\d{6}$/.test(value)) return { type: "failed", error: "验证码是 6 位数字" };
            try {
              const session = await loginBySmsCode(value, sent.cookie, { fetchImpl });
              return await finishWebLogin(session, { phone }, phone);
            } catch (e) {
              return { type: "failed", error: String(e?.message ?? e) };
            }
          },
        };
      },
    },
    {
      type: "oauth",
      label: "账号 + 密码（可自动续期）",
      prompts: [
        { type: "text", key: "username", message: "超算互联网登录名", placeholder: "登录名或手机号" },
        { type: "password", key: "password", message: "密码", placeholder: "登录密码" },
      ],
      async authorize(inputs) {
        const username = String(inputs?.username ?? "").trim();
        const password = String(inputs?.password ?? "");
        if (!username || !password) return { type: "failed", error: "账号和密码都要填" };
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: "正在登录超算互联网并换取模型服务 Key…",
          async callback() {
            try {
              const session = await loginByPasswordAccount(username, password, { fetchImpl });
              return await finishWebLogin(
                session,
                { username, passwordCipher: session.passwordCipher },
                username,
              );
            } catch (e) {
              return { type: "failed", error: String(e?.message ?? e) };
            }
          },
        };
      },
    },
    {
      type: "oauth",
      label: "网页 Cookie 登录",
      async authorize() {
        return {
          url: `${WWW}/ui/console/index.html#/llm/free-credit`,
          opened: true,
          method: "code",
          instructions: [
            "在打开的 SCNet 控制台完成登录，然后按以下步骤复制 Cookie：",
            "1. 按 F12 打开开发者工具，切换到「网络（Network）」；",
            "2. 刷新页面，点击任意发往 www.scnet.cn 的请求；",
            "3. 在请求头里找到 Cookie，复制整行值（需包含 Token 或 jsessionid）粘贴到下方。",
          ].join("\n"),
          async callback(raw) {
            const cookies = normalizeCookies(typeof raw === "string" ? raw : (raw?.code ?? raw?.value ?? ""));
            if (!cookies) return { type: "failed", error: "未识别到有效 Cookie（需包含 Token 或 jsessionid）" };
            try {
              const info = await currentUser(cookies, { fetchImpl, jwt: cookies.Token });
              const session = {
                jwt: info.jwt || cookies.Token || "",
                cookies: info.cookies ?? cookies,
                uid: info.user.id,
              };
              const phone = maskPhone(info.user.mobilephoneNum);
              return await finishWebLogin(
                session,
                { userName: info.user.userName, phone },
                phone || info.user.userName || info.user.id,
              );
            } catch (e) {
              return { type: "failed", error: `Cookie 无效或已过期：${e?.message ?? e}` };
            }
          },
        };
      },
    },
    {
      type: "oauth",
      label: "从本机超算客户端导入",
      async authorize() {
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: "正在读取本机 SCNet 客户端登录状态与模型服务 Key…",
          async callback() {
            try {
              const found = readClientSession();
              if (found?.jwt) {
                let cookies = found.cookies ?? normalizeCookies(found.cookie) ?? {};
                let metadata = { source: `client:${found.source || "session"}` };
                let info = found.info ?? {};
                try {
                  const cur = await currentUser(cookies, { fetchImpl, jwt: found.jwt });
                  cookies = cur.cookies ?? cookies;
                  info = cur.user ?? info;
                } catch (e) {
                  if (!isSessionError(e)) throw e;
                  const auto = found.autoLogin;
                  if (auto?.username && auto?.password) {
                    const session = await loginByPasswordAccount(String(auto.username), String(auto.password), { fetchImpl });
                    cookies = session.cookies;
                    metadata = {
                      ...metadata,
                      username: String(auto.username),
                      passwordCipher: session.passwordCipher,
                    };
                    info = { ...info, id: session.uid };
                  } else {
                    const fallback = readClientApiKey();
                    if (fallback?.key) {
                      return { type: "success", access: fallback.key, metadata: { source: "client-key" } };
                    }
                    throw e;
                  }
                }
                const ensured = await activityApiKey(cookies, { fetchImpl, jwt: found.jwt });
                const nextCookies = normalizeCookies(ensured.cookies) ?? cookies;
                const phone = maskPhone(info.mobilephoneNum);
                return successRecord({
                  key: ensured.key,
                  cookies: nextCookies,
                  jwt: ensured.jwt || found.jwt,
                  uid: String(info.id ?? info.userId ?? ""),
                  metadata: {
                    ...metadata,
                    userName: info.userName,
                    phone,
                  },
                  accountId: phone || info.userName || info.id,
                });
              }
              const fallback = readClientApiKey();
              if (fallback?.key) {
                return { type: "success", access: fallback.key, metadata: { source: "client-key" } };
              }
              return {
                type: "failed",
                error: "没找到 SCNet 客户端登录状态或模型服务 Key：先打开客户端并登录（%APPDATA%\\scnet-client\\config.json）",
              };
            } catch (e) {
              return { type: "failed", error: String(e?.message ?? e) };
            }
          },
        };
      },
    },
    {
      type: "api",
      label: "模型服务 API Key",
      placeholder: "sk-…",
    },
  ];

  return {
    config: async (cfg) => {
      const metas = loadMetaList();
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: BASE,
        website: WWW,
        models: buildStaticModels(metas),
      };
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx = {}) {
        const auth = ctx?.auth;
        const key = keyOf(auth);
        const { metas } = await listLiveMetas(key || undefined, { fetchImpl });
        let freeIds = new Set();
        const cookies = cookiesOf(auth);
        if (cookies) {
          try {
            const credits = await fetchCreditStatistics(cookies, { fetchImpl });
            if (credits.ok) freeIds = freeIdsFromCredits(credits.credits);
          } catch {
            /* 额度读取失败不阻塞目录 */
          }
        }
        return buildProviderModels(metas, { configured: provider?.models ?? {}, freeIds });
      },
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      refreshLead: REFRESH_LEAD_MS,
      keepAlive: true,
      methods,

      async refresh(auth) {
        const cookies = cookiesOf(auth);
        const jwt = jwtOf(auth);
        if (!cookies?.Token && !jwt) return undefined;
        const renewed = await renewSession({ cookies, jwt, credentials: credentialsOf(auth) }, { fetchImpl });
        const ensured = await activityApiKey(renewed.cookies, { fetchImpl, jwt: renewed.jwt });
        const nextCookies = normalizeCookies(ensured.cookies) ?? normalizeCookies(renewed.cookies);
        log("info", `登录续期成功（${renewed.via}）`);
        return {
          access: ensured.key,
          cookies: nextCookies,
          jwt: ensured.jwt || renewed.jwt,
          expires: expiryOf(ensured.jwt || renewed.jwt),
        };
      },

      async loader(getAuth) {
        const auth = typeof getAuth === "function" ? await getAuth() : getAuth;
        let key = keyOf(auth);
        const cookies = cookiesOf(auth);
        if (!key && cookies) {
          try {
            const ensured = await activityApiKey(cookies, { fetchImpl, jwt: jwtOf(auth) });
            key = ensured.key;
            const nextCookies = normalizeCookies(ensured.cookies) ?? cookies;
            const nextJwt = ensured.jwt || jwtOf(auth);
            await persistAuth({
              ...auth,
              access: key,
              cookies: nextCookies,
              ...(nextJwt ? { jwt: nextJwt } : {}),
              expires: expiryOf(nextJwt),
            });
          } catch (e) {
            log("warn", `换取模型服务 Key 失败：${e?.message ?? e}`);
            return {};
          }
        }
        if (!key) return {};
        return {
          baseURL: BASE,
          apiKey: key,
          fetch: createScnetFetch({ fetchImpl, key, onLog: log }),
        };
      },

      async usage(getAuth) {
        let auth;
        try {
          auth = typeof getAuth === "function" ? await getAuth() : getAuth;
        } catch (e) {
          return { windows: [], error: `读取登录态失败：${e?.message ?? e}`, signIn: "kept" };
        }
        let cookies = cookiesOf(auth);
        if (!cookies) {
          return {
            windows: [],
            error: "纯 API Key 账号看不到额度明细；用短信、密码或客户端导入登录后可查看",
            signIn: "kept",
          };
        }

        const cacheKey = cacheKeyOf(auth, cookies);
        const hit = usageCache.get(cacheKey);
        if (hit && Date.now() < hit.until) return hit.value;

        let result = await fetchCreditStatistics(cookies, { fetchImpl });
        if (!result.ok && result.reason === "expired") {
          const renewed = await renewCookies(auth);
          if (renewed) {
            auth = renewed.auth;
            cookies = renewed.cookies;
            result = await fetchCreditStatistics(cookies, { fetchImpl });
          }
        }

        const store = (value, ms) => {
          usageCache.set(cacheKey, { until: Date.now() + ms, value });
          if (usageCache.size > 64) {
            const oldest = usageCache.keys().next().value;
            if (oldest !== undefined) usageCache.delete(oldest);
          }
          return value;
        };

        if (!result.ok) {
          if (result.reason === "expired") {
            return store({ windows: [], error: "超算互联网登录已过期，请重新登录", signIn: "expired" }, USAGE_FAILURE_TTL_MS);
          }
          return store({ windows: [], error: `读取额度失败：${result.error}`, signIn: "kept" }, USAGE_FAILURE_TTL_MS);
        }

        const usage = buildUsage(result.credits);
        if (!usage.windows.length) {
          return store({ windows: [], error: "账号下没有生效中的免费额度", signIn: "kept" }, USAGE_FAILURE_TTL_MS);
        }
        return store(usage, USAGE_SUCCESS_TTL_MS);
      },

      async checkin(getAuth) {
        let auth;
        try {
          auth = typeof getAuth === "function" ? await getAuth() : getAuth;
        } catch (e) {
          return { outcome: "failed", message: `读取登录态失败：${e?.message ?? e}` };
        }
        let cookies = cookiesOf(auth);
        if (!cookies) {
          return { outcome: "ineligible", message: "福利领取需要网页会话（短信、密码或客户端导入登录）" };
        }
        // 缓存键不落令牌原文：无账号标识时用凭据哈希兜底。
        const accountKey = auth?.accountId || auth?.uid || cacheKeyOf(auth, cookies);
        const memoKey = `${accountKey}|${beijingDay()}`;
        const memo = checkinMemo.get(memoKey);
        if (memo && Date.now() - memo.at < CHECKIN_COOLDOWN_MS) return memo.result;

        let result = await claimDaily(cookies, { fetchImpl });
        if (result.outcome === "failed" && /过期|未登录|401/.test(String(result.message ?? ""))) {
          const renewed = await renewCookies(auth);
          if (renewed) {
            result = await claimDaily(renewed.cookies, { fetchImpl });
          }
        }
        log("info", `每日福利：${result.outcome} ${result.message ?? ""}`);
        checkinMemo.set(memoKey, { at: Date.now(), result });
        if (checkinMemo.size > 64) {
          const oldest = checkinMemo.keys().next().value;
          if (oldest !== undefined) checkinMemo.delete(oldest);
        }
        return result;
      },
    },
  };
};

export const _internal = { keyOf, cookiesOf, expiryOf, cacheKeyOf, beijingDay };

export default ScnetPlugin;
