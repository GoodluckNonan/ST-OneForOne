# ST-OneForOne

SillyTavern 扩展：只把本轮最新消息的图片/视频/音频发给模型，历史媒体不进入请求。

## 功能

- 历史媒体换成不可见占位，不删消息、不改存档。
- 本轮无图仍排除历史图；全聊天无图时不动。
- 设置面板显示“本轮x/全部x”图片数。

## 安装

放入 `SillyTavern/public/scripts/extensions/` 或 `SillyTavern/data/<user>/extensions/`，刷新后启用。

## 用法

勾选“只发送本轮媒体”；面板小字显示图片数。

## 原理

监听 `CHAT_COMPLETION_SETTINGS_READY`，按 `ctx.chat` 算出本轮媒体数，复制 `generate_data.messages`，只保留末尾对应数量的媒体 part，其余换成零宽文本。原 `chat` 与存档不变。
