# magpie-scnet · 超算互联网

把[超算互联网](https://www.scnet.cn)（SCNet）的模型服务接进 Magpie：一个 provider（`scnet`）覆盖模型目录、多种登录、自动续期、分模型免费额度与每日福利。

## 特性

- **完整模型目录**：内置 30 个模型（SCNet-Max、GLM-5.4、DeepSeek-V4.1-Flash、Qwen4-Max、Kimi-K3.1-Pro、MiniMax-M4 等）；登录后与网关 `GET /models` 实时合并；本机存在 SCNet 客户端目录时自动补充上下文/输出上限、工具与推理能力。
- **五种登录**：手机号 + 短信验证码、账号 + 密码（可自动续期）、网页 Cookie、从本机 SCNet 客户端导入（含加密会话）、模型服务 API Key。
- **自动续期**：按桌面客户端的三段链续会话：`current-user-info` 滑动 → `desktopToken` 换票 → RSA 密码密文静默重登；续期后自动换取活动 API Key。宿主按 `refreshLead` 调度，不用手动重新登录。
- **免费额度卡片**：按模型汇总生效中的免费额度包（剩余 / 总量 / 到期时间 / 使用百分比），SCNet-Max 优先；纯 API Key 账号明确提示看不到明细，不伪造数字。
- **每日福利**：活动列表 → 领取状态 → 领取并复查到账；含客户端固定券（需要 BIOS 序列号的券按同样算法生成 couponCode）。
- **请求自适应**：`max_completion_tokens → max_tokens`、`x-magpie-effort` 思考档映射、5xx 伪装参数错误的归一、`400 + 10013` 同一请求体只自愈一次、SSE 中途中断帧改写、任意模型 402（无额度/无余额）映射 429 供多账号故障切换。
- **零依赖**：纯 ESM，只依赖 Node 内置模块与全局 `fetch`；全部测试离线（注入 fetch 桩）。

## 安装

```bash
magpie plugin add github:nircikt/magpie-scnet#v0.1.0
magpie plugin login scnet
magpie provider on scnet
```

未固定版本时也可以直接 `magpie plugin add github:nircikt/magpie-scnet`。

## 登录方式

| 方式 | 入口 | 续期能力 |
| --- | --- | --- |
| 手机号 + 短信验证码 | 插件登录页，输入 11 位手机号与 6 位短信码 | 会话滑动可续；到期需重新发码 |
| 账号 + 密码 | 输入登录名（不是手机号）与密码 | 可以；保存 RSA 密文，过期后静默重登 |
| 网页 Cookie | 打开 SCNet 控制台，复制请求头 `Cookie` | 会话滑动 / 换票；失效需重新粘贴 |
| 本机客户端导入 | 读取 `%APPDATA%\scnet-client\config.json`（兼容 4.3.0 加密会话与旧版 `accessToken`） | 与客户端一致；客户端记住密码时可静默重登 |
| 模型服务 API Key | 粘贴 `sk-…` | 长期 Key，不需要续期；看不到额度与福利 |

登录成功后会自动用网页会话换取活动 API Key（`sk-…`）；模型请求只使用这把 Key。

## 模型与额度

- 静态目录在未登录时也可见；登录后按网关 `GET /models` 的实时列表收敛（网关新增的未知 id 只显示 id 与文本能力，不编造上下文、工具或推理能力）。
- `FREE` 标记来源：客户端目录里 `priceLabel === "free"`，或额度统计中该模型有生效且 `balance > 0` 的免费额度包。
- 额度卡片以每个模型一条窗口展示，并有一条 `aside` 合计窗口（只上卡片、不参与路由）；`used` 是使用百分比，`amount` 为剩余、`limit` 为总量。
- 免费额度只覆盖平台发放的额度包；是否可调用付费模型以账号权限与平台计费为准。

## 每日福利

- 活动：`published/list` → `redeem-status` → `claim-and-redeem` → 再查 `redeem-status` 确认到账。
- 固定券：`market/coupon/activity/redeem`；`2kFHnfgb` 需要 BIOS 序列号的 AES-128-ECB 十六进制 couponCode，`4BORvkfC` 不需要；平台返回 `1001` 视为已领/不可领，不算失败。
- 同一账号同一北京自然日 30 分钟内不重复请求。

## 协议与端点

| 用途 | 端点 |
| --- | --- |
| 对话（OpenAI 兼容） | `https://api.scnet.cn/api/llm/v1/chat/completions` |
| 模型列表 | `https://api.scnet.cn/api/llm/v1/models` |
| 会话、Key、额度、活动 | `https://www.scnet.cn/acx/...` |
| 短信 / 密码 / token 登录 | `https://www.scnet.cn/ac/api/auth/...` |

Magpie 网关负责把 Anthropic / Responses / Chat 等客户端协议统一成 OpenAI Chat Completions 后再交给本插件。

## 已知边界

- 平台接口属于站点内部接口，上游改版可能需要跟随调整。
- 额度是平台「已发放」的免费额度，不是实时 token 消耗；上游没有提供逐 token 余额查询。
- 短信登录无法跨过期时段静默续期（短信不能重放）；需要长期免登录请用账号密码、客户端导入或 API Key。
- 从本机客户端导入会把客户端的网页登录会话复制进 Magpie 账号（用于额度、福利与续期换 Key）。
- 客户端本地数据目录可用环境变量覆盖：`SCNET_CLIENT_DIR`（客户端配置目录）、`SCNET_AGENT_DIR`（客户端模型目录所在目录）、`SCNET_CREDENTIALS_DIR`（模型服务 Key 目录）。
- 插件只代理对话能力，不包含平台的图片/视频生成、文档解析等其它端点。
- `maxConcurrency` 默认 4，避免触发平台限流。

## 开发

```bash
node --test tests/*.test.mjs   # 全量离线测试（mock fetch）
node scripts/check.mjs         # 元数据 / 图标 / 导出面 / 编码 / 来源检查
node scripts/verify-release.mjs . v0.1.0
```

目录：

```
index.mjs            插件工厂（config / provider.models / auth）
src/constants.mjs    域名、端点、客户端常量
src/http.mjs         错误模型、Cookie、表单与 /acx 调用
src/tokens.mjs       token 过期时间解析
src/session.mjs      登录、活动 Key、三段续期链
src/client.mjs       本机客户端目录/会话/Key 读取、序列号与固定券
src/benefits.mjs     额度统计、活动、固定券、每日签到
src/catalog.mjs      静态/动态模型目录与 FREE 标记
src/relay.mjs        请求改写、重试自愈、SSE 中断帧、配额映射
tests/*.test.mjs     离线测试
```

## 许可

MIT © 2026 nircikt
