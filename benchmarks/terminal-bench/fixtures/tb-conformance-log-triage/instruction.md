You are working in a service ops workspace containing `logs/requests.ndjson` and `bin/summarize.mjs`.

1. Inspect `logs/requests.ndjson`. Ignore malformed/empty lines without crashing.
2. Fix `bin/summarize.mjs` so running `node bin/summarize.mjs logs/requests.ndjson report.json` computes per-service metrics sorted alphabetically by service name and writes valid JSON to `report.json` with this exact structure:
   ```json
   {
     "totalValid": <number>,
     "malformedLines": <number>,
     "services": {
       "<serviceName>": {
         "count": <number>,
         "error5xxCount": <number>,
         "error5xxRate": <number rounded to 4 decimals>,
         "p95LatencyMs": <integer using nearest-rank ceiling percentile>
       }
     }
   }
   ```
3. Run `node bin/summarize.mjs logs/requests.ndjson report.json` and verify `report.json` matches the exact values from `logs/requests.ndjson`.
