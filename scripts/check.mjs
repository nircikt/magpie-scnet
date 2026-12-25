// 发布前自检：元数据、文件清单、图标同值、导出面、编码、来源纯净度。
// 用法：node scripts/check.mjs   退出码非 0 = 不合规
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fail = [];
const ok = [];
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const pkg = JSON.parse(read("package.json"));

if (pkg.name !== "magpie-scnet") fail.push(`package.name 应为 magpie-scnet，实际 ${pkg.name}`);
else ok.push("name");
if (!/^\d+\.\d+\.\d+$/.test(pkg.version ?? "")) fail.push(`version 不合规：${pkg.version}`);
else ok.push("version");
for (const field of ["main", "exports"]) {
  if (pkg[field] !== "./index.mjs") fail.push(`${field} 必须是 ./index.mjs，实际 ${pkg[field]}`);
}
if (pkg.type !== "module") fail.push("type 必须是 module");
if (pkg.license !== "MIT") fail.push("license 必须是 MIT");
if (pkg.magpie?.name !== "超算互联网") fail.push("magpie.name 必须是 超算互联网");
if (pkg.magpie?.providers?.scnet?.id !== "scnet") fail.push("magpie.providers.scnet.id 必须是 scnet");

const required = [
  "index.mjs",
  "README.md",
  "CHANGELOG.md",
  "ERROR-CODES.md",
  "LICENSE",
  "registry-entry.json",
  "scripts/check.mjs",
  "scripts/verify-release.mjs",
  ".github/workflows/ci.yml",
  "src/constants.mjs",
  "src/tokens.mjs",
  "src/http.mjs",
  "src/icon.mjs",
  "src/catalog-data.mjs",
  "src/catalog.mjs",
  "src/client.mjs",
  "src/session.mjs",
  "src/benefits.mjs",
  "src/relay.mjs",
];
for (const f of required) if (!fs.existsSync(path.join(root, f))) fail.push(`缺文件：${f}`);
if (!(pkg.files ?? []).includes("src")) fail.push("package.json files 必须包含 src");

const iconMatch = read("src/icon.mjs").match(/export const ICON =\s*("[\s\S]*?");/);
const iconSrc = iconMatch ? JSON.parse(iconMatch[1]) : "";
if (!iconSrc) fail.push("src/icon.mjs 里没有 export const ICON");
else if (pkg.magpie?.icon !== iconSrc) fail.push("magpie.icon 与 src/icon.mjs 的 ICON 不一致");
else if (!iconSrc.startsWith("data:image/")) fail.push("图标必须是 data:image/... URL");
else ok.push("icon 同值");

const changelog = read("CHANGELOG.md");
if (!changelog.includes(`## ${pkg.version} —`)) fail.push(`CHANGELOG 第一条标题不是 ## ${pkg.version} —`);
else ok.push("CHANGELOG");

const index = read("index.mjs");
const exportLines = index.split(/\r?\n/).filter((l) => l.startsWith("export "));
const allowed = [/^export const ScnetPlugin\b/, /^export const _internal\b/, /^export default ScnetPlugin;?$/];
for (const line of exportLines) {
  if (!allowed.some((re) => re.test(line))) fail.push(`index.mjs 有不期望的导出：${line.slice(0, 80)}`);
}
if (!index.includes("export default ScnetPlugin")) fail.push("index.mjs 缺 export default ScnetPlugin");

const registry = JSON.parse(read("registry-entry.json"));
if (registry.package !== pkg.name) fail.push("registry-entry.json 的 package 与 package.json name 不一致");
if (!(registry.providers ?? []).includes("scnet")) fail.push("registry-entry.json providers 缺 scnet");
else ok.push("registry");

const testDir = path.join(root, "tests");
const tests = fs.existsSync(testDir) ? fs.readdirSync(testDir).filter((n) => n.endsWith(".test.mjs")) : [];
if (tests.length < 5) fail.push(`测试文件不足（找到 ${tests.length} 个）`);
else ok.push(`tests ${tests.length}`);

// 源码与文档扫描：编码、本机路径、占位符、外部仓库指向。
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}
const textFiles = walk(root).filter((f) => /\.(mjs|js|json|md|yml|yaml|txt)$/.test(f));
for (const file of textFiles) {
  const rel = path.relative(root, file);
  const text = fs.readFileSync(file, "utf8");
  if (text.includes("\uFFFD")) fail.push(`${rel} 含 U+FFFD 替换字符`);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) fail.push(`${rel} 含控制字符`);
  if (/[A-Za-z]:\\(?:DSH|Users)[\\/]/.test(text)) fail.push(`${rel} 含本机绝对路径`);
  if (/\{\{[A-Z_]+_[a-z0-9]+\}\}/.test(text)) fail.push(`${rel} 含未展开的占位符`);
  for (const m of text.matchAll(/github\.com\/([A-Za-z0-9_.-]+)/g)) {
    if (m[1].toLowerCase() !== "nircikt") fail.push(`${rel} 指向外部仓库 github.com/${m[1]}`);
  }
}

if (fail.length) {
  console.error("✗ check 失败：");
  for (const f of fail) console.error("  - " + f);
  process.exit(1);
}
console.log("✓ check 通过：" + ok.join(" / "));
