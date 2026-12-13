# Image Studio · Usage

Generate images inside DSH through a relay. GPT-image speaks the OpenAI protocol, Gemini Nano Banana the Google one; both support reference-image editing (keep the face, change the outfit, change the background).

> Install: in the sidebar open **Plugins → Add plugin** and enter one of **package name / GitHub repository URL / local package directory** (e.g. `https://github.com/szye2005/dsh-image-studio` or `D:\plugins\dsh-image-studio`). The GitHub URL form needs `git` on the machine. Restart DSH afterwards.

## 1. Configure one provider

The package ships with **no provider and no default model** — add one before generating anything.

Open the **Image Studio** entry in the sidebar (same row as Plugins / Scheduled tasks), then pick **Providers** in its left menu:

| Field | Value |
| --- | --- |
| baseUrl | Relay endpoint. `/v1` is optional — `https://host` and `https://host/v1` both work |
| protocol | OpenAI-compatible → `/v1/images/generations`; Gemini → `/v1beta ...:generateContent` |
| key | A key from that relay's **image** group. A wrong group answers `Image generation is not enabled for this group` |
| default model | Press **Fetch models**, tick the ones you want (several are allowed; the generate form lists them in a dropdown) |

Providers can be added and deleted freely; a deleted provider is remembered in `removedProviders` and does not come back after a restart.

## 2. Generate

**Generate** in the left menu: write the prompt → pick a provider → pick a model from that provider's ticked defaults → size / quality / count → generate. Results appear in the **right column** (a grid when n > 1); click one to make it the big preview.

- Size is free-form: `1024x1024`, `1242×1660`, `auto`. Empty means the provider default.
- Quality `low / medium / high / auto` applies to the OpenAI protocol only; Gemini providers swap that for aspect ratio + `1K/2K/4K`.
- Reference images: absolute paths, one per line (1–16), which switches the call to the edit endpoint.
- Files land in the output directory (default `images/` under the current working directory). Under **Providers**, the folder field has a **Select…** button that opens the OS folder chooser; press **Save** afterwards.

### Four-panel character sheet

Pick **Four-panel (character sheet)** in the **Layout** menu and the prompt only describes the character — who they are, age, build, face, hair, clothing, gear, attitude. The host expands it into a 2x2 character sheet prompt following the bundled [角色四图SKILL.md](../skills/角色四图SKILL.md):

- Top-left FACE FRONT, top-right FACE SIDE, bottom-left BODY FRONT (NO FACE), bottom-right BACK;
- solid cold-grey studio backdrop `#606570`, one 45° side-back rim light, no fill light, cold steel-blue grade, identical exposure across the four panels;
- a panel label in each quadrant; the negative rules are one short sentence (`No single portrait, no 1x4 strip, no 3x3 grid…`), not a separate AVOID block;
- the template is ~650 characters on purpose: long prompts make relays slow or route them as edits. Measured on `cc.nexapi.tech` + `gpt-image-2.6-flare` + `quality=low`: **23 s**, versus **592 s** with the earlier 2.8 KB template;
- the canvas is forced square (a 2x2 grid squeezed into a non-square frame flattens the panels); the result explains any size change;
- **Show the composed prompt** previews exactly the text that will be sent;
- the same works from the CLI: `image_generate prompt="ash-cult scout, tall and lean, old scar on the left cheek, coarse linen cloak" layout=four-panel characterName="Scout · Grey Wolf"`;
- history records carry a **four-panel** badge, and **Reuse** restores the layout selection.

## 3. Keeping it cheap

1. Draft at `quality=low` + `1024x1024` — GPT-image bills by tokens, and `low` is roughly a tenth of `medium`.
2. For cheap finals use the per-image group: model names ending in `-th` cost about ¥0.08 up to 1600px.
3. Prefer `sunburst` models for identity-preserving edits; one good pass beats three redraws.
4. Reuse history parameters instead of retyping the whole prompt.
5. "Render high-res (reference this)" is for finals only: it re-edits the original image at `high` quality with doubled dimensions, which costs an order of magnitude more.

## 4. History

Every generation is recorded (prompt, parameters, provider, file): click to zoom (when a record holds several images, the preview has `‹ / ›` buttons and ← → keys to flip through them), **edit a region** (open the preview → **局部修改** → drag rectangles over the areas to change and give each one its own prompt, e.g. "hair → silver short cut"; each region is one paid edit call and the result lands as a `局部改` derivative next to the original), edit the prompt, reuse parameters, edit that image again, render a high-res version (**appears side by side to the right of the original in the same card**, tagged `高清版`; no new entry, and the original file and entry stay untouched). Before generating it scans every provider's model list and switches to a `2K/4K`-named model or a Gemini/Nano Banana one when available, falling back to the original provider. Delete one entry or all. Up to 300 entries.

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
