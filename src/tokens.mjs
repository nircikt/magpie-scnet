// JWT / 桌面 token 的过期时间解析。

/**
 * 解析令牌载荷中的过期时间（毫秒）。
 * 兼容桌面 token 的 `expireTime`（毫秒字符串）与标准 JWT 的 `exp`（秒或毫秒）。
 * 无法解析时返回 0。
 */
export function jwtExpiryMs(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return 0;
    const payload = JSON.parse(
      Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    );
    const raw = Number(payload?.expireTime ?? payload?.exp ?? 0);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw > 1e11 ? raw : raw * 1000;
  } catch {
    return 0;
  }
}
