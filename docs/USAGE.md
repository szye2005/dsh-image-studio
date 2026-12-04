# Image Studio · Usage

Generate images inside DSH through a relay. GPT-image speaks the OpenAI protocol, Gemini Nano Banana the Google one; both support reference-image editing (keep the face, change the outfit, change the background).

## 1. Configure one provider

Open the panel with the 🎨 button at the bottom of the sidebar, then the **Providers** tab:

| Field | Value |
| --- | --- |
| baseUrl | Relay endpoint. `/v1` is optional — `https://host` and `https://host/v1` both work |
| protocol | OpenAI-compatible → `/v1/images/generations`; Gemini → `/v1beta ...:generateContent` |
| key | A key from that relay's **image** group. A wrong group answers `Image generation is not enabled for this group` |
| default model | Press **Fetch models**, tick the ones you want (several are allowed; the generate tab lists them in a dropdown) |

Providers can be added and deleted freely; a deleted factory provider does not come back after a restart.

## 2. Generate

**Generate** tab: write the prompt → pick a provider → pick a model from that provider's ticked defaults → size / quality / count → generate.

- Size is free-form: `1024x1024`, `1242×1660`, `auto`. Empty means the provider default.
- Quality `low / medium / high / auto` applies to the OpenAI protocol only; Gemini providers swap that for aspect ratio + `1K/2K/4K`.
- Reference images: absolute paths, one per line (1–16), which switches the call to the edit endpoint.
- Files land in the output directory (default `images/` under the current working directory).

## 3. Keeping it cheap

1. Draft at `quality=low` + `1024x1024` — GPT-image bills by tokens, and `low` is roughly a tenth of `medium`.
2. For cheap finals use the per-image group: model names ending in `-th` cost about ¥0.08 up to 1600px.
3. Prefer `sunburst` models for identity-preserving edits; one good pass beats three redraws.
4. Reuse history parameters instead of retyping the whole prompt.
5. "Render high-res (high)" is for finals only: `high` quality plus doubled dimensions costs an order of magnitude more.

## 4. History

Every generation is recorded (prompt, parameters, provider, file): click to zoom, edit the prompt, reuse parameters, edit that image again, render high-res, delete one entry or all. Up to 300 entries.

## 5. From the CLI

```
image_generate  prompt=... provider=... model=... size=1024x1024 quality=low
image_config    action=show | list | test | set | delete
```

## 6. Uninstall and data

Plugins page → this plugin → detail → uninstall removes the profile dependency and its bundle row. Data stays:

- settings: `%USERPROFILE%\.dsh\image-studio\settings.json`
- history: `%USERPROFILE%\.dsh\image-studio\history.json`
- images: the output directory

Delete those two files to remove the data too. Restart DSH after uninstalling so the button and tools disappear.
