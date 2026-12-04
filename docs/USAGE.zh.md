# 生图工作台 · 使用说明

在 DSH 里直接画图：一套面板 + 两个工具，背后是「中转站」。GPT-image 走 OpenAI 协议，Gemini Nano Banana 走 Google 协议，同一张图可以带参考图改（保脸、换装、换背景）。

## 1. 先有一条能画图的线路

侧栏底部 🎨 打开面板 → 「线路」页：

| 项 | 填什么 |
| --- | --- |
| 接口地址 baseUrl | 中转站地址，`/v1` 可省（`https://host` 与 `https://host/v1` 都认） |
| 协议 | OpenAI 兼容 → 走 `/v1/images/generations`；Gemini → 走 `/v1beta ...:generateContent` |
| key | 该中转站「生图分组」的 key。分组不对会报 `Image generation is not enabled for this group` |
| 默认模型 | 点「获取模型」拉清单后勾选，可以勾多个（下拉里任选一个出图） |

点「测连通」能看到这个 key 到底能调哪些模型。线路可以随便加、随便删——删掉的出厂线路不会自己复活。

## 2. 出图

「出图」页：写提示词 → 选线路 → 模型下拉只列这条线路默认模型里勾过的那些 → 尺寸 / 质量 / 张数 → 生成。

- 尺寸自己填，`1024x1024`、`1242×1660`（全角 × 也认）、`auto` 都行；留空用默认。
- 质量 `low / medium / high / auto`，只对 OpenAI 协议生效；Gemini 线路换成「比例 + 分辨率档（1K/2K/4K）」。
- 参考图：填图片的绝对路径，一行一张（1–16 张），走改图接口。
- 图落在「出图目录」（默认 `images/`，相对当前工作区），面板里显示预览 + 绝对路径。

## 3. 怎么便宜

1. 草稿用 `quality=low` + `1024x1024`：GPT 生图按 token 计费，`low` 是 `medium` 的十分之一量级。
2. 只想要便宜的定稿：切到「GPT 生图（按次计费）」分组，模型名带 `-th` 后缀（如 `gpt-image-2.6-flare-th`），1600px 内一张约 ¥0.08。
3. 保脸改图优先用 `sunburst` 系模型，一次成比反复重画便宜。
4. 拿历史里的旧图「复用参数」再改提示词，别从零重写。
5. 别用「直出高清（high）」草稿——它是 high 画质 + 尺寸翻倍，一张顶一个量级。

## 4. 历史

「历史」页记录每次出图（提示词、参数、线路、文件路径）：点图放大、改提示词（只改记录，不重画）、「复用参数」回填到出图页、「拿这张改图」、「直出高清（high）」、删记录（可连文件一起删）。最多留 300 条。

## 5. 命令行也能用

```
image_generate  prompt=... provider=... model=... size=1024x1024 quality=low
image_config    action=show | list | test | set | delete
```

## 6. 卸载与数据

在「插件」页找到本插件 → 详情 → 卸载，会移除 profile 里的依赖与行；插件自己留下的数据不动：

- 设置：`%USERPROFILE%\.dsh\image-studio\settings.json`
- 历史：`%USERPROFILE%\.dsh\image-studio\history.json`
- 图：出图目录（默认工作区 `images/`）

想连数据一起清掉，删掉上面两处即可。卸载后要重启 DSH，🎨 按钮与工具才会消失。
