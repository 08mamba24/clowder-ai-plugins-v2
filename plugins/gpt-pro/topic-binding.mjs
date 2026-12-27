import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

// Per-topic bindings let each Air topic address its own authorized ChatGPT
// conversation. One file per topic is the concurrency unit: every turn is its
// own process, so concurrent topics never write the same file. The Chrome
// authorization list is read-only here; granting access stays a human click on
// the extension icon, and the helper socket protocol is not extended.
const bindingLimit = 4 * 1024;
const collectionLimit = 64 * 1024;
const pairingLimit = 16 * 1024;
const authorizationLimit = 32;
const conversationPattern = /^[A-Za-z0-9-]{1,200}$/;
export const unauthorizedMessage = '该聊天尚未在 Chrome 扩展授权。请先在 Chrome 打开这条 ChatGPT 聊天并点击一次「Clowder AI Personal ChatGPT Pro」扩展图标，再重试 /pro-bind。';
const unreadableMessage = '无法读取 Personal Chrome 授权列表，请在 Air 插件设置核对配对记录路径。';
const corruptedMessage = '本话题的砚砚Pro 绑定记录损坏，请 /pro-unbind 后重新 /pro-bind。';
const corruptedCode = 'BINDING_CORRUPTED';

const isoTimestamp = (value) => typeof value === 'string' && value.length > 0
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const unsafeTitle = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const placeholderTitle = /^(chatgpt|new chat|新聊天)$/iu;

// Same rules as the legacy safeConversationTitle: control characters or
// bidirectional overrides discard the whole title, whitespace collapses, and
// placeholder names never become display titles.
function safeTitle(value) {
  if (typeof value !== 'string' || value.length > 160 || unsafeTitle.test(value)) return undefined;
  const title = value.trim().replace(/\s+/g, ' ');
  return title && !placeholderTitle.test(title) ? title : undefined;
}

function corrupted() {
  return Object.assign(new Error(corruptedMessage), { code: corruptedCode });
}

function isPrivate(metadata) {
  return metadata.uid === process.getuid() && (metadata.mode & 0o777) === 0o600;
}

async function readPrivateFile(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || !isPrivate(metadata) || metadata.size > limit) throw new Error();
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== metadata.size) throw new Error();
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

function conversationIdFromExactChatGptUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'chatgpt.com' || url.search || url.hash) return null;
    return url.pathname.match(/^\/c\/([A-Za-z0-9-]{1,200})\/?$/)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function parseConversationTarget(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  const conversationId = conversationIdFromExactChatGptUrl(value)
    ?? (conversationPattern.test(value) ? value : undefined);
  if (!conversationId) {
    throw new Error('请在 /pro-bind 后填写精确的 https://chatgpt.com/c/<会话ID> 地址或会话 ID');
  }
  return conversationId;
}

const bindingsDir = (dataPath) => join(dirname(dataPath), 'gpt-pro-topic-bindings');
const bindingFile = (dataPath, topicId) => join(bindingsDir(dataPath), topicId + '.json');

export async function readTopicBinding(dataPath, topicId) {
  let content;
  try {
    content = await readPrivateFile(bindingFile(dataPath, topicId), bindingLimit);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw corrupted();
  }
  let record;
  try {
    record = JSON.parse(content.toString('utf8'));
  } catch {
    throw corrupted();
  }
  if (record?.schemaVersion !== 1 || record.topicId !== topicId
      || !conversationPattern.test(record.conversationId ?? '') || !isoTimestamp(record.boundAt)
      || Object.keys(record).length !== 4) {
    throw corrupted();
  }
  return { conversationId: record.conversationId, boundAt: record.boundAt };
}

// The staged-file dance mirrors pinChatDelivery: the link() either installs the
// new record atomically or loses to an existing one, which is then re-read so a
// concurrent rebinder of the same conversation stays idempotent.
export async function writeTopicBinding(dataPath, topicId, conversationId) {
  const record = JSON.stringify({ schemaVersion: 1, topicId, conversationId, boundAt: new Date().toISOString() });
  const staging = join(bindingsDir(dataPath), '.' + randomUUID());
  let stored;
  try {
    await mkdir(bindingsDir(dataPath), { mode: 0o700, recursive: true });
    await writeFile(staging, record, { flag: 'wx', mode: 0o600, flush: true });
    try {
      await link(staging, bindingFile(dataPath, topicId));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      await unlink(staging);
    }
    stored = await readTopicBinding(dataPath, topicId);
  } catch (error) {
    if (error?.code === corruptedCode) throw error;
    throw new Error('无法保存本话题的砚砚Pro 绑定记录');
  }
  if (stored.conversationId !== conversationId) {
    throw new Error('本话题已绑定会话 ' + stored.conversationId + '。换绑请先发 @砚砚Pro /pro-unbind。');
  }
}

export async function deleteTopicBinding(dataPath, topicId) {
  try {
    await unlink(bindingFile(dataPath, topicId));
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw new Error('无法解除本话题的砚砚Pro 绑定记录');
  }
}

// Mirrors the tested Host revision: the collection lives next to the ledger and
// accepts both the current schemaVersion 2 shape and the legacy single-binding
// shape. displayTitle stays optional; a broken title cache never affects the
// authorization verdict.
function parseAuthorizationCollection(buffer) {
  const value = JSON.parse(buffer.toString('utf8'));
  const entries = [];
  if (value?.schemaVersion === 2) {
    if (value.provider !== 'chatgpt' || !Array.isArray(value.conversations)
        || value.conversations.length > authorizationLimit || Object.keys(value).length !== 4
        || !isoTimestamp(value.updatedAt)) {
      throw new Error();
    }
    for (const entry of value.conversations) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).length !== 4
          || !conversationPattern.test(entry.conversationId ?? '')
          || conversationIdFromExactChatGptUrl(entry.chatUrl) !== entry.conversationId
          || !isoTimestamp(entry.authorizedAt) || !isoTimestamp(entry.updatedAt)) {
        throw new Error();
      }
      entries.push({ conversationId: entry.conversationId, authorizedAt: entry.authorizedAt });
    }
  } else if (value?.schemaVersion === 1) {
    if (value.provider !== 'chatgpt' || Object.keys(value).length !== 6
        || !conversationPattern.test(value.conversationId ?? '')
        || conversationIdFromExactChatGptUrl(value.chatUrl) !== value.conversationId
        || !isoTimestamp(value.boundAt) || !isoTimestamp(value.updatedAt)) {
      throw new Error();
    }
    entries.push({ conversationId: value.conversationId, authorizedAt: value.boundAt });
  } else {
    throw new Error();
  }
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.conversationId)) throw new Error();
    seen.add(entry.conversationId);
  }
  return entries;
}

async function readTitleCache(authorizationPath) {
  const titles = new Map();
  try {
    const value = JSON.parse(
      (await readPrivateFile(authorizationPath + '.titles.json', collectionLimit)).toString('utf8'),
    );
    if (value?.v !== 1 || !Array.isArray(value.titles)) return titles;
    for (const item of value.titles) {
      if (item && typeof item.conversationId === 'string' && conversationPattern.test(item.conversationId)
          && isoTimestamp(item.authorizedAt) && typeof item.displayTitle === 'string') {
        const title = safeTitle(item.displayTitle);
        if (title) titles.set(item.conversationId + '\u0000' + item.authorizedAt, title);
      }
    }
  } catch {
    // Titles are display metadata only.
  }
  return titles;
}

export async function readAuthorizedConversations(pairingPath) {
  let authorizationPath;
  try {
    if (!isAbsolute(pairingPath ?? '')) throw new Error();
    const record = JSON.parse((await readPrivateFile(pairingPath, pairingLimit)).toString('utf8'));
    if (record?.schemaVersion !== 1 || typeof record.ledgerPath !== 'string'
        || record.ledgerPath.includes('\0') || !isAbsolute(record.ledgerPath)) {
      throw new Error();
    }
    authorizationPath = join(dirname(record.ledgerPath), 'conversation-binding.json');
  } catch {
    throw new Error(unreadableMessage);
  }
  let conversations;
  try {
    conversations = parseAuthorizationCollection(await readPrivateFile(authorizationPath, collectionLimit));
  } catch {
    throw new Error(unreadableMessage);
  }
  const titles = await readTitleCache(authorizationPath);
  return conversations.map((entry) => ({
    ...entry,
    title: titles.get(entry.conversationId + '\u0000' + entry.authorizedAt),
  }));
}

// Topic bindings win, then the unbound policy decides between the global
// default (v0.4 behavior) and refusing to send. A bound conversation is
// re-checked against the authorization list every turn so a Chrome-side
// revocation fails closed here instead of surfacing as a Host error code.
export async function resolveRoute(env, binding, topicId) {
  const policy = binding.unboundPolicy === 'block' ? 'block' : 'global';
  const dataPath = env.CLOWDER_DATA_PATH;
  const record = typeof dataPath === 'string' && isAbsolute(dataPath)
    ? await readTopicBinding(dataPath, topicId)
    : null;
  if (record) {
    const conversations = await readAuthorizedConversations(binding.pairingFile);
    if (!conversations.some((entry) => entry.conversationId === record.conversationId)) {
      throw new Error('本话题绑定的聊天 ' + record.conversationId
        + ' 已不在 Chrome 授权列表，请 /pro-bind 其他已授权聊天或 /pro-unbind。');
    }
    return { conversationId: record.conversationId, source: 'topic', policy };
  }
  if (policy === 'block') {
    throw new Error('本话题尚未绑定砚砚Pro 会话（当前策略：未绑定停发）。请发 @砚砚Pro /pro-bind <已授权聊天地址>，或用 /pro-status 查看已授权列表。');
  }
  return { conversationId: binding.conversationId, source: 'global', policy };
}
