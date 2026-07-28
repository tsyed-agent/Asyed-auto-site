import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { openDb } from './repo.js';

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/i;

function assertIdentifier(value, label) {
  if (!IDENTIFIER.test(value)) throw new Error(`Invalid ${label}: ${value}`);
}

function tableColumns(db, table, { omit = [] } = {}) {
  assertIdentifier(table, 'table name');
  const omitted = new Set(omit);
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => column.name)
    .filter((column) => !omitted.has(column));
}

function commonColumns(source, target, table, options) {
  const sourceColumns = new Set(tableColumns(source, table, options));
  return tableColumns(target, table, options).filter((column) => sourceColumns.has(column));
}

function upsertStatement(db, table, columns, conflictColumns) {
  for (const column of [...columns, ...conflictColumns]) assertIdentifier(column, 'column name');
  const updates = columns
    .filter((column) => !conflictColumns.includes(column))
    .map((column) => {
      if (table === 'listings' && column === 'first_seen_at') {
        return `${column}=MIN(${table}.${column}, excluded.${column})`;
      }
      if (table === 'listings' && (column === 'last_seen_at' || column === 'updated_at')) {
        return `${column}=MAX(${table}.${column}, excluded.${column})`;
      }
      if (table === 'listings' && columns.includes('updated_at')) {
        return `${column}=CASE
          WHEN COALESCE(excluded.updated_at, '') >= COALESCE(${table}.updated_at, '')
            THEN COALESCE(excluded.${column}, ${table}.${column})
          ELSE ${table}.${column}
        END`;
      }
      return `${column}=COALESCE(excluded.${column}, ${table}.${column})`;
    })
    .join(', ');
  const values = columns.map((column) => `@${column}`).join(', ');
  return db.prepare(`
    INSERT INTO ${table} (${columns.join(', ')})
    VALUES (${values})
    ON CONFLICT(${conflictColumns.join(', ')}) DO UPDATE SET ${updates}
  `);
}

function copyRows(db, table, columns, conflictColumns, rows) {
  if (!rows.length) return;
  const statement = upsertStatement(db, table, columns, conflictColumns);
  for (const row of rows) statement.run(row);
}

function listingRows(source, columns, marketplace) {
  return source
    .prepare(`SELECT ${columns.join(', ')} FROM listings WHERE marketplace = ?`)
    .all(marketplace);
}

function childRows(source, table, columns, marketplace) {
  assertIdentifier(table, 'table name');
  return source
    .prepare(`
      SELECT ${columns.map((column) => `child.${column}`).join(', ')}
      FROM ${table} child
      JOIN listings listing ON listing.id = child.listing_id
      WHERE listing.marketplace = ?
    `)
    .all(marketplace);
}

function referencedSellers(source, columns, listings) {
  const sellerIds = [...new Set(listings.map((listing) => listing.seller_id).filter(Boolean))];
  if (!sellerIds.length) return [];
  const statement = source.prepare(`SELECT ${columns.join(', ')} FROM sellers WHERE id = ?`);
  return sellerIds.map((sellerId) => statement.get(sellerId)).filter(Boolean);
}

function referencedRuns(source, columns, rows) {
  const runIds = [...new Set(rows.map((row) => row.run_id).filter(Boolean))];
  if (!runIds.length) return [];
  const statement = source.prepare(`SELECT ${columns.join(', ')} FROM scrape_runs WHERE id = ?`);
  return runIds.map((runId) => statement.get(runId)).filter(Boolean);
}

function countMarketplaceRows(db, table, marketplace) {
  assertIdentifier(table, 'table name');
  if (table === 'listings') {
    return db.prepare(`SELECT COUNT(*) n FROM listings WHERE marketplace = ?`).get(marketplace).n;
  }
  return db.prepare(`
    SELECT COUNT(*) n
    FROM ${table} child
    JOIN listings listing ON listing.id = child.listing_id
    WHERE listing.marketplace = ?
  `).get(marketplace).n;
}

/**
 * Merge one marketplace and its dashboard-facing dependent records from a
 * read-only SQLite database into the scanner's working database.
 *
 * The operation is idempotent, never deletes rows, preserves the earliest
 * first_seen_at and latest last_seen_at/updated_at, and commits atomically.
 */
export function importMarketplaceFromDb({ sourcePath, targetPath, marketplace }) {
  if (!sourcePath || !targetPath || !marketplace) {
    throw new Error('sourcePath, targetPath, and marketplace are required');
  }
  if (resolve(sourcePath) === resolve(targetPath)) {
    throw new Error('Source and target databases must be different files');
  }

  const source = new DatabaseSync(sourcePath, { readOnly: true });
  const target = openDb(targetPath);

  try {
    const quickCheck = source.prepare('PRAGMA quick_check').get();
    if (quickCheck?.quick_check !== 'ok') {
      throw new Error(`Source database quick_check failed: ${quickCheck?.quick_check || 'unknown'}`);
    }

    const listingColumns = commonColumns(source, target, 'listings');
    const sellerColumns = commonColumns(source, target, 'sellers');
    const imageColumns = commonColumns(source, target, 'listing_images', { omit: ['id'] });
    const attributeColumns = commonColumns(source, target, 'listing_attributes', { omit: ['id'] });
    const extractionColumns = commonColumns(source, target, 'extractions', { omit: ['id'] });
    const classificationColumns = commonColumns(source, target, 'seller_classifications', {
      omit: ['id'],
    });
    const runColumns = commonColumns(source, target, 'scrape_runs');

    const listings = listingRows(source, listingColumns, marketplace);
    const sellers = referencedSellers(source, sellerColumns, listings);
    const images = childRows(source, 'listing_images', imageColumns, marketplace);
    const attributes = childRows(source, 'listing_attributes', attributeColumns, marketplace);
    const extractions = childRows(source, 'extractions', extractionColumns, marketplace);
    const classifications = childRows(
      source,
      'seller_classifications',
      classificationColumns,
      marketplace
    );
    const runs = referencedRuns(source, runColumns, classifications);
    const targetListingsBefore = countMarketplaceRows(target, 'listings', marketplace);

    target.exec('BEGIN IMMEDIATE');
    try {
      copyRows(target, 'scrape_runs', runColumns, ['id'], runs);
      copyRows(target, 'sellers', sellerColumns, ['id'], sellers);
      copyRows(target, 'listings', listingColumns, ['id'], listings);
      copyRows(target, 'listing_images', imageColumns, ['listing_id', 'position'], images);
      copyRows(
        target,
        'listing_attributes',
        attributeColumns,
        ['listing_id', 'canonical_name'],
        attributes
      );
      copyRows(
        target,
        'extractions',
        extractionColumns,
        ['listing_id', 'extractor', 'key'],
        extractions
      );
      copyRows(
        target,
        'seller_classifications',
        classificationColumns,
        ['listing_id', 'run_id'],
        classifications
      );
      target.exec('COMMIT');
    } catch (error) {
      target.exec('ROLLBACK');
      throw error;
    }

    return {
      marketplace,
      sourceListings: listings.length,
      targetListingsBefore,
      targetListingsAfter: countMarketplaceRows(target, 'listings', marketplace),
      imagesAfter: countMarketplaceRows(target, 'listing_images', marketplace),
      attributesAfter: countMarketplaceRows(target, 'listing_attributes', marketplace),
      extractionsAfter: countMarketplaceRows(target, 'extractions', marketplace),
      classificationsAfter: countMarketplaceRows(target, 'seller_classifications', marketplace),
      referencedRuns: runs.length,
    };
  } finally {
    source.close();
    target.close();
  }
}
