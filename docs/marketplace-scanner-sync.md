# Marketplace scanner synchronization

The `packages/marketplace-scanner/` subtree is the synchronized scanner and Cloudflare dashboard source from `hyperexpert575/Marketplace-Autoonomus-Car-Deal-hunter`.

- Source branch: `codex/marketplace-run-history`
- Source commits: `52efdae` (durable run history) and `ba0bb06` (natural-language listing search)
- OpenClaw deployment path: `/home/ubuntu/kijiji-scanner`
- Cloudflare Worker deployment: `kijiji-vehicle-scanner/dashboard/`

The production page is currently served by the scanner Worker at `admin-asyed.pixlo.org`; this Asyed Auto repository is an archived dealership-suite scaffold and is not the live Worker deployment. Keep the subtree synchronized when the scanner changes.
