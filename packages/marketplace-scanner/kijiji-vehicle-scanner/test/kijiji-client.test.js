import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { KijijiClient } from '../src/kijiji/client.js';

describe('kijiji search url — newest-first sort (work item 2)', () => {
  it('composes sort=dateDesc onto a search variant that already has query params (city_of_toronto)', () => {
    const c = new KijijiClient({ userAgent: 'test' });
    const searchDef = {
      label: 'city_of_toronto',
      path_template: '/b-cars-trucks/city-of-toronto/{slug}/page-{page}/k0c174l1700273',
      query: 'address=Toronto%2C+ON&ll=43.653226%2C-79.383184&radius=100.0',
    };
    const url = c.buildSearchUrl(searchDef, 'honda-civic', 1);
    const params = new URL(url).searchParams;
    assert.equal(params.get('sort'), 'dateDesc');
    assert.equal(params.get('address'), 'Toronto, ON');
    assert.equal(params.get('radius'), '100.0');
  });

  it('composes sort=dateDesc onto a search variant with no query params at all (gta)', () => {
    const c = new KijijiClient({ userAgent: 'test' });
    const searchDef = {
      label: 'gta',
      path_template: '/b-cars-trucks/gta-greater-toronto-area/{slug}/page-{page}/k0c174l1700272',
      query: '',
    };
    const url = c.buildSearchUrl(searchDef, 'honda-civic', 2);
    assert.match(url, /\/page-2\//);
    const params = new URL(url).searchParams;
    assert.equal(params.get('sort'), 'dateDesc');
  });
});

describe('kijiji search page — Apollo card dates (freshness cutoff signal, work item 3/4)', () => {
  it('extracts the source-native page count from Kijiji pagination metadata', () => {
    const html = `<script id="__NEXT_DATA__">${JSON.stringify({
      props: {
        pageProps: {
          __APOLLO_STATE__: {
            ROOT_QUERY: {
              search: {
                __typename: 'SearchResultsPage',
                pagination: { offset: 0, limit: 40, totalCount: 827 },
              },
            },
          },
        },
      },
    })}</script>`;
    const c = new KijijiClient();
    assert.deepEqual(c.extractPagination(html), {
      totalCount: 827,
      pageSize: 40,
      numberOfPages: 21,
    });
  });

  it('extracts activationDate/sortingDate per listing id from __NEXT_DATA__ Apollo state', () => {
    const c = new KijijiClient({ userAgent: 'test' });
    const html = `
      <script type="application/ld+json">
        {"@type":"ItemList","itemListElement":[
          {"item":{"@type":"Car","name":"2019 Honda Civic","url":"https://www.kijiji.ca/v-cars-trucks/toronto/2019-honda-civic/1740401986","offers":{"price":"17995"}}}
        ]}
      </script>
      <script id="__NEXT_DATA__" type="application/json">
        {"props":{"pageProps":{"__APOLLO_STATE__":{
          "AutosListing:1740401986": {
            "__typename": "AutosListing",
            "id": "1740401986",
            "activationDate": "2026-07-10T20:43:22.000Z",
            "sortingDate": "2026-07-21T22:09:46.000Z"
          }
        }}}}
      </script>
    `;
    const dates = c.extractApolloDates(html);
    assert.deepEqual(dates['1740401986'], {
      posted_at: '2026-07-10T20:43:22.000Z',
      sorting_at: '2026-07-21T22:09:46.000Z',
    });
  });

  it('returns {} when __NEXT_DATA__ is missing or unparseable, without throwing', () => {
    const c = new KijijiClient({ userAgent: 'test' });
    assert.deepEqual(c.extractApolloDates('<html>no next data here</html>'), {});
    assert.deepEqual(
      c.extractApolloDates('<script id="__NEXT_DATA__" type="application/json">{not json</script>'),
      {}
    );
  });
});
