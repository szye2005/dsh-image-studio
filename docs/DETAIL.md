# 实现细节

## 目录

```
dsh-image-studio/
├─ package.json          # icon / meta / dsh.bundle.patch
├─ cordis.patch.yml      # 出厂配置（providers 为空：不带线路、不带默认模型）
├─ client.js             # 浏览器端面板（__ModuleLoader__ 形态）
├─ src/
│  ├─ index.js           # apply()：注册 image_generate、image_config、面板路由
│  ├─ providers.js       # 协议层：只负责发请求、抠图，不落盘
│  ├─ transport.js       # 直连 HTTP：node:http(s) + multipart，绕开系统代理
│  ├─ history.js         # 出图历史：$DSH_HOME/image-studio/history.json
│  ├─ settings.js        # 运行期设置：$DSH_HOME/image-studio/settings.json
│  └─ runtime.js         # defineTool 的恒等回退（脱离宿主也能单跑）
├─ tools/smoke.mjs       # 脱离 DSH 的端到端自检
└─ assets/icon.svg
```

## 历史页：点图放大 + 出高清版（high，参考原图）

**放大**：缩略图从 `<a target=_blank>` 改成 `<img className="is-thumb is-thumb-click" onClick>`。一条记录里的图用 `imagesOf(record)` 汇总（原图 + 各衍生图，按显示顺序），点任意一张都打开整组预览：`preview = { paths: [...], index, prompt }`，面板里叠一层 `.is-lightbox`（`position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.78)`），里面是 `.is-lightbox-img`（`max-width:94vw;max-height:82vh;object-fit:contain`）+ 底部 `.is-lightbox-bar`：多张时出现「‹ 上一张 / 下一张 ›」和 `2 / 3 · 路径` 计数，也支持 ← → 键切换（到头绕回去）；`Esc` 用捕获阶段的监听先关预览并 `stopPropagation()`，免得连带把整个面板关掉。点背景或「关闭」退出，点图片本身不关闭（`event.stopPropagation()`）。图源仍走 `/_dsh-image-studio/file?p=…`，所以权限还是那套白名单。

**出高清版**：`highSpec(record, providers)` 从历史记录拼参数，并且**把这条记录的第一张图当参考图**（走 edits 接口，构图/人物不容易跑偏）。结果**不新增记录**，而是挂到原记录的 `derivatives` 上，面板在同一张卡片的 `.is-thumbs` 里把它排在原图右边并盖一个「高清版」角标（`.is-thumb-wrap` + `.is-thumb-tag`），原图和原记录都不动——

| 线路类型 | 发出去的东西 |
|---|---|
| OpenAI / images | `{prompt + 保持构图说明, provider, model, n:1, quality:'high', size: bumpSize(记录尺寸), referenceImages:[记录第一张图], originId, variant:'high'}` |
| Gemini | `{prompt + 保持构图说明, provider, model, n:1, aspectRatio: 记录里的比例, imageSize:'4K', referenceImages:[…], originId, variant:'high'}` |

两处例外：模型名带 `-th`（按次计费，只有 generations 没有 edits）时不塞参考图；宿主返回「尺寸不接受」这类错误时，客户端去掉 `size` 再试一次，toast 里注明「已按默认尺寸出图」。

`bumpSize(size)`：`1024x1024 → 2048x2048`，`1024×1536 → 2048x3072`（认全角乘号），任一边已经 ≥2048 就原样不动，放大值封顶 4096，`auto` 之类非标准值原样返回。点按钮期间按钮文案变「高清出图中…」，成功后 `toast` 显示新落盘路径并 `load()` 刷新列表（高清图已并排出现在原图右边）。

宿主侧：`attachDerivative(originId, derivative)` 把结果写进原记录的 `derivatives` 数组（最多 6 张，`removeHistory` 会把它们一起带出来，所以「删记录+图」能连高清图一起删）；原记录找不到时返回 `undefined`，`performGeneration` 退回新建一条带 `originId`/`variant` 的普通记录，至少不丢这次出图。

**自动挑 2K/4K 模型**：请求里带 `autoHighres: true` 时，`POST /generate` 先调 `autoPickHighRes()`（[src/highres.js](../src/highres.js)）扫一遍所有线路的 `/models`，按名字挑：

| 名字特征 | 判定 | 分数 |
|---|---|---|
| 带 `2K` / `4K`（如 `gpt-image-2.5-sunburst-2K/4K`） | 明确的大图变体 | 110 |
| Gemini / Nano Banana / Imagen | 原生 2K/4K | 120 |
| Seedream / Flux / Qwen-Image 等 | 能接大尺寸 | 80 |

细节：模型家族和线路协议对得上 +10、对不上 −10（不直接排除：有的中转站把 Gemini 挂在 OpenAI 兼容线路上也能调）；原记录那条线路 +5；默认线路 +3；同一批里跟原模型同名的 `-2K/4K` 变体 +8。选中的线路/模型会覆盖请求里的 `provider`/`model`；Gemini 线路自动补 `imageSize: '4K'`，比例从真实像素推（`ratioFromSize`，例如 1024x1536 → 2:3）。结果按线路缓存 10 分钟（失败短缓存 2 分钟），整个扫描最多等 8 秒（`HIGH_RES_SCAN_MS`），扫不到或超时就按原线路走。

自动挑的模型是「按名字猜」的，可能在这条线路上根本调不通：`performGeneration` 失败时会退回原线路原模型重试一次，响应里 `picked.failed = true`，面板 toast 会写明「没调通，已退回原线路」。

自检：`tools/test-client.mjs` 断言 `bumpSize` 五组取值（翻倍 / 全角 / 已够大 / 封顶 / 非标准）、`highSpec` 对 OpenAI 线路给 `quality:'high'`+`2048x2048`+保留提示词线路模型、对 Gemini 线路给 `imageSize:'4K'` 且不塞 `quality`/`size`，带图的记录会带 `referenceImages/afterId/originId/variant`，`-th` 线路不带参考图；并静态检查源码里存在 `is-stage-img` / `is-lightbox` / `'高清版'`。

## 局部修改（圈一块地方 + 提示词重绘）

面板在历史页的大图预览里加「局部修改」：`InpaintEditor` 在原图上拖矩形（`onPointerDown/Move/Up`，坐标按 `naturalWidth / 显示宽度` 换算成**原图像素**，所以缩放不影响精度），每块配一句提示词，`POST /inpaint` 交给宿主。

宿主 `performInpaint()` 的流水线（[src/index.js](../src/index.js)）：

1. 读源图 → `imageDimensions()` 取真实尺寸；
2. **透明底压白**（`flattenPng()`，[src/png.js](../src/png.js)）：源图是 RGBA 时先合成到白底再发——实测中转站收到透明通道会把背景压成纯黑；
3. 每块区域单独建遮罩（[src/mask.js](../src/mask.js)）：OpenAI 线路用 `alpha`（透明＝要改，`/images/edits` 的 `mask` 字段），Gemini 线路用 `white`（黑底白块，作为第二张 inline image，提示词里说明白色是编辑区）；
4. **逐块重绘**：上一块的结果作为下一块的参考图（`references`），所以 3 块 = 3 次改图请求，各自计费；提示词由 `composeInpaintPrompt()` 固定追加「只改遮罩内，其余保持一致」；
5. 遮罩存 `$DSH_HOME/image-studio/masks/<tag>-<n>.png`，结果存出图目录；
6. 结果通过 `attachDerivative(originId, { kind: 'inpaint', ... })` 挂回原记录，面板显示「局部改」角标，和「高清版」并排。

接口：`POST /_dsh-image-studio/inpaint`，body `{ source, originId, provider, model, quality, regions:[{x,y,w,h,prompt}], maskMode? }`；上限 8 块（`regions.length > 8` 直接拒绝）。

自检：`tools/test-mask.mjs` 覆盖 PNG 往返编解码、两种遮罩格式、多框合并、越界裁剪、透明压白；`tools/test-client.mjs` 断言编辑器存在、坐标换算写法、`/inpaint` 调用；行为脚本 `verify-image-studio-reset.mjs` 会真的拖一个框再断言提交的 body（`{x:100,y:80,w:400,h:400}`）。

> 已知限制：中转站若**忽略 `mask`**，模型会整张重绘（构图可能漂移）；目前没有「裁剪-回贴」兜底。`gptzzz.ai` 实测 mask 生效（只改遮罩区、其余基本不变）；源图透明底压白后结果也不再是黑底。

## 历史记录的写接口（以及一个真实事故）

`POST /_dsh-image-studio/history` 的动作全靠 body 里的 `op`：

| body | 动作 |
|---|---|
| `{op:'clear'}` | 清空（只清记录，不删图） |
| `{op:'edit', id, prompt}` | 改提示词 |
| `{id}` | 删这条记录 |
| `{id, withFile:true}` | 删记录 + 删磁盘文件 |

事故：客户端「改提示词 → 保存」早期只发了 `{id, prompt}`，没发 `op`；宿主 `const op = String(body?.op ?? 'delete')` 于是走进删除分支，**每点一次保存就删掉那条记录**，用户看到的现像是「保存一下历史就空了」。

修法两层，缺一不可：

1. 客户端 `HistoryPane` 里 `mutate('edit', { op: 'edit', id: item.id, prompt: draft })`；
2. 宿主兜底：`const op = String(body?.op ?? (typeof body?.prompt === 'string' ? 'edit' : 'delete'))` —— 带 `prompt` 就一定是改，不可能再被当删除。手写 curl 或老客户端都不会再误删。

回归测试：`tools/test-panel.mjs` 里「不带 op 的改提示词不会删记录」先记下改前条数，再发 `{id, prompt}`，断言条数不变且该条提示词已更新；`tools/test-client.mjs` 里断言源码含 `op: 'edit', id: item.id, prompt: draft`。

数据恢复：历史 JSON 只存元数据，图片在出图目录里，所以 `tools/rebuild-history.mjs` 能扫目录把记录补回来（提示词占位 `(重建：原提示词已丢失)`，按文件路径去重，`--dry` 只统计）。注意它的目录解析顺序：显式参数 → `settings.json` 的 `outputDir`（空串当作没配）→ `cwd/images`。

## 模型下拉跟着线路走（客户端联动）

线路的「默认模型」允许勾多个（存成 `gpt-image-2.6-flare, gpt-image-2.6-flare-th` 这种逗号串）。出图页的模型候选**只取这条线路勾过的模型**，绝不掺中转站的全量模型清单——「获取模型」按钮的用途是**挑**哪些写进默认模型，不是让出图页变成中转站模型浏览器。

- `splitModels(text)`（client.js 模块级）：按 `/[,，;；|]+/` 切，trim + 去重。中文逗号、分号、竖线都认——手写串也不会解析失败。
- 出图页每次换线路（`useEffect` 依赖 `[current?.id, current?.defaultModel]`，所以在线路页改了默认模型串也会重新跟随）：
  1. `setModel(splitModels(current.defaultModel)[0] ?? '')` —— 自动落到这条线路的第一个默认模型。
- 渲染规则：`modelOptions = splitModels(current.defaultModel)`；`selectOptions` = 线路候选，若当前 `model` 不在里面（比如历史「复用参数」带回来的线路外模型）就把它临时补成一个选项；`showSelect = selectOptions.length > 0`。有候选 → `<select>`；线路一个模型都没配 → `<input>` 自由输入。
- 布局：标签单独一行，控件行就是一个撑满的 `select/input`。早期版本右侧还有个「手动输入 / 用下拉」的 `.is-link` 小按钮，已经去掉（下拉已能覆盖这种需求，按钮只会让控件行挤成半截）。
- 历史页「复用参数」推回来的 `seed.model` 若不在该线路候选里，会作为临时选项出现在下拉里并保持选中，不会把用户的模型名吞掉。
- 宿主端同一规则：`performGeneration` 里 `splitModels(params.model || provider.defaultModel)[0]` —— 用户在对话里不传 `model` 时，也只发线路默认模型的第一项，不会把逗号串整条发给中转站。
- 自检：`tools/test-client.mjs` 里有 `splitModels` 中英文分隔符断言、多模型线路出 `<select>`、候选数与线路勾选数一致（2 个 / 3 个各测一次）、默认选中第一个、「手动输入」按钮已移除、单模型线路也走下拉、无默认模型时退回输入框、`store.models` 不存在（确认已不缓存中转站全量模型）；`tools/test-panel.mjs` 用本地假中转站断言「多模型默认串只发第一个模型」。

## 传输层为什么不用 fetch（`src/transport.js`）

DSH 跑在 Electron 里，主进程的全局 `fetch` 是 Chromium 网络栈，会吃系统/环境代理。这台机器上 `HTTP_PROXY=http://127.0.0.1:10809`，实测：

| 目标 | 走代理（curl -x） | 直连（curl --noproxy） |
|---|---|---|
| `https://queqiaoapi.com/v1/models` | 200 | 200 |
| `https://cc.nexapi.tech/v1/models` | `Failed to connect ... over proxy` | **200**（`{"data":[{"id":"gpt-image-2"}]}`） |

代理规则对第二个中转站失效，于是插件里 `fetch failed`，用户看到「连不上」，但网络本身没问题。现在改成：

- `requestBuffer(url, { method, headers, body, timeoutMs, signal, maxRedirects, proxy })` —— `node:https`/`node:http` 直发，`agent: false`（每请求新建连接，不被任何 agent/代理接管），超时用 `setTimeout + req.destroy`，取消用 `signal.addEventListener('abort')`，3xx 自动跟（最多 5 跳，且降级成 GET）。
- `buildMultipart(fields, files)` —— 自己拼 `multipart/form-data`（boundary + Buffer 拼装），不依赖全局 `FormData`/`Blob`，所以 `edits` 重试时可以重新拼 Body。
- `describeNetworkError(error)` —— 把 `ENOTFOUND`（域名解析失败）、`ECONNREFUSED`（对方拒连）、`ECONNRESET`、超时、TLS/证书 翻成人话，拼进错误信息。
- 用到的地方：`callJson()`（所有 API 请求）、`writeItem()`（中转返回 `url` 时下载图片）。
- 副作用：**不再受系统代理影响**，同一台机器上代理开关、规则变化都不会再让插件忽好忽坏。

## 线路级代理（v1.6.0）：直连恒定，代理按线路 opt-in

上表那台机器的教训反过来也成立：有的中转站（如 nexapi）**只有走代理才通**——直连 `connect ETIMEDOUT`，走 `http://127.0.0.1:10809` 200。所以代理不能是全局开关，只能是线路属性：

- 线路可选字段 `proxy`（`settings.json` 里跟 `baseUrl` 平级）：`http://host:port` 或 `https://host:port`，支持 `http://user:pass@host:port`（发 `Proxy-Authorization: Basic`）。**socks5 不支持**——Clash/v2rayN 都同时开 HTTP 混合端口（7890/10809），填那个就够。不填＝直连，行为跟以前完全一样；填了的线路连 `/models`、出图、改图、下载返回的 `url` 全部走它，线路之间互不影响。
- https 目标：`openTunnel()` 向代理发 `CONNECT host:443`，拿到裸 socket 后**自己 `tls.connect({socket, servername: host})`**——证书仍按目标域名校验，代理只见密文。http 目标：按转发格式，请求行是绝对 URL、`Host` 指向目标。
- **坑（Node 内部机制）**：请求级 `createConnection` 会被**忽略**——`Agent.prototype.createSocket` 先 `options = {...options, ...this.options}` 再调 `this.createConnection(...)`，`https.Agent` 原型上的方法永远赢过 options（实测：给 request options 塞 `createConnection` 照样 `getaddrinfo ENOTFOUND`）。正确做法是 tunnel-agent 那套：建一个专用 `new https.Agent()`，把**实例属性** `agent.createConnection = () => tunnel` 指到加密隧道 socket。Node 24 内置的 `https.Agent` proxy 支持（`kProxyConfig`）不能指望——插件跑在 Electron 的旧 Node 里。
- 清空：`proxy` 是唯一「空串生效」的 set 字段（面板/`image_config` 留空保存＝清掉代理换回直连；其它字段空串照旧被跳过）。
- 自检：`tools/test-panel.mjs` 起了一个假 CONNECT 代理（CONNECT 后 `socket.destroy()`），断言「baseUrl 指向死端口但填了代理 → /models 成功」「代理看到绝对 URL 请求行」「带账号密码的代理发 Basic 头」「https 隧道确实发出 CONNECT 且错误是 TLS 断连不是 ENOTFOUND」「socks5 报清晰错误」「proxy 持久化 + 空串清除」。


## 为什么设置不写在 cordis.patch.yml

改 patch 会让 cordis 重新 apply 插件，正在跑的请求直接断。所以运行期设置单独落一份 JSON：

- 出厂值：`cordis.patch.yml` → `config.providers`（出厂是空数组：不带线路、不带默认模型）
- 覆盖值：`$DSH_HOME/image-studio/settings.json` → `state.providers`
- 合并规则：按 `id` 对齐，`state` 里出现的字段优先；`state` 新增的 id 追加在后面
- `image_generate` / `image_config` **每次调用都重新读**这个文件，所以改完立刻生效；插件不重启也没关系

key 的取法优先级：`provider.apiKey` → `process.env[provider.apiKeyEnv]`（默认 `QUEQIAO_KEY`）→ `process.env.IMAGE_STUDIO_KEY`。

## 两套协议
### baseUrl 归一化（`openaiRoots()` + `withRoots()`）

没人规定 OpenAI 兼容的 baseUrl 必须带 `/v1`，所以两条路径都兜：

```js
export function openaiRoots(baseUrl) {
  const raw = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!raw) return []
  const hasVersion = /\/v\d+[a-z0-9.]*$/i.test(raw)
  const first = hasVersion ? raw : raw + '/v1'
  return first === raw ? [raw] : [first, raw]
}
```

- `https://host` → `["https://host/v1", "https://host"]`：先用补了 `/v1` 的，404/405 再退回原样。
- `https://host/v1`、`https://host/openai/v1`、`https://host/v2` → 末段像版本号，原样单条，不重复拼。
- 尾部斜杠先 `replace(/\/+$/,'')` 吃掉，所以 `https://host/v1/` 与 `https://host/v1` 等价。
- `withRoots(roots, run)` 只在 `error.detail.status` 是 404/405 时换下一个根；400 视为参数真错，直接抛，不做无意义重试。
- 用到它的地方：`generateOpenAI`（generations + edits）、`generateGemini` 的 `chat` 模式、`listModels` 的 OpenAI 分支。`edits` 的 `FormData` 只能发一次，所以每次重试都在回调里重新 `buildForm()`。
- Gemini native 走反向归一化：`geminiRoot()` 把末尾 `/v1`、`/v1beta` 剥掉，再拼 `/v1beta/models/{model}:generateContent`，所以填 `https://host`、`https://host/v1beta`、`https://host/v1` 都指向同一个地址。
- 实测（queqiao，2026-12-04）：`https://queqiaoapi.com`、`https://queqiaoapi.com/v1`、`https://queqiaoapi.com/v1/` 三种写法拉到的模型清单一致（5 个 gpt-image-*）；不带 `/v1` 直接出一张 1024² low 也成功（798,841 字节，108 秒）。

### openai-images

- 文生图：`POST {baseUrl}/images/generations`，JSON `{ model, prompt, n, size, quality, output_format }`（`output_format` 现在默认发 `jpeg`），`Authorization: Bearer <key>`
- 改图：`POST {baseUrl}/images/edits`，multipart：
  - `model`、`prompt`、`n`、`size`、`quality`、`output_format`
  - 图：1 张用字段名 `image`，多张用 `image[]`（每张一个 part，`filename` 带扩展名，`Content-Type` 按扩展名推断）
- 取图：`data[].b64_json` 优先，其次 `data[].url`（再 fetch 下载）

### gemini-image

- `mode: native`（默认）：`POST {root}/v1beta/models/{model}:generateContent`
  - 认证头 `x-goog-api-key: <key>`（不是 Bearer）
  - body：`{ contents: [{ role: 'user', parts: [{ text }, { inlineData: { mimeType, data } }...] }], generationConfig: { responseModalities: ['TEXT','IMAGE'], imageConfig: { aspectRatio?, imageSize? } } }`
  - `baseUrl` 会先把结尾的 `/v1`、`/v1beta` 剥掉再拼 `/v1beta/...`，所以填 `https://host/v1` 或 `https://host/v1beta` 都行
- `mode: chat`：`POST {baseUrl}/chat/completions`，图片走 `image_url` 的 data URL
- 取图：`candidates[].content.parts[].inlineData`；兼容中转把图塞进 `choices[0].message.images` 或 markdown data URL 的情况

## 错误映射

| 中转返回 | 插件给的话 |
|---|---|
| `model_not_found` / `无可用渠道` / `not enabled for this group` / 含「分组」 | 直接点明「分组不对」，并给出建 key 的路径与 `-th` 后缀规则 |
| 其它非 2xx | `HTTP <status> <statustext>：<body 前 1200 字>` |
| 连接失败 | 提示检查 `baseUrl` 协议与路径 |
| 返回里没有图 | 打印响应前 600–700 字，便于判断是不是模型只回文本 |

超时：默认 600s（改图实测 5–10 分钟，给足），`/models` 自检 60s。

## 出图落盘

- 默认目录：`config/state.outputDir`，否则 `<工作区>/images`
- 命名：`img-YYYYMMDD-HHMMSS-<4位随机>.<format>`；`n>1` 时加 `-1`、`-2` 后缀
- 工具返回 `{ provider, model, files[], seconds, report }`，`report` 里带「用 read_image 打开」的提示，省得 agent 忘记给用户看

## 自检

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
$env:DSH_HOME="$env:TEMP\dsh-image-smoke"
$env:DSH_WORKSPACE="$env:TEMP\dsh-image-smoke\work"
$env:QUEQIAO_KEY='sk-...'
& 'C:\Users\<你>\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' plugins\dsh-image-studio\tools\smoke.mjs
```

`SMOKE_SKIP=1` 只跑注册、设置落盘、/models 自检，不出图不花钱。smoke 用的是假 ctx（只实现 `tools.register`、`logger`、`on`），所以能脱离 DSH 验证 `apply()` 全链路。

清单类自检（不花钱、不联网）：

| 脚本 | 验什么 |
|---|---|
| `tools/test-panel.mjs` | 面板接口 26 项 + 本地假中转站（`/v1/models` 404 → `/models` 回退、多模型只下发第一个） |
| `tools/test-client.mjs` | 客户端只 require react、`main` + `sidebar.panellist` + 两个 `shell.overlay` 注册、**侧栏 id == main key**、主面板与出图表单/历史卡片/图片区/线路页渲染、`splitModels`/`bumpSize`/`highSpec` |
| `tools/test-manifest.mjs` | 插件页元数据 36 项：exports、locale meta、detail 文档、icon、profile 依赖与链接 |
| `tools/test-history-e2e.mjs` | 临时 `DSH_HOME` 真画一张，验历史落盘（`SMOKE_SKIP=1` 只验读写） |


## 可视化面板（client.js + HTTP 路由）

面板分两半：

**host 半边**（`src/index.js`）

- `export const inject = ['tools']`——**只能写成数组**（或 name→config 映射）。写成 `{ required: [...], optional: [...] }` 会被 cordis 当成两个叫 `required`/`optional` 的服务，插件永远等不到，于是工具和路由都不出现（客户端按钮却还在，因为 `dsh.client` 跟宿主无关——踩过这个坑）。
- webServer 是可选服务，所以不进 `inject`，而是 `ctx.inject(['webServer'], inner => mountPanel(inner))` 等它出现再挂；`mountPanel` 第一句用 `get('webServer', false)`（`strict=false`，避开“服务已提供但 fiber 还没 active”的窗口）。
- 前缀路由 `/_dsh-image-studio`，handler 是原生 `(req, res)`，最后 `return` 一个 promise，宿主可以等响应写完。
- 只服务 loopback：`req.socket.remoteAddress` 不是 `127.0.0.1` / `::1` / `::ffff:127.0.0.1` 一律 403。
- `GET /config` 返回 `publicState()`：key 只给 `hasKey` 与 `keyHint`（掩码），明文永不出门。
- `POST /pick-dir` 借宿主的目录选择器挑出图目录：`ctx.get('directoryPicker', false).capability()`，`kind === 'native'` 时调 `pick(signal)` 拿到绝对路径（取消返回空串）。客户端断开时 `res.on('close')` 会 abort，系统对话框跟着关掉。非桌面版（`browse`）或没有这个服务时回 501 和一句人话，让用户手填——不假装选好了。
- `GET /file?p=` 白名单三选一：本进程 `generated` 集合里的、`outputDir` 下的、工作区下的；其余 403。
- 面板与工具共用 `performGeneration()` / `patchSettings()`，所以两边行为一致。

**client 半边**（`client.js`，普通浏览器脚本）

```js
window.__ModuleLoader__.load({ id: 'dsh-image-studio', factory(require) { ... return { inject: ['slots'], apply(ctx) {} } } })
```

- 只 `require('react')`，不 require 任何 `@deepseek-ai/dsh-client-*`（那是最常见的白屏原因）。
- 三个槽（v1.4 起，跟「插件」「自动化任务」同一机制）：
  - `main`（keyed slot，key = `image-studio`）= 占住中间那一栏的主面板。`inject: () => ({ panelInfo: ctx.layout?.panelInfo })`——`panelInfo` 用来判断自己是不是当前选中的面板（`activePanelId === 'image-studio'`），切走时把瞬态（出图结果、放大、局部修改）清掉，下次进来是干净的。
  - `sidebar.panellist`（id = `image-studio`，**必须等于 `main` 的 key**：宿主把「侧栏按钮」和「主面板」按同一个 id 绑起来，`selectPanel(id)` 对没注册过的 id 直接抛错）：只交一个图标组件，按钮外壳、文字、选中态、以及「更多」菜单里的固定/取消固定都由宿主画（`label: () => '生图'`、`order: 40`）。
  - `shell.overlay` × 2（`image-studio-lightbox` 全屏放大、`image-studio-inpaint` 局部修改）——这两层要盖住整个框架，所以留在浮层，不进主面板。
  - 旧的 `sidebar.footer.action`（侧栏底部 🎨 按钮 + 整屏浮层）已删除。
  - `ctx.layout` 是宿主运行时本来就给的，不需要在 `dsh.client.inject` 里声明 `dsh-client-ui-layout`；`dsh-client-ui-sidebar` 同理（我们只是被它渲染，不 import 它）。
- 样式全部用 `.is-*` 前缀 + `--dsw-alias-*` token，`<style id="dsh-image-studio-style">` 由 `ctx.effect` 在卸载时移除。
- package.json 里必须同时有 `exports['./client']` 和 `dsh.client.platform: 'web'`，宿主才会把它编进浏览器的 combo 脚本。

三个离线自检（都不碰真实设置：没给 `DSH_HOME` 就自己 mkdtemp）：

| 脚本 | 验证什么 |
|---|---|
| `tools/smoke.mjs` | `apply()` 全链路 + 真出图（`SMOKE_SKIP=1` 跳过） |
| `tools/test-panel.mjs` | 路由注册、脱敏、改配置、403/404、线路增删、历史增删改清、删记录+图、非法尺寸 |
| `tools/test-client.mjs` | `__ModuleLoader__` 注册、`main`+`sidebar.panellist`+两个浮层、侧栏 id == main key、无非法 require、主面板与四个组件能渲染、pushSeed 生效、切走再回来瞬态已清 |
| `tools/test-history-e2e.mjs` | 临时家里真画一张 → 历史 `source`/`params`/`files` 记全（`SMOKE_SKIP=1` 只验读写） |

## 历史、自定义尺寸、线路增删（第二批需求）

**历史**（`src/history.js`，数据在 `$DSH_HOME/image-studio/history.json`）

- 只存元数据：`{ id, at, prompt, provider, model, shape, seconds, files[], params{size,quality,aspectRatio,imageSize,n,outputFormat,referenceImages}, source }`，`source` 是 `tool` 或 `panel`；图片本体留在出图目录，`MAX_ITEMS = 300` 封顶，新的在最前。
- `performGeneration()` 成功后 `appendHistory(...)`，失败只 `warn`——历史永远不挡住出图。
- `POST /history`：`{op:'clear'}` 清空；`{op:'edit', id, prompt}` 改提示词（`updateHistory()`）；`{id}` 删一条；`{id, withFile:true}` 先删记录再 `rm` 每张图（`removedFiles` 回报删了几个文件）。
- 面板「历史」页的「复用参数 / 拿这张改图」走 `pushSeed()`：把参数塞进模块级 `store.seed` 并 `seedSeq++`，`GeneratePane` 用 `useStoreValue(() => store.seedSeq)` 订阅后一次性回填（包括 `refs` = 该记录的图片路径，直接变成改图输入）。

**自定义尺寸**

- `size` 不再枚举：`SIZE_RE = /^(auto|\d{2,5}[x×]\d{2,5})$/i` 校验，`×`（全角乘号）和空格在 `performGeneration()` 里归一成 `x` 再发给中转站；面板是一个带 `<datalist>` 的文本框，预置档可点也可自己敲。

**线路增删**

- 加：`POST /config` 带一个不存在的 `provider` id 就新建一条（`kind`/`baseUrl`/`apiKey`/`defaultModel` 可一起给）；面板底部「+ 新增线路」就是它。- 删：`op: 'delete-provider'` → 从 `state.providers` 移除，并把 id 记进 `state.removedProviders`；`mergeProviders(base, state, removedProviders)` 每次合并出厂配置时都过滤掉这些 id，所以重启不会复活。同 id 再 `set` 一次会撤销墓碑。默认线路被删时顺手清掉 `defaultProvider`。

**获取模型**

- `POST /models`：body `{baseUrl, apiKey, kind, proxy?}`，或只给 `{provider: '<已存在的线路 id>'}`（key 从保存的配置 / 环境变量里取，面板卡片上「获取模型」就是这么用的；已存在线路的 `proxy` 也会自动复用）。
- 直接复用 `listModels()`：OpenAI 线路打 `<baseUrl>/models`，Gemini 线路（native）打 `<geminiRoot>/v1beta/models`，返回的 `id` 去掉 `models/` 前缀。
- 返回 `{ok, count, models: [{name, imageish}]}`，按「像不像生图模型」（`IMAGE_MODEL_RE = /image|banana|dall|gpt-image|flux|seedream|qwen-image|sora|imagen/i`）排在前面。实测 queqiao 的 GPT 分组返回 5 个：`gpt-image-2`、`gpt-image-2.5-flare/sunburst`、`gpt-image-2.6-flare/sunburst`。
- 面板勾选后即时把选中项用 `, ` 拼进「默认模型」输入框（模型字段本来就是自由文本，勾一个最省事；出图时按这个字段整串下发，所以要真出图就只留一个）。

## 在「插件」页里显示（第三批需求：说明 / 来源 / 版本 / 卸载）

DSH 的插件页不是一个「要插件自己注册」的界面，而是把 profile 的 **bundle 包**列出来，读包里的静态文件渲染。所以本插件没加一行代码，只补了三样东西：`locale/`、`docs/USAGE*.md`、profile 的 `dependencies` 记录。

读法（都在 `app.asar` 里，`read` 工具能读、`rg` 不能）：

| 内容 | 谁读 | 规则 |
|---|---|---|
| 标题 / 简介 / 图标 | `dsh-app-boot/src/package-meta.ts` 的 `readPluginMeta()` | `locale/en.json` 是基准：`dictionariesOf()` 先把 `locale/*.json` 全列一遍（文件名必须是语言 id，`en` 必须有，缺了整段 display text 退化到包名）；`meta.title` / `meta.description` 逐语言收集成 `{en, zh}`；`package.json` 的 `name`/`description` 只在没有 locale 时兜底。图标：`package.json` 的 `icon` 相对路径优先（必须 realpath 后仍在包内、≤256 KiB、svg/png/jpg/webp），否则找 `<包名>/icon` 这个 export |
| 详情正文（使用说明） | `dsh-plugin-detail/src/document.ts` 的 `readPackageDocument()` | 先看 `locale/<语言>.json` 的 `meta.detail`（语言链 `zh-CN → zh → en`，同目录也试 `zh-CN` 大写区号写法），值必须是包内相对的 `.md`/`.markdown`；没有 `meta.detail` 才退到 README（`README_NAMES = README.md / readme.md / Readme.md / README.markdown / README`，**不认 `README.zh.md`**，所以中文说明必须靠 `meta.detail` 指到 `docs/USAGE.zh.md`） |
| 版本 | `dsh-plugin-manager/src/index.ts` 的 `readBundles()` → `bundleManifest()` | 读包 `package.json` 的 `version`；读不到就整包标 `not-bundle` |
| 安装来源 `source` | 同上 | **只对「profile 声明了依赖」的包才有**：`owned = installed && !shipped`，而 `source = dependencySpec(name, recorded, profileDir)` —— 本地 `link:`/`file:` 会被 `resolve(profileDir, path)` 转成绝对路径，所以显示成 `link:D:\...\plugins\dsh-image-studio` |
| 可卸载 `removable` | 同上 | `owned || (enabled && !installed && !shipped)`，再被 `readOnlyReason`（自带的插件管理器本身是 `management-required`）挡一道 |
| 自检 | `tools/test-manifest.mjs` | 36 项：exports 从 profile 侧解析、locale meta、detail 文档存在、icon 大小/位置、profile 依赖与 `node_modules` 链接、bundle 是否被选中 |

两个必须守住的点（否则列表里能看到包名但点进去没内容、或者卸载按钮点了报错）：

1. `exports` 里放行 `"./locale/*.json"` 与 `"./icon"`，否则 `readPluginMeta()` 的 `resolvePluginResource('dsh-image-studio/locale/en.json')` 会 `ERR_PACKAGE_PATH_NOT_EXPORTED`，标题退化成包名；
2. profile `package.json` 的 `dependencies` 必须记一条 `"dsh-image-studio": "link:D:\\...\\plugins\\dsh-image-studio"`（`dsh.profile.bundles` 只决定「加载不加载」，`dependencies` 才决定「算不算已安装、有没有来源、能不能卸载」）。

卸载行为：`removeBundle()` → `pnpm remove` + 从 `dsh.profile.bundles` 摘掉这一行；插件自己的数据（`~/.dsh/image-studio/settings.json`、`history.json`、出图目录）不动，需要的话手删。

## 参考图路径核对（src/paths.js）

面板里手敲绝对路径最容易犯的错是**漏分隔符**：`D:\...\Downloads清新粉蓝系少女棚拍全身肖像.png`（目录 `Downloads` 和文件名粘在一起），报出来只有一句 `ENOENT: no such file or directory, open '...'`，用户完全看不出哪错了。

- `repairPath(input)`：先 `rootOf()` 认根（`D:\` / `\\host\share\` / `/`），从根往下逐段核对。某段 `join(cursor, seg)` 不存在时，把这段在每个位置切开试 `join(cursor, left)` 是不是**已存在的目录**：只有一个这样的切法才补分隔符（右半段当下一段继续核对，可能还漏一个）；有多个切法直接抛「路径拆不出唯一解释（候选：…）」，绝不瞎猜。`MAX_SEGMENT = 400` 只是防着超长字符串把循环跑飞。
- `nearMatches(target, limit = 5)`：文件确实不存在时，在 `dirname(target)` 里按「互相包含 > 公共前缀（≥3）」打分，给同目录相近文件名当候选。
- `resolveReadable(input, label)`：上面两个的组合，是读图前的唯一入口。修好了返回 `{path, notes}`；修不了抛 `参考图读不到：<路径>。同目录下相近的文件：…`（错误文案直接给用户看，所以是人话不是 ENOENT）。
- 接入点：`performGeneration()` 的 `referenceImages` 每条都过它，notes 汇总进返回值的 `texts`（面板结果卡片会显示），**历史记录里存的是修好后的路径**；`performInpaint()` 的 `source` 同样过它，notes 走返回值的 `notes` 字段。
- 面板：参考图输入框 `onBlur` → `GET /_dsh-image-studio/stat?p=`。`exists:false` 的行标红 + 给候选的「用这个」按钮（点了把那一行换成候选路径）；`exists:true && repaired:true` 的行提示「路径已自动补全：<最终路径>」。
- 自检：`tools/test-panel.mjs` 6 项（`/stat` 补分隔符、`/stat` 给候选、出图自动修好并真的打到 `/images/edits`、notes 回给用户、历史存修好的路径、真不存在时报人话且不含 ENOENT）；`tools/test-client.mjs` 4 项源码断言（`onBlur: checkRefs`、`/stat?p=`、`useCandidate`/`is-mini`、结果卡片渲染 `item.texts`）。

## 输出格式：默认 JPEG，但后缀永远跟字节（src/formats.js）

用户要「生成图片还是以 JPEG 为主」——照片类图 PNG 一张 1.9MB 上下，JPEG 几百 KB，看图、传图、存盘都省事。但线路那边有个坑：

- 实测 `gptzzz.ai` 的 `gpt-image-2`：请求里带 `output_format: "jpeg"`，**不报错也不 400**，`/images/generations` 和 `/images/edits` 都照样 200，可回来的字节还是 `89 50 4E 47`（PNG）。照请求的格式起名就会得到一堆后缀 `.jpeg`、内容 PNG 的文件——浏览器会 sniff 所以看着正常，任何按后缀办事的下游（看图软件、`file`、上传白名单、体积统计）都会踩空。

所以规则是：**线路说什么不算，字节说了算**。

- `sniffFormat(bytes)`：认 PNG / JPEG / GIF / WEBP / BMP 的魔数，认不出返回 `bin`。
- `normalizeFormat(value)`：`jpg`/`JPE`→`jpeg`，能吃掉开头的 `.`；`png`/`jpeg`/`webp` 之外返回 `null`，调用方直接抛「输出格式只认 png / jpeg / webp，收到的是 tiff」，不静默改成默认值。
- `settleFormat(bytes, wanted)`：字节 == 要的格式就原样返回；不一致且要的是 `jpeg` 时先试 `toJpeg()` 本地转码，转成功返回 `{bytes, format:'jpeg', note:'线路返回的是 png，已在本地转成 JPEG（质量 92，1.16 MB → 164 KB）'}`（体积变化写进提示，用户能直接看到省了多少）；转不动返回真实格式 + note「线路不认 output_format=jpeg（回来的还是 png），已按真实格式存成 .png；本机转码不可用：<codecStatus().why>」。
- `codecStatus()` → `{available, via, why}`：自检和排障用，`via` 是 `nativeImage`/`jimp`/空串。
- `toJpeg(bytes, quality = 92)`：三级编码器链，谁在用谁，全都没有返回 `null`（退回「按真实格式存」）。探测一次并缓存（失败也缓存）：
  1. `import('electron').nativeImage`；
  2. `createRequire(import.meta.url)('electron').nativeImage`；
  3. **jimp**（`package.json` 里声明的依赖，纯 JS 无原生二进制）：`Jimp.fromBuffer(buf)` → `image.getBuffer(JimpMime.jpeg, { quality })`，兼容 0.x 的 `Jimp.read` + `quality()` + `getBufferAsync`。
  实测 DSH 宿主里 1、2 都不通（`import('electron')` 拿到没有 `nativeImage` 的对象；`require('electron')` 报 `Cannot find module 'electron'`），所以实际走 jimp。jimp 1.6.1 实测（1254×1254 那张）：不传 quality 847 KB、`{quality:92}` 168 KB、75 是 87 KB —— **quality 必须显式传**，否则「转 JPEG」省不了多少。
- 透明像素：JPEG 没有 alpha，各家编码器对透明的处理不一致（jimp 直接压黑）。所以 `toJpeg` 先 `hasAlphaChannel()` → `flattenPng()` 压到白底再编码（局部重绘和出高清的中间步就是 RGBA PNG）。实测 8×8 测试图：透明角压出来 `fbfdfeff`（白），中心红块 `ef0304ff`。
- `extensionOf(format)`：`jpeg` 落 `.jpg`（Windows 预览和看图软件都熟）；`withExtension(target, format)` 只换尾巴，多张图先加 `-1/-2` 再换后缀。
- 落地：`performGeneration()` 里每张图先 `itemBytes()` 再 `settleFormat()`，**先定后缀再写盘**；note 去重后进返回值的 `texts`（面板结果卡片显示）；历史 `params.outputFormat` 记**真实格式**，跟请求不一致时另记 `requestedOutputFormat`。
- 局部重绘：中间步（`dsh-image-studio-step-*.png`）**必须 PNG**——反复改图不能叠加压缩噪声，遮罩本身也要 alpha；只有最后落地那一张走 `settleFormat()`。
- 自检：`tools/test-panel.mjs` 新增 6 项（不传格式时 body 带 `output_format=jpeg`；假线路回 PNG 时存成 `.png` 并给说明；历史记 `outputFormat=png` + `requestedOutputFormat=jpeg`；明确要 `png` 时存 `.png` 且不多嘴；`tiff` 直接报错；`normalizeFormat`/`sniffFormat`/`extensionOf`/`withExtension` 单测）；`tools/test-client.mjs` 新增 2 项（出图页有格式下拉且默认 `jpeg`、请求带 `body.outputFormat = format`）。

## 放大浮层：缩放比例 / 打开位置 / 下载（v1.5.6）

- **缩放比例**：`lightbox.value.zoom`（`'fit'` 或 25/50/100/150/200，`openLightbox` 默认 `'fit'`，`setLightboxZoom` 改，换图 `stepLightbox` 保留）。百分比按**原图像素**算：`LightboxLayer` 里 `onLoad` 记 `naturalWidth/Height`，非 fit 时给 img 内联 `width: natural.w * zoom / 100`（`maxWidth/maxHeight` 置 none）。fit 时维持原 CSS（`max-width:94vw;max-height:82vh;object-fit:contain`）。
- 放大后不裁顶：img 外面包一层 `.is-lightbox-stage`（`flex:1;min-height:0;display:flex;overflow:auto`），img 用 `margin:auto`——flex 居中 + overflow 滚动会把超出部分裁在起点侧，`margin:auto` 是标准解法。
- **按住拖动看图**：img `onPointerDown: startPan`——`event.target.closest('.is-lightbox-stage')` 拿舞台，`scrollWidth/Height <= clientWidth/Height`（没放大）直接不生效；按住后 `pointermove` 改 `stage.scrollLeft/scrollTop`（位移 = 按下点 − 当前点），移动 <4px 不算拖（不误伤点击）；`draggable:false` + `preventDefault` 挡浏览器原生拖图；拖动中 `stage.dataset.panning='1'` 换 `grabbing` 光标，非 fit 时 img 内联 `cursor:grab;touchAction:none`。松手若真拖过，置模块级 `panDragged`，根节点 `onClick` 见它置位就吞掉这一次点击（松手点常在图外，否则会误关浮层）。
- **打开位置**：宿主新增 `POST /reveal`（本机限定，在 `isLocalRequest` 之后）：`stat` 确认是文件后 `spawn('explorer.exe', ['/select,'+file], {detached,stdio:'ignore'}).unref()`——**explorer 成功也返回退出码 1，所以只点火不等退出**；darwin 用 `open -R`，Linux 退回 `xdg-open <所在目录>`。失败（400 缺参 / 404 文件不存在）挂在 `lightbox.value.error`，浮层底栏下面一行红字显示。
- **下载**：`<a class="is-btn" href=fileUrl(path) download=文件名>`——同源 `/file`，`download` 属性直接生效，不用宿主参与。
- 自检：`test-panel.mjs` 2 项（缺 path 400、不存在 404 且不去拉 explorer）；`test-client.mjs` 7 项（下拉/按 natural 算/舞台滚动/`/reveal`/`a[download]` 源码断言 + 功能：打开默认 fit、`setLightboxZoom(150)` 生效）。




