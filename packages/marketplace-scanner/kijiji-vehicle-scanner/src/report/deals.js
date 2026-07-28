import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeDealReports(outDir, result) {
  const dealsDir = join(outDir, 'deals');
  mkdirSync(dealsDir, { recursive: true });
  const latestJsonPath = join(dealsDir, 'latest.json');
  const latestMdPath = join(dealsDir, 'latest.md');
  const confirmedJsonPath = join(dealsDir, 'confirmed.json');
  const payload = {
    generated_at: result.generatedAt,
    run_id: result.runId,
    status: result.status,
    stats: result.stats,
    errors: result.errors,
    deals: result.deals.map(toReportDeal),
  };
  const confirmed = result.confirmed.map(toReportDeal);
  writeFileSync(latestJsonPath, JSON.stringify(payload, null, 2));
  writeFileSync(confirmedJsonPath, JSON.stringify(confirmed, null, 2));
  writeFileSync(latestMdPath, toMarkdown(payload));
  return { latestJsonPath, latestMdPath, confirmedJsonPath };
}

function toReportDeal(deal) {
  return {
    id: deal.id,
    dedupe_key: deal.dedupe_key,
    duplicate_listing_ids: deal.duplicate_listing_ids,
    duplicate_sources: deal.duplicate_sources,
    marketplace: deal.marketplace,
    title: deal.title,
    make: deal.make,
    model: deal.model,
    trim: deal.trim,
    year: deal.year,
    km: deal.km,
    asking_price_cents: deal.price_cents,
    currency: deal.currency || 'CAD',
    location: deal.location_name,
    seller_type: deal.seller_type || deal.for_sale_by,
    seller_name: deal.seller_name,
    image_url: deal.first_image_url,
    image_count: deal.image_count,
    live_url: deal.url,
    url_check: deal.url_check,
    valuation_state: deal.valuation_state,
    valuations: deal.valuations,
    deal_score: deal.deal_score,
    seller_classification: deal.seller_classification,
    seller_release_passed: deal.seller_release_passed,
    confirmed: deal.confirmed,
  };
}

function toMarkdown(payload) {
  const lines = [
    '# GTA wholesale vehicle deal report',
    '',
    `- Run: \`${payload.run_id}\``,
    `- Status: **${payload.status}**`,
    `- Generated: ${payload.generated_at}`,
    `- Confirmed deals: **${payload.stats.confirmed}**`,
    `- Live URLs: ${payload.stats.liveUrls} / ${payload.stats.urlChecks}`,
    '',
    '> A vehicle is confirmed only after at least two real valuations, repair-adjusted deal scoring, a successful current URL check, and passing the current-run qualified private-seller gate.',
    '',
    '| Vehicle | Ask | Estimates | Repairs | Post-repair | Margin | Max bid | Seller | Source | URL | Score | Confirmed |',
    '|---|---:|---|---:|---:|---:|---:|---|---|---|---:|---|',
  ];
  for (const deal of payload.deals) {
    const vehicle = [deal.year, deal.make, deal.model, deal.trim].filter(Boolean).join(' ');
    const ask = deal.asking_price_cents == null
      ? 'n/a'
      : `$${(deal.asking_price_cents / 100).toLocaleString('en-CA')}`;
    const urlState = deal.url_check?.ok ? `[live](${deal.live_url})` : `stale/unverified`;
    const estimates = deal.valuations?.length
      ? deal.valuations.map((value) => `${value.method}: ${money(value.estimated_value_cents)}`).join('<br>')
      : 'pending';
    const score = deal.deal_score;

    let sellerText = 'unknown';
    if (deal.seller_classification) {
      const sc = deal.seller_classification;
      const pct = Math.round((sc.private_confidence ?? 0) * 100);
      const conflictMarker = sc.conflict ? ' [conflict]' : '';
      const codes = sc.reason_codes?.length ? ` (${sc.reason_codes.join(',')})` : '';
      sellerText = `${sc.classification} ${pct}%${conflictMarker}${codes}`;
    }

    lines.push(
      `| ${escapeCell(vehicle || deal.title || deal.id)}<br>${deal.km == null ? 'n/a' : Number(deal.km).toLocaleString('en-CA')} km | ${ask} | ${estimates} | ${money(score?.repair_cost_cents)} | ${money(score?.market_after_repairs_cents)} | ${money(score?.residual_margin_cents)} | ${money(score?.components?.max_bid_cents)} | ${escapeCell(sellerText)} | ${deal.marketplace || 'n/a'} | ${urlState} | ${score?.score ?? 'n/a'} | ${deal.confirmed ? 'yes' : 'no'} |`
    );
  }
  if (!payload.deals.length) lines.push('| No policy-pass candidates in this run | | | | | | | | | | | |');
  lines.push('', '## Verification notes', '');
  lines.push('- `confirmed.json` is generated from the `confirmed` boolean, which requires `url_check.ok`, `deal_score.is_deal`, at least two distinct valid valuations, and passing the current-run qualified private-seller gate.');
  lines.push('- Test fixtures are not read by the runtime report pipeline.');
  if (payload.errors?.length) {
    lines.push('', '## Pipeline errors', '');
    for (const error of payload.errors) lines.push(`- ${error.stage}: ${error.error}`);
  }
  return `${lines.join('\n')}\n`;
}

function escapeCell(value) {
  return String(value || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

function money(cents) {
  return Number.isFinite(cents)
    ? new Intl.NumberFormat('en-CA', {
      style: 'currency',
      currency: 'CAD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(cents / 100)
    : 'n/a';
}
