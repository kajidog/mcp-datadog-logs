---
'@kajidog/mcp-datadog-logs': minor
---

Make `datadog_aggregate_logs` flexible enough for real analysis, and stop silently losing data in aggregations, based on feedback:

- `limit` (default 50, max 1000) and `order` (`desc`/`asc`) replace the fixed top 15. Every result now has an `Overall` line, fetched with a separate ungrouped query whenever the groups can't add up to it. The `(other)` row is now overall − listed, so it also covers values Datadog cut at its limit (before, those were silently lost)
- `groupBy` takes up to 4 nested facets (JSON array or comma-separated), e.g. `["@usr.id", "@evt.name"]` for per-user × per-event-type counts. Pass `"none"` for a single overall value
- `aggregation` adds `cardinality` (e.g. how many distinct users logged), `sum`, `avg`, `min`, `max`, `median` and `pc75`…`pc99` over `metric`. Totals also show a count column
- Logs that lack a group-by facet now appear as `(no value)` instead of being dropped. For numeric facets, where Datadog rejects the placeholder, the request is retried without it and those logs show up in the remainder row
- `timezone` (IANA name such as `Asia/Tokyo`, `UTC`, or `UTC+9`; default `MCP_DATADOG_TIMEZONE`) aligns `interval` buckets to local time, so `1d` starts at local midnight. Bucket times are printed with their offset
- `datadog_run_investigation`: facet breakdowns now report `(no value)` and accurate `(other values)` counts. `topFacetValues` (up to 15) lists more values in the summary, and a hint points to `datadog_aggregate_logs` for the complete distribution. The UI sidebar and HTML report show the `(no value)` count too
- Ranges that reach past log index retention now get a `Retention:` note in search, aggregate and investigation results, so an empty result from expired logs isn't read as "no logs". Retention comes from the new `DD_LOGS_RETENTION_DAYS`, or is read once from the index settings (optional `logs_read_config` scope)
- Non-fatal Datadog warnings (e.g. an unknown index in `DD_LOGS_INDEXES`) are now shown as notes instead of being dropped
