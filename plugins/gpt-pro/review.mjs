import { setTimeout as delay } from 'node:timers/promises';
import { openAir } from './air.mjs';
import { isHostToken, openChromeHost } from './chrome-host.mjs';

const reviewPrefix = /^@(?:gpt-pro|砚砚Pro) \/pro-review\n/;
const confirmPattern = /^@(?:gpt-pro|砚砚Pro) \/pro-ack ([A-Za-z0-9_-]{1,100})$/;
const ticketPattern = /^conversation: ([A-Za-z0-9-]{1,200})\npackage-sha256: ([a-f0-9]{64})\n\n([\s\S]+)$/;
const receiptPrefix = '砚砚Pro 回执 `';
const assistantTimeout = 5 * 60_000;

function humanContent(row) {
  if (row.senderType !== 'user' || row.channel !== 'public' || row.status !== 'complete'
      || row.eventMeta || row.scheduleMeta || row.attachments?.length || typeof row.content !== 'string') {
    throw new Error('请由人类在原话题显式发送纯文本终审票');
  }
  return row.content.replaceAll('\r\n', '\n');
}

function readTicket(row) {
  const input = humanContent(row);
  const prefix = input.match(reviewPrefix);
  const match = prefix && input.slice(prefix[0].length).match(ticketPattern);
  if (!match || !match[3].trim() || Buffer.byteLength(match[3]) > 24 * 1024) {
    throw new Error('请按 /pro-review 票面填写会话、完整候选包 SHA-256 和审阅正文');
  }
  const [, conversationId, packageHash, material] = match;
  return { conversationId, packageHash, material, sourceId: row.id, key: 'air-pro-v1:' + row.id };
}

function publishedReceipt(recent, agentId, ticket) {
  const { sourceId, packageHash, conversationId } = ticket;
  for (const row of recent) {
    if (row.senderType !== 'agent' || row.channel !== 'public' || row.status !== 'complete'
        || row.agentId !== agentId || row.triggerMessageId !== sourceId || !row.content?.startsWith(receiptPrefix)) continue;
    const header = row.content.slice(receiptPrefix.length).split('\n', 1)[0];
    const [source, hash, conversation, host, assistant, extra] = header.replace(/`$/, '').split(' ');
    if (source !== sourceId || hash !== packageHash || conversation !== conversationId || !header.endsWith('`')
        || !isHostToken(host) || !isHostToken(assistant) || host === assistant || extra !== undefined) {
      throw new Error('Air 已有回执与这张票的来源、包哈希或会话冲突');
    }
    return assistant;
  }
  return null;
}

async function waitForReturn(host, ticket, signal, timeoutMs, pollMs) {
  const end = Date.now() + timeoutMs;
  do {
    let cursor;
    const visited = new Set();
    do {
      signal.throwIfAborted();
      const item = await host.next(cursor, signal);
      if (!item) break;
      if (item.conversationId === ticket.conversationId && item.sourceMessageId === ticket.key) return item;
      const identity = JSON.stringify([item.conversationId, item.sourceMessageId, item.assistantMessageId]);
      if (visited.has(identity)) break;
      visited.add(identity);
      cursor = {
        afterConversationId: item.conversationId,
        afterSourceMessageId: item.sourceMessageId,
        afterAssistantMessageId: item.assistantMessageId,
      };
    } while (Date.now() < end);
    await delay(Math.min(pollMs, Math.max(0, end - Date.now())), undefined, { signal });
  } while (Date.now() < end);
  return null;
}

export async function runReview(env, signal, { timeoutMs = assistantTimeout, pollMs = 1500 } = {}) {
  const air = openAir(env);
  let { source, recent } = await air.readTurn(signal);
  const ack = humanContent(source).match(confirmPattern);
  if (ack) ({ source, recent } = await air.readTurn(signal, ack[1]));

  const ticket = readTicket(source);
  const bindingSettings = await air.readBinding(signal);
  if (ticket.conversationId !== bindingSettings.conversationId) throw new Error('终审票会话与本机指定的 Pro 会话不符');
  const published = publishedReceipt(recent, air.agentId, ticket);
  if (ack && !published) throw new Error('Air 尚无完整回帖，Personal Chrome 保留待收回执');
  const host = await openChromeHost(bindingSettings.pairingFile);
  if (published) {
    const acknowledged = await host.ack(ticket.conversationId, ticket.key, published, signal);
    return acknowledged
      ? '原终审回帖已归档，Personal Chrome 已确认收件。'
      : '原终审回帖已归档，Personal Chrome 没有这条待确认回执。';
  }

  const binding = 'AIR-PRO/1 ' + ticket.sourceId + ' ' + ticket.packageHash;
  const outbound = '请终审以下材料。最终回复的第一行请逐字写入这条回执标识，第二行起写裁决与理由。\n'
    + binding + '\n\n' + ticket.material;
  const hostMessageId = await host.append(ticket.conversationId, ticket.key, outbound, signal);
  const delivered = '已送达（页面消息 ID ' + hostMessageId + '）';
  let reply;
  try {
    reply = await waitForReturn(host, ticket, signal, timeoutMs, pollMs);
  } catch {
    throw new Error(delivered + '，收件状态未知，请重试原消息。');
  }
  if (!reply) throw new Error(delivered + '，暂未收到最终回复，请重试原消息。');
  const [header, ...body] = reply.content.replaceAll('\r\n', '\n').trim().split('\n');
  const verdict = body.join('\n').trim();
  if (header !== binding || reply.assistantMessageId === hostMessageId || !verdict) {
    throw new Error(delivered + '，回复的原消息或包哈希未通过核对，回执留在 Personal Chrome。');
  }
  const receipt = [ticket.sourceId, ticket.packageHash, ticket.conversationId, hostMessageId, reply.assistantMessageId].join(' ');
  // Render browser-returned text literally so it cannot embed Air visuals or remote media.
  let fenceLength = 3;
  for (const match of verdict.matchAll(/~{3,}/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
  const fence = '~'.repeat(fenceLength);
  return receiptPrefix + receipt + '`\n\n' + fence + 'text\n' + verdict + '\n' + fence;
}
