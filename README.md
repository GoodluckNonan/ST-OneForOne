# ST-OneForOne

SillyTavern 扩展：只把本轮媒体发给模型，历史媒体不进入请求；可补回被预设重建掉的图片。

## 功能

- 历史媒体换不可见占位，不删消息、不改存档。
- 本轮无图仍排除历史图。
- 可选“补回本轮图片”。
- 注入：自动、并入最后用户、工具前、末尾追加。

## 安装

放入 `SillyTavern/public/scripts/extensions/`，刷新启用。

## 用法

勾选“只发送本轮媒体”；预设重建掉图时，再勾选“补回本轮图片”并选注入位置。

## 原理

监听 `CHAT_COMPLETION_SETTINGS_READY`，按 `ctx.chat` 算本轮媒体数，复制 `generate_data.messages`：历史媒体换零宽文本；补回时把图片转 data URL 后插入。不改 `chat`/存档。
