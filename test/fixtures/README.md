# Fixtures

- `bicimad-*.json`: three stations (1406, 1437 and 1445) cut from the real BiciMAD GBFS v3 feed on
  2026-12-16. Public data with no personal information.
- `emt-arrivals.json`, `emt-stop-detail.json`, `emt-stops-around.json`, `emt-stop-list.json`,
  `emt-lines.json`, `emt-line-stops.json` and `emt-incidents.json`: captured from the live EMT
  MobilityLabs API on 2026-12-16 and cut down to a few items. In `emt-arrivals.json` one bus has
  `estimateArrive` set to 999999, EMT's "beyond range" value, which the capture did not include.
- `emt-login.json`: synthetic, from the example in https://apidocs.emtmadrid.es. A real login
  answer carries the account's user name, email and id, so none is kept here.
