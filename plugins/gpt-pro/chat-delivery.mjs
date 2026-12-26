import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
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
