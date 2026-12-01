// 把 src/ 下的 ES 模块与网页应用代码打包进单个自包含 HTML。
// 不使用任何外部打包工具：所有模块只含顶层 const/class/function，
// 去掉 import/export 后顺序拼接到同一作用域即可互相引用。
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const MODULES = [
  "src/crypto.js",
  "src/machine.js",
  "src/plan.js",
  "src/scheduler.js",
  "src/bundle.js",
  "src/engine.js",
  "web/app.js",
];

function stripModuleSyntax(code) {
  return code
    .replace(/^export\s+/gm, "")
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, "")
    .replace(/^import\s+["'][^"']+["'];\s*$/gm, "");
}

async function build() {
  const parts = [];
  const topNames = new Set();
  for (const m of MODULES) {
    const code = await readFile(join(ROOT, m), "utf8");
    const stripped = stripModuleSyntax(code);
    // 顶层命名冲突检查（class/const/let/function 声明）。
    const decls = stripped.matchAll(/^(?:const|let|class|function)\s+([A-Za-z_$][\w$]*)/gm);
    for (const d of decls) {
      if (topNames.has(d[1])) {
        throw new Error(`模块 ${m} 顶层标识符冲突: ${d[1]}`);
      }
      topNames.add(d[1]);
    }
    parts.push(`// ===== ${m} =====\n${stripped}`);
  }
  const bundle = parts.join("\n\n");
  const opens = (bundle.match(/{/g) || []).length;
  const closes = (bundle.match(/}/g) || []).length;
  if (opens !== closes) {
    throw new Error(`打包后花括号不配平: { ${opens} vs } ${closes}`);
  }

  const template = await readFile(join(ROOT, "web", "index.template.html"), "utf8");
  if (!template.includes("/*__BUNDLE__*/")) {
    throw new Error("模板缺少 /*__BUNDLE__*/ 占位符");
  }
  const html = template.replace("/*__BUNDLE__*/", () => bundle);
  const outDir = join(ROOT, "dist");
  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, "index.html");
  await writeFile(outPath, html);
  console.log(`已生成 ${outPath} (${(html.length / 1024).toFixed(1)} KiB)`);
}

build().catch((e) => {
  console.error(e);
  process.exit(1);
});
