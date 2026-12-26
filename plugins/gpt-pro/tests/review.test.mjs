import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection, createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateManifest } from '../../../scripts/discover.mjs';
import { pinChatDelivery } from '../chat-delivery.mjs';
import { runReview } from '../review.mjs';
import { conversation, material, packageHash, startChromeFixture, ticket } from './chrome-fixture.mjs';

const legacy = process.env.CLOWDER_PRO_LEGACY_SOURCE;
const options = { timeoutMs: 1750, pollMs: 15 };
const signal = new AbortController().signal;
const topicId = 'fixture-topic';
const agentId = 'gpt-pro';
const sourceId = 'fixture-request';
const agent = (id, triggerMessageId) => ({
  id, triggerMessageId, topicId, senderType: 'agent', channel: 'public', status: 'streaming', agentId,
});
const human = (id, content) => ({ id, content, topicId, senderType: 'user', channel: 'public', status: 'complete' });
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

async function airFixture(t, messages) {
  const http = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const route = '/api/v1/topics/' + topicId;
    if (request.method === 'GET' && url.pathname === route) {
      response.end(JSON.stringify({ topic: { id: topicId } }));
    } else if (request.method === 'GET' && url.pathname === route + '/messages') {
      response.end(JSON.stringify({ messages, hasMore: false }));
    } else {
      response.writeHead(404).end();
    }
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
  assert.match((await ledgerEntry(sourceId)).assistantReturn.content, /AIR-PRO\/1/);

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

  assert.equal((await ledgerEntry(foreign.id)).assistantReturn.state, 'pending');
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
