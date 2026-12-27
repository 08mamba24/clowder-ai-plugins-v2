import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import { openAir } from './air.mjs';
import { pinChatDelivery, readChatDelivery } from './chat-delivery.mjs';
import { isHostToken, openChromeHost } from './chrome-host.mjs';
import {
  deleteTopicBinding,
  parseConversationTarget,
  readAuthorizedConversations,
  readTopicBinding,
  resolveRoute,
  unauthorizedMessage,
  writeTopicBinding,
} from './topic-binding.mjs';

const mention = /^@(?:gpt-pro|砚砚Pro)(?:\s+|$)/i;
const confirmPattern = /^\/pro-ack ([A-Za-z0-9_-]{1,100})$/;
const bindPattern = /^\/pro-bind\s+(\S{1,300})$/;
const targetHint = '请在 /pro-bind 后填写精确的 https://chatgpt.com/c/<会话ID> 地址或会话 ID';
const ticketPattern = /^conversation: ([A-Za-z0-9-]{1,200})\npackage-sha256: ([a-f0-9]{64})\n\n([\s\S]+)$/;
const receiptPrefix = '砚砚Pro 回执 `';
const chatReceiptPrefix = '<!-- air-pro-chat/1 ';
const assistantTimeout = 5 * 60_000;
const keyFor = (sourceId) => 'air-pro-v1:' + sourceId;

function parseBody(message, source) {
  if (!message?.trim()) {
    throw new Error('请在消息开头点名砚砚Pro，后面写要发送的正文');
  }
  const trimmed = message.trim();
  if (/^\/pro-ack\b/i.test(trimmed)) {
    const ack = trimmed.match(confirmPattern);
    if (!ack) throw new Error('请在 /pro-ack 后填写原消息 ID');
    return { ack: ack[1] };
  }
  // Control commands never fall through to the browser bridge, not even when
  // their arguments are malformed.
  if (/^\/pro-status(?=\s|$)/i.test(trimmed)) {
    if (!/^\/pro-status$/i.test(trimmed)) throw new Error('/pro-status 不接受参数');
    return { ...source, command: 'status' };
  }
  if (/^\/pro-unbind(?=\s|$)/i.test(trimmed)) {
    if (!/^\/pro-unbind$/i.test(trimmed)) throw new Error('/pro-unbind 不接受参数');
    return { ...source, command: 'unbind' };
  }
  if (/^\/pro-bind(?=\s|$)/i.test(trimmed)) {
    const bind = trimmed.match(bindPattern);
    if (!bind) throw new Error(targetHint);
    return { ...source, command: 'bind', target: bind[1] };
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

function titleSuffix(entry) {
  return entry?.title ? '（' + entry.title + '）' : '';
}

function requireTopicDataPath(env) {
  if (!isAbsolute(env.CLOWDER_DATA_PATH ?? '')) throw new Error('Air 缺少可保存话题绑定的数据目录');
  return env.CLOWDER_DATA_PATH;
}

// /pro-bind, /pro-status and /pro-unbind only touch local binding files and the
// read-only authorization list. They never open the Chrome helper socket and
// their replies are plain text without a receipt header.
async function runCommand(env, air, ticket, signal) {
  const bindingSettings = await air.readBinding(signal);
  const dataPath = requireTopicDataPath(env);
  if (ticket.command === 'unbind') {
    const removed = await deleteTopicBinding(dataPath, air.topicId);
    return removed ? '已解除本话题绑定。' : '本话题没有绑定记录，无需解除。';
  }
  const conversations = await readAuthorizedConversations(bindingSettings.pairingFile);
  if (ticket.command === 'bind') {
    const conversationId = parseConversationTarget(ticket.target);
    if (!conversations.some((entry) => entry.conversationId === conversationId)) {
      throw new Error(unauthorizedMessage);
    }
    const existing = await readTopicBinding(dataPath, air.topicId);
    if (existing && existing.conversationId !== conversationId) {
      throw new Error('本话题已绑定会话 ' + existing.conversationId + '。换绑请先发 @砚砚Pro /pro-unbind。');
    }
    await writeTopicBinding(dataPath, air.topicId, conversationId);
    return existing
      ? '本话题已绑定该聊天，无需重复绑定。'
      : '已绑定本话题到 ' + conversationId
        + titleSuffix(conversations.find((entry) => entry.conversationId === conversationId)) + '。';
  }
  const record = await readTopicBinding(dataPath, air.topicId);
  const lines = [];
  if (record) {
    lines.push('本话题绑定：' + record.conversationId
      + titleSuffix(conversations.find((entry) => entry.conversationId === record.conversationId)));
  } else {
    lines.push('本话题：未绑定（当前策略：'
      + (bindingSettings.unboundPolicy === 'block' ? '未绑定停发' : '回退到全局默认聊天') + '）');
  }
  lines.push('全局默认会话：' + (bindingSettings.conversationId ?? '未设置'));
  lines.push('已授权聊天：');
  lines.push(literal(conversations.map((entry, index) =>
    (index + 1) + '. ' + entry.conversationId + (entry.title ? ' ' + entry.title : '')).join('\n') || '（无）'));
  return lines.join('\n');
}

export async function runReview(env, signal, { timeoutMs = assistantTimeout, pollMs = 1500 } = {}) {
  const air = openAir(env);
  let { source, recent } = await air.readTurn(signal);
  let ticket = requestFromSource(source, air.agentId);
  if (ticket.command) {
    return runCommand(env, air, ticket, signal);
  }
  const ack = ticket.ack;
  if (ack) {
    ({ source, recent } = await air.readTurn(signal, ack));
    ticket = requestFromSource(source, air.agentId);
    if (ticket.ack || ticket.command) throw new Error('请确认原始聊天或终审消息的收件记录');
  }
  const bindingSettings = await air.readBinding(signal);
  let route;
  if (ticket.chat) {
    // /pro-ack follows the pinned delivery so an old message can still be
    // confirmed in its original conversation after a rebinding. Ordinary chats
    // always resolve the current route, which keeps the pinned record in
    // charge of refusing mismatched retries.
    let pinned;
    if (ack) {
      const record = await readChatDelivery(env.CLOWDER_DATA_PATH, ticket.sourceId);
      if (record && record.hash === ticket.hash && record.topicId === air.topicId) pinned = record;
    }
    route = pinned
      ? { conversationId: pinned.conversationId, source: 'pinned' }
      : await resolveRoute(env, bindingSettings, air.topicId);
    ticket.conversationId = route.conversationId;
  } else {
    route = await resolveRoute(env, bindingSettings, air.topicId);
    if (ticket.conversationId !== route.conversationId) {
      throw new Error(route.source === 'topic'
        ? '终审票会话与本话题绑定的 Pro 会话不符'
        : '终审票会话与本机指定的 Pro 会话不符');
    }
  }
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
