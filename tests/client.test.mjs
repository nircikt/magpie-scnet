// src/client.mjs 的单元测试：只使用临时目录与显式 env，不读写真实用户目录，也不执行系统命令。

import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  clientConfigPath,
  clientUserDataDir,
  cookieHeaderOf,
  couponCodeForSerial,
  decryptClientSession,
  encryptClientSession,
  maskPhone,
  readClientApiKey,
  readClientCatalog,
  readClientSession,
  serialNumber,
  sessionKey,
} from "../src/client.mjs";
import { CLIENT_CONFIG, CLIENT_DIR, WWW } from "../src/constants.mjs";

const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scnet-client-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** 写一份文件；对象自动 JSON 序列化。mtimeMs 给定的话同时固定修改时间。 */
function putFile(file, content, mtimeMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  fs.writeFileSync(file, text, "utf8");
  if (typeof mtimeMs === "number") fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
}

const SESSION_CONTEXT = {
  userData: "D:/tmp/scnet-client",
  baseUrl: WWW,
  userId: "11343081038",
};

test("clientUserDataDir / clientConfigPath：SCNET_CLIENT_DIR 覆盖，否则 Roaming 下的 scnet-client", () => {
  const roaming = path.join(os.tmpdir(), "scnet-probe-roaming");
  assert.equal(clientUserDataDir({ SCNET_CLIENT_DIR: "E:/自定义/scnet-client" }), "E:/自定义/scnet-client");
  assert.equal(clientUserDataDir({ APPDATA: roaming }), path.join(roaming, CLIENT_DIR));
  assert.equal(clientConfigPath({ APPDATA: roaming }), path.join(roaming, CLIENT_DIR, CLIENT_CONFIG));
  assert.equal(clientConfigPath({ SCNET_CLIENT_DIR: "/opt/scnet" }), path.join("/opt/scnet", CLIENT_CONFIG));
  assert.equal(clientUserDataDir({}), path.join(os.homedir(), "AppData", "Roaming", CLIENT_DIR));
  assert.equal(
    clientUserDataDir({ SCNET_CLIENT_DIR: "   ", APPDATA: roaming }),
    path.join(roaming, CLIENT_DIR),
    "空白的覆盖值视同未设置",
  );
});

test("sessionKey：sha256(JSON 数组) 的 32 字节摘要，四项任一不同即换密钥", () => {
  const key = sessionKey(SESSION_CONTEXT.userData, SESSION_CONTEXT.baseUrl, SESSION_CONTEXT.userId);
  assert.ok(Buffer.isBuffer(key));
  assert.equal(key.length, 32);
  // 与单独算出的摘要对照（域标签固定为 desktop-account/local-v1）
  assert.equal(key.toString("hex"), "4f9fcc29e8cc8a329a55577423265fe640e56e73f4ce600934e67fe0f854a88f");
  assert.notEqual(
    sessionKey("D:/tmp/other", SESSION_CONTEXT.baseUrl, SESSION_CONTEXT.userId).toString("hex"),
    key.toString("hex"),
  );
  assert.notEqual(
    sessionKey(SESSION_CONTEXT.userData, SESSION_CONTEXT.baseUrl, "other").toString("hex"),
    key.toString("hex"),
  );
});

test("encryptClientSession / decryptClientSession：AES-256-GCM 往返，同一载荷结果可复现", () => {
  const payload = {
    accessToken: "jwt.for.roundtrip",
    userInfo: { id: "11343081038", userName: "tester", mobilephoneNum: "139****1111" },
    cookies: { 0: ["jsessionid", "jsessionid=abc"], 1: ["Token", "Token=xyz"] },
    autoLogin: { username: "tester", password: "cipher-text" },
  };
  const blob = encryptClientSession(payload, SESSION_CONTEXT);
  assert.match(blob, /^local:[A-Za-z0-9+/]+={0,2}$/);
  const raw = Buffer.from(blob.slice("local:".length), "base64");
  assert.ok(raw.length > 12 + 16, "nonce + tag + 密文");
  assert.equal(encryptClientSession(payload, SESSION_CONTEXT), blob, "夹具 nonce 固定");
  assert.deepEqual(decryptClientSession(blob, SESSION_CONTEXT), payload);
});

test("decryptClientSession：非 local: 前缀、密钥不符、篡改、非对象明文一律 null", () => {
  const blob = encryptClientSession({ accessToken: "jwt.for.negative" }, SESSION_CONTEXT);

  assert.equal(decryptClientSession("plain", SESSION_CONTEXT), null);
  assert.equal(decryptClientSession("", SESSION_CONTEXT), null);
  assert.equal(decryptClientSession(undefined, SESSION_CONTEXT), null);
  assert.equal(decryptClientSession("local:" + Buffer.alloc(20, 1).toString("base64"), SESSION_CONTEXT), null);
  // 三项里换一项就等于换了密钥
  assert.equal(decryptClientSession(blob, { ...SESSION_CONTEXT, userId: "99999999999" }), null);
  assert.equal(decryptClientSession(blob, { ...SESSION_CONTEXT, userData: "D:/tmp/other" }), null);
  // 改动密文的一个比特，认证标签对不上
  const tampered = Buffer.from(blob.slice("local:".length), "base64");
  tampered[tampered.length - 1] ^= 0x01;
  assert.equal(decryptClientSession("local:" + tampered.toString("base64"), SESSION_CONTEXT), null);
  // 结构正确但明文不是 JSON
  const cipher = createCipheriv(
    "aes-256-gcm",
    sessionKey(SESSION_CONTEXT.userData, SESSION_CONTEXT.baseUrl, SESSION_CONTEXT.userId),
    Buffer.alloc(12, 7),
  );
  const body = Buffer.concat([cipher.update("{oops", "utf8"), cipher.final()]);
  const notJson =
    "local:" + Buffer.concat([Buffer.alloc(12, 7), cipher.getAuthTag(), body]).toString("base64");
  assert.equal(decryptClientSession(notJson, SESSION_CONTEXT), null);
  // 明文是合法 JSON 但不是对象
  assert.equal(decryptClientSession(encryptClientSession("just a string", SESSION_CONTEXT), SESSION_CONTEXT), null);
  assert.equal(decryptClientSession(encryptClientSession([1, 2, 3], SESSION_CONTEXT), SESSION_CONTEXT), null);
});

test("cookieHeaderOf：数组、字符串、带 value 的对象都能拼成 Cookie 串", () => {
  assert.equal(
    cookieHeaderOf({
      0: ["jsessionid", "jsessionid=abc"],
      1: ["Token", "Token=xyz"],
      2: ["SKIP_SESSION_UPDATE", "SKIP_SESSION_UPDATE=1"],
    }),
    "jsessionid=abc; Token=xyz; SKIP_SESSION_UPDATE=1",
  );
  assert.equal(cookieHeaderOf("jsessionid=abc; Token=xyz"), "jsessionid=abc; Token=xyz");
  assert.equal(
    cookieHeaderOf({ a: { value: "jsessionid=abc" }, b: { value: "Token=xyz" } }),
    "jsessionid=abc; Token=xyz",
  );
  assert.equal(cookieHeaderOf({ 0: "a=1", 1: "b=2" }), "a=1; b=2");
  assert.equal(cookieHeaderOf({ 0: null, 1: ["only-name"], 2: { value: "" }, 3: ["Token", "Token=z"] }), "Token=z");
  assert.equal(cookieHeaderOf(null), "");
  assert.equal(cookieHeaderOf(undefined), "");
  assert.equal(cookieHeaderOf({}), "");
});

const ACTIVE_JWT = "h.eyJ1c2VySWQiOiIxMTM0MzA4MTAzOCJ9.sig";
const USER_INFO = { id: "11343081038", userName: "tester", mobilephoneNum: "139****1111" };

test("readClientSession：4.3.0 加密会话还原 jwt、Cookie 串与账号信息", () => {
  const dir = tempDir();
  const payload = {
    accessToken: ACTIVE_JWT,
    userInfo: USER_INFO,
    cookies: {
      0: ["jsessionid", "jsessionid=session-1"],
      1: ["Token", "Token=old-value"],
      2: ["SKIP_SESSION_UPDATE", "SKIP_SESSION_UPDATE=1"],
    },
    autoLogin: { username: "tester", password: "cipher-text" },
  };
  putFile(path.join(dir, CLIENT_CONFIG), {
    desktopActiveSession: {
      baseUrl: WWW,
      userId: "11343081038",
      userName: "tester",
      lastUsedAt: 1790000000000,
      encrypted: encryptClientSession(payload, { userData: dir, baseUrl: WWW, userId: "11343081038" }),
    },
  });

  const found = readClientSession({ SCNET_CLIENT_DIR: dir });
  assert.ok(found);
  assert.equal(found.jwt, ACTIVE_JWT);
  assert.equal(found.source, "desktopActiveSession");
  assert.equal(found.file, path.join(dir, CLIENT_CONFIG));
  // 平台 Token Cookie 与登录 JWT 分开存：Cookie 原样保留，JWT 只在 jwt 字段。
  const tokenCookie = String(payload.cookies[1][1]).split("=").slice(1).join("=");
  assert.equal(found.cookie, `jsessionid=session-1; Token=${tokenCookie}`);
  assert.deepEqual(found.cookies, { jsessionid: "session-1", Token: tokenCookie });
  assert.deepEqual(found.info, USER_INFO);
  assert.deepEqual(found.autoLogin, payload.autoLogin);
});

test("readClientSession：active 缺 baseUrl 与 userId 时按 WWW 和空串还原密钥", () => {
  const dir = tempDir();
  putFile(path.join(dir, CLIENT_CONFIG), {
    desktopActiveSession: {
      encrypted: encryptClientSession(
        { accessToken: "jwt.default-key", userInfo: {}, cookies: { 0: ["Token", "Token=ignored"] } },
        { userData: dir, baseUrl: WWW, userId: "" },
      ),
    },
  });

  const found = readClientSession({ SCNET_CLIENT_DIR: dir });
  assert.ok(found);
  assert.equal(found.jwt, "jwt.default-key");
  assert.equal(found.cookie, "Token=ignored");
  assert.deepEqual(found.cookies, { Token: "ignored" });
  assert.deepEqual(found.info, {});
  assert.equal(found.autoLogin, null);
});

test("readClientSession：加密块不可用或没有令牌时退回旧版 accessToken", () => {
  const dir = tempDir();
  putFile(path.join(dir, CLIENT_CONFIG), {
    desktopActiveSession: {
      userId: "a",
      encrypted: encryptClientSession(
        { accessToken: "jwt.for-another-user" },
        { userData: dir, baseUrl: WWW, userId: "b" },
      ),
    },
    accessToken: "  jwt.legacy-one  ",
    userInfo: { userName: "legacy-user" },
  });
  const first = readClientSession({ SCNET_CLIENT_DIR: dir });
  assert.ok(first);
  assert.equal(first.jwt, "jwt.legacy-one");
  assert.equal(first.source, "config.accessToken");
  assert.equal(first.cookie, "");
  assert.equal(first.cookies, undefined);
  assert.deepEqual(first.info, { userName: "legacy-user" });
  assert.equal(first.autoLogin, null);

  // 加密块能解开但里面没有令牌：同样回落，且 info 取 cache_user_info
  const other = tempDir();
  putFile(path.join(other, CLIENT_CONFIG), {
    desktopActiveSession: {
      encrypted: encryptClientSession(
        { accessToken: "   ", userInfo: { id: "ignored" } },
        { userData: other, baseUrl: WWW, userId: "" },
      ),
    },
    accessToken: "jwt.legacy-two",
    cache_user_info: { id: "2", userName: "cached-user" },
  });
  const second = readClientSession({ SCNET_CLIENT_DIR: other });
  assert.ok(second);
  assert.equal(second.jwt, "jwt.legacy-two");
  assert.equal(second.source, "config.accessToken");
  assert.equal(second.file, path.join(other, CLIENT_CONFIG));
  assert.deepEqual(second.info, { id: "2", userName: "cached-user" });
});

test("readClientSession：文件缺失、JSON 损坏、令牌为空或类型不对都返回 null", () => {
  assert.equal(readClientSession({ SCNET_CLIENT_DIR: tempDir() }), null);

  const broken = tempDir();
  putFile(path.join(broken, CLIENT_CONFIG), "{ 这不是 JSON");
  assert.equal(readClientSession({ SCNET_CLIENT_DIR: broken }), null);

  const blank = tempDir();
  putFile(path.join(blank, CLIENT_CONFIG), { userInfo: { userName: "x" }, accessToken: "   " });
  assert.equal(readClientSession({ SCNET_CLIENT_DIR: blank }), null);

  const numeric = tempDir();
  putFile(path.join(numeric, CLIENT_CONFIG), { accessToken: 12345, userInfo: {} });
  assert.equal(readClientSession({ SCNET_CLIENT_DIR: numeric }), null);

  const listed = tempDir();
  putFile(path.join(listed, CLIENT_CONFIG), []);
  assert.equal(readClientSession({ SCNET_CLIENT_DIR: listed }), null);
});

test("readClientApiKey：三种 JSON 形状都识别，返回去掉首尾空白的 Key", () => {
  const shapes = [
    [{ scnet: { type: "api_key", key: "sk-client-shape" } }, "sk-client-shape"],
    [{ key: "sk-top-level" }, "sk-top-level"],
    [{ vendor: { key: "sk-nested-value" } }, "sk-nested-value"],
    [{ scnet: { type: "api_key", key: "  sk-padded  " } }, "sk-padded"],
    [{ key: "  sk-top-padded  " }, "sk-top-padded"],
  ];
  for (const [content, expected] of shapes) {
    const dir = path.join(tempDir(), `shape-${expected}`);
    putFile(path.join(dir, "credential.json"), content);
    const found = readClientApiKey({ env: { SCNET_CREDENTIALS_DIR: dir } });
    assert.equal(found?.key, expected);
    assert.equal(found?.file, path.join(dir, "credential.json"));
    assert.equal(found?.modifiedAt, fs.statSync(path.join(dir, "credential.json")).mtimeMs);
  }
});

test("readClientApiKey：取 mtime 最新的可用 *.json，被跳过的文件不影响选择", () => {
  const dir = tempDir();
  const base = Date.UTC(2026, 11, 25, 12, 0, 0);
  putFile(path.join(dir, "old.json"), { scnet: { type: "api_key", key: "sk-old" } }, base - 60_000);
  putFile(path.join(dir, "mid.json"), { key: "sk-mid" }, base - 30_000);
  putFile(path.join(dir, "new.json"), { vendor: { key: "sk-newest" } }, base);
  // 更新但不可用：坏 JSON、不带 sk- 的嵌套 key、非 .json 后缀
  putFile(path.join(dir, "broken.json"), "{ 坏掉的 JSON", base + 60_000);
  putFile(path.join(dir, "plain.json"), { vendor: { key: "not-a-service-key" } }, base + 120_000);
  putFile(path.join(dir, "notes.txt"), { key: "sk-wrong-extension" }, base + 180_000);

  const found = readClientApiKey({ env: { SCNET_CREDENTIALS_DIR: dir } });
  assert.ok(found);
  assert.equal(found.key, "sk-newest");
  assert.equal(found.file, path.join(dir, "new.json"));
  assert.equal(found.modifiedAt, fs.statSync(path.join(dir, "new.json")).mtimeMs);
});

test("readClientApiKey：dir 选项优先于 SCNET_CREDENTIALS_DIR", () => {
  const explicit = tempDir();
  const fromEnv = tempDir();
  putFile(path.join(explicit, "k.json"), { key: "sk-explicit" });
  putFile(path.join(fromEnv, "k.json"), { key: "sk-from-env" });

  assert.equal(
    readClientApiKey({ dir: explicit, env: { SCNET_CREDENTIALS_DIR: fromEnv } })?.key,
    "sk-explicit",
  );
  assert.equal(readClientApiKey({ env: { SCNET_CREDENTIALS_DIR: fromEnv } })?.key, "sk-from-env");
});

test("readClientApiKey：不合规的 *.json 全部跳过，目录缺失或空目录返回 null", () => {
  assert.equal(readClientApiKey({ env: { SCNET_CREDENTIALS_DIR: path.join(tempDir(), "missing") } }), null);
  assert.equal(readClientApiKey({ env: { SCNET_CREDENTIALS_DIR: tempDir() } }), null);

  const dir = tempDir();
  const base = Date.UTC(2026, 11, 25, 12, 0, 0);
  putFile(path.join(dir, "broken.json"), "{ 这不是 JSON", base + 9000);
  putFile(path.join(dir, "no-prefix.json"), { vendor: { key: "plain-value" } }, base + 8000);
  putFile(path.join(dir, "empty-key.json"), { scnet: { type: "api_key", key: "   " } }, base + 7000);
  putFile(path.join(dir, "array.json"), ["sk-in-array"], base + 6000);
  putFile(path.join(dir, "string.json"), '"sk-in-string"', base + 5000);
  putFile(path.join(dir, "null.json"), "null", base + 4000);
  putFile(path.join(dir, "notes.txt"), { key: "sk-wrong-extension" }, base + 3000);
  fs.mkdirSync(path.join(dir, "folder.json"));

  assert.equal(readClientApiKey({ env: { SCNET_CREDENTIALS_DIR: dir } }), null);
});

test("readClientCatalog：只留白名单字段，input 归一，按 id 小写去重", () => {
  const agentDir = tempDir();
  putFile(path.join(agentDir, "models.json"), {
    providers: {
      scnet: {
        models: [
          {
            id: "SCNet-Max",
            name: " 超算 Max ",
            input: ["text", "image", "text", "audio"],
            contextWindow: 128000,
            maxTokens: 8192,
            toolCalling: true,
            thinkingMode: "auto",
            reasoning: true,
            priceLabel: "free",
            extraField: "不该出现",
            apiKey: "sk-must-not-leak",
          },
          { id: "scnet-max", name: "大小写不同的重复条目" },
          {
            id: "Qwen3-Coder",
            name: "Qwen3 Coder",
            input: ["text"],
            contextWindow: 65536,
            maxTokens: 16384,
            toolCalling: false,
            thinkingMode: "manual",
            reasoning: false,
            priceLabel: "none",
          },
          {
            id: "Bad-Types",
            name: "   ",
            input: ["audio"],
            contextWindow: "128000",
            maxTokens: null,
            toolCalling: "yes",
            thinkingMode: 7,
            reasoning: 1,
            priceLabel: 0,
          },
          { name: "缺 id" },
          { id: "   " },
          "not-an-object",
          null,
        ],
      },
      other: { models: [{ id: "Should-Not-Appear" }] },
    },
  });

  const found = readClientCatalog({ SCNET_AGENT_DIR: agentDir });
  assert.ok(found);
  assert.deepEqual(
    found.models.map((model) => model.id),
    ["SCNet-Max", "Qwen3-Coder", "Bad-Types"],
  );
  assert.deepEqual(found.models[0], {
    id: "SCNet-Max",
    name: "超算 Max",
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 8192,
    toolCalling: true,
    thinkingMode: "auto",
    reasoning: true,
    priceLabel: "free",
  });
  assert.equal("extraField" in found.models[0], false);
  assert.equal("apiKey" in found.models[0], false);
  assert.deepEqual(found.models[1].input, ["text"]);
  assert.deepEqual(found.models[2], {
    id: "Bad-Types",
    name: undefined,
    input: undefined,
    contextWindow: undefined,
    maxTokens: undefined,
    toolCalling: undefined,
    thinkingMode: undefined,
    reasoning: undefined,
    priceLabel: undefined,
  });
});

test("readClientCatalog：目录缺失、JSON 损坏、列表为空或形状不对都给 undefined", () => {
  assert.equal(readClientCatalog({ SCNET_AGENT_DIR: tempDir() }), undefined);

  const broken = tempDir();
  putFile(path.join(broken, "models.json"), "{ 坏掉的 JSON");
  assert.equal(readClientCatalog({ SCNET_AGENT_DIR: broken }), undefined);

  const emptyList = tempDir();
  putFile(path.join(emptyList, "models.json"), { providers: { scnet: { models: [] } } });
  assert.equal(readClientCatalog({ SCNET_AGENT_DIR: emptyList }), undefined);

  const wrongShape = tempDir();
  putFile(path.join(wrongShape, "models.json"), { providers: { scnet: { models: { id: "SCNet-Max" } } } });
  assert.equal(readClientCatalog({ SCNET_AGENT_DIR: wrongShape }), undefined);

  const noUsable = tempDir();
  putFile(path.join(noUsable, "models.json"), {
    providers: { scnet: { models: [{ name: "缺 id" }, null, { id: "" }] } },
  });
  assert.equal(readClientCatalog({ SCNET_AGENT_DIR: noUsable }), undefined);

  const noProvider = tempDir();
  putFile(path.join(noProvider, "models.json"), { providers: { other: { models: [] } } });
  assert.equal(readClientCatalog({ SCNET_AGENT_DIR: noProvider }), undefined);
});

test("serialNumber：非 Windows 平台直接返回空串，不会执行 wmic 或 PowerShell", (t) => {
  if (process.platform === "win32") {
    t.skip("Windows 上会真的调用 wmic/PowerShell，测试不触发本机命令");
    return;
  }
  assert.equal(serialNumber(), "");
});

test("couponCodeForSerial：AES-128-ECB 的确定性 hex，空序列号给空串", () => {
  const serial = "SN-TEST-0001";
  const code = couponCodeForSerial(serial);
  assert.match(code, /^[0-9a-f]+$/);
  assert.equal(code.length, 32, "12 字节明文补位后是一个分组");
  assert.equal(code, couponCodeForSerial(serial), "同样输入总得到同样结果");
  assert.equal(code, couponCodeForSerial(`  ${serial}  `), "首尾空白先裁掉");
  assert.notEqual(code, couponCodeForSerial("SN-OTHER-0002"));
  assert.equal(couponCodeForSerial(""), "");
  assert.equal(couponCodeForSerial("   "), "");
  assert.equal(couponCodeForSerial(null), "");
  assert.equal(couponCodeForSerial(undefined), "");
  // 与独立算出的向量对照：自定义 16 字节 key
  assert.equal(couponCodeForSerial(serial, "0123456789abcdef"), "2076897bb9a38300a85036c069fb7e9c");
});

test("maskPhone：11 位号码脱敏，已脱敏串原样保留，其余给 undefined", () => {
  assert.equal(maskPhone("13900001111"), "139****1111");
  assert.equal(maskPhone("139 0000 1111"), "139****1111");
  assert.equal(maskPhone("139****1111"), "139****1111");
  assert.equal(maskPhone(" 139****1111 "), "139****1111");
  assert.equal(maskPhone("139-0000-1111"), undefined);
  assert.equal(maskPhone("12345"), undefined);
  assert.equal(maskPhone("1390000111"), undefined);
  assert.equal(maskPhone(""), undefined);
  assert.equal(maskPhone("   "), undefined);
  assert.equal(maskPhone(undefined), undefined);
  assert.equal(maskPhone(null), undefined);
  assert.equal(maskPhone(13900001111), undefined);
});
