import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseBindingSettings } from './air.mjs';

const request = JSON.parse(readFileSync(0, 'utf8'));
const reply = (value) => console.log(JSON.stringify(value));
try {
  if (!['darwin', 'linux'].includes(process.platform)) throw new Error('Personal Chrome ACP 需要 macOS 或 Linux');
  if (request.action === 'resolve_launch') {
    const entry = fileURLToPath(new URL('./acp.mjs', import.meta.url));
    reply({ ok: true, result: { binary: process.execPath, args: [entry] } });
  } else if (request.action === 'configure') {
    parseBindingSettings(request.payload?.settings);
    reply({ ok: true });
  } else {
    throw new Error('未知的砚砚Pro 插件操作');
  }
} catch (error) {
  reply({ ok: false, error: error.message });
}
