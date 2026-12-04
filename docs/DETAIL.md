# 实现细节

## 目录

```
dsh-image-studio/
├─ package.json          # icon / meta / dsh.bundle.patch
├─ cordis.patch.yml      # 出厂线路（三条）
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

## 历史页：点图放大 + 直出高清（high）

两点都在客户端，宿主不用改（复用现成的 `POST /generate`）。

**放大**：缩略图从 `<a target=_blank>` 改成 `<img className="is-thumb is-thumb-click" onClick>`，点开把 `preview = { src: fileUrl(path), path, prompt }` 塞进 state，面板里再叠一层 `.is-lightbox`（`position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.78)`），里面是 `.is-lightbox-img`（`max-width:94vw;max-height:82vh;object-fit:contain`）+ 底部 `.is-lightbox-bar` 显示完整路径和「关闭」。点背景任意处关闭，点按钮时 `event.stopPropagation()` 免得连带触发背景关闭。图源仍走 `/_dsh-image-studio/file?p=…`，所以权限还是那套白名单。

**直出高清**：`highSpec(record, providers)` 从历史记录拼参数——

| 线路类型 | 发出去的东西 |
|---|---|
| OpenAI / images | `{prompt, provider, model, n:1, quality:'high', size: bumpSize(记录尺寸)}` |
| Gemini | `{prompt, provider, model, n:1, aspectRatio: 记录里的比例, imageSize:'4K'}`（Gemini 没有 quality 概念） |

`bumpSize(size)`：`1024x1024 → 2048x2048`，`1024×1536 → 2048x3072`（认全角乘号），任一边已经 ≥2048 就原样不动，放大值封顶 4096，`auto` 之类非标准值原样返回。点按钮期间按钮文案变「高清出图中…」，成功后 `toast` 显示新落盘路径并 `load()` 刷新列表（新记录排最前）。

自检：`tools/test-client.mjs` 断言 `bumpSize` 五组取值（翻倍 / 全角 / 已够大 / 封顶 / 非标准）、`highSpec` 对 OpenAI 线路给 `quality:'high'`+`2048x2048`+保留提示词线路模型、对 Gemini 线路给 `imageSize:'4K'` 且不塞 `quality`/`size`，并静态检查源码里存在 `is-thumb-click` / `is-lightbox`。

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
  1. `setModel(splitModels(current.defaultModel)[0] ?? '')` —— 自动落到这条线路的第一个默认模型；
  2. `setManualModel(列表为空)` —— 线路压根没默认模型时才直接给输入框。
- 渲染规则：`modelOptions = splitModels(current.defaultModel)`；`modelValue = model || modelOptions[0]`；`showSelect = !manualModel && modelOptions.length > 0 && (model === '' || modelOptions.includes(model))`。`showSelect` 为真 → `<select>`（选项就是那几个模型）；否则 → `<input>`，用户可敲任意模型名。
- 布局：标签单独一行，控件行是 `.is-inline`（`select/input` 撑满 + 右侧 `.is-link` 小按钮「手动输入 / 用下拉」），避免长标签把下拉挤成半截。
- 历史页「复用参数」推回来的 `seed.model` 若不在该线路候选里，会自动切到手动输入模式，不会把用户的模型名吞掉。
- 宿主端同一规则：`performGeneration` 里 `splitModels(params.model || provider.defaultModel)[0]` —— 用户在对话里不传 `model` 时，也只发线路默认模型的第一项，不会把逗号串整条发给中转站。
- 自检：`tools/test-client.mjs` 里有 `splitModels` 中英文分隔符断言、多模型线路出 `<select>`、候选数与线路勾选数一致（2 个 / 3 个各测一次）、默认选中第一个、有「手动输入」按钮、单模型线路也走下拉、无默认模型时退回输入框、`store.models` 不存在（确认已不缓存中转站全量模型）；`tools/test-panel.mjs` 用本地假中转站断言「多模型默认串只发第一个模型」。

## 传输层为什么不用 fetch（`src/transport.js`）

DSH 跑在 Electron 里，主进程的全局 `fetch` 是 Chromium 网络栈，会吃系统/环境代理。这台机器上 `HTTP_PROXY=http://127.0.0.1:10809`，实测：

| 目标 | 走代理（curl -x） | 直连（curl --noproxy） |
|---|---|---|
| `https://queqiaoapi.com/v1/models` | 200 | 200 |
| `https://cc.nexapi.tech/v1/models` | `Failed to connect ... over proxy` | **200**（`{"data":[{"id":"gpt-image-2"}]}`） |

代理规则对第二个中转站失效，于是插件里 `fetch failed`，用户看到「连不上」，但网络本身没问题。现在改成：

- `requestBuffer(url, { method, headers, body, timeoutMs, signal, maxRedirects })` —— `node:https`/`node:http` 直发，`agent: false`（每请求新建连接，不被任何 agent/代理接管），超时用 `setTimeout + req.destroy`，取消用 `signal.addEventListener('abort')`，3xx 自动跟（最多 5 跳，且降级成 GET）。
- `buildMultipart(fields, files)` —— 自己拼 `multipart/form-data`（boundary + Buffer 拼装），不依赖全局 `FormData`/`Blob`，所以 `edits` 重试时可以重新拼 Body。
- `describeNetworkError(error)` —— 把 `ENOTFOUND`（域名解析失败）、`ECONNREFUSED`（对方拒连）、`ECONNRESET`、超时、TLS/证书 翻成人话，拼进错误信息。
- 用到的地方：`callJson()`（所有 API 请求）、`writeItem()`（中转返回 `url` 时下载图片）。
- 副作用：**不再受代理影响**，同一台机器上代理开关、规则变化都不会再让插件忽好忽坏；代价是不跟随系统代理，若哪天要访问必须走代理的地址，得手动在 `transport.js` 里加 `http.Agent({ proxy })` 之类的支持。


## 为什么设置不写在 cordis.patch.yml

改 patch 会让 cordis 重新 apply 插件，正在跑的请求直接断。所以运行期设置单独落一份 JSON：

- 出厂值：`cordis.patch.yml` → `config.providers`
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

- 文生图：`POST {baseUrl}/images/generations`，JSON `{ model, prompt, n, size, quality, output_format? }`，`Authorization: Bearer <key>`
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
| `tools/test-client.mjs` | 客户端只 require react、两个槽注册、三个页签渲染、`splitModels`/`bumpSize`/`highSpec` |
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
- `GET /file?p=` 白名单三选一：本进程 `generated` 集合里的、`outputDir` 下的、工作区下的；其余 403。
- 面板与工具共用 `performGeneration()` / `patchSettings()`，所以两边行为一致。

**client 半边**（`client.js`，普通浏览器脚本）

```js
window.__ModuleLoader__.load({ id: 'dsh-image-studio', factory(require) { ... return { inject: ['slots'], apply(ctx) {} } } })
```

- 只 `require('react')`，不 require 任何 `@deepseek-ai/dsh-client-*`（那是最常见的白屏原因）。
- 两个槽：`sidebar.footer.action`（侧栏底部 🎨 按钮，`order: 30`，`label: () => '生图'`）与 `shell.overlay`（整屏浮层）。
- 样式全部用 `.is-*` 前缀 + `--dsw-alias-*` token，`<style id="dsh-image-studio-style">` 由 `ctx.effect` 在卸载时移除。
- package.json 里必须同时有 `exports['./client']` 和 `dsh.client.platform: 'web'`，宿主才会把它编进浏览器的 combo 脚本。

三个离线自检（都不碰真实设置：没给 `DSH_HOME` 就自己 mkdtemp）：

| 脚本 | 验证什么 |
|---|---|
| `tools/smoke.mjs` | `apply()` 全链路 + 真出图（`SMOKE_SKIP=1` 跳过） |
| `tools/test-panel.mjs` | 路由注册、脱敏、改配置、403/404、线路增删、历史增删改清、删记录+图、非法尺寸 |
| `tools/test-client.mjs` | `__ModuleLoader__` 注册、两个槽、无非法 require、面板与三个页签能渲染、pushSeed 生效 |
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

- `POST /models`：body `{baseUrl, apiKey, kind}`，或只给 `{provider: '<已存在的线路 id>'}`（key 从保存的配置 / 环境变量里取，面板卡片上「获取模型」就是这么用的）。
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



