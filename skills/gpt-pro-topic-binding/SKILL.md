---
name: gpt-pro-topic-binding
description: |
  把猫咖 Air 话题绑定到独立的砚砚Pro（gpt-pro 插件）ChatGPT 会话，并排查绑定、换绑、路由串线。
  Use this skill when the user asks to give a topic its own 砚砚Pro chat or complains that 砚砚Pro answers with another topic's context.
  Trigger on phrases like "给这个话题绑一个独立的砚砚Pro", "砚砚Pro 单独一条会话", "换一条 Pro 聊天", "砚砚Pro 串线了", "pro-bind", "pro-status", "pro-unbind".
  Do not use it to send ordinary messages in an already bound topic (just @砚砚Pro), to authorize a new ChatGPT chat (only a human click on the Chrome extension icon can), or to change the gpt-pro plugin code.
---

# 砚砚Pro 逐话题绑定

砚砚Pro 是 Air 的外部 ACP 成员（adapter 为 `gpt-pro`），消息经本机 Personal Chrome Host 送进一条已授权的 ChatGPT 会话。未绑定的话题全部落到插件设置里的**全局默认会话**，彼此共享上下文；绑定后该话题的砚砚Pro 消息只进自己那条会话。绑定只影响之后的新消息。

## Inputs to collect

- 目标话题：默认当前话题。用户说「给 X 话题绑」时要在 X 话题里执行——绑定以执行时所在的话题为准，从别的话题代绑做不到。
- 目标会话地址：`https://chatgpt.com/c/<会话ID>`，或 `/c/` 后面那串 ID。
- 该会话是否已在 Chrome 扩展授权：拿不准就直接尝试绑定，插件会校验并给出明确的拒绝原因。

## Procedure

1. 先看现状。向砚砚Pro 显式交接一条只读指令：

   ```sh
   "$CLOWDER_BIN" handoff gpt-pro "@砚砚Pro /pro-status" --then <自己的成员ID>
   ```

   原因：`/pro-status` 不连 Chrome、不向 ChatGPT 发任何内容，回帖里有三样关键信息——本话题是否已绑定、未绑定策略（回退全局 / 停发）、全部已授权会话（带标题）。探测现状只用它；`@砚砚Pro hi` 之类是真实消息，会真的发进会话。
   插件只认两种来源：人类在消息开头点名 `@砚砚Pro`，或同伴的**显式 handoff**——公开回合和同话题的私聊回合都可以。正文里的 @ 不会触发；带附件的交接不会发；砚砚Pro 只在公开回合里干活，直接私聊它不会被处理。
   私聊回合（回复「[同伴私聊]」的那个回合）里执行 `clowder handoff … gpt-pro …` 的结果取决于 Air 引擎：带「私聊交接公屏触发源」修复的 Air（本机 3030 自 2026-12-27 22:25 起）会在公屏落一条只含交接目标的触发行，砚砚Pro 正常接棒——所以交接目标要写全，私聊正文不会带上公屏。不带该修复的 Air（更早的本机构建，或未合入修复的发布版）上，源消息留在私聊里，砚砚Pro 核对不到，报 `触发本轮砚砚Pro 的消息不在话题的公开消息里`；见到这个报错就回公开回合重新 handoff。跨话题私聊回合不能触发本话题的公屏交接，Air 会直接拒绝并提示 `peer send --topic`。

2. 按情况执行（成员 ID 以 adapter 为 `gpt-pro` 的那个成员为准，本机是 `gpt-pro`）：

   | 用户要的 | 动作 | 期望回帖 |
   |---|---|---|
   | 绑到已授权会话 | `handoff gpt-pro "@砚砚Pro /pro-bind <地址或ID>" --then <自己>` | `已绑定本话题到 <ID>。`；重复绑同一会话回「无需重复绑定」，也算成功 |
   | 换一条会话 | 先 `/pro-unbind`，再 `/pro-bind` | 两步都成功才算换绑。直接 bind 另一条会被拒：`本话题已绑定会话 <ID>。换绑请先发 @砚砚Pro /pro-unbind。` |
   | 解除绑定 | `handoff gpt-pro "@砚砚Pro /pro-unbind" --then <自己>` | `已解除本话题绑定。`，之后该话题按未绑定策略路由 |
   | 目标会话还没授权 | 停下来交给人类（第 3 步） | 插件拒绝：`该聊天尚未在 Chrome 扩展授权…` |

   换绑后，旧消息的重试与 `/pro-ack` 仍锁定原来那条会话——这是设计如此，防止同一条消息被发进两条会话。被拒的旧消息会提示「原消息已关联其他聊天」，让人类重发一条新消息即可。

3. 需要人类授权新会话时，原话转达下面三步，然后等人类回话：

   1. Chrome 新开一条 ChatGPT 聊天，**先发一句**（可顺便写角色设定，它会成为这条会话的初始上下文），地址栏才会出现 `/c/<ID>`；
   2. 停在这个标签页，点右上角「Clowder AI Personal ChatGPT Pro」扩展图标一次；
   3. 把地址发回来。

   原因：授权动作只挂在扩展图标的点击事件上，Host 套接字没有授权入口，Chrome MCP 也点不到工具栏图标。手改 `conversation-binding.json` 或 `pairing.json` 会破坏 0600 权限与配对校验，让整个砚砚Pro 不可用。

4. 绑定后验证。请人类在该话题发 `@砚砚Pro hi`（或你显式 handoff 一条简短消息）。回帖第一行是机器可读回执：

   ```text
   <!-- air-pro-chat/1 <源消息ID> <正文哈希> <会话ID> <页面用户消息ID> <页面助手消息ID> -->
   ```

   第 4 个字段等于刚绑的会话 ID，即路由正确。

## Failure handling

| 回帖 / 报错 | 含义与处理 |
|---|---|
| `该聊天尚未在 Chrome 扩展授权` | 走第 3 步 |
| `本话题尚未绑定砚砚Pro 会话（当前策略：未绑定停发）` | 插件设置「未绑定话题的处理」是 block：先绑定再发，或请人类在 Air 插件设置改回 global |
| `本话题绑定的聊天 <ID> 已不在 Chrome 授权列表` | 该会话在 Chrome 侧被取消授权：`/pro-unbind` 后重新绑 |
| `本话题的砚砚Pro 绑定记录损坏` | 绑定文件被改动过：`/pro-unbind` 后重新 `/pro-bind` |
| `请由人类在原话题开头点名砚砚Pro，或由同伴通过 handoff 明确交接纯文本` | 来源不合规：没在开头点名、触发源消息留在私聊频道（不带私聊交接修复的旧版 Air）、带了附件 |
| `触发本轮砚砚Pro 的消息不在话题的公开消息里…`（v0.5.1 起）或 `无法在 Air 话题里核对这张原始终审票`（v0.5.0 及更早的同一问题） | 当前 Air 不带「私聊交接公屏触发源」修复，而触发这轮的交接来自私聊回合（服务日志能看到 `handoff.queue … channel=dm`）；或是在重试很久以前的回合。前者回公开回合重新点名 / handoff，后者新发一条消息。与终审票本身无关 |
| `本轮砚砚Pro 回合状态是 <status>，不是进行中` | 回合已被中断或处于旧状态：在 Air 里重试原消息 |
| `本轮砚砚Pro 回合不是公开的成员回合，不外发` | 回合落在私聊频道：等一个公开回合再点名 / handoff |
| `要确认的原消息 <ID> 不在话题最近的公开消息里` | `/pro-ack` 的目标太旧或不存在：在 Air 里重试那条原消息来完成确认 |
| `Personal Chrome 未确认送达（BOUND_TAB_NOT_FOUND / AMBIGUOUS_BOUND_TABS）` | 该会话的 Chrome 标签页被关了 / 开了两个：保持恰好一个 |
| `Personal Chrome 未确认送达（HOST_MESSAGE_NOT_OBSERVED）` | 页面气泡没匹配上，诊断已留在 Host 账本：带上源消息 ID 交给维护者 |
| `Personal Chrome 未确认送达（STALE_HELPER）` | Native Host 进程还是旧版：请人类在 `chrome://extensions` 重新加载扩展并刷新 ChatGPT 标签页 |

容量：同时最多 32 条授权会话，`/pro-status` 列表长度即当前数量。

## Output contract

- 操作类请求：回帖原文就是凭据。把关键行（`已绑定本话题到 …`）连同第 4 步回执里的会话 ID 一起报给用户。
- 排查类请求：先给结论（绑的是哪条、实际走的哪条、卡在哪一步），再给下一步。用户没要求时不贴整个授权列表。

存储位置、策略切换、版本与实现细节见 `references/how-it-works.md`。

## Windows (win32) platform notes

砚砚Pro 插件只在 macOS / Linux 运行，Windows 上该成员不会启动，绑定无从谈起。上面的 `clowder handoff` 命令本身跨平台；PowerShell 里把 `"$CLOWDER_BIN"` 换成 `& $env:CLOWDER_BIN`。
