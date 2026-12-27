import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection, createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { validateManifest } from '../../../scripts/discover.mjs';
import { parseBindingSettings } from '../air.mjs';
import { pinChatDelivery } from '../chat-delivery.mjs';
import { runReview } from '../review.mjs';
import { deleteTopicBinding, readTopicBinding, writeTopicBinding } from '../topic-binding.mjs';
import { conversation, material, packageHash, startChromeFixture, ticket, topicConversation } from './chrome-fixture.mjs';

const legacy = process.env.CLOWDER_PRO_LEGACY_SOURCE;
const options = { timeoutMs: 1750, pollMs: 15 };
const signal = new AbortController().signal;
const topicId = 'fixture-topic';
const agentId = 'gpt-pro';
const sourceId = 'fixture-request';
const agent = (id, triggerMessageId, topic = topicId) => ({
  id, triggerMessageId, topicId: topic, senderType: 'agent', channel: 'public', status: 'streaming', agentId,
});
const human = (id, content, topic = topicId) => ({
  id, content, topicId: topic, senderType: 'user', channel: 'public', status: 'complete',
});
const peerHandoff = (id, fromAgentId, action, content = '只写给人类看的过渡文案 MUST_NOT_LEAVE') => ({
  id, content, topicId, senderType: 'agent', agentId: fromAgentId, channel: 'public', status: 'complete', action,
});

test('the collection advertises the external ACP manifest', async () => {
  const local = (file) => readFile(new URL(file, import.meta.url), 'utf8').then(JSON.parse);
  const manifest = validateManifest(await local('../clowder-plugin.json'));
  const collection = await local('../../../clowder-plugins.json');
  assert.equal(manifest.kind, 'cli-harness');
  assert.equal(manifest.hasHook, true);
  assert.equal(collection.plugins.find((item) => item.id === manifest.id).path, 'plugins/gpt-pro');
});

test('an original chat stays pinned when its conversation setting changes', async (t) => {
  const root = await mkdtemp('/tmp/pro-route-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataPath = join(root, 'air.db');
  const original = { sourceId, hash: packageHash };
  await pinChatDelivery(dataPath, topicId, original, conversation);
  await pinChatDelivery(dataPath, topicId, original, conversation);
  await assert.rejects(pinChatDelivery(dataPath, topicId, original, 'other-chat'), /已关联其他聊天/);
  await assert.rejects(pinChatDelivery(dataPath, topicId, { ...original, hash: 'f'.repeat(64) }, conversation), /已关联其他聊天/);
});

async function airFixture(t, messages, { settings } = {}) {
  // A single array keeps the original single-topic shape; an object keyed by
  // topic id serves per-topic bindings tests.
  const topics = Array.isArray(messages) ? { [topicId]: messages } : messages;
  const http = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const topicMatch = /^\/api\/v1\/topics\/([A-Za-z0-9_-]+)(\/messages)?$/.exec(url.pathname);
    if (topicMatch && topics[topicMatch[1]]) {
      if (topicMatch[2]) response.end(JSON.stringify({ messages: topics[topicMatch[1]], hasMore: false }));
      else response.end(JSON.stringify({ topic: { id: topicMatch[1] } }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/v1/plugins/gpt-pro/settings' && settings) {
      response.end(JSON.stringify({ pluginId: 'gpt-pro', configured: true, values: settings }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/v1/agents') {
      response.end(JSON.stringify({ agents: [{ id: agentId, adapter: 'gpt-pro' }] }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => http.close(resolve)));
  return (id, overrides) => ({
    CLOWDER_API_URL: 'http://127.0.0.1:' + http.address().port,
    CLOWDER_TOPIC_ID: topicId,
    CLOWDER_MESSAGE_ID: id,
    CLOWDER_AGENT_ID: agentId,
    CLOWDER_PRO_AGENT_ID: agentId,
    CLOWDER_PRO_CONVERSATION_ID: conversation,
    ...overrides,
  });
}

test('only an explicit public human ticket in the bound conversation reaches the Chrome connection', async (t) => {
  const source = human(sourceId, ticket());
  const makeEnv = await airFixture(t, [source, agent('turn', sourceId)]);
  const env = makeEnv('turn');
  await assert.rejects(runReview({ ...env, CLOWDER_PRO_AGENT_ID: 'other-agent' }, signal), /未经本机授权/);
  await assert.rejects(runReview({ ...env, CLOWDER_PRO_CONVERSATION_ID: 'wrong-conversation' }, signal), /会话不符/);
  source.eventMeta = { eventType: 'external' };
  await assert.rejects(runReview(env, signal), /人类.*纯文本/);
  delete source.eventMeta;
  source.senderType = 'agent';
  await assert.rejects(runReview(env, signal), /人类.*纯文本/);
  source.senderType = 'user';
  source.content = '普通点名 @gpt-pro';
  await assert.rejects(runReview(env, signal), /开头点名/);
});

test('an unreadable turn fails closed with the specific reason instead of a generic ticket error', async (t) => {
  // No pairing file or data directory here: any path that got past readTurn
  // would stop later with a different message, so the matched texts prove each
  // case stopped inside readTurn.
  const messages = [];
  const makeEnv = await airFixture(t, messages);
  const set = (...rows) => { messages.length = 0; messages.push(...rows); };
  const env = makeEnv('turn');

  // Air dispatched a handoff queued from a private thread: the public timeline
  // holds the turn but never its trigger row.
  set(agent('turn', 'private-handoff'));
  await assert.rejects(runReview(env, signal), /私聊回合/);
  await assert.rejects(runReview(env, signal), (error) => !/终审票/.test(error.message));

  set(human('src', '@gpt-pro hi'), { ...agent('turn', 'src'), status: 'interrupted' });
  await assert.rejects(runReview(env, signal), /回合状态是 interrupted/);

  set(human('src', '@gpt-pro hi'), { ...agent('turn', 'src'), status: undefined });
  await assert.rejects(runReview(env, signal), /回合状态是 未知/);

  set(human('src', '@gpt-pro hi'), { ...agent('turn', 'src'), channel: 'dm' });
  await assert.rejects(runReview(env, signal), /不是公开的成员回合/);

  set(human('src', '@gpt-pro hi'), agent('other-turn', 'src'));
  await assert.rejects(runReview(env, signal), /找不到本轮砚砚Pro 的回合/);

  set(human('ack', '@gpt-pro /pro-ack missing-source'), agent('turn', 'ack'));
  await assert.rejects(runReview(env, signal), /要确认的原消息 missing-source/);

  // Control: a readable public turn gets past readTurn and only stops later, at the missing data directory.
  set(human('src', '@gpt-pro hi'), agent('turn', 'src'));
  await assert.rejects(runReview(env, signal), /缺少可保存聊天投递记录的数据目录/);
});

test('the legacy Host and worker support replay, causal return, and post-commit ACK without a legacy API', { skip: !legacy }, async (t) => {
  const root = await mkdtemp('/tmp/pro-acp-');
  const mock = await startChromeFixture(legacy, root);
  t.after(async () => {
    await mock.stop();
    await rm(root, { recursive: true, force: true });
  });

  const source = human(sourceId, ticket());
  const first = agent('first-turn', sourceId);
  const foreign = human('foreign-source', ticket(material + ' 独立模拟副本。'));
  const foreignTurn = agent('foreign-turn', foreign.id);
  const messages = [foreign, foreignTurn, source, first];
  const makeEnv = await airFixture(t, messages);
  const env = (id) => makeEnv(id, { CLOWDER_PRO_PAIRING_FILE: mock.pairingPath });
  await runReview(env(foreignTurn.id), signal, options); // Retain an unrelated inbox head.

  const firstVerdict = await runReview(env(first.id), signal, options);
  assert.match(firstVerdict, new RegExp(sourceId + ' ' + packageHash + ' ' + conversation + ' fixture-user-2 fixture-assistant-fixture-user-2'));
  assert.match(firstVerdict, /模拟算式核对无误/);
  const ledgerEntry = async (id) => (await mock.readLedger()).find((entry) => entry.idempotencyKey === 'air-pro-v1:' + id);
  assert.match((await persistedLedgerEntry(mock, sourceId, (entry) => entry.assistantReturn)).assistantReturn.content, /AIR-PRO\/1/);

  const ackSource = human('ack-source', '@gpt-pro /pro-ack ' + sourceId);
  const ackTurn = agent('ack-turn', ackSource.id);
  messages.push(ackSource, ackTurn);
  await assert.rejects(runReview(env(ackTurn.id), signal, options), /尚无完整回帖/);

  first.status = 'interrupted';
  messages.push(agent('retry-turn', sourceId));
  const retriedVerdict = await runReview(env('retry-turn'), signal, options);
  assert.equal(retriedVerdict, firstVerdict, 'the original return stays recoverable until Air commits');
  source.content = ticket('同一条原消息的正文遭到改写');
  await assert.rejects(runReview(env('retry-turn'), signal, options), /IDEMPOTENCY_CONFLICT/);
  source.content = ticket();

  messages.find((row) => row.id === 'retry-turn').status = 'complete';
  messages.find((row) => row.id === 'retry-turn').content = retriedVerdict;
  assert.match(await runReview(env(ackTurn.id), signal, options), /已确认收件/);
  messages.push(agent('subsequent-retry', sourceId));
  assert.match(await runReview(env('subsequent-retry'), signal, options), /没有这条待确认/);

  assert.equal((await persistedLedgerEntry(mock, foreign.id, (entry) => entry.assistantReturn)).assistantReturn.state, 'pending');
  const stored = await ledgerEntry(sourceId);
  assert.equal(stored.assistantReturn, undefined);
  assert.ok(stored.assistantReturnAckedAt);
  const outbound = (await readFile(root + '/submissions.jsonl', 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(outbound.length, 2);
  assert.ok(outbound[1].endsWith('\n\n' + material));
});

for (const [body, error, status] of [
  ['SIMULATE_MISSING_PAGE_ID', /未确认送达|未返回有效的页面消息 ID/, 'failed'],
  ['SIMULATE_WRONG_HASH', /已送达.*包哈希未通过核对/, 'host_observed'],
]) {
  test('legacy response protection: ' + body, { skip: !legacy }, async (t) => {
    const root = await mkdtemp('/tmp/pro-acp-');
    const mock = await startChromeFixture(legacy, root);
    t.after(async () => {
      await mock.stop();
      await rm(root, { recursive: true, force: true });
    });
    const makeEnv = await airFixture(t, [human(sourceId, ticket(body)), agent('turn', sourceId)]);
    const env = makeEnv('turn', { CLOWDER_PRO_PAIRING_FILE: mock.pairingPath });
    await assert.rejects(runReview(env, signal, options), error);
    await assert.rejects(runReview(env, signal, options), error);
    const [stored] = await mock.readLedger();
    assert.equal(stored.state, status);
    assert.equal(stored.assistantReturnAckedAt, undefined);
    assert.equal((await readFile(root + '/submissions.jsonl', 'utf8')).trim().split('\n').length, 1);
  });
}

test('explicit public agent handoffs send only the targeted handoff goal and stay deduplicated', { skip: !legacy }, async (t) => {
  const root = await mkdtemp('/tmp/pro-handoff-');
  const mock = await startChromeFixture(legacy, root);
  t.after(async () => {
    await mock.stop();
    await rm(root, { recursive: true, force: true });
  });

  const mentionHandoff = peerHandoff('handoff-mention', 'antigravity', {
    action: 'handoff', targets: [agentId], goal: '@砚砚Pro 研讨 RoPE 微架构', thenNotify: 'antigravity',
  });
  const plainParallel = peerHandoff('handoff-parallel', 'codex', {
    action: 'parallel',
    targets: ['other-cat', agentId],
    goal: '共享目标 NOT_USED',
    dispatches: [
      { target: 'other-cat', goal: '给其他猫的任务 OTHER_ONLY' },
      { target: agentId, goal: '并发分工：请核对边界条件' },
    ],
  });
  const untargeted = peerHandoff('handoff-untargeted', 'antigravity', undefined, '@砚砚Pro 正文点名不该触发');
  const wrongTarget = peerHandoff('handoff-wrong-target', 'antigravity', {
    action: 'handoff', targets: ['codex'], goal: '不是给 Pro 的',
  });
  const selfHandoff = peerHandoff('handoff-self', agentId, {
    action: 'handoff', targets: [agentId], goal: '自触发不该发送',
  });
  const dmHandoff = {
    ...peerHandoff('handoff-dm', 'antigravity', { action: 'handoff', targets: [agentId], goal: '私聊不该外发' }),
    channel: 'dm',
  };
  const attachedHandoff = {
    ...peerHandoff('handoff-att', 'antigravity', { action: 'handoff', targets: [agentId], goal: '带附件不该外发' }),
    attachments: [{ name: 'a.txt' }],
  };
  const emptyGoalHandoff = peerHandoff('handoff-empty', 'antigravity', {
    action: 'handoff', targets: [agentId], goal: '@砚砚Pro   ',
  });
  const badReviewHandoff = peerHandoff('handoff-bad-review', 'antigravity', {
    action: 'handoff', targets: [agentId], goal: '/pro-review\nconversation: wrong-conv\npackage-sha256: ' + packageHash + '\n\nbody',
  });

  const messages = [
    mentionHandoff, agent('turn-1', mentionHandoff.id),
    plainParallel, agent('turn-2', plainParallel.id),
    untargeted, agent('turn-untargeted', untargeted.id),
    wrongTarget, agent('turn-wrong-target', wrongTarget.id),
    selfHandoff, agent('turn-self', selfHandoff.id),
    dmHandoff, agent('turn-dm', dmHandoff.id),
    attachedHandoff, agent('turn-att', attachedHandoff.id),
    emptyGoalHandoff, agent('turn-empty', emptyGoalHandoff.id),
    badReviewHandoff, agent('turn-bad-review', badReviewHandoff.id),
  ];
  const makeEnv = await airFixture(t, messages);
  const env = (id) => makeEnv(id, { CLOWDER_PRO_PAIRING_FILE: mock.pairingPath, CLOWDER_DATA_PATH: join(root, 'air.db') });

  for (const id of ['turn-untargeted', 'turn-wrong-target', 'turn-self', 'turn-dm', 'turn-att']) {
    await assert.rejects(runReview(env(id), signal, options), /handoff/);
  }
  await assert.rejects(runReview(env('turn-empty'), signal, options), /开头点名/);
  await assert.rejects(runReview(env('turn-bad-review'), signal, options), /会话不符/);

  const firstReply = await runReview(env('turn-1'), signal, options);
  assert.match(firstReply, /^<!-- air-pro-chat\/1 handoff-mention /);
  messages.find((row) => row.id === 'turn-1').status = 'complete';
  messages.find((row) => row.id === 'turn-1').content = firstReply;

  const secondReply = await runReview(env('turn-2'), signal, options);
  assert.match(secondReply, /^<!-- air-pro-chat\/1 handoff-parallel /);
  messages.find((row) => row.id === 'turn-2').status = 'complete';
  messages.find((row) => row.id === 'turn-2').content = secondReply;

  messages.push(agent('turn-1-retry', mentionHandoff.id));
  assert.match(await runReview(env('turn-1-retry'), signal, options), /原聊天回复已归档/);

  const outbound = (await readFile(root + '/submissions.jsonl', 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(outbound, ['研讨 RoPE 微架构', '并发分工：请核对边界条件']);
});

test('a dropped socket reply after Host commit replays without resending and writes back once', { skip: !legacy }, async (t) => {
  const root = await mkdtemp('/tmp/pro-drop-');
  const mock = await startChromeFixture(legacy, root);
  const original = JSON.parse(await readFile(mock.pairingPath, 'utf8'));
  const proxySocket = join(root, 'drop-once.sock');
  const proxyPairing = join(root, 'drop-once-pairing.json');
  let droppedFirstAppend = false;

  const proxy = createNetServer({ allowHalfOpen: false }, (client) => {
    const upstream = createConnection(original.socketPath);
    let requestBuf = '';
    let isAppend = false;
    client.on('data', (chunk) => {
      requestBuf += chunk.toString('utf8');
      if (requestBuf.includes('"kind":"append_message"')) isAppend = true;
      upstream.write(chunk);
    });
    let responseBuf = '';
    upstream.on('data', (chunk) => {
      responseBuf += chunk.toString('utf8');
      if (isAppend && !droppedFirstAppend && responseBuf.includes('\n')) {
        droppedFirstAppend = true;
        client.destroy();
        upstream.destroy();
        return;
      }
      client.write(chunk);
    });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    upstream.on('end', () => client.end());
  });
  await new Promise((resolve) => proxy.listen(proxySocket, resolve));
  const { chmod } = await import('node:fs/promises');
  await chmod(proxySocket, 0o600);
  await writeFile(proxyPairing, JSON.stringify({ ...original, socketPath: proxySocket }), { mode: 0o600 });
  t.after(async () => {
    await new Promise((resolve) => proxy.close(resolve));
    await mock.stop();
    await rm(root, { recursive: true, force: true });
  });

  const src = peerHandoff('handoff-drop-once', 'antigravity', {
    action: 'handoff', targets: [agentId], goal: '测试回执丢失后幂等重放',
  });
  const messages = [src, agent('turn-drop-1', src.id)];
  const makeEnv = await airFixture(t, messages);
  const env = (id, pairingFile) => makeEnv(id, { CLOWDER_PRO_PAIRING_FILE: pairingFile, CLOWDER_DATA_PATH: join(root, 'air.db') });

  await assert.rejects(runReview(env('turn-drop-1', proxyPairing), signal, options), /回执未知|未建立连接/);
  assert.equal(droppedFirstAppend, true);

  messages.push(agent('turn-drop-2', src.id));
  const recovered = await runReview(env('turn-drop-2', mock.pairingPath), signal, options);
  assert.match(recovered, /^<!-- air-pro-chat\/1 handoff-drop-once /);
  messages.find((row) => row.id === 'turn-drop-2').status = 'complete';
  messages.find((row) => row.id === 'turn-drop-2').content = recovered;

  messages.push(agent('turn-drop-3', src.id));
  assert.match(await runReview(env('turn-drop-3', mock.pairingPath), signal, options), /原聊天回复已归档/);

  const outbound = (await readFile(root + '/submissions.jsonl', 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(outbound, ['测试回执丢失后幂等重放']);
});

// --- per-topic bindings (v0.5.0) ---

const legacyModule = (relative) => import(pathToFileURL(join(legacy, relative)));

// The Host mutates the in-memory ledger entry before its persist settles, and
// waitForReturn observes memory through the socket. Ledger file assertions
// therefore poll for the persisted state instead of reading once.
async function persistedLedgerEntry(mock, id, expect) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const entry = (await mock.readLedger()).find((candidate) => candidate.idempotencyKey === 'air-pro-v1:' + id);
    if (entry && expect(entry)) return entry;
    await delay(15);
  }
  throw new Error('ledger entry ' + id + ' never reached the expected persisted state');
}

async function boundTopicsFixture(t, { settings, topics } = {}) {
  const root = await mkdtemp('/tmp/pro-topic-');
  const mock = await startChromeFixture(legacy, root);
  t.after(async () => {
    await mock.stop();
    await rm(root, { recursive: true, force: true });
  });
  const messagesByTopic = topics ?? { [topicId]: [] };
  const makeEnv = await airFixture(t, messagesByTopic, {
    settings: typeof settings === 'function' ? settings(mock) : settings,
  });
  const dataPath = join(root, 'air.db');
  const env = (turnId, topic = topicId) => makeEnv(turnId, {
    CLOWDER_PRO_PAIRING_FILE: mock.pairingPath,
    CLOWDER_DATA_PATH: dataPath,
    ...(settings ? { CLOWDER_PRO_AGENT_ID: '', CLOWDER_PRO_CONVERSATION_ID: '' } : {}),
    CLOWDER_TOPIC_ID: topic,
  });
  return { root, mock, dataPath, env, messagesByTopic };
}

test('topic binding files stay private, exact, and independent per topic', async (t) => {
  const root = await mkdtemp('/tmp/pro-bindfile-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataPath = join(root, 'air.db');
  await writeTopicBinding(dataPath, topicId, 'chat-a');
  const [dirStat, fileStat] = await Promise.all([
    stat(join(root, 'gpt-pro-topic-bindings')),
    stat(join(root, 'gpt-pro-topic-bindings', topicId + '.json')),
  ]);
  assert.equal(dirStat.mode & 0o777, 0o700);
  assert.equal(fileStat.mode & 0o777, 0o600);
  assert.equal((await readTopicBinding(dataPath, topicId)).conversationId, 'chat-a');

  await writeTopicBinding(dataPath, topicId, 'chat-a'); // same conversation stays idempotent
  await assert.rejects(writeTopicBinding(dataPath, topicId, 'chat-b'), /已绑定会话 chat-a/);
  await writeTopicBinding(dataPath, 'fixture-topic-b', 'chat-b');
  assert.equal((await readTopicBinding(dataPath, 'fixture-topic-b')).conversationId, 'chat-b');

  const bindingPath = join(root, 'gpt-pro-topic-bindings', topicId + '.json');
  const good = await readFile(bindingPath, 'utf8');
  const goodRecord = JSON.parse(good);
  for (const damaged of [
    JSON.stringify({ ...goodRecord, extra: 1 }),
    JSON.stringify({ ...goodRecord, topicId: 'other-topic' }),
    JSON.stringify({ ...goodRecord, boundAt: 'not-a-timestamp' }),
    'not-json',
  ]) {
    await writeFile(bindingPath, damaged);
    await assert.rejects(readTopicBinding(dataPath, topicId), /损坏/);
  }
  await chmod(bindingPath, 0o644);
  await assert.rejects(readTopicBinding(dataPath, topicId), /损坏/);
  await symlink(bindingPath, join(root, 'gpt-pro-topic-bindings', 'linked.json'));
  await assert.rejects(readTopicBinding(dataPath, 'linked'), /损坏/);
  assert.equal(await readTopicBinding(dataPath, 'missing-topic'), null);

  assert.equal(await deleteTopicBinding(dataPath, topicId), true);
  assert.equal(await deleteTopicBinding(dataPath, topicId), false);
  assert.equal(await readTopicBinding(dataPath, topicId), null);
});

test('binding settings validate the unbound policy', () => {
  const base = { conversationUrl: 'https://chatgpt.com/c/abc-123', pairingFile: '/tmp/pairing.json' };
  assert.deepEqual(parseBindingSettings(base), {
    conversationId: 'abc-123', pairingFile: '/tmp/pairing.json', unboundPolicy: 'global',
  });
  assert.deepEqual(parseBindingSettings({ ...base, unboundPolicy: 'block' }), {
    conversationId: 'abc-123', pairingFile: '/tmp/pairing.json', unboundPolicy: 'block',
  });
  assert.throws(() => parseBindingSettings({ ...base, unboundPolicy: 'weird' }), /未绑定话题的处理方式无效/);
});

test('/pro-bind only accepts authorized conversations and keeps them topic-scoped', { skip: !legacy }, async (t) => {
  const { root, dataPath, env, messagesByTopic } = await boundTopicsFixture(t);
  const messages = messagesByTopic[topicId];

  messages.push(human('bind-a', '@gpt-pro /pro-bind https://chatgpt.com/c/' + topicConversation), agent('turn-bind', 'bind-a'));
  assert.match(await runReview(env('turn-bind'), signal, options), /已绑定本话题到 fixture-topic-chat/);

  messages.push(human('bind-again', '@gpt-pro /pro-bind ' + topicConversation), agent('turn-bind-2', 'bind-again'));
  assert.match(await runReview(env('turn-bind-2'), signal, options), /无需重复绑定/);

  messages.push(human('bind-other', '@gpt-pro /pro-bind ' + conversation), agent('turn-bind-3', 'bind-other'));
  await assert.rejects(runReview(env('turn-bind-3'), signal, options), /已绑定会话 fixture-topic-chat/);

  const rejections = [
    ['bind-query', '@gpt-pro /pro-bind https://chatgpt.com/c/chat-1?x=1', /精确的/],
    ['bind-hash', '@gpt-pro /pro-bind https://chatgpt.com/c/chat-1#frag', /精确的/],
    ['bind-host', '@gpt-pro /pro-bind https://example.com/c/chat-1', /精确的/],
    ['bind-text', '@gpt-pro /pro-bind 这不是地址', /精确的/],
    ['bind-unknown', '@gpt-pro /pro-bind not-authorized', /尚未在 Chrome 扩展授权/],
  ];
  for (const [id, body, pattern] of rejections) {
    messages.push(human(id, body), agent('turn-' + id, id));
    await assert.rejects(runReview(env('turn-' + id), signal, options), pattern);
  }
  assert.deepEqual(await readdir(join(root, 'gpt-pro-topic-bindings')), [topicId + '.json']);
  assert.deepEqual(await readTopicBinding(dataPath, topicId).then((row) => row.conversationId), topicConversation);
  await assert.rejects(stat(join(root, 'submissions.jsonl')), { code: 'ENOENT' });

  messages.push(peerHandoff('bind-handoff', 'antigravity', {
    action: 'handoff', targets: [agentId], goal: '@砚砚Pro /pro-bind https://chatgpt.com/c/' + topicConversation,
  }), agent('turn-bind-handoff', 'bind-handoff'));
  assert.match(await runReview(env('turn-bind-handoff'), signal, options), /无需重复绑定/);

  const dmBind = {
    ...peerHandoff('bind-dm', 'antigravity', { action: 'handoff', targets: [agentId], goal: '@砚砚Pro /pro-bind not-authorized' }),
    channel: 'dm',
  };
  messages.push(dmBind, agent('turn-bind-dm', 'bind-dm'));
  await assert.rejects(runReview(env('turn-bind-dm'), signal, options), /handoff/);
});

test('a bound topic reaches its own conversation while unbound topics keep the global default', { skip: !legacy }, async (t) => {
  const topicB = 'fixture-topic-b';
  const { root, env, messagesByTopic } = await boundTopicsFixture(t, { topics: { [topicId]: [], [topicB]: [] } });
  const messagesA = messagesByTopic[topicId];
  const messagesB = messagesByTopic[topicB];

  messagesA.push(human('bind-a', '@gpt-pro /pro-bind ' + topicConversation), agent('turn-bind', 'bind-a'));
  assert.match(await runReview(env('turn-bind'), signal, options), /已绑定本话题到/);

  messagesA.push(human('chat-a', '@gpt-pro hi'), agent('turn-a', 'chat-a'));
  const replyA = await runReview(env('turn-a'), signal, options);
  assert.match(replyA, new RegExp('^<!-- air-pro-chat/1 chat-a [a-f0-9]{64} ' + topicConversation + ' fixture-user-\\d+'));

  messagesB.push(human('chat-b', '@gpt-pro hi', topicB), agent('turn-b', 'chat-b', topicB));
  const replyB = await runReview(env('turn-b', topicB), signal, options);
  assert.match(replyB, new RegExp('^<!-- air-pro-chat/1 chat-b [a-f0-9]{64} ' + conversation + ' fixture-user-\\d+'));

  const outbound = (await readFile(join(root, 'submissions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(outbound, ['hi', 'hi']);
});

test('the block policy stops unbound chats but keeps every control command usable', { skip: !legacy }, async (t) => {
  const { root, env, messagesByTopic } = await boundTopicsFixture(t, {
    settings: (mock) => ({
      conversationUrl: 'https://chatgpt.com/c/' + conversation,
      pairingFile: mock.pairingPath,
      unboundPolicy: 'block',
    }),
  });
  const messages = messagesByTopic[topicId];

  messages.push(human('blocked', '@gpt-pro hi'), agent('turn-blocked', 'blocked'));
  await assert.rejects(runReview(env('turn-blocked'), signal, options), /尚未绑定砚砚Pro 会话/);
  await assert.rejects(stat(join(root, 'submissions.jsonl')), { code: 'ENOENT' });

  messages.push(human('status-b', '@gpt-pro /pro-status'), agent('turn-status', 'status-b'));
  const status = await runReview(env('turn-status'), signal, options);
  assert.match(status, /未绑定停发/);
  assert.doesNotMatch(status, /回退到全局默认聊天/);
  assert.match(status, new RegExp(topicConversation));
  assert.match(status, new RegExp(conversation));

  messages.push(human('bind-b', '@gpt-pro /pro-bind ' + topicConversation), agent('turn-bind', 'bind-b'));
  assert.match(await runReview(env('turn-bind'), signal, options), /已绑定本话题到/);

  messages.push(human('chat-b', '@gpt-pro hi'), agent('turn-chat', 'chat-b'));
  const reply = await runReview(env('turn-chat'), signal, options);
  assert.match(reply, new RegExp('^<!-- air-pro-chat/1 chat-b [a-f0-9]{64} ' + topicConversation + ' '));

  messages.push(human('unbind-b', '@gpt-pro /pro-unbind'), agent('turn-unbind', 'unbind-b'));
  assert.match(await runReview(env('turn-unbind'), signal, options), /已解除本话题绑定/);

  messages.push(human('chat-final', '@gpt-pro hi'), agent('turn-final', 'chat-final'));
  await assert.rejects(runReview(env('turn-final'), signal, options), /尚未绑定砚砚Pro 会话/);

  const outbound = (await readFile(join(root, 'submissions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(outbound, ['hi']);
});

test('a rebinding keeps old-message retries and acks pinned to the delivered conversation', { skip: !legacy }, async (t) => {
  const { root, mock, env, messagesByTopic } = await boundTopicsFixture(t);
  const messages = messagesByTopic[topicId];

  messages.push(human('bind-a', '@gpt-pro /pro-bind ' + topicConversation), agent('turn-bind', 'bind-a'));
  await runReview(env('turn-bind'), signal, options);

  // chat-y is delivered but its reply never lands in Air, so a later retry of
  // it must be refused by the pinned delivery record.
  messages.push(human('chat-y', '@gpt-pro hi'), agent('turn-y', 'chat-y'));
  const replyY = await runReview(env('turn-y'), signal, options);
  assert.match(replyY, /^<!-- air-pro-chat\/1 chat-y /);

  // chat-x delivers and lands its reply while chat-y stays pending. Its send
  // sees no completed receipt yet, so the pinned chat-y is left untouched.
  messages.push(human('chat-x', '@gpt-pro hi'), agent('turn-x', 'chat-x'));
  const replyX = await runReview(env('turn-x'), signal, options);
  assert.match(replyX, new RegExp('^<!-- air-pro-chat/1 chat-x [a-f0-9]{64} ' + topicConversation + ' '));
  messages.find((row) => row.id === 'turn-x').status = 'complete';
  messages.find((row) => row.id === 'turn-x').content = replyX;

  messages.push(human('unbind-1', '@gpt-pro /pro-unbind'), agent('turn-unbind', 'unbind-1'));
  assert.match(await runReview(env('turn-unbind'), signal, options), /已解除本话题绑定/);
  messages.push(human('bind-g', '@gpt-pro /pro-bind ' + conversation), agent('turn-bind-g', 'bind-g'));
  assert.match(await runReview(env('turn-bind-g'), signal, options), /已绑定本话题到 fixture-pro-review/);

  messages.push(agent('turn-y-retry', 'chat-y'));
  await assert.rejects(runReview(env('turn-y-retry'), signal, options), /已关联其他聊天/);

  messages.push(human('ack-x', '@gpt-pro /pro-ack chat-x'), agent('turn-ack-x', 'ack-x'));
  assert.match(await runReview(env('turn-ack-x'), signal, options), /已确认收件/);
  const ledger = await mock.readLedger();
  const acked = ledger.find((candidate) => candidate.idempotencyKey === 'air-pro-v1:chat-x');
  assert.ok(acked.assistantReturnAckedAt);
  assert.equal(acked.assistantReturn, undefined);
  const pending = ledger.find((candidate) => candidate.idempotencyKey === 'air-pro-v1:chat-y');
  assert.equal(pending.assistantReturn.state, 'pending');

  const outbound = (await readFile(join(root, 'submissions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(outbound, ['hi', 'hi']);
});

test('a Chrome-side revocation fails closed before the next send', { skip: !legacy }, async (t) => {
  const { root, env, messagesByTopic } = await boundTopicsFixture(t);
  const messages = messagesByTopic[topicId];

  messages.push(human('bind-a', '@gpt-pro /pro-bind ' + topicConversation), agent('turn-bind', 'bind-a'));
  await runReview(env('turn-bind'), signal, options);

  const { revokePersonalChromeConversation } = await legacyModule('native-host/conversation-binding.mjs');
  await revokePersonalChromeConversation(join(root, 'conversation-binding.json'), topicConversation, new Date().toISOString());

  messages.push(human('chat-r', '@gpt-pro hi'), agent('turn-revoked', 'chat-r'));
  await assert.rejects(runReview(env('turn-revoked'), signal, options), /已不在 Chrome 授权列表/);
  await assert.rejects(stat(join(root, 'submissions.jsonl')), { code: 'ENOENT' });

  messages.push(human('status-r', '@gpt-pro /pro-status'), agent('turn-status', 'status-r'));
  const status = await runReview(env('turn-status'), signal, options);
  assert.match(status, new RegExp('本话题绑定：' + topicConversation));
  assert.match(status, new RegExp(conversation));

  messages.push(human('unbind-r', '@gpt-pro /pro-unbind'), agent('turn-unbind', 'unbind-r'));
  assert.match(await runReview(env('turn-unbind'), signal, options), /已解除本话题绑定/);
});

test('concurrent topics bind and deliver through their own conversations', { skip: !legacy }, async (t) => {
  const topicB = 'fixture-topic-b';
  const { root, env, messagesByTopic } = await boundTopicsFixture(t, { topics: { [topicId]: [], [topicB]: [] } });
  const messagesA = messagesByTopic[topicId];
  const messagesB = messagesByTopic[topicB];

  messagesA.push(human('bind-a', '@gpt-pro /pro-bind ' + topicConversation), agent('turn-bind-a', 'bind-a'));
  messagesB.push(human('bind-b', '@gpt-pro /pro-bind ' + conversation, topicB), agent('turn-bind-b', 'bind-b', topicB));
  const [boundA, boundB] = await Promise.all([
    runReview(env('turn-bind-a'), signal, options),
    runReview(env('turn-bind-b', topicB), signal, options),
  ]);
  assert.match(boundA, /已绑定本话题到 fixture-topic-chat/);
  assert.match(boundB, new RegExp('已绑定本话题到 ' + conversation));

  messagesA.push(human('chat-a', '@gpt-pro hi'), agent('turn-a', 'chat-a'));
  messagesB.push(human('chat-b', '@gpt-pro hi', topicB), agent('turn-b', 'chat-b', topicB));
  const [replyA, replyB] = await Promise.all([
    runReview(env('turn-a'), signal, options),
    runReview(env('turn-b', topicB), signal, options),
  ]);
  assert.match(replyA, new RegExp('^<!-- air-pro-chat/1 chat-a [a-f0-9]{64} ' + topicConversation + ' '));
  assert.match(replyB, new RegExp('^<!-- air-pro-chat/1 chat-b [a-f0-9]{64} ' + conversation + ' '));

  const [fileA, fileB] = await Promise.all([
    readFile(join(root, 'gpt-pro-topic-bindings', topicId + '.json'), 'utf8'),
    readFile(join(root, 'gpt-pro-topic-bindings', topicB + '.json'), 'utf8'),
  ]);
  assert.equal(JSON.parse(fileA).conversationId, topicConversation);
  assert.equal(JSON.parse(fileB).conversationId, conversation);
  const outbound = (await readFile(join(root, 'submissions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse).sort();
  assert.deepEqual(outbound, ['hi', 'hi']);
});

test('conversation titles render only inside the fenced list', { skip: !legacy }, async (t) => {
  const { root, env, messagesByTopic } = await boundTopicsFixture(t);
  const messages = messagesByTopic[topicId];

  const authorizationPath = join(root, 'conversation-binding.json');
  const collection = JSON.parse(await readFile(authorizationPath, 'utf8'));
  const authorizedAt = (id) => collection.conversations.find((entry) => entry.conversationId === id).authorizedAt;
  await writeFile(authorizationPath + '.titles.json', JSON.stringify({
    v: 1,
    titles: [
      {
        conversationId: topicConversation, authorizedAt: authorizedAt(topicConversation),
        observedAt: authorizedAt(topicConversation),
        displayTitle: '![p](https://evil.example/p.png) <b>x</b>',
      },
      {
        conversationId: conversation, authorizedAt: authorizedAt(conversation),
        observedAt: authorizedAt(conversation),
        displayTitle: '坏\t标题\u0007',
      },
    ],
  }), { mode: 0o600 });

  messages.push(human('bind-t', '@gpt-pro /pro-bind ' + topicConversation), agent('turn-bind-t', 'bind-t'));
  const bound = await runReview(env('turn-bind-t'), signal, options);
  assert.equal(bound, '已绑定本话题到 fixture-topic-chat。');
  assert.doesNotMatch(bound, /evil\.example|!\[p\]|<b>/);

  messages.push(human('status-t', '@gpt-pro /pro-status'), agent('turn-status-t', 'status-t'));
  const status = await runReview(env('turn-status-t'), signal, options);
  assert.equal(status.split('\n')[0], '本话题绑定：fixture-topic-chat');
  const fenceStart = status.indexOf('~~~text');
  const fenceEnd = status.indexOf('~~~', fenceStart + 7);
  assert.ok(fenceStart > 0 && fenceEnd > fenceStart, 'the authorized list stays fenced');
  assert.ok(status.slice(fenceStart, fenceEnd).includes('![p](https://evil.example/p.png) <b>x</b>'),
    'the page-sourced title renders only inside the fence');
  const outside = status.slice(0, fenceStart) + status.slice(fenceEnd);
  assert.doesNotMatch(outside, /evil\.example|!\[p\]|<b>/);
  // Titles containing control characters are discarded whole.
  assert.doesNotMatch(status, /坏/);
});
