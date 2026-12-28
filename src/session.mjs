// 会话与登录：短信 / 账号密码 / 桌面令牌三种登录、当前用户信息、活动 API Key 与静默续期。

import { constants as cryptoConstants, createPublicKey, publicEncrypt } from "node:crypto";
import { ACX_PATH, AUTH, RSA_PUBLIC_KEY } from "./constants.mjs";
import { acx, isSessionError, mergeCookies, normalizeCookies, postForm, ScnetError } from "./http.mjs";

/** 平台提示模型服务没开通时，先开通再换 Key。 */
const SERVICE_NOT_OPENED = /尚未开通|not\s*(?:been\s*)?(?:opened|enabled|activated)/i;

/** 平台把「没有业务码」「0」「200」都当作成功。 */
const SUCCESS_CODES = new Set(["", "0", "200"]);

let cachedLoginKey = null;

function loginKey() {
  if (!cachedLoginKey) {
    cachedLoginKey = createPublicKey(`-----BEGIN PUBLIC KEY-----\n${RSA_PUBLIC_KEY}\n-----END PUBLIC KEY-----`);
  }
  return cachedLoginKey;
}

function responseCode(res) {
  const raw = res?.json?.code;
  return raw === undefined || raw === null ? "" : String(raw);
}

function responseOk(res) {
  return Boolean(res?.ok) && SUCCESS_CODES.has(responseCode(res));
}

function responseMessage(res, fallback) {
  const body = res?.json;
  const msg = body?.msg ?? body?.message;
  if (typeof msg === "string" && msg.trim()) return msg.trim();
  const text = String(res?.text ?? "").trim();
  return text ? text.slice(0, 120) : fallback;
}

/** 平台登录错误码 → 可执行的中文提示（与官方客户端 Qd 表同源）。 */
const AUTH_ERROR_HINTS = Object.freeze({
  "1001": "平台内部错误，稍后重试",
  "1003": "请求参数不完整，请检查手机号后重试",
  "1005": "验证码发送过于频繁，请稍后再试",
  "1006": "短信验证码无效或已失效，请重新获取",
  "1013": "平台不支持虚拟号码，请更换手机号",
  "1014": "登录名或密码错误，请核对超算互联网登录名",
  "1015": "令牌无效或已过期，请重新登录",
  "1016": "平台短信通道发送失败（非本机或插件问题）；稍后重试，或改用「账号 + 密码」「网页 Cookie 登录」「从本机超算客户端导入」",
  "1019": "该账号没有权限登录客户端",
  "1020": "此站点不支持客户端功能",
  "1021": "获取次数已达上限，请 5 分钟后重试",
  "1022": "手机号不存在，请确认该号码已注册超算互联网",
  "2022": "一小时内该手机号发送次数已超过限制",
});

function authErrorMessage(prefix, res, fallback) {
  const code = responseCode(res);
  const raw = responseMessage(res, fallback);
  const hint = AUTH_ERROR_HINTS[code];
  return hint ? `${prefix}${raw}（code ${code}）：${hint}` : `${prefix}${raw}`;
}

/**
 * 用登录页同款 RSA 公钥做 PKCS#1 加密，返回 base64。
 * PKCS#1 v1.5 自带随机填充，同一个密码每次得到的密文都不同。
 */
export function rsaEncryptPassword(password) {
  const plain = Buffer.from(String(password ?? ""), "utf8");
  return publicEncrypt({ key: loginKey(), padding: cryptoConstants.RSA_PKCS1_PADDING }, plain).toString("base64");
}

/**
 * 登录响应 → { jwt, cookies, uid }。
 * 令牌优先取 data["X-Jwt-Access-Token"]，Cookie 里再补一份 Token 供后续 /acx 调用。
 */
export function sessionFromLogin(res, body) {
  const data = body?.data ?? {};
  const rawToken = data["X-Jwt-Access-Token"] ?? data.token ?? data.desktopToken;
  const jwt = rawToken === undefined || rawToken === null ? "" : String(rawToken).trim();
  if (!jwt) {
    throw new ScnetError("登录接口返回成功，但没有会话令牌（X-Jwt-Access-Token）", {
      status: 401,
      code: "401",
    });
  }
  const cookies = mergeCookies(normalizeCookies(res?.cookie), res?.cookies);
  return {
    jwt,
    // 平台下发的 Token Cookie 与登录 JWT 可能是两个值：Cookie 原样保留，
    // 只有平台完全没给 Token Cookie 时才用 JWT 兜底。
    cookies: cookies?.Token ? cookies : mergeCookies(cookies, { Token: jwt }),
    uid: String(data.id ?? data.userId ?? ""),
  };
}

/** 发送短信验证码。成功后返回平台下发的 Cookie 串，验证码登录时要原样带回。 */
export async function sendSmsCode(phone, { fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await postForm(AUTH.sms, { phoneNum: phone }, { fetchImpl, signal });
  if (!responseOk(res)) {
    throw new ScnetError(authErrorMessage("发送短信验证码失败：", res, "平台没有返回提示信息"), {
      status: res.ok ? 400 : res.status,
      code: responseCode(res),
    });
  }
  return { cookie: String(res.cookie ?? "") };
}

/** 用短信验证码换网页会话。 */
export async function loginBySmsCode(code, cookie, { fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await postForm(
    AUTH.smsLogin,
    { messageCode: code, isSevenDaysValidity: "true" },
    { cookie: cookie ?? "", fetchImpl, signal },
  );
  if (!responseOk(res)) {
    throw new ScnetError(authErrorMessage("短信验证码登录失败：", res, "平台没有返回提示信息"), {
      status: 401,
      code: responseCode(res) || "401",
    });
  }
  return sessionFromLogin(res, res.json ?? {});
}

/**
 * 账号 + 密码登录。密码先用平台登录页同款公钥加密；
 * 密文一并返回，账号记录里存下来后可在会话过期时静默重登。
 */
export async function loginByPasswordAccount(username, password, { fetchImpl = globalThis.fetch, signal } = {}) {
  const passwordCipher = rsaEncryptPassword(password);
  const res = await postForm(
    AUTH.passwordLogin,
    {
      username,
      password: passwordCipher,
      captcha: "",
      captchaKey: "",
      encrypted: "true",
      isSevenDaysValidity: "true",
    },
    { fetchImpl, signal },
  );
  if (!responseOk(res)) {
    const code = responseCode(res);
    const message =
      code === "1014"
        ? "账号密码登录被拒（1014）：登录名不是手机号，请填超算互联网的账号登录名（如 actdly63ba）；" +
          "忘记密码可改用「手机号 + 短信验证码」登录，或选择「从本机超算客户端导入」"
        : authErrorMessage("账号密码登录失败：", res, "平台没有返回提示信息");
    throw new ScnetError(message, { status: res.ok ? 401 : res.status, code });
  }
  const login = sessionFromLogin(res, res.json ?? {});
  return { ...login, passwordCipher };
}

/** 用桌面客户端保存的令牌换一张新会话。 */
export async function loginByDesktopToken(desktopToken, { fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await postForm(AUTH.tokenLogin, { desktopToken, sensors_anon_id: "" }, { fetchImpl, signal });
  if (!responseOk(res)) {
    const code = responseCode(res);
    throw new ScnetError(authErrorMessage("桌面令牌登录失败：", res, "平台没有返回提示信息"), {
      status: code === "1015" ? 401 : res.status,
      code,
    });
  }
  return sessionFromLogin(res, res.json ?? {});
}

/** 用已保存的密码密文重登（不再做 RSA 加密，也不带验证码字段）。 */
export async function loginByPasswordCipher(username, passwordCipher, { fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await postForm(
    AUTH.passwordLogin,
    {
      username,
      password: passwordCipher,
      encrypted: "true",
      isSevenDaysValidity: "true",
    },
    { fetchImpl, signal },
  );
  if (!responseOk(res)) {
    throw new ScnetError(authErrorMessage("账号密码登录失败：", res, "平台没有返回提示信息"), {
      status: res.status === 200 ? 401 : res.status,
      code: responseCode(res),
    });
  }
  return sessionFromLogin(res, res.json ?? {});
}

/**
 * 读取当前用户，并顺带让平台续期 Token。
 * 响应里的 data.token 与 Set-Cookie 都会被吸收进返回的 cookies。
 */
export async function currentUser(cookies, { fetchImpl = globalThis.fetch, signal, jwt } = {}) {
  const result = await acx(cookies, `${ACX_PATH.currentUser}?includeToken=true&refresh=true`, {
    method: "GET",
    fetchImpl,
    signal,
    token: jwt,
  });
  const data = result.data ?? {};
  const refreshed = data.token === undefined || data.token === null ? "" : String(data.token).trim();
  const nextCookies =
    refreshed && !result.cookies?.Token ? mergeCookies(result.cookies, { Token: refreshed }) : result.cookies;
  const rawId = data.id;
  if (rawId === undefined || rawId === null || String(rawId).trim() === "") {
    throw new ScnetError("当前用户信息缺少 id，无法确认登录账号", { status: 502 });
  }
  return {
    cookies: nextCookies ?? normalizeCookies(cookies),
    jwt: refreshed || String(jwt ?? cookies?.Token ?? ""),
    user: {
      id: String(rawId),
      userName: data.userName === undefined || data.userName === null ? "" : String(data.userName),
      mobilephoneNum:
        data.mobilephoneNum === undefined || data.mobilephoneNum === null ? "" : String(data.mobilephoneNum),
    },
  };
}

async function accountIdFromGroupList(cookies, options) {
  const { data } = await acx(cookies, ACX_PATH.groupList, { method: "GET", ...options });
  const groups = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : [];
  const leader = groups.find((item) => item?.isGroupLeader === "Leader");
  return String((leader ?? groups[0])?.accountId ?? "").trim();
}

async function accountIdFromCluster(cookies, options) {
  const { data } = await acx(cookies, ACX_PATH.clusterUser, { method: "GET", ...options });
  const users = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : [];
  return String(users[0]?.accountId ?? "").trim();
}

/** 依次从账户状态、用户组、集群用户明细里找 accountId；单个来源失败就换下一个。 */
async function resolveAccountId(cookies, options) {
  const sources = [
    async () => {
      const { data } = await acx(cookies, ACX_PATH.accountStatus, { method: "GET", ...options });
      return String(data?.accountId ?? "").trim();
    },
    () => accountIdFromGroupList(cookies, options),
    () => accountIdFromCluster(cookies, options),
  ];
  for (const source of sources) {
    try {
      const id = await source();
      if (id) return id;
    } catch (error) {
      if (isSessionError(error)) throw error;
    }
  }
  return "";
}

/**
 * 用网页会话换模型网关认的活动 API Key（sk- 开头）。
 * 新账号可能提示「模型服务尚未开通」：此时先找 accountId 调用开通接口，再重试一次。
 */
export async function activityApiKey(cookies, { fetchImpl = globalThis.fetch, signal, jwt } = {}) {
  const options = { fetchImpl, signal, token: jwt };
  const create = () => acx(cookies, ACX_PATH.activityApiKey, { method: "POST", body: {}, ...options });

  let result;
  try {
    result = await create();
  } catch (error) {
    if (isSessionError(error) || !SERVICE_NOT_OPENED.test(String(error?.message ?? ""))) throw error;
    const accountId = await resolveAccountId(cookies, options);
    if (accountId) {
      try {
        await acx(cookies, ACX_PATH.authorizeService, {
          method: "POST",
          body: { accountId },
          ...options,
        });
      } catch {
        // 开通动作本身失败时不在这里中断，继续重试换 Key，让平台的原始提示透出。
      }
    }
    result = await create();
  }

  const data = result.data ?? {};
  const key = String(data.apiKey ?? "").trim();
  if (!key.startsWith("sk-")) {
    throw new ScnetError("获取模型服务 API Key 失败：响应里没有 sk- 开头的 apiKey", { status: 502 });
  }
  return {
    key,
    baseUrl: String(data.baseUrl ?? "").trim(),
    cookies: result.cookies ?? normalizeCookies(cookies),
    jwt: String(jwt ?? ""),
  };
}

/** 从账号记录里取出静默重登需要的两项凭据。 */
export function credentialsOf(auth) {
  return {
    username: String(auth?.metadata?.username ?? ""),
    passwordCipher: String(auth?.metadata?.passwordCipher ?? ""),
  };
}

/**
 * 会话续期链：current-user 续期 → 桌面令牌换票 → 账号密码密文重登。
 * 只有平台明确判定会话失效（401 / 1015 一类）才往下一档走；
 * 网络故障、5xx 这类错误直接抛出。三档都走不通则统一报「登录已失效」。
 */
export async function renewSession({ cookies, jwt, credentials } = {}, { fetchImpl = globalThis.fetch, signal } = {}) {
  const options = { fetchImpl, signal };
  const current = normalizeCookies(cookies) ?? {};
  const token = String(jwt ?? current.Token ?? "").trim();

  try {
    const info = await currentUser(current, { ...options, jwt: token });
    if (info?.cookies?.Token) {
      return { cookies: info.cookies, jwt: info.jwt || token, via: "current-user" };
    }
  } catch (error) {
    if (!isSessionError(error)) throw error;
  }

  if (token) {
    try {
      const renewed = await loginByDesktopToken(token, options);
      return { cookies: renewed.cookies, jwt: renewed.jwt, via: "desktop-token" };
    } catch (error) {
      if (!isSessionError(error)) throw error;
    }
  }

  const username = String(credentials?.username ?? "");
  const passwordCipher = String(credentials?.passwordCipher ?? "");
  if (username && passwordCipher) {
    try {
      const renewed = await loginByPasswordCipher(username, passwordCipher, options);
      return { cookies: renewed.cookies, jwt: renewed.jwt, via: "password" };
    } catch (error) {
      if (!isSessionError(error)) throw error;
    }
  }

  throw new ScnetError("超算互联网登录已失效，请重新登录", {
    status: 401,
    code: "401",
    signIn: "expired",
  });
}
