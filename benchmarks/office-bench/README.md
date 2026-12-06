# OfficeBench Multi-Format Document Benchmark Adapter

This directory adapts Gugo to the **OfficeBench** (`zlwang-cs/OfficeBench`) task & subtask protocol (`./tasks/{task_id}/subtasks/{subtask_id}.json` + `testbed/`), pairing execution-based Office document evaluators (XLSX cell & comparator verification, DOCX/PPTX/PDF text checks, slide count, and full OOXML structural integrity validation) with Gugo's reliability/cost/latency telemetry.

## Run Against Official OfficeBench Tasks

```bash
git clone https://github.com/zlwang-cs/OfficeBench.git /tmp/OfficeBench

npm run bench:office -- \
  --tasks-dir /tmp/OfficeBench/tasks \
  --scope third_party_public \
  --dataset-name zlwang-cs/OfficeBench \
  --provider magpie \
  --model auto/gpt-6.1-sol \
  --output output/officebench-official
```

## Run Local Protocol Conformance Smoke

```bash
# Tagged adapter_conformance_fixture — NOT an official OfficeBench leaderboard score
npm run bench:office -- --provider magpie --model auto/gpt-6.1-sol --output output/bench-office-conformance
```
