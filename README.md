<p align="center"><img src="assets/icon.svg" alt="dsh-image-studio" width="140"></p>

# dsh-image-studio

中文 · [使用说明](docs/USAGE.zh.md) · [English guide](docs/USAGE.md) · [内部机制与排障](docs/DETAIL.md)

![版本](https://img.shields.io/badge/版本-v1.4.0-blue) ![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-4D6BFE) ![许可](https://img.shields.io/badge/许可-MIT-green)

dsh-image-studio 是给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（简称 DSH）写的开源生图插件：把 **GPT-image 系列**（`/images/generations` + `/images/edits`）和 **Gemini Nano Banana**（`generateContent`）两套协议装进同一个插件，中转站、key、默认模型都能在对话里改，也能在侧栏面板里点，改完立即生效。

装完你会得到两个工具——`image_generate`（出图）与 `image_config`（换线路 / 换 key / 换默认模型）——和左侧栏一个 **生图** 入口。出厂**不带任何线路**，先加一条才能出图。

## 安装

**在 DSH 里点「添加插件」（推荐，不用碰命令行）**

侧栏 **插件 → 添加插件**，输入框里填下面三种之一就能装：

| 输入 | 例子 | 前提 |
|---|---|---|
| **包名** | `dsh-image-studio` | 这个包**没有发布到 npm**，直接填包名会报 not-found；只有发布过的包才用这种 |
| **GitHub 仓库地址** | `https://github.com/szye2005/dsh-image-studio` | 本机要装 **git**：DSH 装之前先跑一次 `git ls-remote` 探活，pnpm 取 git 依赖也要 git |
| **本地目录路径** | `D:\plugins\dsh-image-studio` | 目录里要有本包（`package.json` 带 `dsh.bundle.patch`） |

装了 git 之后想让它更好认，可以用 `github:szye2005/dsh-image-studio`（pnpm 的 git 简写，效果一样）。

**手动挂载（离线／不想让 DSH 碰 pnpm 时）**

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
>
> `link:` 协议**不会替你装依赖**。要用「默认存 JPEG」的本地转码，得在插件目录里补一次 `pnpm install --prod --ignore-scripts`（jimp 是纯 JS，没有原生二进制）。

**装好之后**

照例**重启 DSH**（插件源码是启动时加载的，之后改代码也要重启）。重启后对话里出现 `image_generate`、`image_config`，左侧栏多出一个 **生图** 入口。

DSH 的「插件」页里能找到它——点进去就是使用说明（`docs/USAGE.zh.md`）、安装来源（`link:D:\...` 或 `github:...`）、版本号，右上角可以直接卸载（卸载只删依赖与行，不动 `~/.dsh/image-studio/` 里的设置与历史）。

## 配置

三种方式，任选其一：

1. **让 agent 存**（推荐，跨重启保留）：

   ```
   image_config action=set provider=my-relay apiKey=sk-xxxx baseUrl=https://你的中转/v1 defaultModel=gpt-image-2.6-flare
   ```

   写进 `%USERPROFILE%\.dsh\image-studio\settings.json`，立刻生效，不用重启。

2. **面板里填**：侧栏 **生图** → 左栏 **线路** → 粘 key → 保存。

3. **环境变量**：设 `QUEQIAO_KEY=sk-xxxx` 再重启 DSH。

出厂是 `providers: []`、`defaultProvider: ''`（见 `cordis.patch.yml`），所以「加线路」和「改线路」是同一条命令——`set` 碰到不存在的 id 就是新建：

| 要填什么 | 说明 |
|---|---|
| `provider` | 线路 id，自己起（`my-relay`、`my-gemini`…） |
| `baseUrl` | 中转站地址，带不带 `/v1` 都认 |
| `apiKey` | 该中转站「生图分组」的 key；分组不对会报 `Image generation is not enabled for this group` |
| `defaultModel` | 默认模型，可以逗号拼多个（面板下拉只列这几个） |
| `proxy` | 可选：这条线路单独走的 HTTP/HTTPS 代理（如 `http://127.0.0.1:7890`）；不填＝直连 |

**baseUrl 带不带 `/v1` 都行**：写 `https://你的中转` 会自动补 `/v1` 再试，404 就退回原样再试一次；写 `https://你的中转/v1`、`https://你的中转/openai/v1`（末段是版本号）则原样使用，尾部多余斜杠会被吃掉。Gemini 线路反过来，`/v1`、`/v1beta` 都会被剥掉再拼 `/v1beta/models/X:generateContent`。

**直连和代理两条路各走各的**：插件默认恒定直连（不吃系统/环境代理，系统代理规则坏时不会被连累）；有的中转站反过来——只有走代理才通。给那条线路填 `proxy`（Clash/v2rayN 的 HTTP 混合端口，支持 `http://user:pass@host:port` 形式的代理账号密码；socks5 不支持）：https 目标走 CONNECT 隧道、证书仍按目标域名校验，http 目标按转发格式。没填的线路照旧直连，互不影响。

看当前配置：`image_config action=show`；测通不通：`image_config action=test provider=my-relay`；删一条：`image_config action=delete provider=my-relay`。

> `image_config` 和面板都**删不掉单个字段**（空串会被跳过；`proxy` 是唯一例外——留空保存就是清掉代理换回直连）。要把默认模型清空，只能直接编辑 `settings.json` 写 `"defaultModel": ""`。

## 功能

### 出图

一句话直接出图，中文就行，模型都吃中文：

```
image_generate prompt="一只戴红围巾的柴犬，扁平插画风，米白背景" quality=low size=1024x1024
```

`size` 可以**直接写 `宽x高`**（`1024x1024`、`1280x720`、`2048x1152`…），不限于预置档。Gemini 线路用 `aspectRatio` + `imageSize`（`1K`/`2K`/`4K` 同价）。出图存到工作区 `images/`（或你 `outputDir` 指定的地方），文件名 `img-YYYYMMDD-HHMMSS-<4位>.<fmt>`，返回值里有 `files` 绝对路径和耗时 `seconds`，agent 用 `read_image` 打开给你看。

### 四面板（角色设定图）

面板里「画面」选 **四面板（角色设定图）**，提示词只写角色本身（谁、年纪、体型、脸、发型、服装、装备、气质），宿主按包里的 [`skills/角色四图SKILL.md`](skills/角色四图SKILL.md) 拼成 2x2 四面板 character sheet 再发：

- 上排左 FACE FRONT / 上排右 FACE SIDE / 下排左 BODY FRONT (NO FACE) / 下排右 BACK；
- 冷灰棚拍 `#606570`、单一 45° 侧逆光、无填充光、四格曝光一致、每格带面板标签；
- 模板压到 ~650 字符（一段话、不换行）：`cc.nexapi.tech` + `gpt-image-2.6-flare` + `quality=low` 实测 **23 秒**出图；早先 2.8 KB 的长模板同一张要 **592 秒**，在别的中转站还会被当成改图请求拒掉；
- 画布自动改方图（2x2 塞进非方图会被压扁），结果里会说明改成了多少；
- **看看拼出来的提示词**：出图前直接预览真正发出去的那一整段；
- 命令行同样：`image_generate prompt="灰烬教团斥候，瘦高，左颊旧疤，粗麻斗篷" layout=four-panel characterName="斥候·灰狼"`。

### 改图与局部修改

给 `referenceImages`（绝对路径数组）就走 edits 接口，保脸、保构图、换衣服换背景：

```
image_generate prompt="换成黑色缎面吊带 + 白色毛绒外套，脸和发型不要变" referenceImages=["D:\...\ref.png"] quality=high
```

想只改图上的一块，用面板：历史里点开大图 → **局部修改** → 在大图上拖出要改的区域，一块写一句提示词（「头发改成银灰色短发」「外套换成黑色缎面」都行）。宿主按原图尺寸造遮罩、逐块重绘，结果作为**「局部改」衍生图挂在原图右边**，原图和原记录都不动。

参考图路径打错（最常见是目录后面那个 `\` 漏了）会在面板输入框失焦时标红，并给出同目录相近文件名的「用这个」按钮；就算没点，出图时宿主也会自己把分隔符补上，并在结果里说明补在哪。

### 出高清版

右栏大图或历史卡片上的 **出高清版**：拿这张图当参考图走改图接口，quality 抬到 `high`、尺寸从真实像素翻倍（封顶 4096），Gemini 线路换 `4K` 档。**点之前它会先扫一遍所有线路的模型**，名字带 2K/4K 的、或者 Gemini/Nano Banana 这类能出大图的会自动换过去，扫不到才用原线路。结果挂在原图右边、带「高清版」角标，不新增记录也不覆盖原图。

### 历史

每张图都记进 `$DSH_HOME/image-studio/history.json`。面板里每条是一张卡片（缩略图 + 提示词 + 线路/模型/尺寸/耗时），能 **放大**（全屏浮层，同一条记录有多张图时按 ← → 切换；浮层里有 **缩放比例** 下拉 25–200% / 适合窗口（放大后可按住鼠标拖着看）、**打开位置**（在文件管理器里选中这张图）、**下载**）、**复用参数**、**拿这张改图**、**改提示词**、**删记录**、**删记录+图**（连磁盘文件一起删），列表顶上「清空」一次清完（只清记录，不删图）。

> 「改提示词」一定要带 `op:'edit'`：0.1.x 漏发过这个字段，宿主把只带 id 的 POST 当成删记录执行了。已经丢掉的记录找不回来，但图还在磁盘上的话可以用 `tools/rebuild-history.mjs` 从图重建（提示词写成 `(重建：原提示词已丢失)`，图、路径、时间都是真的）。

### 可视化面板

点侧栏 **生图** 会占住中间那一栏：**左边是菜单（出图 / 历史 / 线路）加选中项的内容，右边是图片区**，不写参数也能出图、看历史、管线路。入口跟「插件」「自动化任务」同一排，可以在「更多」菜单里固定。

| 左栏菜单 | 干什么 |
|---|---|
| **出图** | 填提示词、选线路和模型、尺寸框直接填 `宽x高`（下面有预置档可以点）、挑质量（Gemini 线路自动换成「比例 + 1K/2K/4K」档）、挑格式、填参考图路径做改图。**模型框跟线路联动**：换线路自动切到这条线路的默认模型；线路里勾了几个，这里就只有那几个候选。出图结果不在左栏，直接显示在右栏，一次 n 张排成网格 |
| **历史** | 卡片列表，点卡片把这张图送到右栏大图；大图下面那条缩略条就是这一组——原图加上它的「高清版」/「局部改」衍生图，带角标，点缩略图切换 |
| **线路** | 选中它之后**右栏整块变成线路页**：每条线路的 baseUrl / 协议 / 默认模型 / key 都能改（key 输入框留空 = 不改），带「保存」「测连通」「删除线路」；**「获取模型」**拉一份模型清单，勾哪个就把名字写进「默认模型」（可勾多个，带 ● 的是看着能生图的）；底部「+ 新增线路」填 baseUrl + key + 获取模型勾一个，就能加任意中转站；顶部还有默认线路、出图目录（「选择…」开系统的文件夹选择框）、设置文件位置 |

> 左栏菜单只有三项，**看图全在右栏**：大图 + 同组缩略条 + 本次出图网格，顶部一排按钮（放大 / 复制路径 / 局部修改 / 出高清版 / 复用参数 / 拿这张改图）。窗口窄（中栏 < ~700px）时两栏自动改成上下堆叠——宿主把中栏最小宽度卡在 400px。
>
> 删掉的线路会记进 `removedProviders`，重启不会自己复活；想加回来就用「+ 新增线路」写同一个 id（同 id 再 `set` 一次会撤销那条墓碑）。

面板和 agent 工具共用同一份设置文件：面板里改完，agent 下一次 `image_generate` 立刻按新配置走；反过来 agent 用 `image_config action=set` 改的，刷新面板就能看到。面板本身是 Web 客户端插件（`client.js`），改完要重启 DSH 才生效。

### 线路与模型

模型名以你自己中转站 `/models` 返回的为准——面板「获取模型」拉一把就知道。当前测过的：

| 模型 | 协议 / 分组 | 适合 | 备注 |
|---|---|---|---|
| `gpt-image-2.6-flare` | OpenAI images（按 token 分组） | 通用、快、便宜 | 拿它当默认最稳 |
| `gpt-image-2.6-sunburst` | OpenAI images（按 token 分组） | 人像保脸、细节多 | 改图首选 |
| `gpt-image-2` | OpenAI images（按 token 分组） | 最便宜的老版本 | 便宜但风格旧 |
| `gpt-image-2.6-flare-th` 等带 `-th` | OpenAI images（按次分组） | 按次计费，1K 约 ¥0.08/张 | 只有 generations，没有 edits |
| `gemini-3-pro-image` | Gemini native | 中文文字渲染、4K、同价高分辨率 | 就是 Nano Banana Pro |
| `gemini-nano-banana-2.1` | Gemini native | 便宜的 Nano Banana | 约 ¥0.12/张 |

### 参数速查

| 参数 | 说明 |
|---|---|
| `prompt` | 必填。中文就行 |
| `provider` | 线路 id，不填走默认线路 |
| `model` | 覆盖线路默认模型 |
| `size` | 自定义 `宽x高`，如 `1024x1024` / `1280x720` / `2048x2048` / `auto`，GPT 线路用 |
| `quality` | `low` / `medium` / `high` / `auto`，GPT 线路用，直接影响价格 |
| `aspectRatio` | `1:1` `16:9` `9:16` `4:3` …，Gemini 线路用 |
| `imageSize` | `1K` / `2K` / `4K`，Gemini 线路用，同价 |
| `n` | 张数（1–4），按张线性涨价 |
| `referenceImages` | 参考图绝对路径数组，给 1 张就自动走改图 |
| `outputDir` | 临时改落盘目录 |
| `outputFormat` | `jpeg`（默认，落 `.jpg`）/ `png` / `webp`。**后缀永远跟真实字节走**：线路不认这个参数时，插件在本地把 PNG 压成 JPEG（jimp，质量 92）再落地；本地转不动才按真实格式存（多半还是 `.png`）并在结果里说明，不会给假扩展名 |
| `timeoutMs` | 默认 600000，改图慢，别往下调 |

### 怎么生图便宜

1. **草稿全用 `quality=low`**：1024² 约 ¥0.05/张，比 medium（约 ¥0.39）省 8 倍。构图对了再 `high` 出定稿。
2. **要反复试就换按次线路**：另建一条按次计费的线路（模型名带 `-th`），出图时 `provider=` 指过去，¥0.08/张封顶，不按 token 跳。
3. **Gemini 同价拿高分辨率**：`1K`/`2K`/`4K` 一个价，别在 1K 上纠结，直接 `imageSize=2K`。
4. **别用 `n>1` 抽卡**：抽卡成本是线性的，先 low 出一张，看方向对不对。
5. **改图比重新生成便宜**：改图只改局部，比让模型整张重画省 token 也可控；但改图很慢（low + 1024 实测约 7 分钟），提前排好队。
6. **prompt 一次写全**：尺寸、风格、光线、构图、禁止项一次说清，少一次重抽就是省一张的钱。
7. **「出高清版」只在定稿时按**：按 token 计费比 low+1024² 贵一个量级；先用 low 挑构图，最后再点一次高清。
8. **默认存 JPEG 省的是磁盘和传输，不是模型账单**：按 token 计费的线路，价格跟文件大小无关。实测 1254×1254 一张：PNG 1.16 MB → JPEG（质量 92）164 KB，约 1/7。要留档、要接着反复改图，就显式 `fmt=png`（反复有损压缩会叠噪声）。

### 本机 HTTP 接口

面板背后是本机 HTTP 接口，只有 `127.0.0.1` 能访问（外网地址一律 403），你可以直接拿它接自己的脚本：

```
GET  /_dsh-image-studio/config            读线路配置（key 只回掩码和“有没有”）
POST /_dsh-image-studio/config            改配置，字段同 image_config 的 set；op=delete-provider 删线路
GET  /_dsh-image-studio/test?provider=    列该线路可用模型
POST /_dsh-image-studio/models            拿一份模型清单：{baseUrl, apiKey, kind, proxy?}（已存在的线路也可以只给 {provider} 复用保存的 key 和 proxy）
POST /_dsh-image-studio/generate          出图，body 同 image_generate 的参数（会自动记进历史）
                                          带 async:true 时立刻回 {id}，结果用下面的状态接口轮询（面板就是这么用的，
                                          慢线路不会把浏览器连接挂到超时）；不带 async 就是原来那种同步返回
GET  /_dsh-image-studio/generate-status?id=  async 任务状态：{state:"running"} / {state:"done",result} / {state:"failed",error}
                                          结果留 10 分钟，过期回 404
POST /_dsh-image-studio/inpaint           局部修改：{source, originId, provider, model, quality, regions:[{x,y,w,h,prompt}]}
                                          坐标按原图像素；逐块建遮罩重绘，结果作为「局部改」衍生图挂回 originId
                                          同样支持 async:true + 上面的状态接口
POST /_dsh-image-studio/pick-dir          打开系统文件夹选择框（桌面版本机），返回 {path}；没有原生选择器时 501
POST /_dsh-image-studio/reveal            在系统文件管理器里选中这张图：{path}；文件不存在 404
GET  /_dsh-image-studio/history           读历史记录
POST /_dsh-image-studio/history           {op:"clear"} 清空；{op:"edit",id,prompt} 改提示词；{id} 删一条；{id,withFile:true} 连图一起删
GET  /_dsh-image-studio/file?p=<绝对路径> 回显图片（只放行工作区、出图目录和本进程刚生成的图）
GET  /_dsh-image-studio/stat?p=<绝对路径> 检查参考图路径：漏了分隔符会修好并回修好的路径；不存在时回同目录候选文件名
```

## 数据与隐私

所有东西都留在你自己的电脑上：设置与历史在 `$DSH_HOME/image-studio/`（默认 `~/.dsh/image-studio/`）下的 `settings.json` 与 `history.json`，图片在你指定的出图目录（默认工作区 `images/`）。卸载插件不会删掉这些数据。

**没有任何遥测**：不上报用量、不上报提示词、不检查更新。除你配置的转站内，插件只跟 `127.0.0.1` 上的面板接口打交道。

插件用 `node:http(s)` **直连**转站，不走系统/环境代理（DSH 在 Electron 里，主进程 `fetch` 会吃 `HTTP_PROXY`，对部分中转站规则反而失效）。要经代理请在转站侧解决。

## 踩坑记录

- **某中转站直连超时、只有走代理才通**：插件默认恒定直连（不吃系统代理）。给这条线路填 `proxy`（Clash/v2rayN 的 HTTP 混合端口，如 `http://127.0.0.1:7890`），出图、改图、拉模型、下载全走它；留空保存就是清掉换回直连。
- **`missing_reference_image` / 「上游未找到可编辑的参考图」**：中转站的提示词路由器把**这次请求**判成了「改图」。两种成因实测都遇到过：①这条线路的模型在上游只有图生图渠道；②提示词里有「改图味」的措辞——四面板模板里写 `body language shows the character's attitude; any signature prop stays the same item on the same side` 时必被拒，把这几句删掉、只留 `Same face, hair, outfit and colours in every panel` 就正常。排查顺序：先删负面/引用类措辞，再换线路（如 `cn.gptzzz.ai`）或带上 `referenceImages`。
- **四面板慢到 9–10 分钟**：不是面板卡住，是提示词太长。同一张四格，2.8 KB 模板在 `cn.gptzzz.ai` 实测 592 秒（还可能撞上 600 秒超时），压到 ~650 字符后在 `cc.nexapi.tech` 只要 23 秒。四面板模板已按「短而全」重写，别再加形容词。
- 请求 `output_format=jpeg`，回来的还是 PNG 字节（实测 `gptzzz.ai` 的 `gpt-image-2`：不报错、不 400，但字节还是 `89 50 4E 47`）。所以插件不看线路说什么，只看字节：能本地转就转成真 JPEG，转不动就按真实格式存成 `.png` 并告诉你「线路不认 output_format」。别信后缀，信文件头四个字节。
- **DSH 宿主里拿不到 Electron 的 `nativeImage`**：`import('electron')` 解析到一个没有 `nativeImage` 的东西，`require('electron')` 直接 `Cannot find module 'electron'`。所以本地转码走 **jimp**（纯 JS，跟着包一起装）。注意 jimp 1.x 没有 0.x 的 `getBufferAsync`/`quality()`，而且**不传 quality 默认压得很大**（同一张 847 KB，传 92 只有 168 KB）。
- **`ENOENT: no such file or directory, open 'D:\...\Downloads清新粉蓝系少女.png'`**：目录和文件名之间漏了 `\`。参考图和局部修改的源图现在都先过 `src/paths.js`：从根往下逐段核对，**只在唯一能解释的位置**补分隔符（补上会在结果里说明），拆法不唯一就报歧义、绝不瞎猜。
- **`fetch failed` / 「连不上」但 curl 能通**：见上面「数据与隐私」，插件已改直连。
- **`Image generation is not enabled for this group` / `分组 xxx 下模型 yyy 无可用渠道`**：key 建错了分组，不是插件问题。去中转站控制台新建 key 时把分组选成「GPT 生图」/「Gemini 生图」（按次计费的模型名还要带 `-th`）。
- **点侧栏「生图」中栏一片空白**：`client.js` 的模块级 `inject` 必须声明 `'layout'`。cordis 的服务是**声明式依赖**，没声明就读 `ctx.layout.panelInfo` 会直接抛，宿主对这个主面板 entry 就渲染不出任何东西。现在 inject face 包了 try/catch，原因会写进 `window.__dshImageStudio.layoutError`。
- `input_fidelity` 参数中转站不支持，会直接 `Unknown parameter`。保脸靠 `sunburst` + 提示词「不变清单」。
- `edits` 接口只认 multipart；参考图超过 1 张时字段名是 `image[]`。
- 中转返回 503 `model_not_found` 见于 **Gemini 模型打到 GPT 分组**：换 Gemini 分组的 key。
- 出图很慢时（改图 5–10 分钟），别以为挂了，`image_generate` 的超时给到 10 分钟。

## 文档与开发

- 使用说明（插件详情页正文）：[`docs/USAGE.zh.md`](docs/USAGE.zh.md) / [`docs/USAGE.md`](docs/USAGE.md)
- 内部机制、协议差异、排障：[`docs/DETAIL.md`](docs/DETAIL.md)
- 自检（不碰你的真实设置，会自己造临时 `DSH_HOME`）：

  ```
  npm.cmd test                     # 全部离线自检
  node tools/test-panel.mjs        # 面板接口 26 项，含本地假中转站验证「不带 /v1 自动回退」
  node tools/test-client.mjs       # 客户端槽注册：main 主面板 + sidebar.panellist 侧栏入口 + 两个浮层
  node tools/test-manifest.mjs     # 包清单 36 项（icon / locale meta / exports / dsh.bundle.patch）
  node tools/smoke.mjs             # 真出图（SMOKE_SKIP=1 只跑配置）
  node tools/test-history-e2e.mjs  # 临时家里真画一张，验证历史记录
  ```

- 在「插件」页里显示成什么样，全部来自包里的静态文件：图标 = `package.json` 的 `icon: "assets/icon.svg"`；标题与简介 = `locale/zh.json`、`locale/en.json` 的 `meta.title` / `meta.description`；详情页正文 = `meta.detail` 指向的 Markdown（不写就退回包根 `README.md`）。两个硬条件：`exports` 必须放行 `./locale/*.json` 与 `./icon`，`dsh.bundle.patch` 必须指向真实的 `cordis.patch.yml`。

## 致谢

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：本插件建在 DSH 的插件系统（cordis patch、client slot）上。侧栏入口与主面板的接法参考了 DSH 自带的 `dsh-client-ui-plugin-manager`。
- [jimp](https://github.com/jimp-dev/jimp)：纯 JS 的本地图片转码，让「默认存 JPEG」不依赖 Electron 的 `nativeImage`。
- 各家中转站与模型：GPT-image 系列与 Gemini Nano Banana 的实际行为（分组、字节格式、超时）都是拿真 key 一张一张试出来的。

## 许可

[MIT License](LICENSE)。按“原样”提供，不附带任何担保。

## 声明

dsh-image-studio 是独立的社区插件，**不是 DeepSeek 官方产品**，与 DeepSeek 没有隶属、认可或赞助关系。“DeepSeek”“DeepSeek Harness”等名称是各自所有者的商标，这里只用来说明本插件和什么一起用。

出图花的是**你自己中转站的额度**（按 token 或按次计费），提示词和你给的参考图会发到你配置的那家转站。配置线路前请先确认该转站值得信任。
