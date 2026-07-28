-- Kijiji vehicle scanner schema (SQLite)

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sellers (
  id TEXT PRIMARY KEY,                  -- Kijiji poster/profile id
  name TEXT,
  seller_type TEXT,                     -- FSBO | COMMERCIAL | ...
  user_type TEXT,                       -- FSBO | PV_DEALER | ...
  profile_path TEXT,
  phone TEXT,
  website_url TEXT,
  logo_url TEXT,
  verified INTEGER DEFAULT 0,
  listing_count INTEGER,
  raw_json TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS listings (
  id TEXT PRIMARY KEY,                  -- marketplace-prefixed when needed (at_*, fb_*)
  marketplace TEXT DEFAULT 'kijiji',    -- kijiji | autotrader | facebook
  url TEXT NOT NULL UNIQUE,
  title TEXT,
  description_html TEXT,
  description_text TEXT,
  price_cents INTEGER,                  -- dollars*100
  currency TEXT DEFAULT 'CAD',
  price_rating TEXT,                    -- FAIR / GOOD / ...
  year INTEGER,
  km INTEGER,
  condition TEXT,                       -- Used / New / ...
  make TEXT,
  model TEXT,
  trim TEXT,
  vin TEXT,
  body_type TEXT,
  color TEXT,
  transmission TEXT,
  drivetrain TEXT,
  fuel_type TEXT,
  doors INTEGER,
  seats INTEGER,
  for_sale_by TEXT,                     -- Owner / Dealer
  location_name TEXT,
  address TEXT,
  latitude REAL,
  longitude REAL,
  posted_at TEXT,                       -- activationDate
  sorting_at TEXT,                      -- sortingDate (bumped)
  end_at TEXT,
  status TEXT,
  ad_source TEXT,
  is_top_ad INTEGER DEFAULT 0,
  is_price_drop INTEGER DEFAULT 0,
  is_dealer INTEGER DEFAULT 0,
  youtube_video_id TEXT,
  carfax_url TEXT,
  first_image_url TEXT,                 -- pointer only
  image_count INTEGER DEFAULT 0,
  seller_id TEXT REFERENCES sellers(id),
  dedupe_key TEXT,                      -- VIN or normalized cross-source identity
  vehicle_key TEXT,                     -- physical-car cluster id from entity resolution
  tier TEXT,                            -- alert | review | discard | raw
  filter_reasons TEXT,                  -- JSON array
  search_make TEXT,
  search_model TEXT,
  -- 'listing' when the listing stated its own model, 'search' when we fell back to
  -- the model of the query that found it (see resolveModelName in orchestrator.js).
  -- A 'search' value is a guess and must not be priced as fact: the hedonic fit uses
  -- a per-model dummy, so a guessed model prices the car as whatever it was filed under.
  model_source TEXT,
  policy_version INTEGER,
  raw_search_json TEXT,
  raw_detail_json TEXT,
  enriched_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- Delisting state, written by scripts/liveness-sweep.mjs. last_seen_at cannot
  -- serve this purpose: it only records that a listing appeared in a search result,
  -- so a car that sold the day after its last scan looks identical to one still for
  -- sale. dead_strikes requires consecutive dead readings before delisted_at is set,
  -- so a single timeout or bot-block never removes a live car.
  delisted_at TEXT,
  delisted_reason TEXT,
  dead_strikes INTEGER DEFAULT 0,
  last_checked_at TEXT
);

CREATE TABLE IF NOT EXISTS listing_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  url TEXT NOT NULL,                    -- canonical CDN URL (pointer)
  url_thumb TEXT,
  url_medium TEXT,
  url_full TEXT,
  UNIQUE(listing_id, position)
);

CREATE TABLE IF NOT EXISTS listing_attributes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  canonical_name TEXT NOT NULL,
  name TEXT,
  value TEXT,
  UNIQUE(listing_id, canonical_name)
);

CREATE TABLE IF NOT EXISTS scrape_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT,
  location TEXT,
  stats_json TEXT,
  error_json TEXT
);

CREATE TABLE IF NOT EXISTS scrape_tasks (
  run_id TEXT NOT NULL REFERENCES scrape_runs(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  state TEXT NOT NULL,
  detail_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, task_key)
);

CREATE TABLE IF NOT EXISTS extractions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  extractor TEXT NOT NULL,              -- e.g. keywords, salvage, features
  key TEXT NOT NULL,
  value TEXT,
  confidence REAL,
  created_at TEXT NOT NULL,
  UNIQUE(listing_id, extractor, key)
);

CREATE TABLE IF NOT EXISTS listing_valuations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES scrape_runs(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  estimated_value_cents INTEGER NOT NULL CHECK(estimated_value_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'CAD',
  sample_size INTEGER NOT NULL DEFAULT 0 CHECK(sample_size >= 0),
  private_sample_size INTEGER NOT NULL DEFAULT 0 CHECK(private_sample_size >= 0),
  dealer_sample_size INTEGER NOT NULL DEFAULT 0 CHECK(dealer_sample_size >= 0),
  confidence REAL CHECK(confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  evidence_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(listing_id, run_id, method)
);

CREATE TABLE IF NOT EXISTS url_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES scrape_runs(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  ok INTEGER NOT NULL CHECK(ok IN (0, 1)),
  http_status INTEGER,
  final_url TEXT,
  soft_404 INTEGER NOT NULL DEFAULT 0 CHECK(soft_404 IN (0, 1)),
  reason TEXT,
  checked_at TEXT NOT NULL,
  UNIQUE(listing_id, run_id)
);

CREATE TABLE IF NOT EXISTS deal_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES scrape_runs(id) ON DELETE CASCADE,
  score REAL NOT NULL CHECK(score >= 0 AND score <= 100),
  asking_price_cents INTEGER CHECK(asking_price_cents IS NULL OR asking_price_cents >= 0),
  estimated_market_cents INTEGER CHECK(estimated_market_cents IS NULL OR estimated_market_cents >= 0),
  repair_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK(repair_cost_cents >= 0),
  market_after_repairs_cents INTEGER CHECK(market_after_repairs_cents IS NULL OR market_after_repairs_cents >= 0),
  residual_margin_cents INTEGER,
  residual_margin_percent REAL,
  required_discount_cents INTEGER CHECK(required_discount_cents IS NULL OR required_discount_cents >= 0),
  is_deal INTEGER NOT NULL CHECK(is_deal IN (0, 1)),
  seller_confidence REAL CHECK(seller_confidence IS NULL OR (seller_confidence >= 0 AND seller_confidence <= 1)),
  risk_flags_json TEXT,
  components_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(listing_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_listings_make_model ON listings(make, model);
CREATE INDEX IF NOT EXISTS idx_listings_year ON listings(year);
CREATE INDEX IF NOT EXISTS idx_listings_km ON listings(km);
CREATE INDEX IF NOT EXISTS idx_listings_price ON listings(price_cents);
CREATE INDEX IF NOT EXISTS idx_listings_posted ON listings(posted_at);
CREATE INDEX IF NOT EXISTS idx_listings_tier ON listings(tier);
CREATE INDEX IF NOT EXISTS idx_listings_seller ON listings(seller_id);
CREATE INDEX IF NOT EXISTS idx_listings_is_dealer ON listings(is_dealer);
CREATE INDEX IF NOT EXISTS idx_images_listing ON listing_images(listing_id);
CREATE INDEX IF NOT EXISTS idx_attrs_listing ON listing_attributes(listing_id);
CREATE INDEX IF NOT EXISTS idx_listings_fts_help ON listings(title, make, model, location_name);
CREATE INDEX IF NOT EXISTS idx_valuations_listing ON listing_valuations(listing_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_valuations_run ON listing_valuations(run_id, method);
CREATE INDEX IF NOT EXISTS idx_url_checks_listing ON url_checks(listing_id, checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_url_checks_run ON url_checks(run_id, ok);
CREATE INDEX IF NOT EXISTS idx_deal_scores_listing ON deal_scores(listing_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deal_scores_run ON deal_scores(run_id, is_deal, score DESC);

CREATE TABLE IF NOT EXISTS seller_classifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES scrape_runs(id) ON DELETE CASCADE,
  classification TEXT NOT NULL CHECK (classification IN ('private', 'dealer', 'unknown')),
  confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  private_confidence REAL NOT NULL CHECK (private_confidence >= 0.0 AND private_confidence <= 1.0),
  conflict INTEGER NOT NULL DEFAULT 0 CHECK (conflict IN (0, 1)),
  reason_codes_json TEXT NOT NULL,
  signals_json TEXT NOT NULL,
  classified_at TEXT NOT NULL,
  UNIQUE(listing_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_seller_classifications_listing ON seller_classifications(listing_id, classified_at DESC);
CREATE INDEX IF NOT EXISTS idx_seller_classifications_run ON seller_classifications(run_id, classification, private_confidence);

-- Durable archive for every search result observed by an archive pull. Unlike
-- listings, these rows are not discarded for dealer status or filter verdicts.
CREATE TABLE IF NOT EXISTS search_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES scrape_runs(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  source TEXT NOT NULL,
  page_url TEXT NOT NULL,
  position INTEGER NOT NULL,
  external_id TEXT,
  listing_id TEXT REFERENCES listings(id) ON DELETE SET NULL,
  listing_url TEXT,
  year INTEGER,
  km INTEGER,
  price_cents INTEGER,
  is_dealer INTEGER,
  raw_json TEXT NOT NULL,
  normalized_json TEXT NOT NULL,
  observation_key TEXT NOT NULL UNIQUE,
  detail_status TEXT NOT NULL DEFAULT 'pending',
  detail_error TEXT,
  observed_at TEXT NOT NULL,
  detail_started_at TEXT,
  detail_finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_search_observations_run ON search_observations(run_id, source, task_key);
CREATE INDEX IF NOT EXISTS idx_search_observations_listing ON search_observations(listing_id);
CREATE INDEX IF NOT EXISTS idx_search_observations_status ON search_observations(run_id, detail_status);

-- Run-scoped detail snapshots prevent the current listings row from being the
-- only copy of a listing after a later pull updates its fields.
CREATE TABLE IF NOT EXISTS listing_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES scrape_runs(id) ON DELETE CASCADE,
  observation_id INTEGER REFERENCES search_observations(id) ON DELETE SET NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  detail_error TEXT,
  normalized_json TEXT,
  raw_detail_json TEXT,
  captured_at TEXT NOT NULL,
  UNIQUE(listing_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_listing_snapshots_listing ON listing_snapshots(listing_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_listing_snapshots_run ON listing_snapshots(run_id, source, status);

-- Explainable audit trail of the entity-resolution decisions: which listing pairs
-- the matcher scored as the same car (or a candidate), with the probability.
CREATE TABLE IF NOT EXISTS listing_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_a TEXT NOT NULL,
  listing_b TEXT NOT NULL,
  match_prob REAL NOT NULL,
  decision TEXT NOT NULL,               -- match | candidate
  vehicle_key TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(listing_a, listing_b)
);

CREATE INDEX IF NOT EXISTS idx_listing_links_a ON listing_links(listing_a);
CREATE INDEX IF NOT EXISTS idx_listing_links_b ON listing_links(listing_b);

-- AutoTrader.ca private-seller price-estimate cache, keyed by taxonomy model id
-- and deduped style tuple x mileage bucket. Populated by `at-estimates`; a fresh
-- row is skipped on the next run so the harvester only fills gaps.
CREATE TABLE IF NOT EXISTS at_estimates (
  model_id INTEGER NOT NULL,
  make TEXT NOT NULL,
  model TEXT NOT NULL,
  year INTEGER NOT NULL,
  body_id INTEGER NOT NULL,
  body TEXT,
  fuel_id TEXT NOT NULL,
  transmission_id TEXT NOT NULL,
  doors INTEGER NOT NULL,
  msrp INTEGER NOT NULL DEFAULT 0,
  trims TEXT,
  style_ids TEXT,
  km INTEGER NOT NULL,
  price_min INTEGER,
  price_median INTEGER,
  price_max INTEGER,
  postal_code TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (model_id, year, body_id, fuel_id, transmission_id, doors, msrp, km)
);
CREATE INDEX IF NOT EXISTS idx_at_estimates_model_year ON at_estimates(make, model, year, km);
