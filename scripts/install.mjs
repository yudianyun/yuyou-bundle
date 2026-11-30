// scripts/install.mjs — 把模板里的占位符换成真实路径，生成 cordis.patch.yml
//
// 为什么需要这一步：MCP 的 args 必须是绝对路径，而包被装在哪儿事先不知道。
// 所以仓库里存的只是「极简版」补丁（不挂 MCP），完整版必须在本机生成。
//
// 什么时候跑：
//   - 从 npm 装 → package.json 的 postinstall 自动跑
//   - link 本地目录 → 手动跑（npm 不会替链接的包跑生命周期脚本）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tpl = path.join(PKG, 'cordis.patch.template.yml');
const out = path.join(PKG, 'cordis.patch.yml');
const node = process.execPath;

if (!fs.existsSync(tpl)) {
  console.error(`找不到模板：${tpl}`);
  process.exit(1);
}

let text = fs.readFileSync(tpl, 'utf8');
text = text.split('{{PKG}}').join(PKG.replace(/\\/g, '/'));
text = text.split('{{NODE}}').join(node.replace(/\\/g, '/'));

try {
  fs.writeFileSync(out, text, 'utf8');
} catch (err) {
  // 装成只读依赖时不值得让整次安装失败——插件本体仍能加载，只是没有 MCP 工具
  console.error(`写入失败，跳过 MCP 配置：${err && err.message}`);
  process.exit(0);
}

console.log(`已生成 ${out}`);
console.log(`  PKG  = ${PKG}`);
console.log(`  NODE = ${node}`);
console.log('下一步：把本包加进 DSH profile 的 dsh.profile.bundles，然后重启 DSH。');
if (fs.existsSync(path.join(PKG, '.git'))) {
  console.log('提示：这个文件是生成物。要提交前先还原成极简版 → git checkout -- cordis.patch.yml');
}
