import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { runReview } from './review.mjs';

const modelId = 'chatgpt-pro';
const model = { modelId, name: 'ChatGPT Pro' };
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;
let sessionId;
let active;

input.on('line', async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: 'Invalid JSON' } });
    return;
  }
  const { id, method, params } = message ?? {};
  if (id === undefined) {
    if (method === 'session/cancel' && params?.sessionId === sessionId) active?.abort();
    return;
  }
  const ok = (result) => send({ id, result });
  const fail = (code, message) => send({ id, error: { code, message } });
  if (method === 'initialize' && params?.protocolVersion === 1) {
    initialized = true;
    ok({ protocolVersion: 1, agentInfo: { name: 'gpt-pro', version: '0.2.0' }, agentCapabilities: { loadSession: true } });
    return;
  }
  if (!initialized) return fail(-32600, 'ACP initialize required');
  if (method === 'session/new' && !sessionId) {
    sessionId = randomUUID();
    ok({ sessionId, models: { currentModelId: modelId, availableModels: [model] } });
  } else if (method === 'session/load' && !sessionId && typeof params?.sessionId === 'string') {
    // Resume the local ACP handle. The authorized Chrome conversation never comes from ACP session parameters.
    sessionId = params.sessionId;
    ok({ models: { currentModelId: modelId, availableModels: [model] } });
  } else if (method === 'session/set_model' && params?.sessionId === sessionId && params?.modelId === modelId) {
    ok({});
  } else if (method === 'session/prompt' && sessionId && params?.sessionId === sessionId && !active) {
    active = new AbortController();
    try {
      // Air's rendered prompt contains context. Only the persisted human ticket may leave the machine.
      const text = await runReview(process.env, active.signal);
      active.signal.throwIfAborted();
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      } } });
      ok({ stopReason: 'end_turn' });
    } catch (error) {
      if (active.signal.aborted) ok({ stopReason: 'cancelled' });
      else fail(-32000, error.message);
    } finally {
      active = undefined;
    }
  } else {
    fail(-32601, 'ACP method unavailable for this session');
  }
});

input.on('close', () => active?.abort());
