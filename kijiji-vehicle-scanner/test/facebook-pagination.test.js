import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FacebookClient } from '../src/facebook/client.js';

function edge(id) {
  return {
    node: {
      __typename: 'MarketplaceFeedListingStoryObject',
      listing: {
        id,
        marketplace_listing_title: `2018 Honda Civic ${id}`,
        listing_price: { formatted_amount: '$7,000' },
        primary_listing_photo: { image: { uri: `https://images.test/${id}.jpg` } },
        is_sold: false,
        is_live: true,
        is_pending: false,
        is_hidden: false,
      },
    },
  };
}

describe('Facebook search pagination', () => {
  it('fails closed when production collection is enabled without a proxy', () => {
    assert.throws(
      () => new FacebookClient({ requireProxy: true, proxyUrl: '' }),
      /requires SMARTPROXY_URL/
    );
  });

  it('follows cursors to exhaustion and deduplicates repeated promoted listings', async () => {
    const cursors = [];
    const graphql = async (docId, variablesJson) => {
      const variables = JSON.parse(variablesJson);
      if (docId === '5585904654783609') {
        return {
          data: {
            city_street_search: {
              street_results: {
                edges: [
                  {
                    node: {
                      location: { latitude: 43.65, longitude: -79.38 },
                      single_line_address: 'Toronto, Ontario',
                    },
                  },
                ],
              },
            },
          },
        };
      }
      cursors.push(variables.cursor ?? null);
      if (!variables.cursor) {
        return {
          data: {
            marketplace_search: {
              feed_units: {
                edges: [edge('1'), edge('2')],
                page_info: { has_next_page: true, end_cursor: 'cursor-1' },
              },
            },
          },
        };
      }
      return {
        data: {
          marketplace_search: {
            feed_units: {
              edges: [edge('2'), edge('3')],
              page_info: { has_next_page: false, end_cursor: null },
            },
          },
        },
      };
    };
    const client = new FacebookClient({
      userAgent: 'test',
      delayMs: 0,
      jitterMs: 0,
      graphql,
    });

    const result = await client.searchModel(
      { make: 'Honda', model: 'Civic', query: 'Honda Civic' },
      { radiusKm: 100, minPrice: 3000, maxPrice: 8000, maxPages: 100, limit: 50 }
    );

    assert.deepEqual(cursors, [null, 'cursor-1']);
    assert.deepEqual(result.listings.map((listing) => listing.id), ['fb_1', 'fb_2', 'fb_3']);
    assert.equal(result.pagesFetched, 2);
    assert.equal(result.stopReason, 'exhausted');
  });

  it('stops a repeated cursor cycle without dropping already collected listings', async () => {
    let searchCalls = 0;
    const graphql = async (docId) => {
      if (docId === '5585904654783609') {
        return {
          data: {
            city_street_search: {
              street_results: {
                edges: [{ node: { location: { latitude: 1, longitude: 2 } } }],
              },
            },
          },
        };
      }
      searchCalls += 1;
      return {
        data: {
          marketplace_search: {
            feed_units: {
              edges: [edge(String(searchCalls))],
              page_info: { has_next_page: true, end_cursor: 'same-cursor' },
            },
          },
        },
      };
    };
    const client = new FacebookClient({
      userAgent: 'test',
      delayMs: 0,
      jitterMs: 0,
      graphql,
    });

    const result = await client.searchModel(
      { make: 'Honda', model: 'Civic' },
      { maxPages: 100 }
    );

    assert.equal(searchCalls, 2);
    assert.equal(result.stopReason, 'cursor_cycle');
    assert.equal(result.listings.length, 2);
  });
});
