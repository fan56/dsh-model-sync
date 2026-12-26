<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-model-sync icon">

  # dsh-model-sync

  **Keep your dsh model catalog current — synced from pi.dev and the vendors' own model APIs, written through the official settings seam.**

  [![npm version](https://img.shields.io/npm/v/@aiwayds/dsh-model-sync.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-model-sync)
  [![requires dsh](https://img.shields.io/badge/dsh-%3E%3D0.3.0--rc.1%20%3C0.4.0-2A7BFF.svg)](https://github.com/deepseek-ai/deepseek-harness)

  [English](README.md) | [简体中文](README.zh-CN.md)
</div>

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-model-sync/stargazers">Give it a Star on GitHub</a><br>Follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a></h3>
</div>

## Highlights

- **Model lists that maintain themselves.** An auto round runs shortly after startup and then on a schedule (every 4 hours by default), so new models appear and retired ones leave without you touching a settings file.
- **Zero patches to dsh.** Every write goes through the official settings API (`settings.mutate`) — the plugin never edits dsh internals or your settings file behind the host's back.
- **Works out of the box.** No configuration needed: the default routes (`opencode-go`, `zai-coding-cn`, `minimax-cn`, `xiaomi-token-plan-cn`) start syncing right after install.
- **Conservative writes.** Only-add, only-change: new models merge in, and a route with nothing to change is left completely untouched.
- **Your overrides survive.** Per-model tweaks like a narrowed context window or think level keep winning over synced values, round after round.
- **Safe by default.** Models you already use but that pi.dev doesn't list (yet) are kept; unserviceable entries are dropped with a reason instead of breaking the route.
- **pi.dev lag doesn't hold you back.** Each mapped route also unions in the provider's own first-party `/models` listing (DeepSeek, Moonshot/Kimi, Zhipu, Xiaomi MiMo) — additions only, so brand-new models arrive early.
- **Official Sync for OpenCode Go and Z.AI.** One command detaches a built-in provider into independent per-protocol Managed Custom Providers synced from the vendor's official models API — with automatic backups, a single confirmation, and one-command rollback.
- **Know what changed and why.** Every round reports added/removed/changed models, dropped entries, and per-route statuses.
- **Configure without restarts.** Every settings key is a volatile field — edits apply to the running plugin immediately.

## Demo

A live dsh session running `/model-sync` (MP4, 1.5× speed) — drop reasons, per-route sync statuses and the change report in action:

https://github.com/user-attachments/assets/c3f9c8b1-ea5e-470c-b8a8-60a81fc5c20a

More demos in the [Demos issue](https://github.com/fan56/dsh-model-sync/issues/1).

## Install

Requires **dsh >= 0.3.0-rc.1 <0.4.0** — this plugin targets the dsh RC/stable line only (CI and releases resolve the newest of the `latest`/`next` dist-tags at runtime). **The alpha line is no longer supported.**

```bash
npm i @aiwayds/dsh-model-sync
dsh plugin add @aiwayds/dsh-model-sync
```

The package ships a `cordis.patch.yml` bundle patch that mounts itself under the stable plugin id `dsh-model-sync`; on dsh 0.1.7+ that id is also the settings namespace for the plugin's configuration.

## Turn it on

| Scenario | What happens |
|---|---|
| Default (no config) | The first auto round runs ~5 seconds after startup, then every 4 hours, for the default pi.dev routes |
| Tune it | Edit the `dsh-model-sync` settings entry (settings UI or profile patch) — every key is optional and applies without a restart |
| Manual refresh | Run `/model-sync` in any interactive UI for one round with a full change report |
| OpenCode Go / Z.AI official track | Run `/model-sync migrate` and pick providers to detach; `/model-sync rollback go` undoes it anytime |

## More details

- **Configuration, env vars, full command table, sync pipeline, uninstall and development** — [English](docs/configuration.md) · [简体中文](docs/configuration.zh-CN.md)
- **Design rationale** — [ADR 0002: Detach official-API providers into per-protocol Managed Custom Providers](https://github.com/fan56/dsh-model-sync/blob/main/docs/adr/0002-detach-to-per-protocol-custom-providers.md)

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-model-sync/stargazers">Give it a Star on GitHub</a><br>Follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a></h3>
</div>

---

Licensed under the [Apache 2.0-NC License](./LICENSE) (identifier: LicenseRef-Apache-2.0-NC; NC = No Claude, not Non-Commercial). Source-available, not OSI-approved open source. The license text comes from [try-works/apachenc](https://github.com/try-works/apachenc) with its optional automated-agent notice removed. Copyright 2026 fan56.
