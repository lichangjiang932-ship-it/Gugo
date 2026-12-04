# Gugo Magpie Agent Plugin

Integrates **Gugo** into local **Magpie** (`usemagpie.ai`) so Gugo appears on Magpie's Agents page and CLI (`magpie ls`, `magpie gugo <provider/model>`).

## Install into local Magpie

```sh
magpie plugin add ./magpie-plugin
```

## How it works

- Magpie surgically writes `llm.providers.magpie` and `agent-default-model` into `~/.gugo/settings.yaml` while preserving all existing Gugo providers and settings.
- Gugo automatically hot-reloads `~/.gugo/settings.yaml` on the next request (no restart required).
- Switching Gugo back to `default` in Magpie restores `~/.gugo/settings.yaml` to its previous provider and model.
