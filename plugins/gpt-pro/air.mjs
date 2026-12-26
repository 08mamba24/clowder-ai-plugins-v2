const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const safeID = /^[A-Za-z0-9_-]{1,100}$/;

export function openAir(env) {
  let base;
  try {
    base = new URL(env.CLOWDER_API_URL);
    if (base.protocol !== 'http:' || !localHosts.has(base.hostname) || base.username || base.password
        || base.pathname !== '/' || base.search || base.hash) throw new Error();
  } catch {
    throw new Error('Air 本机地址不可用');
  }
  const { CLOWDER_TOPIC_ID: topicId, CLOWDER_MESSAGE_ID: messageId, CLOWDER_AGENT_ID: agentId } = env;
  if (![topicId, messageId, agentId].every((id) => typeof id === 'string' && safeID.test(id))
      || agentId !== env.CLOWDER_PRO_AGENT_ID) {
    throw new Error('此回合缺少 Air 来源，或成员未经本机授权');
  }

  const path = '/api/v1/topics/' + topicId;
  async function get(suffix, signal) {
    try {
      const response = await fetch(new URL(path + suffix, base), {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      if (!response.ok) throw new Error();
      return await response.json();
    } catch {
      throw new Error('无法从 Air 回读原消息与既有回执');
    }
  }

  return {
    agentId,
    messageId,
    async readTurn(signal, ackSource) {
      const { topic } = await get('', signal);
      if (topic?.id !== topicId || topic.archived || topic.externalKey) {
        throw new Error('终审票须来自 Air 普通本地话题');
      }
      const recent = [];
      let before = 0;
      let turn;
      for (let page = 0; page < 20; page++) {
        const { messages, hasMore, oldestSeq } = await get('/messages?compact=1&limit=50&beforeSeq=' + before, signal);
        if (!Array.isArray(messages) || messages.some((row) => row.topicId !== topicId)) break;
        recent.push(...messages);
        turn ??= messages.find((row) => row.id === messageId);
        const sourceId = ackSource ?? turn?.triggerMessageId;
        const source = sourceId && recent.find((row) => row.id === sourceId);
        if (turn && source) {
          if (turn.senderType !== 'agent' || turn.agentId !== agentId || turn.channel !== 'public' || turn.status !== 'streaming') break;
          return { source, recent };
        }
        if (!hasMore || !Number.isSafeInteger(oldestSeq) || oldestSeq <= 0 || (before && oldestSeq >= before)) break;
        before = oldestSeq;
      }
      throw new Error('无法在 Air 话题里核对这张原始终审票');
    },
  };
}
