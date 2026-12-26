import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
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
