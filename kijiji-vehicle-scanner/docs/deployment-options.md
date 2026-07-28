# Deployment options

## Decision

The configured 216-task production plan is coverage-first. It is appropriate for an initial coverage run, but it is not the most efficient twice-daily default.

Recommended future planner:

- Run 72 broad tasks every scheduled run across 12 models: 48 Kijiji and 24 AutoTrader.
- Enrich only new, changed, or prioritized candidates.
- Run the 144 Kijiji deep year-bucket tasks conditionally when broad pages are saturated or as rotating/nightly coverage.
- Keep batches sequential with one shared database and budget. Do not split into six parallel two-model jobs; startup overhead and rate-limit risk increase, while shared state becomes harder to reason about.
- Keep deterministic local filtering and scoring as the decision authority.

MCP may later be a thin optional control plane with tools such as `trigger_scan`, `get_run_status`, `search_listings`, `get_deal_report`, and `update_policy`. MCP must not make an LLM process every listing. No MCP server or runtime exists now.

## Deployment decision table

| Option | Decision | Why |
|---|---|---|
| GitHub Actions | **Use first for scheduled cloud validation** | Cheapest low-friction smoke path when the repository is public or private usage fits the GitHub Free allowance. Standard GitHub-hosted runners are free for public repositories; GitHub Free private repositories have 2,000 Actions minutes/month and 500 MB artifact storage. |
| Azure Container Apps scheduled Job | **Use when durable daily operation is needed and credits/free grant are available** | One finite, scale-to-zero execution with no ingress matches the sequential scanner. Durable SQLite still needs a mounted durable volume or database and may add cost. |
| Cloudflare Workers Free | **Do not use without a rewrite** | The current Node/SQLite process does not fit the Workers Free execution and subrequest limits, and there is no local `node:sqlite` durability. Workers + D1/Queues would be a different architecture. |

No deployment is live-verified in this checkout.

## GitHub Actions first

Use one sequential scheduled job for the first cloud smoke. Keep the database and artifacts explicit: runner disk is ephemeral, and Actions cache is evictable and is not a durable database. A v1 scheduled run therefore needs single-run concurrency plus an explicit durable artifact/state strategy before it can be called a reliable daily service.

The first validation should prove source access from a GitHub-hosted runner, task completion, artifact publication, and whether source blocking differs from a local run. It should not claim production coverage from one smoke run.

## Current overlap and archive state

- The current listings table is current-state, with idempotent upsert by listing ID and unique URL. `first_seen_at` is preserved; `last_seen_at` and `updated_at` refresh. Cross-source duplicates are grouped for decisions, but source records remain.
- Run-scoped history exists for `scrape_runs`/`scrape_tasks`, valuations, URL checks, deal scores, and seller classifications.
- Missing: a listing observation/price history table. Price/detail changes overwrite current listing fields, so this is not a complete archive.
- Task-cache reuse is 8 hours, but after expiry the planner can search and re-enrich old records; there is no strong unchanged-fingerprint/detail-refresh TTL gate yet.
- The workflow is configured for one run per day with repository-wide concurrency and `cancel-in-progress: false`; a hosted run has not yet verified this behavior.
- The recommended next data fix is `listing_observations` or `price_history` keyed by `listing_id`/`run_id` plus a search-stub fingerprint; skip unchanged details for 24–72 hours; always refresh alert/review candidates and stale URLs.

This archival/incremental optimization is not implemented yet and is a final hardening item.

## Azure job when durability matters

Azure Container Apps scheduled Jobs are a better batch shape when daily operation needs a finite cloud execution and Azure credits/free grant are available: no public ingress, scale-to-zero between runs, and one shared sequential process. Current Consumption free grants are 180,000 vCPU-seconds and 360,000 GiB-seconds per month; a Job consumes those resources only while it runs.

SQLite cannot become durable merely by putting the process in a Job. Choose a mounted durable volume or an external database, document its cost, and preserve one-writer semantics. Cloud datacenter egress must be live-smoked because Kijiji/AutoTrader blocking can differ from a local connection.

## Two-step rollout

1. **GitHub Actions cloud smoke:** run the existing smoke command sequentially, publish the JSON/Markdown evidence, verify artifact/state handling, and record source response differences. Keep concurrency at one.
2. **Azure Container Apps Job only if needed:** move to a finite scheduled Job after the smoke demonstrates that daily state, durability, and source access justify the added storage and operational cost.

Until both the selected execution path and its persistence strategy are verified, deployment remains a plan rather than a working production claim.

## Sources

- [GitHub Actions billing and allowances](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
- [GitHub Actions dependency caching](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)
- [Azure Container Apps Jobs](https://learn.microsoft.com/en-us/azure/container-apps/jobs)
- [Azure Container Apps billing](https://learn.microsoft.com/en-us/azure/container-apps/billing)
- [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
