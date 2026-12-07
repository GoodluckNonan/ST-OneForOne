# ST-OneForOne

SillyTavern 扩展：只把本轮媒体发给模型，历史媒体不进入请求；可补回被预设重建掉的图片。

## 功能

- 历史媒体换不可见占位，不删消息、不改存档。
- 本轮无图仍排除历史图。
- 可选“补回本轮图片”。
- 注入：自动、并入本轮用户、工具块前、末尾追加。

## 安装

放入 `SillyTavern/public/scripts/extensions/`，刷新启用。

## 用法

勾选“只发送本轮媒体”；预设重建掉图时，再勾选“补回本轮图片”并选注入位置。

## 原理

监听 `CHAT_COMPLETION_SETTINGS_READY`，只改 `generate_data.messages` 的发送投影，不碰原 `chat` 和存档。本轮媒体只认 `ctx.chat` 最后一条 `is_user` 的 `extra.media`，先转 data URL；开启补回时，清掉 `[object Object]` 残留，把历史媒体全换成零宽文本，再按档位插入本轮图片。

- `merge`：把图片并进本轮那条 user（按 `ctx.chat` 正文定位；找不到才退回最后一条），字符串正文转成文本片段，不新增消息、不加说明，也不删除或重排已有消息；适合重建后仍保留 user 结尾的预设，末尾 token 改动最小。
- `before-tail`：先找到尾部连续的工具/函数块起点，在它前面插入新 user，并加 `【本轮附件】`；适合末尾带工具调用/结果的预设，user 不会插进 tool_calls 与 tool result 之间。
- `append`：在末尾新增一条带 `【本轮附件】` 的 user，已有消息一概不动；适合重建后没有可用 user、只剩 system/assistant 的预设，兼容性最好，但会改变最后一条消息。
- `auto`：先按 `ctx.chat` 本轮 user 的正文（无正文则用前一条 assistant）在请求里定位它，找到就用 `merge`；找不到再看尾部工具块：起点是 assistant 工具调用时用 `before-tail`，否则有 user 用 `merge`，没有 user 用 `append`。不确定预设结构时用它。

### 传输层补图

有些预设会在自己的 `fetch` 钩子里重写整个 `messages`（例如 Kunlun 防截断），事件层的补图会被覆盖。开启补回时，`transport.js` 会暂存本轮媒体，并安装一个 `fetch` 包装器；等预设重写后，检测消息数、角色序列、最后一条 user 文本、图片数是否变化，再把缺少的图片并进最终请求。只处理 `/api/backends/*/generate`，每次请求只用一次；最终消息以 `tool` 结尾时跳过，避免打断工具链；不删消息、不改存档。

补图时优先复用 SillyTavern 已经压缩并内联到本轮 prompt 的图片，不再重新抓取原始附件；只有 prompt 里找不到本轮图片时才回退到 `ctx.chat`。这避免第二张图因重新下载、跨域或体积超限而长时间卡住。
