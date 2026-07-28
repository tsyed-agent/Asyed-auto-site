import http from 'node:http';
import { URL } from 'node:url';
import { isAllowedImageHost, rewriteImageRule } from '../db/repo.js';

/**
 * Lightweight HTTP API for search + image streaming (URL pointers, no local image storage).
 */
export function createApiServer({ repo, config, port = 8787 }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const path = url.pathname;
      const method = req.method || 'GET';

      if (method === 'GET' && path === '/api/health') {
        return json(res, {
          ok: true,
          service: 'kijiji-vehicle-scanner',
          location: config.defaults.location_id,
        });
      }

      if (method === 'GET' && path === '/api/listings') {
        const q = Object.fromEntries(url.searchParams.entries());
        const result = repo.search(q);
        if (q.lite === '1' || q.lite === 'true') {
          result.results = result.results.map(toLiteListing);
        }
        return json(res, result);
      }

      if (method === 'GET' && path.startsWith('/api/listings/')) {
        const parts = path.split('/').filter(Boolean); // api listings :id ...
        const id = parts[2];
        if (parts[3] === 'images') {
          const listing = repo.getListing(id, {
            includeImages: true,
            includeAttributes: false,
            includeSeller: false,
            includeExtractions: false,
          });
          if (!listing) return json(res, { error: 'not_found' }, 404);
          return json(res, {
            listing_id: id,
            count: listing.images?.length || 0,
            first_image_url: listing.first_image_url,
            images: (listing.images || []).map((img, i) => ({
              position: img.position,
              stream: {
                thumb: `/api/images/${id}/${i}?size=thumb`,
                medium: `/api/images/${id}/${i}?size=medium`,
                full: `/api/images/${id}/${i}?size=full`,
              },
              pointers: {
                url: img.url,
                url_thumb: img.url_thumb,
                url_medium: img.url_medium,
                url_full: img.url_full,
              },
            })),
          });
        }

        const listing = repo.getListing(id);
        if (!listing) return json(res, { error: 'not_found' }, 404);
        listing.image_streams = (listing.images || []).map((_, i) => ({
          position: i,
          thumb: `/api/images/${id}/${i}?size=thumb`,
          medium: `/api/images/${id}/${i}?size=medium`,
          full: `/api/images/${id}/${i}?size=full`,
        }));
        return json(res, listing);
      }

      if ((method === 'GET' || method === 'HEAD') && path.startsWith('/api/images/')) {
        // /api/images/:listingId/:index?size=thumb|medium|full&mode=redirect|proxy
        const parts = path.split('/').filter(Boolean);
        const listingId = parts[2];
        const index = Number(parts[3]);
        const size = url.searchParams.get('size') || 'medium';
        const mode = url.searchParams.get('mode') || 'redirect';

        const img = repo.getImage(listingId, index);
        if (!img) return json(res, { error: 'image_not_found' }, 404);

        let target =
          size === 'thumb' ? img.url_thumb : size === 'full' ? img.url_full : img.url_medium;
        target = target || img.url;
        if (!target || !isAllowedImageHost(target)) {
          return json(res, { error: 'invalid_image_host' }, 400);
        }

        if (size === 'thumb') target = rewriteImageRule(target, 'kijijica-200-jpg');
        if (size === 'medium') target = rewriteImageRule(target, 'kijijica-640-webp');
        if (size === 'full') target = rewriteImageRule(target, null);

        if (mode === 'redirect') {
          res.writeHead(302, {
            Location: target,
            'Cache-Control': 'public, max-age=86400',
          });
          return res.end();
        }

        if (method === 'HEAD') {
          const upstream = await fetch(target, {
            method: 'HEAD',
            headers: {
              'user-agent': config.defaults.user_agent,
              accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
              referer: 'https://www.kijiji.ca/',
            },
          });
          res.writeHead(upstream.ok ? 200 : 502, {
            'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
            'X-Image-Source': 'kijiji-cdn-pointer',
          });
          return res.end();
        }

        const upstream = await fetch(target, {
          headers: {
            'user-agent': config.defaults.user_agent,
            accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
            referer: 'https://www.kijiji.ca/',
          },
        });
        if (!upstream.ok) {
          return json(res, { error: `upstream_${upstream.status}` }, 502);
        }
        const ct = upstream.headers.get('content-type') || 'image/jpeg';
        res.writeHead(200, {
          'Content-Type': ct,
          'Cache-Control': 'public, max-age=86400',
          'X-Image-Source': 'kijiji-cdn-pointer',
        });
        const buf = Buffer.from(await upstream.arrayBuffer());
        return res.end(buf);
      }

      if (method === 'GET' && path.startsWith('/api/sellers/')) {
        const id = path.split('/')[3];
        const seller = repo.db.prepare('SELECT * FROM sellers WHERE id = ?').get(id);
        if (!seller) return json(res, { error: 'not_found' }, 404);
        const listings = repo.search({ seller_id: id, tier: 'all', limit: 100 });
        return json(res, {
          seller,
          listings: listings.results.map(toLiteListing),
          total: listings.total,
        });
      }

      if (method === 'GET' && path === '/api/stats') {
        const stats = {
          listings: repo.db.prepare('SELECT COUNT(*) n FROM listings').get().n,
          alerts: repo.db.prepare(`SELECT COUNT(*) n FROM listings WHERE tier='alert'`).get().n,
          images: repo.db.prepare('SELECT COUNT(*) n FROM listing_images').get().n,
          sellers: repo.db.prepare('SELECT COUNT(*) n FROM sellers').get().n,
          runs: repo.db.prepare('SELECT COUNT(*) n FROM scrape_runs').get().n,
          by_make: repo.db
            .prepare(
              `SELECT make, COUNT(*) n FROM listings WHERE make IS NOT NULL GROUP BY make ORDER BY n DESC`
            )
            .all(),
          recent_runs: repo.db
            .prepare(
              `SELECT id, started_at, finished_at, status, location FROM scrape_runs ORDER BY started_at DESC LIMIT 5`
            )
            .all(),
        };
        return json(res, stats);
      }

      if (method === 'GET' && path === '/api/runs') {
        const rows = repo.db
          .prepare(
            `SELECT id, started_at, finished_at, status, location, stats_json FROM scrape_runs ORDER BY started_at DESC LIMIT 20`
          )
          .all()
          .map((r) => ({
            id: r.id,
            started_at: r.started_at,
            finished_at: r.finished_at,
            status: r.status,
            location: r.location,
            stats: safeParse(r.stats_json),
          }));
        return json(res, { runs: rows });
      }

      if (method === 'GET' && (path === '/' || path === '/api')) {
        return json(res, {
          name: 'Kijiji Vehicle Scanner API',
          notes: [
            'Images are CDN URL pointers only — not downloaded into the DB.',
            'Use /api/images/:id/:i?mode=redirect (default) or mode=proxy to stream on demand.',
            'Search with lite=1 to omit long description fields.',
            'private_only is fail-closed and requires stored classification evidence.',
          ],
          endpoints: [
            'GET /api/health',
            'GET /api/stats',
            'GET /api/runs',
            'GET /api/listings?make=&model=&year_min=&year_max=&max_km=&min_price=&max_price=&q=&tier=&condition=&for_sale_by=&location=&seller_id=&marketplace=&private_only=&minimum_private_confidence=&is_dealer=&has_images=&sort=&limit=&offset=&lite=',
            'GET /api/listings/:id',
            'GET /api/listings/:id/images',
            'GET|HEAD /api/images/:listingId/:index?size=thumb|medium|full&mode=redirect|proxy',
            'GET /api/sellers/:id',
          ],
          sort_options: [
            'posted_at_desc',
            'posted_at_asc',
            'price_asc',
            'price_desc',
            'km_asc',
            'year_desc',
            'seen_desc',
          ],
        });
      }

      json(res, { error: 'not_found', path }, 404);
    } catch (err) {
      console.error('[api]', err);
      json(res, { error: String(err.message || err) }, 500);
    }
  });

  server.listen(port, () => {
    console.error(`[api] listening on http://127.0.0.1:${port}`);
  });
  return server;
}

function toLiteListing(r) {
  return {
    id: r.id,
    marketplace: r.marketplace || null,
    url: r.url,
    title: r.title,
    price: r.price,
    price_cents: r.price_cents,
    currency: r.currency,
    year: r.year,
    km: r.km,
    condition: r.condition,
    make: r.make,
    model: r.model,
    trim: r.trim,
    for_sale_by: r.for_sale_by,
    location_name: r.location_name,
    posted_at: r.posted_at,
    first_image_url: r.first_image_url,
    image_count: r.image_count,
    seller_id: r.seller_id,
    seller_name: r.seller_name || null,
    seller_type: r.seller_type || null,
    tier: r.tier,
    is_dealer: r.is_dealer,
    vin: r.vin,
    seller_classification: r.seller_classification || null,
  };
}

function safeParse(s) {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function json(res, body, status = 200) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(payload);
}
