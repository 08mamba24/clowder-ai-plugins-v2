# gpt-pro 逐话题独立绑定（v0.5.0）实施规格

> 出方案：素狸（67281a3d） · 实现：霜狸（c106ff65） · 验收：素狸
> 基线：插件仓 `a3fadfa`（分支 feat/gpt-pro-local-acp，现役安装副本 ~/.clowder-l/plugins/gpt-pro 的登记来源） · Air 隔离树 `5e14e9189d`（/Users/yuhan/cat-cafe/clowder-ai-air-pro-check）
> 改动前基线：Go 用例 TestGptProExternalACP 8.7s 通过；Node 用例全绿。

## 0. 目标

现役 gpt-pro v0.4.0 所有话题共用插件设置里的一个 conversationUrl（现指向 CANN 会话）。目标：每个 Air 话题可绑定各自**已在 Chrome 扩展授权**的 ChatGPT 会话；未绑定话题按策略「回退全局」或「停发」；旧消息重试与 ACK 仍锁定原会话（fail-closed，不放宽）。

不改：Chrome 扩展、Native Host、pairing.json、授权列表、3030 源码。授权动作仍只能由人类在 Chrome 点击扩展图标产生。

## 1. 红线（违反任一条即退回）

1. 只在隔离工作树 `/Users/yuhan/cat-cafe/clowder-ai-plugins-pro-topic`（分支 `feat/gpt-pro-topic-bindings`，基于 a3fadfa）改动。
2. **禁止**改动 `/Users/yuhan/cat-cafe/clowder-ai-plugins-pro-acp`：该工作树是现役 gpt-pro 登记的本地更新来源（plugin check / update 会从这里同步），改它有污染现役来源的风险。
3. 禁止 push；禁止 `clowder plugin reload` / `restart`；禁止改 `/Users/yuhan/cat-cafe/cat-cafe-runtime/.cat-cafe/plugin-host/personal-chrome-host/` 下任何文件（pairing.json、conversation-binding.json、扩展目录、账本）。
4. 禁止向真实 ChatGPT 发消息；禁止读写真实数据目录 `/Users/yuhan/.clowder-l/gpt-pro-deliveries`（测试一律 mkdtemp）。
5. 不把旧版 personal-chrome-companion 的运行时代码 import 进插件（保持 v0.4.0「仅套接字 + 只读 pairing.json」的边界）；授权列表只读。
6. 不得为了过测试放宽 fail-closed 行为；规格有歧义时按更保守的一侧做，并在回交里标注。

## 2. 已核实的关键事实（直接用，不必重查）

- `air.mjs` readBinding：设置模式读 `/api/v1/plugins/gpt-pro/settings` → parseBindingSettings → {conversationId, pairingFile}；env 覆盖模式（存在 CLOWDER_PRO_AGENT_ID）直接返回 env 的会话与配对路径。还要求实例里恰好一个 adapter=gpt-pro 的成员。
- `review.mjs` runReview 唯一路由点：`if (ticket.chat) ticket.conversationId = bindingSettings.conversationId;`；/pro-review 票要求票面会话 === 绑定会话。
- `chat-delivery.mjs` pinChatDelivery：把 (sourceId → {topicId, hash, conversationId) 原子写到 `dirname(CLOWDER_DATA_PATH)/gpt-pro-deliveries/<sourceId>.json`（目录 0700、文件 0600；临时文件 wx + flush → link → unlink 临时；EEXIST 时比对内容）。
- Chrome Host：pairing.json 含 ledgerPath；授权列表固定在 `dirname(ledgerPath)/conversation-binding.json`。格式：{schemaVersion:2, provider:"chatgpt", conversations:[{conversationId, chatUrl, authorizedAt, updatedAt}], updatedAt}，≤32 条，文件须 0600 普通文件 ≤64KiB。legacy 形态：{schemaVersion:1, provider, conversationId, chatUrl, boundAt, updatedAt}（只读兼容，不迁移）。标题缓存 `<同路径>.titles.json`：{v:1, titles:[{conversationId, authorizedAt, displayTitle, observedAt}]}，可能缺失或损坏，损坏不得影响授权判断。
- 套接字层没有 bind_conversation；append_message 对未授权会话返回 BOUND_CONVERSATION_MISMATCH。
- Air 设置字段支持 text|secret|boolean|select；select 支持 default + options[{value,label}]；未保存时快照回填 default（effectiveSettingsValues）。Air 给插件进程注入 CLOWDER_DATA_PATH（engine/execute.go:472）。
- 每个 @砚砚Pro 回合都是一个独立的 node acp.mjs 进程 → 多话题并发 = 多进程并发。
- 扩展按 URL 找标签页：会话标签页必须保持打开且唯一（关闭 → BOUND_TAB_NOT_FOUND，重复 → AMBIGUOUS_BOUND_TABS）。

## 3. 设计

### 3.1 存储：每话题一个文件

路径：`dirname(CLOWDER_DATA_PATH)/gpt-pro-topic-bindings/<topicId>.json`
内容：`{"schemaVersion":1,"topicId":"<id>","conversationId":"<id>","boundAt":"<ISO-8601>"}`
- 目录 0700、文件 0600；写法与 pinChatDelivery 同款（临时文件 wx+flush → link → unlink 临时）。不做读改写，多话题并发无丢更新。
- 读：O_RDONLY|O_NOFOLLOW，校验普通文件 + 0600 + ≤4KiB + 字段精确（多字段/少字段/类型不对都算损坏）+ topicId 等于当前话题。
- 删：unlink，ENOENT 视为成功。
- CLOWDER_DATA_PATH 缺失或非绝对路径：控制指令报「Air 缺少可保存话题绑定的数据目录」；普通聊天沿用现状（不依赖该目录时不报）。

不用单个 map 文件的原因：多进程并发写同一 JSON 需要跨进程锁，按话题分文件天然规避。

### 3.2 路由解析（每个回合）

`resolveRoute` → { conversationId, pairingFile, source: "topic" | "global", policy }
1. 有话题绑定文件 → 用其 conversationId，source=topic。
2. 无 → 看 unboundPolicy：global → 用全局默认（即 v0.4 行为）；block → 抛错（文案 3.4）。
3. 绑定文件存在但该会话已不在授权列表 → 抛「已不在 Chrome 授权列表」，fail-closed（不要落到 Host 的 BOUND_CONVERSATION_MISMATCH）。
4. pairingFile：设置模式取设置；env 覆盖模式取 CLOWDER_PRO_PAIRING_FILE。env 模式 unboundPolicy 固定 global。
5. 授权列表读取失败（文件缺失/权限不对/解析失败）→ 视为「无法确认授权」：/pro-bind 拒绝；路由到话题绑定或发送前 fail-closed 报错。

授权列表读取（新模块内自行实现，只读）：从 pairingFile 读 ledgerPath（必须绝对路径；chrome-host.mjs 目前不校验它，新模块补校验），派生 dirname(ledgerPath)/conversation-binding.json；兼容 schemaVersion 1 与 2。标题缓存按 conversationId + authorizedAt 匹配，任何失败只是没有标题。

### 3.3 指令（扩展 parseBody；来源规则与 /pro-ack 完全一致）

来源：人类在原话题开头点名，或同伴显式 handoff（含 --parallel 的 dispatches）。私聊 / 附件 / 事件 / 定时 / 未点名来源沿用现有拒绝。控制指令作为 /pro-ack 的确认对象时，报「请确认原始聊天或终审消息的收件记录」。

- `@砚砚Pro /pro-bind <URL 或会话ID>`
  - URL 必须精确 https://chatgpt.com/c/<id>（可带尾斜杠，无 query/hash）；或裸 ID ^[A-Za-z0-9-]{1,200}$。首尾空白可 trim。
  - 会话必须在授权列表内，否则报错（3.4），不写文件、不连套接字。
  - 已绑定同一会话 → 幂等成功；已绑定不同会话 → 拒绝并提示先 /pro-unbind（两步显式）。
  - 不依赖 Chrome Host 在线。
- `@砚砚Pro /pro-status`
  - 输出：当前话题绑定（ID + 缓存标题若有）/ 未绑定 + 当前策略；全局默认会话 ID；已授权列表（序号、ID、标题，最多 32 条）。
  - 列表放进 literal() 围栏（标题来自浏览器页面，按现有「字面渲染」规则）。
- `@砚砚Pro /pro-unbind`：删除绑定文件；未绑定时也返回成功文案（幂等）。
- 三条指令的回复是普通文本（无回执头），completedReceipts 自然忽略。

### 3.4 文案（抛错 = 该回合在 Air 显示错误；返回字符串 = 回帖）

- 未授权：该聊天尚未在 Chrome 扩展授权。请先在 Chrome 打开这条 ChatGPT 聊天并点击一次「Clowder AI Personal ChatGPT Pro」扩展图标，再重试 /pro-bind。
- 已绑其他会话：本话题已绑定会话 <id>。换绑请先发 @砚砚Pro /pro-unbind。
- 授权列表不可读：无法读取 Personal Chrome 授权列表，请在 Air 插件设置核对配对记录路径。
- 绑定已失效：本话题绑定的聊天 <id> 已不在 Chrome 授权列表，请 /pro-bind 其他已授权聊天或 /pro-unbind。
- block 策略未绑定：本话题尚未绑定砚砚Pro 会话（当前策略：未绑定停发）。请发 @砚砚Pro /pro-bind <已授权聊天地址>，或用 /pro-status 查看已授权列表。
- 绑定记录损坏：本话题的砚砚Pro 绑定记录损坏，请 /pro-unbind 后重新 /pro-bind。
- /pro-review 票面不符：话题绑定 → 「终审票会话与本话题绑定的 Pro 会话不符」；全局 → 保留原文。

### 3.5 旧消息重试与 ACK（保持 fail-closed）

- 发送前仍 pinChatDelivery(…, route.conversationId)：换绑后重试旧消息沿用现有报错「原消息已关联其他聊天或正文，请保留原绑定核对这次投递」。
- /pro-ack 在换绑后仍要能确认旧会话回帖：chat 票若存在 pin 记录且 hash / topicId 匹配，则一致性比对与 host.ack 都用 pin 里的 conversationId（插件自己写的 0600 记录，不可经 Air 伪造）；无 pin → 用当前路由。需在 chat-delivery.mjs 导出只读 readChatDelivery(dataPath, sourceId)。
- completedReceipts 的解析与校验规则不变。

### 3.6 清单与版本

- clowder-plugin.json：version → 0.5.0；conversationUrl 的 label 改「全局默认的 ChatGPT 聊天地址」；新增：

```json
{ "key": "unboundPolicy", "label": "未绑定话题的处理", "type": "select", "default": "global",
  "options": [ { "value": "global", "label": "回退到全局默认聊天（保持 v0.4 行为）" },
               { "value": "block",  "label": "停发并提示先绑定" } ],
  "description": "未 /pro-bind 的话题发送砚砚Pro 时的路由策略。" }
```

- acp.mjs agentInfo.version → 0.5.0。
- parseBindingSettings 返回值增加 unboundPolicy：缺省 → global；存在但不是 global|block → 抛「未绑定话题的处理方式无效」。launch.mjs 的 configure 自动随之校验。
- README：补「逐话题绑定」章节（指令、策略、存储位置、Chrome 侧前提：每个会话标签页需保持打开且唯一、≤32 条授权、新聊天需先发首条消息拿到 /c/<id> 再点扩展图标），以及本次隔离验收记录。

## 4. 文件级改动清单

| 文件 | 改动 |
|---|---|
| topic-binding.mjs（新，约 150 行） | 读/写/删绑定、读授权列表、读标题缓存、resolveRoute |
| air.mjs | parseBindingSettings 增加 unboundPolicy；readBinding 原样透传 |
| chat-delivery.mjs | 导出只读 readChatDelivery |
| review.mjs | 三条指令；用 resolveRoute 替换那一行路由；ACK 用 pin 会话；文案 |
| clowder-plugin.json / acp.mjs | 版本 + 新设置 |
| README.md | 文档 |
| tests/chrome-fixture.mjs | 再授权第二个会话 fixture-topic-chat（导出 topicConversation）；tabs.query 返回两个标签页（每个会话一个）；页面端口回包的 conversationId 改为按账本条目（idempotencyKey → conversationId）回显，不再写死 |
| tests/review.test.mjs | 新用例（5.1）；airFixture 增加 /api/v1/plugins/gpt-pro/settings 与 /api/v1/agents 两个路由 |
| tests/air_integration_test.go | 新断言（5.2） |

review.mjs 现 184 行，预计到 ~260；若职责读起来不清可把指令拆到 commands.mjs，但不要为拆而拆。无 any、无多余依赖，风格对齐现有代码（2 空格、单引号、中文错误文案）。

## 5. 测试与验收门禁

### 5.1 Node（Node 24：node --test plugins/gpt-pro/tests/*.test.mjs）

1. 绑定文件：目录 0700 / 文件 0600；同会话幂等；异会话需先 unbind；损坏记录（多字段 / topicId 不符 / 非 0600）→ 报错且不发送；unbind 幂等。
2. /pro-bind：已授权成功；未授权拒绝且不产生绑定文件、不产生 submissions.jsonl；URL 带 query / hash / 非 chatgpt.com / 乱文本 → 拒绝；从同伴 handoff 绑定成功；私聊 / 附件来源的 /pro-bind 沿用现有拒绝。
3. 路由：话题 A 绑 fixture-topic-chat、话题 B 不绑 → A 的 hi 回执头含 fixture-topic-chat，B 含 fixture-pro-review；submissions.jsonl 顺序正确。
4. block 策略：未绑定话题 hi → 报错且无发送；/pro-bind、/pro-status、/pro-unbind 在 block 下仍可用。
5. 换绑后：重试旧消息 → 「已关联其他聊天」且无新发送；/pro-ack <旧消息> 能确认旧会话回帖（账本出现 assistantReturnAckedAt，无 assistantReturn）。
6. 绑定会话被取消授权（用旧版 revokePersonalChromeConversation 改夹具授权文件）→ 路由报「已不在 Chrome 授权列表」。
7. env 覆盖模式回归：现有用例的断言一条不改仍全部通过。
8. 并发：两个话题的 runReview 以 Promise.all 并发、各自绑定不同会话 → 两份文件都正确。

### 5.2 Go（隔离 Air，README 命令，-run '^TestGptProExternalACP$'）

在现有流程末尾追加：
- 保存设置含 unboundPolicy=global；安装 v0.5.0 后快照仍保留 conversationUrl / pairingFile。
- 新建话题 B：/pro-status → 回帖含「未绑定」与 fixture-topic-chat；/pro-bind https://chatgpt.com/c/fixture-topic-chat → 成功；@砚砚Pro hi → 回帖首行以 <!-- air-pro-chat/1 <源消息ID> 开头且含 fixture-topic-chat；原话题 A 再发 hi 仍走 fixture-pro-review；submissions.jsonl 逐行精确比对。
- 策略切 block，新建话题 C 发 hi → StatusError 且文案含「尚未绑定」；切回 global。

### 5.3 命令（交付前自己先跑一遍，原始输出贴回）

```sh
export CLOWDER_PRO_PLUGIN_SOURCE=/Users/yuhan/cat-cafe/clowder-ai-plugins-pro-topic/plugins/gpt-pro
export CLOWDER_PRO_LEGACY_SOURCE=/Users/yuhan/cat-cafe/clowder-ai-personal-chrome-fix/plugins/personal-chrome-companion
cd /Users/yuhan/cat-cafe/clowder-ai-plugins-pro-topic && node --test plugins/gpt-pro/tests/*.test.mjs

cd /Users/yuhan/cat-cafe/clowder-ai-air-pro-check
python3 - <<'PY'
import json
from pathlib import Path
air = Path('/Users/yuhan/cat-cafe/clowder-ai-air-pro-check')
plugin = Path('/Users/yuhan/cat-cafe/clowder-ai-plugins-pro-topic/plugins/gpt-pro')
(air / '.pro-test-overlay.json').write_text(json.dumps({"Replace": {str(air / 'internal/server/gpt_pro_test.go'): str(plugin / 'tests/air_integration_test.go')}}), encoding='utf-8')
PY
TMPDIR=/tmp go test -overlay .pro-test-overlay.json ./internal/server -run '^TestGptProExternalACP$' -count=1 -timeout 45s -v
rm -f .pro-test-overlay.json
```

注意：clowder-ai-air-pro-check 只允许写这一个覆盖文件且必须立即删除，不得改其它文件；Node 用 PATH 里的 node（v24.22.3）。

## 6. 交付物（回交素狸）

- 分支 feat/gpt-pro-topic-bindings 上的本地提交（建议 2–3 个：feat(gpt-pro) / test(gpt-pro) / docs(gpt-pro)，英文主题行对齐现有历史），附 git log --oneline a3fadfa..HEAD 与 git diff --stat a3fadfa..HEAD。
- 两套测试的原始输出（通过/失败数、耗时）。
- 与规格的任何偏差及理由。
- 明确声明：未改 clowder-ai-plugins-pro-acp、未 push、未 reload、未碰 Chrome Host / pairing.json / 3030 / 真实 ChatGPT / 真实 gpt-pro-* 数据。
