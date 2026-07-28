import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeReports(outDir, result) {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, 'latest.json');
  const mdPath = join(outDir, 'latest.md');
  const newPath = join(outDir, 'new-alerts.json');

  const payload = {
    generatedAt: result.finishedAt,
    runId: result.runId,
    status: result.status,
    location: result.location,
    stats: result.stats,
    errors: result.errors,
    matches: result.matches,
    newAlerts: result.newAlerts,
  };

  writeFileSync(jsonPath, JSON.stringify(payload, null, 2));
  writeFileSync(newPath, JSON.stringify(result.newAlerts, null, 2));
  writeFileSync(mdPath, toMarkdown(payload));

  return { jsonPath, mdPath, newPath };
}

function toMarkdown(p) {
  const lines = [];
  lines.push(`# Kijiji vehicle scan`);
  lines.push('');
  lines.push(`- **Run:** \`${p.runId}\``);
  lines.push(`- **Status:** **${p.status}**`);
  lines.push(`- **Location:** ${p.location}`);
  lines.push(`- **Generated:** ${p.generatedAt}`);
  lines.push('');
  lines.push(`## Stats`);
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|--------|------:|');
  const s = p.stats || {};
  for (const [k, v] of Object.entries(s)) {
    if (typeof v === 'object') continue;
    lines.push(`| ${k} | ${v} |`);
  }
  lines.push('');
  lines.push(`Circuit: \`${JSON.stringify(s.circuit || {})}\``);
  lines.push('');

  if (p.errors?.length) {
    lines.push(`## Errors (${p.errors.length})`);
    for (const e of p.errors) {
      lines.push(`- \`${e.stage || ''} ${e.task || e.id || ''}\`: ${e.error}`);
    }
    lines.push('');
  }

  const alerts = (p.matches || []).filter((m) => m.tier === 'alert');
  const reviews = (p.matches || []).filter((m) => m.tier === 'review');

  lines.push(`## Alert matches (${alerts.length})`);
  lines.push('');
  for (const m of alerts) lines.push(listingBlock(m));

  lines.push(`## Review matches (${reviews.length})`);
  lines.push('');
  for (const m of reviews.slice(0, 40)) lines.push(listingBlock(m));

  lines.push(`## New alerts this run (${(p.newAlerts || []).length})`);
  for (const m of p.newAlerts || []) {
    lines.push(
      `- [${m.year || '?'} ${m.make} ${m.model} · ${m.km?.toLocaleString?.() || '?'} km · $${m.price ?? '?'}](${m.url}) — ${m.seller_name || 'unknown seller'}`
    );
  }

  return lines.join('\n');
}

function listingBlock(m) {
  const price =
    m.price != null
      ? `$${Number(m.price).toLocaleString('en-CA')}`
      : m.price_cents != null
        ? `$${(m.price_cents / 100).toLocaleString('en-CA')}`
        : '?';
  const lines = [];
  lines.push(`### ${m.title || `${m.make} ${m.model}`}`);
  lines.push(
    `- **${m.make || m.search_make || '?'} ${m.model || m.search_model || '?'}** · ${m.year || '?'} · ${m.km?.toLocaleString?.() || '?'} km · ${price}`
  );
  lines.push(
    `- Location: ${m.location_name || 'n/a'} · Seller: ${m.seller_name || m.seller?.name || 'n/a'} (${m.for_sale_by || m.seller_type || '?'})`
  );
  lines.push(`- Condition: ${m.condition || '?'} · Posted: ${m.posted_at || '?'}`);
  lines.push(`- Tier: \`${m.tier}\` · images: ${m.image_count || 0}`);
  if (m.first_image_url) lines.push(`- First photo pointer: ${m.first_image_url}`);
  lines.push(`- [Listing](${m.url})`);
  if (m.description_text) {
    const d = String(m.description_text);
    lines.push('');
    lines.push(d.slice(0, 600) + (d.length > 600 ? '…' : ''));
  }
  lines.push('');
  return lines.join('\n');
}
