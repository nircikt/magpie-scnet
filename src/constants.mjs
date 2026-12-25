// 超算互联网（SCNet）的固定事实：域名、端点、请求头与客户端凭据格式。
// 这些值来自对 SCNet 桌面客户端与平台接口的行为观察，改动前先用真实响应核对。

export const PROVIDER = "scnet";
export const PROVIDER_NAME = "超算互联网";

export const WWW = "https://www.scnet.cn";
export const ACX = `${WWW}/acx`;
export const BASE = "https://api.scnet.cn/api/llm/v1";
export const DEFAULT_MODEL_ID = "SCNet-Max";

export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

export const AUTH = {
  sms: `${WWW}/ac/api/auth/sendDesktopClientPhoneCode.action`,
  smsLogin: `${WWW}/ac/api/auth/loginDesktopClientByPhoneCode.action`,
  passwordLogin: `${WWW}/ac/api/auth/loginDesktopClient.action`,
  tokenLogin: `${WWW}/ac/api/auth/loginDesktopClientByToken.action`,
};

export const ACX_PATH = {
  currentUser: "/user/users/current-user-info",
  activityApiKey: "/llm/api-key/createActivityApiKey",
  authorizeService: "/llm/account/config/authorize",
  accountStatus: "/llm/account/config/status",
  groupList: "/user/customer/group/curuser-group-list?start=0&limit=9999",
  clusterUser: "/user/users/cluster-user-detail",
  creditList: "/charge/account/llmapi/resource/list/statistics",
  activities: "/operation/market/activity/published/list",
  redeemStatus: "/market/coupon/redeem-status",
  claim: "/market/coupon/claim-and-redeem",
  redeemCoupon: "/market/coupon/activity/redeem",
};

/** 客户端登录页同款 RSA 公钥（PKCS#1 公钥，base64）。 */
export const RSA_PUBLIC_KEY =
  "MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBALaXEnbjI6fjy+t9W9AiO/KS0q+b/OZFS+7ykinLbiriUx9P8BcuuHnVbXNiZp5jW70eVGBtX4DhGUPzJa1YT/8CAwEAAQ==";

/** 客户端导入：Electron userData 下的账号文件。 */
export const CLIENT_DIR = "scnet-client";
export const CLIENT_CONFIG = "config.json";
export const CLIENT_AGENT_DIR = ".sclaw/agent";

/** 网页会话换出的活动 API Key 有效期（客户端口径 6 天）。 */
export const KEY_TTL_MS = 6 * 24 * 60 * 60 * 1000;
/** Token 解析不到过期时间时的保守刷新间隔。 */
export const SESSION_TTL_MS = 25 * 60_000;

/** 思考档位映射：Magpie 的 off 在上游要写成 none。 */
export const THINKING_LEVEL_MAP = Object.freeze({
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
});

export const FREE_CREDIT_EMPTY_CODE = "SCNET_FREE_CREDIT_EMPTY";
export const EMPTY_QUOTA_MESSAGE =
  "超算互联网：该模型没有可用额度（免费额度包未覆盖它或已用尽）。可在 Magpie 用量页签到领取对应模型礼包，或到 SCNet 控制台充值/查看额度。";

/** 每日固定券（客户端会尝试领取的两张）。 */
export const FIXED_COUPONS = [
  { activityCode: "2kFHnfgb", needsSerial: true },
  { activityCode: "4BORvkfC", needsSerial: false },
];

/** 固定券 couponCode = AES-128-ECB(BIOS 序列号, 此 key) 的 hex。 */
export const COUPON_AES_KEY = String.fromCharCode(49, 50, 51, 52, 53, 54, 55, 56, 57, 48, 97, 98, 99, 100, 101, 102);
