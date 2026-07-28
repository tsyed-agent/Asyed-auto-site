# Seller-outreach source note

Date: 2026-07-21

This is a narrow product-design check, not legal advice. No marketplace account
was accessed and no seller message was drafted for transmission or sent.

## Contact-channel findings

| Source | Finding relevant to this design |
|---|---|
| Facebook / Marketplace | The reviewed Meta terms cover Facebook and Messenger, but do not identify a public consumer Marketplace seller-messaging API. This bounded review does not rule out private or partner products. [Meta Terms](https://www.facebook.com/legal/terms) |
| Kijiji | The terms describe user communications/messaging, but do not identify a public seller-messaging API. They also note that notifications can be delayed, so an unclear delivery state should not trigger an automatic retry. [Kijiji Terms](https://help.kijiji.ca/policies/kijiji-terms-of-use) |
| AutoTrader.ca | The terms describe messages to other users and a buyer requesting more vehicle information, but do not identify a public seller-messaging API. Features may change, so any future helper must fail closed when the native contact surface is absent. [AutoTrader.ca Terms](https://www.autotrader.ca/Cms/TermsConditions/) |

Design inference: the cheapest reliable first implementation is a draft-only
assistant. It rechecks the live listing, prepares text from persisted deal
evidence, copies it, and opens the source page. A human chooses the channel,
reviews the exact text, clicks Send, and records the visible outcome. Opening a
page or creating a draft is never treated as successful delivery.

## Brief operational caveats

- The reviewed platform pages do not provide a supported public consumer
  seller-message API, so the design must not invent one.
- Each platform limits automated access in its terms; a future browser helper
  should remain separately gated and never be presented as an official API.
  [Meta](https://www.facebook.com/legal/automated_data_collection_terms),
  [Kijiji](https://help.kijiji.ca/policies/kijiji-terms-of-use),
  [AutoTrader.ca](https://www.autotrader.ca/Cms/TermsConditions/)
- If a future workflow uses email, SMS, or another electronic address, channel
  and consent handling need a separate review. A public listing is not treated
  by this design as automatic consent. [CRTC FAQ](https://crtc.gc.ca/eng/com500/faq500.htm)

## Product controls supported by the findings

1. Draft only; never transmit automatically.
2. Explicit human approval of listing, channel, recipient, and final text.
3. Recheck the live URL immediately before opening the contact surface.
4. Record the approved draft hash, actor, timestamp, channel, and visible result.
5. Treat an ambiguous result as `unknown`; never retry automatically.
6. Keep passwords, cookies, and session tokens in the user's browser/keychain,
   never in SQLite, logs, or the repository.
