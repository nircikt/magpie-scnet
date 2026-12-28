# Changelog

## 0.1.3 — 2026-12-28

- 短信/账号密码等表单登录请求头对齐官方桌面客户端：`Content-Type: application/x-www-form-urlencoded; charset=UTF-8` + `source: Electron` + `version: 1.0.0`，去掉浏览器 `Origin`/`Referer`/`User-Agent`，避免平台把桌面端登录接口当成网页请求。
- 登录错误码补中文可执行提示：1001/1003/1005/1006/1013/1014/1015/1016/1019/1020/1021/1022/2022（与官方客户端错误码表同源），保留平台原文与 code。发送短信返回 1016 时明确提示平台短信通道失败及替代登录方式。
- 新增表单请求头与 1016/1021/1022 提示回归测试。

## 0.1.2 — 2026-12-28

- 插件图标换成官网（https://www.scnet.cn）的站点图标：取 `<link rel="icon">` 指向的 `/acx/resource/sites/isclogo?logoType=ico`（48×48 PNG，RGBA 透明底），替换上一版手绘占位 SVG。`magpie.icon`、`src/icon.mjs`、`.icon-dataurl.txt` 三处同值。

## 0.1.1 — 2026-12-25

- 上游 402（余额/额度不足）不再只对 SCNet-Max 生效：任意模型的 402 统一映射为 429 `insufficient_quota` + `SCNET_FREE_CREDIT_EMPTY`，错误文案改为说明「该模型没有可用额度」，宿主可按账号自动切换。
- 签到冷却键不再使用令牌前缀，改用凭据哈希兜底。

## 0.1.0 — 2026-12-25

首个版本：

- 五种登录：手机号验证码、账号密码、网页 Cookie、本机客户端导入、模型服务 API Key。
- 三段登录续期链（会话滑动、desktopToken 换票、RSA 密码密文静默重登）与活动 API Key 自动换取。
- 模型目录：内置 30 个模型 + 本机客户端目录补充 + 网关 `/models` 实时合并 + 动态 `FREE` 标记。
- 免费额度卡片：按模型汇总剩余 / 总量 / 到期时间 / 使用百分比，含合计 `aside` 窗口。
- 每日福利：每日 Token 活动领取并复查到账，客户端固定券领取，当日 30 分钟冷却。
- 请求自适应：参数名与思考档位映射、5xx 归一、10013 单次自愈、SSE 中断帧改写、SCNet-Max 配额失败映射 `SCNET_FREE_CREDIT_EMPTY`。
- 零依赖 ESM，离线测试与发布自检脚本。
