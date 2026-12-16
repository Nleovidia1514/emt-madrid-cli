# emt-madrid-cli

Madrid city buses (EMT) and BiciMAD bike stations from the terminal: real-time arrivals, stops,
lines, service alerts and free bikes and docks. Every command prints JSON, and `emt mcp` serves the
same data to AI agents over MCP.

Unofficial. Not affiliated with EMT Madrid or the Ayuntamiento de Madrid.

```sh
$ emt arrivals 72 --line 27
{
  "stop": "72",
  "line": "27",
  "arrivals": [
    { "line": "27", "destination": "PLAZA CASTILLA", "seconds": 155, "minutes": 2,
      "beyond_range": false, "distance_m": 392, "bus": "532" }
  ],
  "updated_at": "2026-12-16T18:29:17+01:00",
  "source": "Powered by EMT de Madrid (http://www.emtmadrid.es)"
}
```

## Install

Requires Node.js 22.18 or later.

```sh
git clone <this repository> emt-madrid-cli
cd emt-madrid-cli
npm install
npm run build
npm link        # puts `emt` on your PATH
```

## Credentials

BiciMAD commands need nothing. Bus commands use EMT's open data API, MobilityLabs, which needs a
free account at https://mobilitylabs.emtmadrid.es. Use one of:

| Variables                          | What it is                                                                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMT_CLIENT_ID` and `EMT_PASS_KEY` | Recommended. Register an app in MobilityLabs and use its client id and pass key. Your portal password stays out of it, and EMT allows up to 250,000 calls a day. |
| `EMT_EMAIL` and `EMT_PASSWORD`     | Your MobilityLabs login. Up to 25,000 calls a day.                                                                                                               |

The CLI only reads them from the environment. It logs in on the first bus command and keeps the
session token in memory for that process; nothing is written to disk. When EMT drops the session,
it logs in again once.

## Commands

| Command                                                                                    | What it gives                                                      |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `emt arrivals <stop> [--line <line>]`                                                      | Real-time estimates for the next buses, soonest first              |
| `emt stop <stop>`                                                                          | Address and lines of a stop, with first and last bus and frequency |
| `emt stops search <words> [--limit <n>]`                                                   | Stops whose name contains every word, ignoring case and accents    |
| `emt stops near <lat>,<lon> [--radius <m>]`                                                | Stops around a point, nearest first (default 300 m)                |
| `emt lines [--date <YYYY-MM-DD>]`                                                          | Lines in service on a date (default today in Madrid)               |
| `emt line <line> [--direction 1\|2]`                                                       | Stops of a line in order; direction 1 goes towards its `to`        |
| `emt alerts [--line <line>]`                                                               | Service alerts: works, diversions, moved stops                     |
| `emt bicimad stations [--query <words>] [--near <lat>,<lon>] [--radius <m>] [--limit <n>]` | Stations with bikes and free docks now                             |
| `emt bicimad station <number>`                                                             | One station by the number before its name                          |
| `emt mcp`                                                                                  | MCP server over stdio                                              |

Notes on the data:

- `seconds` and `minutes` are null with `beyond_range: true` when EMT says the bus is over 45
  minutes away (90 on night lines).
- `updated_at` is when EMT or BiciMAD produced the data, as an ISO time; for buses it is Madrid
  time with its offset. A cached list keeps the time of the answer it came from. EMT does not date
  `emt lines` and `emt stops near`, so there it is null.
- `day_type` in `emt stop` is EMT's: `LA` weekdays, `SA` Saturdays, `FE` Sundays and holidays.
- `line` is the label shown on the bus; `code` is EMT's internal number. They differ: line `1` has
  code `001`, while line `001` (Atocha–Moncloa) has code `361`. Commands take the label.
- `emt alerts` leaves out alerts whose period has ended, and gives `from` and `until` as ISO times
  in Madrid time. `--line` matches the lines EMT tags on each alert; a few alerts come with no lines
  tagged (`lines: []`) and are kept with `--line` too, since only their text says which lines they
  affect.
- `total` in searches counts every match; `--limit` only cuts the list.
- A BiciMAD station with `renting` or `returning` false is closed for that and keeps its last
  counts. Check `last_reported`.

## Errors

Errors go to stderr as JSON, with an exit code that does not change between versions:

```json
{
  "error": {
    "code": "missing_credentials",
    "message": "Bus commands need EMT MobilityLabs credentials: …"
  }
}
```

| Exit | `code`                               | When                                           |
| ---- | ------------------------------------ | ---------------------------------------------- |
| 0    |                                      | OK                                             |
| 1    | `api_error`, `network_error`         | EMT or BiciMAD failed or answered unexpectedly |
| 2    | `usage`                              | Unknown command or invalid argument            |
| 3    | `missing_credentials`, `auth_failed` | No usable credentials, or EMT rejected them    |
| 4    | `not_found`                          | No such stop, line or station                  |

A failed or unreadable answer is always an error, never an empty list.

## MCP

`emt mcp` serves nine read-only tools over stdio, each answering the same JSON as the matching
command: `find_stops`, `find_stops_near`, `get_stop`, `get_arrivals`, `list_lines`,
`get_line_stops`, `get_service_alerts`, `find_bicimad_stations` and `get_bicimad_station`.

```json
{
  "mcpServers": {
    "emt-madrid": {
      "command": "emt",
      "args": ["mcp"],
      "env": { "EMT_CLIENT_ID": "…", "EMT_PASS_KEY": "…" }
    }
  }
}
```

Without credentials, the BiciMAD tools still work and the bus tools answer `missing_credentials`.

## What it does not do

Nothing changes anything: every command and tool only reads. It does not pay, book or report
anything, and it never uses your EMT or BiciMAD customer account.

## Sources and etiquette

- **Buses:** Powered by [EMT de Madrid](http://www.emtmadrid.es). The data comes from the
  [MobilityLabs](https://mobilitylabs.emtmadrid.es) API (`openapi.emtmadrid.es`), documented at
  https://apidocs.emtmadrid.es. Its terms of use allow reusing the data, as long as it is credited
  "Powered by EMT de Madrid" with a link to EMT and EMT's update dates are kept. That is why every
  bus answer carries that `source` and an `updated_at`, and the MCP server asks agents to show the
  credit. The keys are personal under the same terms: do not share yours.
- **BiciMAD:** the public [GBFS](https://gbfs.org) v3 feed at `madrid.publicbikesystem.net`, listed
  in the [MobilityData catalog](https://github.com/MobilityData/gbfs/blob/master/systems.csv). The
  feed does not state a license.

Requests say who they come from (`User-Agent: emt-madrid-cli/<version>`) and never try to get
around a rate limit or bot check. Station names are cached for an hour, and the stop and line lists
for a day; arrivals and bike availability are always read live.

## Development

```sh
npm test            # node:test with fixtures, no network
npm run check       # Prettier, types and tests
node src/cli.ts …   # run from source without building
```

Tests use fixtures in `test/fixtures`: the BiciMAD ones are cut from the real feed, and the EMT
ones follow the examples in EMT's API reference (see the README there).

## License

MIT
