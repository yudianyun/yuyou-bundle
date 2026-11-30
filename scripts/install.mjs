// scripts/install.mjs — 把模板里的占位符换成真实路径，生成 cordis.patch.yml
//
// 为什么需要这一步：MCP 的 args 必须是绝对路径，而包被装在哪儿事先不知道。
// 装完之后跑一次这个脚本（或者 npm install 时自动跑，见 package.json 的 prepare）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tpl = path.join(PKG, 'cordis.patch.template.yml');
const out = path.join(PKG, 'cordis.patch.yml');
const node = process.execPath;

let text = fs.readFileSync(tpl, 'utf8');
text = text.split('{{PKG}}').join(PKG.replace(/\\/g, '/'));
text = text.split('{{NODE}}').join(node.replace(/\\/g, '/'));
fs.writeFileSync(out, text, 'utf8');
console.log(`已生成 ${out}`);
console.log(`  PKG  = ${PKG}`);
console.log(`  NODE = ${node}`);
console.log('下一步：把本包作为 link 依赖加进 DSH profile，并加入 bundles 列表。');
