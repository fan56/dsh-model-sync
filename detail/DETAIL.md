### Found it useful? [Give it a Star on GitHub](https://github.com/fan56/dsh-model-sync/stargazers) · Follow the author on [Xiaohongshu](https://xhslink.cn/o/Qf1iWPJZiM)

![Example feature preview](preview.svg)

Keep your dsh model catalog current — synced from pi.dev and the vendors' own model APIs, written through the official settings seam.

## Highlights

- **Model lists that maintain themselves.** An auto round runs shortly after startup and then on a schedule (every 4 hours by default); default routes start syncing right after install, no configuration needed.
- **Zero patches to dsh.** Every write goes through the official settings API into the `llm-pi-ai` namespace — only for routes the plugin manages, and a route with nothing to change is left untouched.
- **Your overrides survive.** Per-model tweaks (narrowed context window, think level) keep winning over synced values, round after round.
- **Safe by default.** Models pi.dev doesn't list (yet) are kept; unserviceable entries are dropped with a reason; conflicts retry once against the settings revision.
- **pi.dev lag doesn't hold you back.** Each mapped route also unions in the provider's own first-party `/models` listing (DeepSeek, Moonshot/Kimi, Zhipu, Xiaomi MiMo) — additions only.
- **Official Sync for OpenCode Go and Z.AI.** `/model-sync migrate` detaches a built-in provider into independent per-protocol Managed Custom Providers synced from the vendor's official models API — automatic backups, a single confirmation, `/model-sync rollback` to undo.
- **Know what changed and why.** Every round reports added/removed/changed models, dropped entries with reasons, and per-route statuses.
- **Configure without restarts.** Every settings key is a volatile field — edits apply immediately.

## Demo

A live recording of a dsh session running `/model-sync` lives on GitHub:

- [`/model-sync` in action: drop reasons, per-route statuses, change report (MP4)](https://github.com/user-attachments/assets/c3f9c8b1-ea5e-470c-b8a8-60a81fc5c20a)
- [More demos in the Demos issue](https://github.com/fan56/dsh-model-sync/issues/1)

## Install

Requires dsh >= 0.3.0-rc.1 <0.4.0.

```bash
npm i @aiwayds/dsh-model-sync
dsh plugin add @aiwayds/dsh-model-sync
```

## Turn it on

| Scenario | What happens |
|---|---|
| Default (no config) | First auto round ~5 seconds after startup, then every 4 hours, for the default pi.dev routes |
| Tune it | Edit the `dsh-model-sync` settings entry — every key is optional and applies without a restart |
| Manual refresh | Run `/model-sync` in any interactive UI |
| Official track | Run `/model-sync migrate` and pick providers; `/model-sync rollback go` undoes it |

Full configuration reference: [docs/configuration.md](https://github.com/fan56/dsh-model-sync/blob/main/docs/configuration.md) · [简体中文](https://github.com/fan56/dsh-model-sync/blob/main/docs/configuration.zh-CN.md)
