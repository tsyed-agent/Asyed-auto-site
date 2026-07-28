import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TABLES = [
  'sellers',
  'listings',
  'listing_images',
  'listing_attributes',
  'scrape_runs',
  'scrape_tasks',
  'extractions',
  'listing_valuations',
  'url_checks',
  'deal_scores',
  'seller_classifications',
  'search_observations',
  'listing_snapshots',
];

const RELATED_TABLES = {
  images: 'listing_images',
  attributes: 'listing_attributes',
  extractions: 'extractions',
  classifications: 'seller_classifications',
  valuations: 'listing_valuations',
  url_checks: 'url_checks',
  deal_scores: 'deal_scores',
  search_observations: 'search_observations',
  snapshots: 'listing_snapshots',
};

export function writeDataExports(db, outDir, { databasePath } = {}) {
  const exportDir = join(outDir, 'export');
  mkdirSync(exportDir, { recursive: true });

  const tables = Object.fromEntries(
    TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all()])
  );
  const tableCounts = Object.fromEntries(TABLES.map((table) => [table, tables[table].length]));
  const exportedAt = new Date().toISOString();

  const jsonPath = join(exportDir, 'full.json');
  writeFileSync(
    jsonPath,
    JSON.stringify({ exported_at: exportedAt, database: databasePath || null, table_counts: tableCounts, tables }, null, 2) + '\n'
  );

  const csvPath = join(exportDir, 'listings.csv');
  const listingColumns = db.prepare('PRAGMA table_info(listings)').all().map((column) => column.name);
  const csvColumns = [
    ...listingColumns,
    'seller_json',
    ...Object.keys(RELATED_TABLES).map((key) => `${key}_json`),
  ];
  const sellerById = new Map(tables.sellers.map((seller) => [seller.id, seller]));
  const relatedByListing = Object.fromEntries(
    Object.keys(RELATED_TABLES).map((key) => [key, groupByListing(tables[RELATED_TABLES[key]])])
  );
  const csvRows = tables.listings.map((listing) => {
    const row = { ...listing, seller_json: sellerById.get(listing.seller_id) || null };
    for (const key of Object.keys(RELATED_TABLES)) {
      row[`${key}_json`] = relatedByListing[key].get(listing.id) || [];
    }
    return csvColumns.map((column) => csvValue(row[column]));
  });
  writeFileSync(csvPath, [csvColumns, ...csvRows].map((row) => row.map(csvEscape).join(',')).join('\n') + '\n');

  const observationsCsvPath = join(exportDir, 'search_observations.csv');
  const observationColumns = db.prepare('PRAGMA table_info(search_observations)').all().map((column) => column.name);
  const observationRows = tables.search_observations.map((row) => observationColumns.map((column) => csvValue(row[column])));
  writeFileSync(
    observationsCsvPath,
    [observationColumns, ...observationRows].map((row) => row.map(csvEscape).join(',')).join('\n') + '\n'
  );

  return {
    jsonPath,
    csvPath,
    observationsCsvPath,
    tableCounts,
    listingCount: tables.listings.length,
    observationCount: tables.search_observations.length,
  };
}

function groupByListing(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.listing_id)) grouped.set(row.listing_id, []);
    grouped.get(row.listing_id).push(row);
  }
  return grouped;
}

function csvValue(value) {
  if (value == null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function csvEscape(value) {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}
