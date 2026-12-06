#!/usr/bin/env node
/* Assemble src/index.template.html + inlined JS into a single self-contained index.html. */
const { readFile, writeFile } = require("node:fs/promises");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
async function main() {
  const tpl = await readFile(path.join(root, "src/index.template.html"), "utf8");
  const samples = await readFile(path.join(root, "src/samples.js"), "utf8");
  const core = await readFile(path.join(root, "src/exr-core.js"), "utf8");
  const app = await readFile(path.join(root, "src/app.js"), "utf8");
  const out = tpl
    .replace("<script>/*__SAMPLES__*/</script>", () => `<script>\n${samples}\n</script>`)
    .replace("<script>/*__CORE__*/</script>", () => `<script>\n${core}\n</script>`)
    .replace("<script>/*__APP__*/</script>", () => `<script>\n${app}\n</script>`);
  await writeFile(path.join(root, "index.html"), out);
  console.log(`index.html written (${(out.length / 1024).toFixed(1)} KiB)`);
}
main().catch((e) => { console.error(e); process.exit(1); });
