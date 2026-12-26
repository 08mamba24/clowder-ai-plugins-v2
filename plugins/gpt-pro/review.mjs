import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { openAir } from './air.mjs';
import { pinChatDelivery } from './chat-delivery.mjs';
import { isHostToken, openChromeHost } from './chrome-host.mjs';

const mention = /^@(?:gpt-pro|砚砚Pro)(?:\s+|$)/i;
const confirmPattern = /^\/pro-ack ([A-Za-z0-9_-]{1,100})$/;
const ticketPattern = /^conversation: ([A-Za-z0-9-]{1,200})\npackage-sha256: ([a-f0-9]{64})\n\n([\s\S]+)$/;
const receiptPrefix = '砚砚Pro 回执 `';
const chatReceiptPrefix = '<!-- air-pro-chat/1 ';
const assistantTimeout = 5 * 60_000;
const keyFor = (sourceId) => 'air-pro-v1:' + sourceId;

function parseBody(message, source) {
  if (!message?.trim()) {
    throw new Error('请在消息开头点名砚砚Pro，后面写要发送的正文');
  }
  if (/^\/pro-ack\b/i.test(message)) {
    const ack = message.trim().match(confirmPattern);
    if (!ack) throw new Error('请在 /pro-ack 后填写原消息 ID');
    return { ack: ack[1] };
  }
  if (!/^\/pro-review\b/i.test(message)) {
    if (Buffer.byteLength(message) > 24 * 1024) throw new Error('聊天正文超过 24 KiB');
    return { ...source, chat: true, material: message, hash: createHash('sha256').update(message).digest('hex') };
  }
  return readTicket(message, source);
}

function requestFromSource(row, agentId) {
  const source = { sourceId: row.id, key: keyFor(row.id) };
  if (row.channel !== 'public' || row.status !== 'complete' || row.eventMeta || row.scheduleMeta || row.attachments?.length) {
    throw new Error('请由人类在原话题开头点名砚砚Pro，或由同伴通过 handoff 明确交接纯文本');
  }
  if (row.senderType === 'user') {
    if (typeof row.content !== 'string') {
      throw new Error('请由人类在原话题开头点名砚砚Pro，或由同伴通过 handoff 明确交接纯文本');
    }
    const input = row.content.replaceAll('\r\n', '\n');
    const prefix = input.match(mention);
    const message = prefix && input.slice(prefix[0].length);
    return parseBody(message, source);
  }
  const action = row.action;
  if (row.senderType === 'agent' && row.agentId && row.agentId !== agentId
      && action && (action.action === 'handoff' || action.action === 'parallel')
      && Array.isArray(action.targets) && action.targets.includes(agentId)) {
    const dispatch = Array.isArray(action.dispatches)
      ? action.dispatches.find((item) => item?.target === agentId)
      : undefined;
    const rawGoal = typeof dispatch?.goal === 'string' && dispatch.goal.trim() ? dispatch.goal : action.goal;
    if (typeof rawGoal !== 'string') {
      throw new Error('同伴 handoff 缺少可发送的纯文本目标');
    }
    const input = rawGoal.replaceAll('\r\n', '\n');
    const prefix = input.match(mention);
    const message = prefix ? input.slice(prefix[0].length) : input;
    return parseBody(message, source);
  }
  throw new Error('请由人类在原话题开头点名砚砚Pro，或由同伴通过 handoff 明确交接纯文本');
}

function readTicket(message, source) {
  const prefix = '/pro-review\n';
  const match = message.startsWith(prefix) && message.slice(prefix.length).match(ticketPattern);
  if (!match || !match[3].trim() || Buffer.byteLength(match[3]) > 24 * 1024) {
    throw new Error('请按 /pro-review 票面填写会话、完整候选包 SHA-256 和审阅正文');
  }
  const [, conversationId, hash, material] = match;
  return { ...source, conversationId, hash, material };
}

function completedReceipts(recent, agentId) {
  const receipts = [];
  for (const row of recent) {
    if (row.senderType !== 'agent' || row.channel !== 'public' || row.status !== 'complete' || row.agentId !== agentId) continue;
    const line = row.content?.split('\n', 1)[0];
    const chat = line?.startsWith(chatReceiptPrefix);
    if (!chat && !line?.startsWith(receiptPrefix)) continue;
    const prefix = chat ? chatReceiptPrefix : receiptPrefix;
    const suffix = chat ? ' -->' : '`';
    const fields = line.slice(prefix.length, -suffix.length).split(' ');
    const [sourceId, hash, conversationId, host, assistant] = fields;
    if (fields.length !== 5 || !line.endsWith(suffix) || sourceId !== row.triggerMessageId || !/^[a-f0-9]{64}$/.test(hash)
        || !isHostToken(sourceId) || !isHostToken(conversationId) || !isHostToken(host) || !isHostToken(assistant) || host === assistant) {
      receipts.push({ sourceId: row.triggerMessageId, invalid: true });
    } else {
      receipts.push({ chat, sourceId, hash, conversationId, assistant, seq: row.seq ?? 0 });
    }
  }
  return receipts;
}

function literal(text) {
  // Render browser-returned text literally so it cannot embed Air visuals or remote media.
  let fenceLength = 3;
  for (const match of text.matchAll(/~{3,}/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
  const fence = '~'.repeat(fenceLength);
  return fence + 'text\n' + text + '\n' + fence;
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
  let ticket = requestFromSource(source, air.agentId);
  const ack = ticket.ack;
  if (ack) {
    ({ source, recent } = await air.readTurn(signal, ack));
    ticket = requestFromSource(source, air.agentId);
    if (ticket.ack) throw new Error('请确认原始聊天或终审消息的收件记录');
  }
  const bindingSettings = await air.readBinding(signal);
  if (ticket.chat) ticket.conversationId = bindingSettings.conversationId;
  else if (ticket.conversationId !== bindingSettings.conversationId) throw new Error('终审票会话与本机指定的 Pro 会话不符');
  const receipts = completedReceipts(recent, air.agentId);
  const published = receipts.find((receipt) => receipt.sourceId === ticket.sourceId);
  if (published && (published.invalid || published.hash !== ticket.hash || published.conversationId !== ticket.conversationId || published.chat !== Boolean(ticket.chat))) {
    throw new Error('Air 已有回执与这条消息的正文或会话冲突');
  }
  if (ack && !published) throw new Error('Air 尚无完整回帖，Personal Chrome 保留待收回执');
  if (ticket.chat) await pinChatDelivery(env.CLOWDER_DATA_PATH, air.topicId, ticket, ticket.conversationId);
  const host = await openChromeHost(bindingSettings.pairingFile);
  if (published) {
    const acknowledged = await host.ack(ticket.conversationId, ticket.key, published.assistant, signal);
    const label = ticket.chat ? '原聊天回复' : '原终审回帖';
    return acknowledged
      ? label + '已归档，Personal Chrome 已确认收件。'
      : label + '已归档，Personal Chrome 没有这条待确认回执。';
  }
  if (ticket.chat) {
    const previous = receipts.filter((r) => r.chat && r.conversationId === ticket.conversationId)
      .sort((a, b) => b.seq - a.seq)[0];
    if (previous) await host.ack(previous.conversationId, keyFor(previous.sourceId), previous.assistant, signal);
  }

  const binding = 'AIR-PRO/1 ' + ticket.sourceId + ' ' + ticket.hash;
  const outbound = ticket.chat ? ticket.material
    : '请终审以下材料。最终回复的第一行请逐字写入这条回执标识，第二行起写裁决与理由。\n'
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
  const content = reply.content.replaceAll('\r\n', '\n').trim();
  const [header, ...body] = content.split('\n');
  const answer = ticket.chat ? content : body.join('\n').trim();
  if ((!ticket.chat && header !== binding) || reply.assistantMessageId === hostMessageId || !answer) {
    throw new Error(delivered + (ticket.chat ? '，回复的页面消息 ID 或正文未通过核对。'
      : '，回复的原消息或包哈希未通过核对，回执留在 Personal Chrome。'));
  }
  const receipt = [ticket.sourceId, ticket.hash, ticket.conversationId, hostMessageId, reply.assistantMessageId].join(' ');
  const headerLine = ticket.chat ? chatReceiptPrefix + receipt + ' -->' : receiptPrefix + receipt + '`';
  return headerLine + '\n\n' + literal(answer);
}
