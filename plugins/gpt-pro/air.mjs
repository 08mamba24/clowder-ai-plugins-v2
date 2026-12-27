import { isAbsolute } from 'node:path';

const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const safeID = /^[A-Za-z0-9_-]{1,100}$/;
const pluginId = 'gpt-pro';

export function parseBindingSettings(values) {
  let conversationId;
  try {
    const url = new URL(values?.conversationUrl);
    const match = /^\/c\/([A-Za-z0-9-]{1,200})\/?$/.exec(url.pathname);
    if (url.origin === 'https://chatgpt.com' && !url.username && !url.password && match) {
      conversationId = match[1];
    }
  } catch {
    // The settings form reports the same error for a missing or malformed URL.
  }
  if (!conversationId) throw new Error('请填写已授权的 ChatGPT 聊天地址');
  const pairingFile = values?.pairingFile;
  if (typeof pairingFile !== 'string' || !isAbsolute(pairingFile) || pairingFile.includes('\0')) {
    throw new Error('请填写本机配对记录的绝对路径');
  }
  const unboundPolicy = values?.unboundPolicy;
  if (unboundPolicy !== undefined && unboundPolicy !== '' && unboundPolicy !== 'global' && unboundPolicy !== 'block') {
    throw new Error('未绑定话题的处理方式无效');
  }
  return { conversationId, pairingFile, unboundPolicy: unboundPolicy === 'block' ? 'block' : 'global' };
}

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
      || (env.CLOWDER_PRO_AGENT_ID && agentId !== env.CLOWDER_PRO_AGENT_ID)) {
    throw new Error('此回合缺少 Air 来源，或成员未经本机授权');
  }

  const path = '/api/v1/topics/' + topicId;
  async function get(resource, signal) {
    try {
      const response = await fetch(new URL(resource, base), {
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
    topicId,
    messageId,
    async readBinding(signal) {
      if (env.CLOWDER_PRO_AGENT_ID) {
        // The isolated acceptance entry point keeps its own global binding.
        return {
          conversationId: env.CLOWDER_PRO_CONVERSATION_ID,
          pairingFile: env.CLOWDER_PRO_PAIRING_FILE,
          unboundPolicy: 'global',
        };
      }
      const settings = await get('/api/v1/plugins/' + pluginId + '/settings', signal);
      if (settings?.pluginId !== pluginId || settings.configured !== true) {
        throw new Error('请在 Air 插件设置中保存砚砚Pro 的聊天地址和配对记录路径');
      }
      const binding = parseBindingSettings(settings.values);
      const { agents } = await get('/api/v1/agents', signal);
      const members = Array.isArray(agents) ? agents.filter((agent) => agent.adapter === pluginId) : [];
      if (members.length !== 1 || members[0].id !== agentId) {
        throw new Error('此 Air 实例须只配置一个使用砚砚Pro 运行方式的成员');
      }
      return binding;
    },
    async readTurn(signal, ackSource) {
      const { topic } = await get(path, signal);
      if (topic?.id !== topicId || topic.archived || topic.externalKey) {
        throw new Error('终审票须来自 Air 普通本地话题');
      }
      const recent = [];
      let before = 0;
      let turn;
      // The outcome stays fail-closed; only the reason becomes specific, because
      // a handoff dispatched from a private thread, an interrupted turn and a
      // non-public turn each need a different fix from the caller.
      const settleTurn = (source, missingSourceMessage) => {
        if (turn.senderType !== 'agent' || turn.agentId !== agentId || turn.channel !== 'public') {
          throw new Error('本轮砚砚Pro 回合不是公开的成员回合，不外发。');
        }
        if (turn.status !== 'streaming') {
          throw new Error('本轮砚砚Pro 回合状态是 ' + String(turn.status ?? '未知') + '，不是进行中；请在 Air 重试原消息。');
        }
        if (!source) throw new Error(missingSourceMessage);
        return { source, recent };
      };
      for (let page = 0; page < 20; page++) {
        const { messages, hasMore, oldestSeq } = await get(path + '/messages?compact=1&limit=50&beforeSeq=' + before, signal);
        if (!Array.isArray(messages) || messages.some((row) => row.topicId !== topicId)) break;
        recent.push(...messages);
        turn ??= messages.find((row) => row.id === messageId);
        const sourceId = ackSource ?? turn?.triggerMessageId;
        const source = sourceId && recent.find((row) => row.id === sourceId);
        if (turn && source) return settleTurn(source);
        if (!hasMore || !Number.isSafeInteger(oldestSeq) || oldestSeq <= 0 || (before && oldestSeq >= before)) break;
        before = oldestSeq;
      }
      if (turn) {
        return settleTurn(undefined, ackSource
          ? '要确认的原消息 ' + ackSource + ' 不在话题最近的公开消息里，无法核对；请在 Air 重试那条原消息来完成确认。'
          : '触发本轮砚砚Pro 的消息不在话题的公开消息里：多半是交接在私聊回合里发出（Air 会排队派发，但源消息留在私聊），或是在重试很久以前的回合。请在公开回合重新点名或 handoff 砚砚Pro；要续聊请新发一条消息。');
      }
      throw new Error('在本话题最近的公开消息里找不到本轮砚砚Pro 的回合，请在 Air 重试原消息。');
    },
  };
}
