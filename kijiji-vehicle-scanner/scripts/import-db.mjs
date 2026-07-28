#!/usr/bin/env node
import { importMarketplaceFromDb } from '../src/db/import.js';

const [sourcePath, targetPath, marketplace] = process.argv.slice(2);

if (!sourcePath || !targetPath || !marketplace) {
  console.error(
    'usage: node scripts/import-db.mjs <source-sqlite> <target-sqlite> <marketplace>'
  );
  process.exit(1);
}

const result = importMarketplaceFromDb({ sourcePath, targetPath, marketplace });
console.log(JSON.stringify(result, null, 2));
