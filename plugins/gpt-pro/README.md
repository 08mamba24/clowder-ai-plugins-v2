# 砚砚Pro 本地聊天与终审

`gpt-pro` 是 Clowder Air 外部 ACP 成员。它通过 Unix socket 复用旧版 Personal Chrome Host v2 的投递、收件和确认接口。旧猫咖网页、旧 API 和公网回调均可离线。当前支持 macOS 和 Linux，需要 Node.js 22 与已安装的 Personal Chrome Host。

## 聊天和发审

在 Air「设置 → 插件」点击「添加」，从本地 `plugins/gpt-pro` 目录安装。打开砚砚Pro 插件设置，填写已授权的 ChatGPT 聊天地址和原 Personal Chrome Host 的 `pairing.json` 绝对路径，点击「保存并应用」。在「成员」中新建一个使用砚砚Pro 的成员。插件会绑定实例中唯一使用该运行方式的成员，保存设置后即可发送终审票。

在 Air 话题发送 `@砚砚Pro hi` 就能聊天。插件发送当条文本正文，ChatGPT 的回复回到同一 Air 话题。同伴成员通过 `clowder handoff`（含 `--parallel`）明确交接给砚砚Pro 时，插件也会从触发消息的 `action` 中只提取目标为砚砚Pro 的交接目标正文发送（不外发同伴正文或历史上下文）。下一次聊天时会确认上一条已写入 Air 的回复。普通聊天的原消息重试沿用同一个投递键。首次发送前会保存原消息与绑定的关系，切换聊天地址后重试旧消息会暂停并提示核对。未明确点名或未显式 `handoff`、私聊、附件和自动回合停在 Air。

待发材料由人类在原话题用以下格式确认。会话 ID 必须与设置里的聊天地址一致。旧的隔离验收入口仍可用 `CLOWDER_PRO_AGENT_ID`、`CLOWDER_PRO_CONVERSATION_ID` 和 `CLOWDER_PRO_PAIRING_FILE` 启动。

```text
@砚砚Pro /pro-review
conversation: fixture-pro-review
package-sha256: 75c3a34103b5e3a9acfa128bb969ce53bd72590c880144ca151a39050bdec6ad

离线模拟票：核对 2 + 2 = 4。
```

插件从 Air 回读当前回合绑定的原始人工消息，只发送票内正文、原消息 ID、声明的候选包哈希和固定回执指令。首版使用纯文本，包哈希由审阅人事先核对并填写。附件、话题历史和系统提示不进入浏览器桥。

Personal Chrome Host 的回执必须带有匹配的请求、幂等键、版本和页面消息 ID。终审回复还要匹配 Host 的会话与原消息，并在首行原样返回票的绑定标识。通过校验后，Air 把裁决保存为原话题里关联原消息的一条成员回帖。Host 收件记录保留到 Air 已提交该回帖。随后可在原话题发 `@砚砚Pro /pro-ack <原消息ID>` 确认收件。Air 的「重试」仍指向原票时也可完成确认，并沿用原回帖。

超时或回执不明时重试原消息，沿用 Host 幂等键。重新发送一张票会产生新的 Air 消息 ID。回帖绑定失败的票保留在 Host 供核对。

## 逐话题绑定

从 v0.5.0 起，每个 Air 话题可绑定各自已授权的 ChatGPT 聊天，互不串线。未绑定的话题按插件设置「未绑定话题的处理」路由：回退到全局默认聊天（默认，保持 v0.4 行为），或停发并提示先绑定。

控制指令（来源规则与普通聊天一致：人类在原话题开头点名，或同伴显式交接）：

- `@砚砚Pro /pro-bind <聊天地址或会话 ID>`：把当前话题绑定到一条已在 Chrome 扩展授权的会话。换绑需先 `/pro-unbind` 再绑定，两步显式完成。
- `@砚砚Pro /pro-status`：查看当前话题绑定、全局默认会话与已授权聊天列表。
- `@砚砚Pro /pro-unbind`：解除当前话题绑定，未绑定时也返回成功。

绑定记录按话题分文件存放在 Air 数据同级的 `gpt-pro-topic-bindings/<topicId>.json`（目录 0700、文件 0600、临时文件原子替换），每个回合是独立进程，天然无跨话题写竞争。绑定前会校验会话在授权列表内，未授权直接拒绝且不连套接字；每个回合重新校验授权列表，会话在 Chrome 侧被取消授权后，下一回合立即报错停发，不会落到 Host 错误码。

旧消息重试与 `/pro-ack` 仍锁定原投递会话：换绑后重试旧消息按原投递记录停发核对，`/pro-ack` 也能确认旧会话的回帖。全局默认聊天与会话终审票的校验规则不变。

Chrome 侧前提：

- 每条会话的标签页须保持打开且唯一，扩展按 URL 定位标签页。
- 同时授权最多 32 条会话。
- 新的 ChatGPT 会话先发出首条消息拿到 `/c/<id>` 地址，再在 Chrome 打开它并点击一次扩展图标完成授权。授权只能由人类点击图标产生。

## 复核

环境使用 Air 源码 `5e14e9189d1f3e1f6b23d968ea40ffb29dce659f` 和旧版 Host 源码 `1acc46fdce30534bb5c145c3ce966d8654be1f14` 下的 `plugins/personal-chrome-companion`。测试启动隔离的 HTTP 测试服务器、临时 SQLite、旧版 Native Messaging 辅助进程和原版扩展 service worker。Chrome 页面端口只处理模拟票，扩展与辅助进程之间走真实的 Native Messaging 帧。

从本插件仓库根目录运行以下命令。把两个路径变量指向自己的旧版源码和独立的 Air 测试工作树，Air 工作树须是上述提交。

```sh
export CLOWDER_PRO_PLUGIN_SOURCE="$PWD/plugins/gpt-pro"
export CLOWDER_PRO_LEGACY_SOURCE=/path/to/legacy/plugins/personal-chrome-companion
node --test plugins/gpt-pro/tests/*.test.mjs

export CLOWDER_PRO_AIR_TEST_TREE=/path/to/isolated/air-worktree
python3 - <<'PY'
import json
import os
from pathlib import Path

air = Path(os.environ["CLOWDER_PRO_AIR_TEST_TREE"]).resolve()
plugin = Path(os.environ["CLOWDER_PRO_PLUGIN_SOURCE"]).resolve()
mapping = {str(air / "internal/server/gpt_pro_test.go"): str(plugin / "tests/air_integration_test.go")}
(air / ".pro-test-overlay.json").write_text(json.dumps({"Replace": mapping}), encoding="utf-8")
PY
cd "$CLOWDER_PRO_AIR_TEST_TREE"
TMPDIR=/tmp go test -overlay .pro-test-overlay.json ./internal/server -run '^TestGptProExternalACP$' -count=1 -timeout 45s -v
```

2026-12-27 v0.5.1：回合回读改为按情形报错——触发消息不在公开消息里（私聊回合里排队的交接被派发后源消息留在私聊，或重试很久以前的回合）、回合状态不是进行中、回合不是公开成员回合、/pro-ack 目标不在最近消息里，各自给出可执行的提示；此前统一误报为「无法在 Air 话题里核对这张原始终审票」。外发策略与 fail-closed 行为不变，Node 全量 18 项连续 3 次通过。

2026-12-27 逐话题绑定隔离验收（本工作树，分支 feat/gpt-pro-topic-bindings）：review 修正：会话标题仅在围栏内展示——/pro-bind 回帖与 /pro-status 首行不再携带标题，读侧按旧版 safeConversationTitle 规则清洗标题缓存（控制字符与双向覆盖整条丢弃、空白折叠、占位名忽略）。Node 24 全量 17 项测试（含绑定文件权限与损坏拒绝、/pro-bind 授权校验与来源限制、绑定与未绑定话题的路由隔离、block 策略下指令可用、换绑后重试停发与 /pro-ack 确认旧会话、Chrome 侧撤销授权即时停发、双话题并发）连续 3 次全绿；隔离 Air 树 5e14e9189d 的 TestGptProExternalACP 追加新断言后一次通过（12.3s），覆盖 /pro-status 与 /pro-bind 把话题 B 绑到 fixture-topic-chat、未绑定话题仍走全局默认、submissions 逐行精确比对、block 策略停发零提交、重装 v0.5.0 后设置快照保留全局绑定与策略。

2026-12-26 本机模拟验收中，插件和目录发现测试共 6 项通过，Air 从本地目录安装插件的端到端测试连续 3 次通过。

- 旧服务 3003 和 3004 无监听时，Air 成功调用外部 ACP，并经旧辅助进程和扩展 worker 获得模拟页面消息 ID 及裁决。Air 的 SQLite 回读记录同一个原消息 ID 与完整包哈希。
- 未显式点名、非人工消息、未授权成员和错会话均停止在提交之前。只出现于 Air 历史的负控标记未出现在浏览器提交记录。
- 缺少页面消息 ID 时无法确认送达。错包哈希与其他来源的回帖不会进入当前 Air 回合，也不会被确认收件。
- 同一票的重试复用原 Host 投递。Air 完成原回帖落库后，再重试只会确认收件。旧辅助进程账本显示该票仅提交一次、原话题仅有一条完整裁决，确认时间已落盘。

2026-12-26 在同版本的隔离 Air 中，操作者用已授权的 Pro 聊天完成一张无敏感测试票的真实往返。Air 保存了匹配原消息和完整包哈希的一条裁决，回执同时包含 ChatGPT 的用户与助手消息 ID。随后确认收件成功，重试确认显示无待确认回执，Air 原票和完整裁决仍各一条。原票投递重试的去重由上面的模拟用例覆盖。现役 3030 的启用验收单独进行。
