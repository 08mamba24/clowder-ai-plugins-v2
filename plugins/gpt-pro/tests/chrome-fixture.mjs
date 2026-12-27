import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

export const conversation = 'fixture-pro-review';
export const topicConversation = 'fixture-topic-chat';
export const packageHash = '75c3a34103b5e3a9acfa128bb969ce53bd72590c880144ca151a39050bdec6ad';
export const material = '离线模拟票：核对 2 + 2 = 4。';
export const ticket = (body = material) =>
  '@gpt-pro /pro-review\nconversation: ' + conversation + '\npackage-sha256: ' + packageHash + '\n\n' + body;

export async function startChromeFixture(legacy, root) {
  const path = (relative) => join(legacy, relative);
  const load = (relative) => import(pathToFileURL(path(relative)));
  const { NativeMessageDecoder, encodeNativeMessage } = await load('native-host/native-framing.mjs');
  const { authorizePersonalChromeConversation } = await load('native-host/conversation-binding.mjs');
  const helper = 'sha512:' + '0'.repeat(128);
  const ledgerPath = join(root, 'delivery-ledger.json');
  const socketPath = join(root, 'native.sock');
  const pairingPath = join(root, 'pairing.json');
  const stamp = '2026-12-26T00:00:00.000Z';
  await writeFile(pairingPath, JSON.stringify({
    schemaVersion: 1, extensionId: 'a'.repeat(32), socketPath, ledgerPath,
    artifactDigest: helper, pairingSecret: 'fixture_'.repeat(6), installedAt: stamp, updatedAt: stamp,
  }), { mode: 0o600, flag: 'wx' });
  const url = 'https://chatgpt.com/c/' + conversation;
  const topicUrl = 'https://chatgpt.com/c/' + topicConversation;
  const bindingPath = join(root, 'conversation-binding.json');
  await authorizePersonalChromeConversation(bindingPath, {
    conversationId: conversation, chatUrl: url, authorizedAt: stamp, updatedAt: stamp,
  });
  await authorizePersonalChromeConversation(bindingPath, {
    conversationId: topicConversation, chatUrl: topicUrl, authorizedAt: stamp, updatedAt: stamp,
  });

  const host = spawn(process.execPath, [path('native-host/native-host.mjs'), '--pairing-record', pairingPath], {
    cwd: root, env: { HOME: root }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const nativeExit = once(host, 'exit');
  const readLedger = async () => JSON.parse(await readFile(ledgerPath, 'utf8')).entries;
  let onNative, onContent, sent = 0;
  const send = (message) => host.stdin.write(encodeNativeMessage(message));
  const decoder = new NativeMessageDecoder();
  host.stdout.on('data', (chunk) => {
    for (const message of decoder.push(chunk)) onNative(message);
  });
  const event = { addListener() {} };
  const chrome = {
    runtime: {
      onMessage: { addListener(listener) { onContent = listener; } },
      connectNative: () => ({
        onMessage: { addListener(listener) { onNative = listener; } },
        onDisconnect: event,
        postMessage: send,
      }),
    },
    action: { onClicked: event, setBadgeText() {}, setTitle() {} },
    alarms: { onAlarm: event, async create() {} },
    tabs: {
      // One open tab per authorized conversation, mirroring the real
      // one-tab-per-chat requirement of the extension.
      async query() { return [{ id: 7, url }, { id: 8, url: topicUrl }]; },
      async sendMessage(_id, request) {
        const { v, requestId, idempotencyKey, expectedRevisions: observedRevisions } = request;
        const echo = { v, requestId, idempotencyKey, observedRevisions };
        if (request.kind === 'adapter_health') return { ...echo, kind: 'adapter_health_result', status: 'ready' };

        sent++;
        await writeFile(join(root, 'submissions.jsonl'), JSON.stringify(request.text) + '\n', { flag: 'a', mode: 0o600 });
        onContent({ ...echo, kind: 'append_progress', status: 'submitted' });
        if (request.text.includes('SIMULATE_MISSING_PAGE_ID')) {
          return { ...echo, kind: 'append_result', status: 'host_observed' };
        }
        const hostMessageId = 'fixture-user-' + sent;
        const binding = request.text.split('\n')[1];
        const review = binding?.startsWith('AIR-PRO/1 ');
        // Wait for the actual native Host to commit its page receipt before observing the final.
        void (async () => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const entries = await readLedger();
            // Echo the conversation from the ledger entry so each tab observes
            // its own conversation instead of a hard-coded one.
            const entry = entries.find((candidate) => candidate.idempotencyKey === idempotencyKey && candidate.hostMessageId === hostMessageId);
            if (entry) {
              const content = request.text.includes('SIMULATE_WRONG_HASH')
                ? binding.replace(/[a-f0-9]{64}$/, 'f'.repeat(64)) : binding;
              onContent({
                ...echo, requestId: 'fixture-final-' + hostMessageId, kind: 'assistant_final_observed',
                conversationId: entry.conversationId, hostMessageId, assistantMessageId: 'fixture-assistant-' + hostMessageId,
                content: review ? content + '\n通过。模拟算式核对无误。' : '你好，收到：' + request.text,
              }, {}, () => {});
              return;
            }
            await delay(15);
          }
        })().catch(() => {});
        return { ...echo, kind: 'append_result', status: 'host_observed', hostMessageId };
      },
    },
  };
  runInNewContext(await readFile(path('extension/service-worker.js'), 'utf8'), {
    chrome, console, URL, TextEncoder, setTimeout, clearTimeout,
  });

  for (let attempt = 0; attempt < 150; attempt++) {
    if (host.exitCode !== null) break;
    const socket = await lstat(socketPath).catch(() => null);
    if (socket?.isSocket() && (socket.mode & 0o777) === 0o600) {
      return {
        pairingPath, readLedger,
        async stop() { host.stdin.end(); await nativeExit; },
      };
    }
    await delay(20);
  }
  host.stdin.end();
  await nativeExit;
  throw new Error('Mock Personal Chrome did not start');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mock = await startChromeFixture(process.argv[2], process.argv[3]);
  console.log(mock.pairingPath);
  process.stdin.resume();
  await once(process.stdin, 'end');
  await mock.stop();
}
