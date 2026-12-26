import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';

const frameLimit = 256 * 1024;
const pairingLimit = 16 * 1024;
const protocol = 2;

// Personal Chrome Host v2 (legacy F247). Keep these paired with the tested Host revision.
const extension = '0.2.13';
const pageAdapter = '2026-10-31-fork.1';

export function isHostToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,512}$/.test(value);
}

function isPrivate(metadata) {
  return metadata.uid === process.getuid() && (metadata.mode & 0o777) === 0o600;
}

export async function openChromeHost(pairingPath) {
  let record;
  try {
    if (!isAbsolute(pairingPath ?? '') || !['darwin', 'linux'].includes(process.platform)) throw new Error();
    const file = await open(pairingPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || !isPrivate(metadata) || metadata.size > pairingLimit) throw new Error();
      const buffer = Buffer.alloc(pairingLimit + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== metadata.size) throw new Error();
      record = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await file.close();
    }
    if (record.schemaVersion !== 1 || !isAbsolute(record.socketPath)
        || typeof record.pairingSecret !== 'string' || !/^[A-Za-z0-9_-]{43,512}$/.test(record.pairingSecret)
        || typeof record.artifactDigest !== 'string' || !/^sha512:[a-f0-9]{128}$/.test(record.artifactDigest)) {
      throw new Error();
    }
  } catch {
    throw new Error('Personal Chrome 配对记录未配置或不可用');
  }

  const expectedRevisions = { helper: record.artifactDigest, extension, pageAdapter };
  async function exchange(fields, signal, timeoutMs = 5000) {
    signal.throwIfAborted();
    const request = { ...fields, v: protocol, requestId: randomUUID() };
    const frame = JSON.stringify({ pairingSecret: record.pairingSecret, request }) + '\n';
    if (Buffer.byteLength(frame) > frameLimit) throw new Error('Personal Chrome 请求超过大小限制');

    try {
      const socketInfo = await lstat(record.socketPath);
      if (!socketInfo.isSocket() || !isPrivate(socketInfo)) throw new Error();
    } catch {
      throw new Error('Personal Chrome Host 本机套接字不可用');
    }
    signal.throwIfAborted();

    return new Promise((resolve, reject) => {
      const socket = createConnection(record.socketPath);
      let finished = false;
      let written = false;
      let input = '';
      const finish = (error, value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', fail);
        socket.destroy();
        if (error) reject(error);
        else resolve(value);
      };
      const fail = () => finish(new Error(written
        ? 'Personal Chrome 回执未知，请重试原消息核对'
        : 'Personal Chrome Host 未建立连接'));
      const timer = setTimeout(fail, timeoutMs);
      signal.addEventListener('abort', fail, { once: true });
      socket.setEncoding('utf8');
      socket.once('connect', () => {
        written = true;
        socket.write(frame);
      });
      socket.once('error', fail);
      socket.once('close', fail);
      socket.on('data', (chunk) => {
        input += chunk;
        if (Buffer.byteLength(input) > frameLimit) return fail();
        const newline = input.indexOf('\n');
        if (newline < 0) return;
        let response;
        try {
          response = JSON.parse(input.slice(0, newline));
        } catch {
          return fail();
        }
        if (response?.v !== protocol || response.requestId !== request.requestId) return fail();
        finish(null, response);
      });
    });
  }

  return {
    async append(conversationId, idempotencyKey, text, signal) {
      const result = await exchange({ kind: 'append_message', conversationId, idempotencyKey, text, expectedRevisions }, signal, 60_000);
      if (result.kind !== 'append_result' || result.idempotencyKey !== idempotencyKey) {
        throw new Error('Personal Chrome 投递回执无法关联，请重试原消息核对');
      }
      if (result.status === 'failed' && typeof result.errorCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(result.errorCode)) {
        throw new Error('Personal Chrome 未确认送达（' + result.errorCode + '）');
      }
      if (result.status !== 'host_observed' || !isHostToken(result.hostMessageId)
          || !Object.entries(expectedRevisions).every(([name, value]) => result.observedRevisions?.[name] === value)) {
        throw new Error('Personal Chrome 未返回有效的页面消息 ID，请重试原消息核对');
      }
      return result.hostMessageId;
    },

    async next(cursor, signal) {
      const result = await exchange({ kind: 'list_assistant_returns', ...cursor }, signal);
      if (result.kind !== 'assistant_returns' || !Array.isArray(result.returns) || result.returns.length > 1) {
        throw new Error('Personal Chrome 收件不可用');
      }
      const [item] = result.returns;
      if (result.returns.length === 0) return null;
      if (!isHostToken(item?.conversationId) || !isHostToken(item.sourceMessageId) || !isHostToken(item.assistantMessageId)
          || typeof item.content !== 'string' || Buffer.byteLength(item.content) > 128 * 1024) {
        throw new Error('Personal Chrome 收件回执无效');
      }
      return item;
    },

    async ack(conversationId, sourceMessageId, assistantMessageId, signal) {
      const result = await exchange({ kind: 'ack_assistant_return', conversationId, sourceMessageId, assistantMessageId }, signal);
      if (result.kind === 'assistant_return_ack' && result.status === 'acknowledged') return true;
      if (result.kind === 'assistant_return_error' && result.errorCode === 'ASSISTANT_RETURN_NOT_FOUND') return false;
      throw new Error('Personal Chrome 确认收件失败，原回帖仍保留在 Air');
    },
  };
}
