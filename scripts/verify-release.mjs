// 发布核验（七项门）：工作树干净 / HEAD==tag / 版本一致 / Release 非 draft /
// 远端 tag==HEAD / magpie 已安装并开启 / 装机版本==发布版本。
// 用法：node scripts/verify-release.mjs [dir] [tag] [specSubstring]
// 任一项失败退出码 1。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const dir = path.resolve(args[0] ?? ".");
const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
const tag = args[1] ?? `v${pkg.version}`;
const specSub = args[2] ?? "nircikt/magpie-scnet";
const fail = [];
const ok = [];

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
    ...opts,
  }).trim();
}
function gate(name, fn) {
  try {
    const value = fn();
    ok.push(name);
    return value;
  } catch (error) {
    fail.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

gate("工作树干净", () => {
  const out = run("git", ["status", "--porcelain"]);
  if (out) throw new Error("存在未提交改动");
  return out;
});

const head = gate("HEAD==tag", () => {
  const h = run("git", ["rev-parse", "HEAD"]);
  const t = run("git", ["rev-parse", `${tag}^{commit}`]);
  if (h !== t) throw new Error(`HEAD ${h.slice(0, 9)} != tag ${t.slice(0, 9)}`);
  return h;
});

gate("版本一致", () => {
  const tagVersion = tag.replace(/^v/, "");
  if (tagVersion !== pkg.version) throw new Error(`tag ${tag} != package.json ${pkg.version}`);
  return tag;
});

gate("Release 非 draft", () => {
  const raw = run("gh", ["release", "view", tag, "--json", "isDraft,tagName,url"]);
  const info = JSON.parse(raw);
  if (info.isDraft) throw new Error("Release 仍是 draft");
  if (info.tagName !== tag) throw new Error(`Release tag=${info.tagName}`);
  return info.url;
});

gate("远端 tag==HEAD", () => {
  const out = run("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}^{}`]);
  if (!out) {
    const plain = run("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]);
    if (!plain) throw new Error("远端没有该 tag");
    throw new Error("远端 tag 不是 annotated tag 或缺少 ^{} 解析；请确认已 push --tags");
  }
  const remote = out.split(/\s+/)[0];
  if (remote !== head) throw new Error(`远端 tag commit ${String(remote).slice(0, 9)} != HEAD`);
  return remote;
});

let pluginList = "";
gate("magpie 已安装并开启", () => {
  pluginList = execFileSync("magpie", ["plugin", "list"], { encoding: "utf8", timeout: 60000 });
  const line = pluginList.split(/\r?\n/).find((l) => l.includes(specSub));
  if (!line) throw new Error(`magpie plugin list 里找不到 ${specSub}`);
  if (!/\bon\b/.test(line)) throw new Error(`插件行不是 on：${line.slice(0, 120)}`);
  return line;
});

gate("装机版本==发布版本", () => {
  const match = pluginList.match(/\(?(?:magpie-scnet|@nircikt\/magpie-scnet)\s+(\d+\.\d+\.\d+)\)?/);
  if (!match) throw new Error("读取不到装机版本");
  if (match[1] !== pkg.version) throw new Error(`装机 ${match[1]} != 发布 ${pkg.version}`);
  return match[1];
});

if (fail.length) {
  console.error("✗ verify-release 失败：");
  for (const f of fail) console.error("  - " + f);
  process.exit(1);
}
console.log(`✓ verify-release 七项门通过：${ok.join(" / ")}`);
