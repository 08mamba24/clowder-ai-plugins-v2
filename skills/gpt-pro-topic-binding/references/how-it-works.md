# 砚砚Pro 逐话题绑定：实现细节

写给需要排查或维护的 Agent。日常绑定按 SKILL.md 执行即可，不必读本文。

## 路由顺序

每个砚砚Pro 回合是一个独立的 ACP 进程，按下面顺序解析目标会话：

1. 当前话题有绑定文件 → 用绑定的会话，并每回合重新校验它仍在 Chrome 授权列表里（被取消授权就停发报错，不落到 Host 错误码）。
2. 没有绑定 → 看插件设置「未绑定话题的处理」：`global` 回退到全局默认聊天地址（v0.4 行为），`block` 停发并提示先绑定。
3. `/pro-ack` 例外：它按该消息当初的投递记录回到原会话确认，换绑后仍可用。

## 文件位置（本机，均为 0600，不要手改）

| 路径 | 作用 |
|---|---|
| `~/.clowder-l/plugins/.settings/gpt-pro.json` | 插件设置：全局默认 `conversationUrl`、`pairingFile`、`unboundPolicy` |
| `~/.clowder-l/plugins/gpt-pro/` | 安装副本（Air 实际加载的是它，不是来源工作树） |
| `~/.clowder-l/gpt-pro-topic-bindings/<topicId>.json` | 话题绑定，每话题一个文件 |
| `~/.clowder-l/gpt-pro-deliveries/<源消息ID>.json` | 原消息 → 会话的投递锁定 |
| `<pairing.json 所在目录>/conversation-binding.json`（及 `.titles.json`） | Chrome 侧授权列表与标题缓存，由扩展写入 |
| `<同目录>/delivery-ledger.json` | Native Host 账本：每条投递的状态、页面消息 ID、回执与确认时间 |

Chrome Host 目录在本机是 `cat-cafe-runtime/.cat-cafe/plugin-host/personal-chrome-host/`；`pairing.json` 含配对密钥，只读它的路径字段，不要打印内容。

## 来源与版本

- 代码：clowder-ai-plugins 仓，分支 `feat/gpt-pro-topic-bindings`（已 fast-forward 进现役登记来源 `feat/gpt-pro-local-acp`），插件版本 v0.5.1。
- 私聊回合发起的交接能否送达，取决于 Air 引擎而不取决于插件：Air 的「私聊交接公屏触发源」修复（clowder-ai 仓分支 `fix/dm-handoff-public-source`）把私聊回合里的显式 handoff 改为先在公屏落一条触发行。本机 3030 自 2026-12-27 22:25 起带该修复（版本 `v2.1.1-31-g1719abbaa1-dirty`）；换回不含它的 Air 后，私聊回合里的 handoff 会重新失败。
- 隔离验收记录与测试命令见 `plugins/gpt-pro/README.md` 的「复核」节。
- 更新插件的正确路径：改来源工作树 → `clowder plugin install <来源>/plugins/gpt-pro` → `clowder plugin reload`。改来源工作树不会直接改变现役行为，但 `plugin check / update` 会从它同步，所以不要在那里做实验。

## Chrome 侧前提

- 每条会话的标签页须保持打开且唯一：扩展按地址找标签页发消息。
- 新聊天要先发一条消息才有 `/c/<ID>`，才能被授权。
- 授权上限 32 条。授权只能由人类点击扩展图标完成。

## 本机上线记录（2026-12-27）

- v0.4.0 安装副本备份：`~/.clowder-l/gpt-pro-plugin-v0.4.0-backup-20261227-101917.tgz`。
- 回滚：解包覆盖 `~/.clowder-l/plugins/` 下的 `gpt-pro/` 与 `.settings/gpt-pro.json`，来源分支 `git reset --hard a3fadfa`，再 `clowder plugin reload`。
