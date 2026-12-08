# dsh-image-studio · 生图工作台

在 DeepSeek Harness 里直接画图：**GPT-image 系列**（`/images/generations` + `/images/edits`）和 **Gemini Nano Banana**（`generateContent`）两套协议装进同一个插件，换中转站、换 key、换默认模型都在对话里改，改完立即生效。

> 文档以中文为主。English readers: see [`docs/USAGE.md`](docs/USAGE.md) (usage) and [`docs/DETAIL.md`](docs/DETAIL.md) (internals).

- 文生图：一句话直接出图。
- 改图：给参考图就走 edits 接口，保脸、保构图、换衣服换背景。
- 局部修改：历史里点开大图 →「局部修改」→ 在图上拖出要改的地方，每块写一句提示词（头发、衣服、脸型都行），结果挂在原图右边。
- 尺寸随便写：`size` 填 `宽x高` 就行（`1024x1024`、`1280x720`、`2048x1152`…），不限于预置档。
- 换线路：`image_config` 一条命令切中转站 / 切 key / 切默认模型，不用重启；线路也能随便加、随便删。
- 历史：每张图都记进 `$DSH_HOME/image-studio/history.json`，面板里能放大看、出高清版（拿这张图当参考图，结果并排放在原图右边）、复用参数、拿去改图、改提示词、删记录（可连图一起删）。
- 落地：图片写进工作区，返回绝对路径，agent 用 `read_image` 打开给你看。
- 可视化：侧栏「生图」入口开面板（左栏菜单 + 右栏图片区），不写参数也能出图、看历史、管线路（见第七节）。

---

## 一、安装

### 方式 A：在 DSH 里点「添加插件」（推荐，不用碰命令行）

侧栏 **插件 → 添加插件**，在输入框里直接填下面三种之一就能装，装完「已安装」里会出现这个包：

| 输入 | 例子 | 前提 |
|---|---|---|
| **包名** | `dsh-image-studio` | 这个包**没有发布到 npm**，直接填包名会报 not-found；只有发布过的包才用这种 |
| **GitHub 仓库地址** | `https://github.com/szye2005/dsh-image-studio` | 本机要装 **git**：DSH 装之前先跑一次 `git ls-remote` 探活，pnpm 取 git 依赖也要 git |
| **本地目录路径** | `D:\plugins\dsh-image-studio` | 目录里要有本包（`package.json` 带 `dsh.bundle.patch`） |

装了 git 之后想让它更好认，可以用 `github:szye2005/dsh-image-studio`（pnpm 的 git 简写，效果一样）。

装完照例**重启 DSH**（插件源码是启动时加载的；之后改代码也要重启）。重启后对话里会出现两个工具：`image_generate`、`image_config`。

> 从 GitHub 装的是仓库里的上游版本；如果你在本地目录里改过代码（比如打了补丁），要么继续用方式 A 的「本地目录路径」，要么先把改动推上去再装。

### 方式 B：手动挂载（离线／不想让 DSH 碰 pnpm 时）

先把仓库放到本机某个目录（后面叫 `<插件目录>`），例如：

```powershell
git clone https://github.com/szye2005/dsh-image-studio.git D:\plugins\dsh-image-studio
```

然后装进 profile 三步（已经装好的机器可以跳过）：

```powershell
# 1) 把包挂进 profile 的 node_modules（junction，不用装依赖，也不用改 DSH 本体）
cmd /c mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-image-studio" "D:\plugins\dsh-image-studio"

# 2) profile 的 package.json 里登记依赖（这一条决定「安装来源」能不能显示、能不能一键卸载）
#    dependencies: { "dsh-image-studio": "link:D:\\plugins\\dsh-image-studio" }

# 3) 同一个 package.json 的 dsh.profile.bundles 数组里加 "dsh-image-studio"
```

> profile 目录在 `%USERPROFILE%\.dsh\profiles\<profile 名>`，桌面版默认是 `desktop`。

### 装好之后

DSH 侧栏的「插件」页里能找到它——点进去就是本文档（`docs/USAGE.zh.md`）、安装来源（`link:D:\...` 或 `github:...`）、版本号，右上角还能直接卸载（卸载只删依赖与行，不动 `~/.dsh/image-studio/` 里的设置与历史）。

## 二、配置中转站和 key

三种方式，任选：

1. **让 agent 存**（推荐，跨重启保留）：

   ```
   image_config action=set provider=my-relay apiKey=sk-xxxx baseUrl=https://你的中转/v1 defaultModel=gpt-image-2.6-flare
   ```

   写进 `%USERPROFILE%\.dsh\image-studio\settings.json`，立刻生效。

2. **面板里填**：侧栏「生图」→ 左栏「线路」→ 粘 key → 保存（见第七节）。

3. **环境变量**：设 `QUEQIAO_KEY=sk-xxxx` 再重启 DSH。

出厂**不带线路、也不带默认模型**（`cordis.patch.yml` 里 `providers: []`），装完先加一条才能出图。`set` 碰到不存在的 id 就是新建一条，所以「加线路」和「改线路」是同一条命令：

| 要填什么 | 说明 |
|---|---|
| `provider` | 线路 id，自己起（`my-relay`、`my-gemini`…） |
| `baseUrl` | 中转站地址，带不带 `/v1` 都认 |
| `apiKey` | 该中转站「生图分组」的 key；分组不对会报 `Image generation is not enabled for this group` |
| `defaultModel` | 默认模型，可以逗号拼多个（面板下拉只列这几个） |

面板里对应「线路」页底部的「+ 新增线路」：填 baseUrl + key →「获取模型」勾一个 → 保存。

换中转站只改 baseUrl：

```
image_config action=set provider=my-relay baseUrl=https://另一个中转/v1 apiKey=sk-yyyy
```

**baseUrl 带不带 `/v1` 都行**：写 `https://你的中转` 会自动补 `/v1` 再试，404 就退回原样再试一次；写 `https://你的中转/v1`、`https://你的中转/openai/v1`（末段是版本号）则原样使用，尾部多余斜杠会被吃掉。Gemini 线路反过来，`/v1`、`/v1beta` 都会被剥掉再拼 `/v1beta/models/X:generateContent`。

看当前配置：`image_config action=show`；测通不通：`image_config action=test provider=my-relay`。

## 三、怎么画

```
# 文生图
image_generate prompt="一只戴红围巾的柴犬，扁平插画风，米白背景" quality=low size=1024x1024

# 改图（保脸换装）：referenceImages 给原图绝对路径
image_generate prompt="换成黑色缎面吊带 + 白色毛绒外套，脸和发型不要变" referenceImages=["D:\...\ref.png"] quality=high

# Nano Banana（比例 + 分辨率档，图里能写中文）
image_generate provider=my-gemini prompt="水彩橘猫，图里写「午睡」" aspectRatio=16:9 imageSize=2K
```

出图会存到工作区 `images/`（或你 `outputDir` 指定的地方），文件名 `img-YYYYMMDD-HHMMSS-<4位>.<fmt>`，返回值里有 `files` 绝对路径和耗时 `seconds`。

## 四、参数速查

| 参数 | 说明 |
|---|---|
| `prompt` | 必填。中文就行，模型都吃中文 |
| `provider` | 线路 id，不填走默认线路 |
| `model` | 覆盖线路默认模型 |
| `size` | 自定义 `宽x高`，如 `1024x1024` / `1280x720` / `1536x1024` / `2048x2048` / `auto`，GPT 线路用 |
| `quality` | `low` / `medium` / `high` / `auto`，GPT 线路用，直接影响价格 |
| `aspectRatio` | `1:1` `16:9` `9:16` `4:3` …，Gemini 线路用 |
| `imageSize` | `1K` / `2K` / `4K`，Gemini 线路用，同价 |
| `n` | 张数（1–4），按张线性涨价 |
| `referenceImages` | 参考图绝对路径数组，给 1 张就自动走改图 |
| `outputDir` | 临时改落盘目录 |
| `outputFormat` | `jpeg`（默认，落 `.jpg`）/ `png` / `webp`。**后缀永远跟真实字节走**：线路不认这个参数时，插件在本地把 PNG 压成 JPEG（jimp，质量 92）再落地；本地转不动才按真实格式存（多半还是 `.png`）并在结果里说明，不会给假扩展名 |
| `timeoutMs` | 默认 600000，改图慢，别往下调 |

## 五、模型怎么选

| 模型 | 协议 / 分组 | 适合 | 备注 |
|---|---|---|---|
| `gpt-image-2.6-flare` | OpenAI images（按 token 分组） | 通用、快、便宜 | 拿它当默认最稳 |
| `gpt-image-2.6-sunburst` | OpenAI images（按 token 分组） | 人像保脸、细节多 | 改图首选 |
| `gpt-image-2` | OpenAI images（按 token 分组） | 最便宜的老版本 | 便宜但风格旧 |
| `gpt-image-2.6-flare-th` 等带 `-th` | OpenAI images（按次分组） | 按次计费，1K 约 ¥0.08/张 | 只有 generations，没有 edits |
| `gemini-3-pro-image` | Gemini native | 中文文字渲染、4K、同价高分辨率 | 就是 Nano Banana Pro |
| `gemini-nano-banana-2.1` | Gemini native | 便宜的 Nano Banana | 约 ¥0.12/张 |

模型名以你自己中转站 `/models` 返回的为准——面板「获取模型」拉一把就知道（带 ● 的是看着能生图的）。

## 六、怎么生图便宜

1. **草稿全用 `quality=low`**：1024² 约 ¥0.05/张，比 medium（约 ¥0.39）省 8 倍。构图对了再 `high` 出定稿。
2. **要反复试就换按次线路**：另建一条按次计费的线路（模型名带 `-th`），出图时 `provider=` 指过去，¥0.08/张封顶，不按 token 跳。
3. **Gemini 同价拿高分辨率**：`1K`/`2K`/`4K` 一个价，别在 1K 上纠结，直接 `imageSize=2K`。
4. **别用 `n>1` 抽卡**：抽卡成本是线性的，先 low 出一张，看方向对不对。
5. **改图比重新生成便宜**：改图只改局部，比让模型整张重画省 token 也可控；但改图很慢（low + 1024 实测约 7 分钟），提前排好队。
6. **prompt 一次写全**：尺寸、风格、光线、构图、禁止项一次说清，少一次重抽就是省一张的钱。
7. **多人像/商品图固定一套提示词模板**：批量套用，减少废片率。
8. **「出高清版」只在定稿时按**：它拿这张图当参考图走改图接口，再把 quality 抬到 high、尺寸翻倍（Gemini 换 4K），按 token 计费比 low+1024² 贵一个量级（medium≈¥0.39/张，high 更高）；先用 low 挑构图，最后再点一次高清。结果挂在**右栏大图下方的同组缩略条**里（原图右边、带「高清版」角标），原图和原记录都不动。
9. **默认存 JPEG 省的是磁盘和传输，不是模型账单**：按 token 计费的线路，价格跟文件大小无关，所以转 JPEG 不会让这张图变便宜；省下来的是硬盘和传图的时间。实测 1254×1254 一张：PNG 1.16 MB → JPEG（质量 92）164 KB，约 1/7；质量 75 是 87 KB。要留档、要接着反复改图，就显式 `fmt=png`（反复有损压缩会叠噪声）。

## 七、可视化面板（侧栏那个「生图」）

装好并**重启 DSH** 之后，左侧栏会多出一个 **生图** 入口——跟「插件」「自动化任务」同一排，可以在「更多」菜单里固定/取消固定。点它占住中间那一栏：**左边是菜单（出图 / 历史 / 线路）加选中项的内容，右边是图片区**，不用再让 agent 敲参数：

| 左栏菜单 | 干什么 |
|---|---|
| **出图** | 填提示词、选线路和模型、尺寸框可以**直接填 `宽x高`**（下面有预置档可以点）、挑质量（Gemini 线路自动换成「比例 + 1K/2K/4K」档）、**格式**（默认 `jpeg` 落 `.jpg`；线路不认这个参数时按真实字节存成 `.png` 并在结果卡片上说明）、可填参考图绝对路径做改图，点「出图」直接看结果缩略图和落盘绝对路径。**模型框跟线路联动**：换线路自动切到这条线路的默认模型；线路里勾了几个，这里就**只有那几个**候选（下拉里不会冒出中转站的全量模型；从历史带回来的模型不在清单里时，会作为临时选项出现在下拉里）。线路一个模型都没配才退回自由输入。**参考图路径打错（最常见是漏了目录后面那个 `\`）会在输入框失焦时标红**，给出同目录相近文件名的「用这个」按钮；就算没点，出图时宿主也会自己把分隔符补上（结果卡片上会写「路径里少了一个分隔符，已按 … 往下找」）。**出图结果不在左栏，直接显示在右栏**：一次 n 张就排成网格，点其中一张变成右栏大图 |
| **历史** | 每条是一张卡片（缩略图 + 提示词 + 线路/模型/尺寸/耗时），**点卡片把这张图送到右栏大图**；大图下面那条缩略条就是这一组——原图加上它的「高清版」/「局部改」衍生图，带角标，点缩略图切换。点大图或按「放大」进全屏浮层（点背景/Esc 退出，不跳新标签；**同一条记录有多张图时，浮层里能点「‹ 上一张 / 下一张 ›」或按 ← → 左右切换**）。右栏大图上有 **局部修改**（在大图上拖出要改的区域，一块一句提示词，比如「头发改成银灰色短发」「外套换成黑色缎面」；宿主按原图尺寸造遮罩、逐块重绘，结果作为**「局部改」衍生图挂在原图右边**，原图不动）、**出高清版**（拿这张图当参考图走改图；**点之前先扫一遍所有线路的模型，名字带 2K/4K 的、或者 Gemini/Nano Banana 这类能出大图的会自动换过去，扫不到才用原线路**；quality 抬到 high、尺寸从真实像素翻倍封顶 4096，Gemini 线路换 4K 档；结果挂在**右栏大图下方的同组缩略条**里，就在原图右边、带「高清版」角标，不新增记录也不覆盖原图）、**复用参数**（推回左栏出图表单）、**拿这张改图**（自动把它填成参考图）、**复制路径**；卡片上还有 **改提示词**、**删记录**、**删记录+图**（连磁盘文件一起删），列表顶上「清空」一次清完（只清记录，不删图） |
| **线路** | 选中它之后**右栏整块变成线路页**（左栏还是菜单）：每条线路的 baseUrl / 协议 / 默认模型 / key 都能改（key 输入框留空 = 不改），带「保存」「测连通」「删除线路」；**「获取模型」**用当前 baseUrl + key 拉一份模型清单，勾哪个就把名字写进「默认模型」（可勾多个，会自动用逗号拼起来；带 ● 的是看着能生图的）；底部「+ 新增线路」自己填 baseUrl + key + 获取模型勾一个，就能加一条任意中转站；顶部还有默认线路、出图目录（旁边的「选择…」直接开系统的文件夹选择框挑目录，选完记得点「保存」）、设置文件位置 |
> 删掉的线路会记进 `removedProviders`，重启不会自己复活；想加回来就用「+ 新增线路」写同一个 id（同 id 再 `set` 一次会撤销那条墓碑）。

> 左栏菜单只有三项，**看图全在右栏**：大图 + 下面那条同组缩略条（原图和它的高清版/局部改衍生图）+ 本次出图网格，顶部一排按钮（放大 / 复制路径 / 局部修改 / 出高清版 / 复用参数 / 拿这张改图）。窗口窄（中栏 < ~700px）时两栏自动改成上下堆叠——宿主把中栏最小宽度卡在 400px，两栏并排画不下就换行。

> **想边看会话边出图**：侧栏底部还有个 🎨 小按钮，把整个工作室开在**浮层**里（Esc / 点外面 / 点「收起」就回去，会话留在背后不会被换掉）。浮层和主面板共用同一份状态，浮层里出的图、选中的图，主面板那边也看得见。

面板背后是本机 HTTP 接口，只有 127.0.0.1 能访问（外网地址一律 403）：

```
GET  /_dsh-image-studio/config            读线路配置（key 只回掩码和“有没有”）
POST /_dsh-image-studio/config            改配置，字段同 image_config 的 set；op=delete-provider 删线路
GET  /_dsh-image-studio/test?provider=    列该线路可用模型
POST /_dsh-image-studio/models            拿一份模型清单：{baseUrl, apiKey, kind}（已存在的线路也可以只给 {provider} 复用保存的 key）
POST /_dsh-image-studio/generate          出图，body 同 image_generate 的参数（会自动记进历史）
POST /_dsh-image-studio/inpaint           局部修改：{source, originId, provider, model, quality, regions:[{x,y,w,h,prompt}]}
                                          坐标按原图像素；逐块建遮罩重绘，结果作为「局部改」衍生图挂回 originId
POST /_dsh-image-studio/pick-dir          打开系统文件夹选择框（桌面版本机），返回 {path}；没有原生选择器时 501
GET  /_dsh-image-studio/history           读历史记录
POST /_dsh-image-studio/history           {op:"clear"} 清空；{op:"edit",id,prompt} 改提示词；{id} 删一条；{id,withFile:true} 连图一起删
GET  /_dsh-image-studio/file?p=<绝对路径>  回显图片（只放行工作区、出图目录和本进程刚生成的图）
GET  /_dsh-image-studio/stat?p=<绝对路径>  检查参考图路径：漏了分隔符会修好并回修好的路径；不存在时回同目录候选文件名
```

面板和 agent 工具共用同一份设置文件 `$DSH_HOME/image-studio/settings.json`：面板里改完，agent 下一次 `image_generate` 立刻按新配置走；反过来 agent 用 `image_config action=set` 改的，刷新面板就能看到。

> 面板是 Web 客户端插件（`client.js`），改完要重启 DSH 才生效；在源码仓里跑 `pnpm run dev:web` 才有热替换。

## 七点五、在「插件」页里长什么样

DSH 侧栏的「插件」页会把本插件当成一个 **bundle（包）** 列在已安装里，点进去看到的东西全部来自包里的静态文件，不需要额外写界面：

| 显示 | 来源 |
|---|---|
| 图标 | `package.json` 的 `icon: "assets/icon.svg"`（相对路径、必须留在包内、≤256 KiB，支持 svg/png/jpg/webp） |
| 标题 / 一句话简介 | `locale/zh.json`、`locale/en.json` 里的 `meta.title` / `meta.description`（缺了会退回包名与 `description`，所以两个文件都要有 `en.json` 做基准） |
| 使用说明（详情页正文） | `locale/<语言>.json` 的 `meta.detail` 指向的 Markdown：中文 → `docs/USAGE.zh.md`，英文 → `docs/USAGE.md`；不写 `meta.detail` 就退回包根的 `README.md` |
| 版本 | `package.json` 的 `version` |
| 安装来源 | profile `package.json` 的 `dependencies` 里记的 spec（本地装的会显示成 `link:D:\...`）；**没有这条依赖就只有「行」没有「来源」，卸载按钮也按不到 pnpm** |
| 卸载 | 有依赖记录且不是 DSH 自带包 → 可卸载（跑 `pnpm remove` 再删 `dsh.profile.bundles` 里的行）；出厂可选包与安装目录自带的包不可卸载 |

两个硬条件：`exports` 必须放行 `./locale/*.json`、`./icon`（否则读不到标题与图），`dsh.bundle.patch` 必须指向真实的 `cordis.patch.yml`（否则整包被当成「不是 bundle」）。这三件事由 `tools/test-manifest.mjs` 一次验完（36 项）：

## 八、踩坑记录

- **请求 `output_format=jpeg`，回来的还是 PNG 字节**（实测 `gptzzz.ai` 的 `gpt-image-2`：不报错、不 400，但字节还是 `89 50 4E 47`）。所以插件不看线路说什么，只看字节：能本地转就转成真 JPEG，转不动就按真实格式存成 `.png` 并告诉你「线路不认 output_format」。别信后缀，信文件头四个字节。
- **DSH 宿主里拿不到 Electron 的 `nativeImage`**：插件代码里 `import('electron')` 解析到一个没有 `nativeImage` 的东西，`require('electron')` 直接 `Cannot find module 'electron'`（实测 1.3.1 的提示原文就是这么写的）。所以本地转码走 **jimp**（纯 JS，跟着包一起装，没有原生二进制）：`Jimp.fromBuffer(buf)` → `image.getBuffer(JimpMime.jpeg, { quality: 92 })`。注意 jimp 1.x 没有 0.x 的 `getBufferAsync`/`quality()`，而且**不传 quality 默认压得很大**（同一张 847 KB，传 92 只有 168 KB）。
- **`ENOENT: no such file or directory, open 'D:\...\Downloads清新粉蓝系少女.png'`**：目录和文件名之间漏了 `\`（`Downloads` + `清新….png` 粘在一起）。参考图和局部修改的源图现在都先过 `src/paths.js`：从根往下逐段核对，**只在唯一能解释的位置**补分隔符（补上会在结果里说明），拆法不唯一就报歧义、绝不瞎猜；补完还是不存在就报「参考图读不到：<路径>。同目录下相近的文件：…」而不是甩 ENOENT。面板输入框失焦也会走 `GET /stat` 提前标红并给候选。
- **`fetch failed` / 「连不上」但 curl 能通**：DSH 在 Electron 里，主进程 `fetch` 走 Chromium 网络栈会吃系统/环境代理（本机 `HTTP_PROXY=127.0.0.1:10809` 对部分中转站规则失效）。插件现在用 `src/transport.js` 的 `node:http(s)` 直连（`agent:false`），不再受代理影响；报错里也会写「插件是直连，不走系统代理」。
- **`Image generation is not enabled for this group` / `分组 xxx 下模型 yyy 无可用渠道`**：key 建错了分组，不是插件问题。去中转站控制台新建 key 时把分组选成「GPT 生图」/「Gemini 生图」（按次计费的模型名还要带 `-th`）。
- **「改提示词」点保存后记录没了？**（0.1.x 的 bug，已修）客户端漏发 `op:'edit'`，宿主把这只请求当成「删记录」执行了。现在客户端一定带 `op:'edit'`，宿主也做了兜底：`POST /history` 只要带了 `prompt` 字段就按改提示词处理，不再默认当删除。已经丢掉的记录找不回来，但如果图片还在磁盘上，可以用 `tools/rebuild-history.mjs` 从图重建记录：
  ```
  ELECTRON_RUN_AS_NODE=1 node tools/rebuild-history.mjs --dry      # 先看会补多少
  ELECTRON_RUN_AS_NODE=1 node tools/rebuild-history.mjs            # 真的补进历史
  ELECTRON_RUN_AS_NODE=1 node tools/rebuild-history.mjs D:\pics\out # 指定别的出图目录
  ```
  重建的记录提示词是 `(重建：原提示词已丢失)`，图、路径、时间都是真的。
- `input_fidelity` 参数中转站不支持，会直接 `Unknown parameter`。保脸靠 `sunburst` + 提示词「不变清单」。
- `edits` 接口只认 multipart；参考图超过 1 张时字段名是 `image[]`。
- 中转返回 503 `model_not_found` 见于 **Gemini 模型打到 GPT 分组**：换 Gemini 分组的 key。
- 出图很慢时（改图 5–10 分钟），别以为挂了，`image_generate` 的超时给到 10 分钟。
- 离线自检：`tools/smoke.mjs`（真出图，`SMOKE_SKIP=1` 只跑配置）、`tools/test-panel.mjs`（面板接口 26 项，含本地假中转站验证「不带 /v1 自动回退」）、`tools/test-client.mjs`（客户端槽注册——`main` 主面板 + `sidebar.panellist` 侧栏入口 + 两个浮层，以及主面板与出图表单/历史卡片/图片区/线路页的渲染）、`tools/test-history-e2e.mjs`（临时家里真画一张，验证历史记录，`SMOKE_SKIP=1` 只验历史读写）。自检会自己造临时 `DSH_HOME`，不会动你的真实设置。

排障细节见 [docs/DETAIL.md](docs/DETAIL.md)。
