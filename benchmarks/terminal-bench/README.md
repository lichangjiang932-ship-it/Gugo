# Terminal-Bench 2.0 (Harbor) & 1.x (Tmux) Adapter

This directory adapts Gugo's headless runtime (`bin/yma-cli.js`) to the official **Terminal-Bench 2.0 / Harbor** agent interface and the **Terminal-Bench 1.x `TmuxSession`** interface, reporting Gugo's wire-drift, KV-cache hit rate, TTFT, tool-failure rate, and false-completion metrics alongside official task resolution.

## Official Harbor / Terminal-Bench 2.0 Execution

Requires Harbor (`pip install harbor`) and a running Docker daemon:

```bash
PYTHONPATH=benchmarks/terminal-bench harbor run \
  --dataset terminal-bench@2.0 \
  --agent-import-path gugo_harbor_agent:GugoHarborAgent \
  --model magpie:auto/gpt-6.1-sol \
  --n-concurrent 4
```

`GugoHarborAgent` writes `gugo_events.jsonl` and `gugo_telemetry.json` into Harbor's per-trial `logs_dir` and populates `context.n_input_tokens`, `context.n_cache_tokens`, `context.n_output_tokens`, and `context.metadata["gugo_telemetry"]`.

## Official Terminal-Bench 1.x (TmuxSession) Execution

```bash
PYTHONPATH=benchmarks/terminal-bench tb run \
  --dataset-name terminal-bench-core \
  --agent-import-path gugo_harbor_agent:GugoTerminalBenchAgent \
  --model-name magpie:auto/gpt-6.1-sol
```

## Standalone Node Runner (Local Workspace & Conformance Fixtures)

```bash
# Protocol conformance smoke (tagged adapter_conformance_fixture — NOT an official leaderboard score)
npm run bench:terminal -- --provider magpie --model auto/gpt-6.1-sol --output output/bench-terminal

# Run against an external directory of Terminal-Bench task folders
npm run bench:terminal -- \
  --tasks-dir /path/to/terminal-bench-2.0/tasks \
  --scope third_party_public \
  --dataset-name terminal-bench@2.0 \
  --provider magpie \
  --model auto/gpt-6.1-sol \
  --output output/tb2-official
```
