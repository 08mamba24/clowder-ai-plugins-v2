import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const request = JSON.parse(readFileSync(0, 'utf8'));
if (request.action !== 'resolve_launch' || !['darwin', 'linux'].includes(process.platform)) {
  console.log(JSON.stringify({ ok: false, error: 'Personal Chrome ACP currently requires macOS or Linux.' }));
} else {
  const entry = fileURLToPath(new URL('./acp.mjs', import.meta.url));
  console.log(JSON.stringify({ ok: true, result: { binary: process.execPath, args: [entry] } }));
}
