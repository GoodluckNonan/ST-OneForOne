# ST-OneForOne

SillyTavern 扩展：只把本轮最新消息的图片/视频/音频发给模型，历史媒体不进入请求。

## 功能

- 历史媒体换成不可见占位，不删消息、不改存档。
- 本轮无图仍排除历史图；全聊天无图时不动。
- 支持图片、视频、音频。

## 安装

放入 `SillyTavern/public/scripts/extensions/` 或 `SillyTavern/data/<user>/extensions/`，刷新后启用。

## 用法

勾选“只发送本轮媒体”；控制台 `__oneForOne.report()` 查看结果。

## 原理

监听 `CHAT_COMPLETION_SETTINGS_READY`，复制 `generate_data.messages`：以最后一条 `user` 为起点，把之前的媒体 part 换成零宽文本，再赋回。原 `chat` 与存档不变。
