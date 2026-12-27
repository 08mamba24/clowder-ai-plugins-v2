import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

// The legacy Host scopes idempotency to a conversation. Record the route before
// submitting a chat so a retry after a binding change can't send it somewhere else.
export async function pinChatDelivery(dataPath, topicId, source, conversationId) {
  if (!isAbsolute(dataPath ?? '') || !/^[A-Za-z0-9_-]{1,100}$/.test(source.sourceId)) {
    throw new Error('Air 缺少可保存聊天投递记录的数据目录');
  }
  const dir = join(dirname(dataPath), 'gpt-pro-deliveries');
  const target = join(dir, source.sourceId + '.json');
  const staging = join(dir, '.' + randomUUID());
  const record = JSON.stringify({ topicId, hash: source.hash, conversationId });
  try {
    await mkdir(dir, { mode: 0o700, recursive: true });
    await writeFile(staging, record, { flag: 'wx', mode: 0o600, flush: true });
    try {
      await link(staging, target);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      await unlink(staging);
    }
    if (await readFile(target, 'utf8') === record) return;
  } catch {
    throw new Error('无法保存或核对原消息的聊天投递记录');
  }
  throw new Error('原消息已关联其他聊天或正文，请保留原绑定核对这次投递');
}

// Read-only counterpart used by /pro-ack: a pinned record redirects the
// consistency check and the Host ACK back to the conversation the message was
// originally delivered to, even after the topic has been rebound. A record that
// cannot be trusted fails closed instead of falling back to the new route.
export async function readChatDelivery(dataPath, sourceId) {
  if (!isAbsolute(dataPath ?? '') || !/^[A-Za-z0-9_-]{1,100}$/.test(sourceId)) return null;
  let content;
  try {
    const file = await open(join(dirname(dataPath), 'gpt-pro-deliveries', sourceId + '.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size > 1024 || (metadata.mode & 0o777) !== 0o600) throw new Error();
      const buffer = Buffer.alloc(1025);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== metadata.size) throw new Error();
      content = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error('无法核对原消息的聊天投递记录');
  }
  let record;
  try {
    record = JSON.parse(content);
  } catch {
    throw new Error('无法核对原消息的聊天投递记录');
  }
  if (!record || typeof record !== 'object' || Object.keys(record).length !== 3
      || typeof record.topicId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(record.topicId)
      || typeof record.hash !== 'string' || !/^[a-f0-9]{64}$/.test(record.hash)
      || typeof record.conversationId !== 'string' || !/^[A-Za-z0-9-]{1,200}$/.test(record.conversationId)) {
    throw new Error('无法核对原消息的聊天投递记录');
  }
  return record;
}
