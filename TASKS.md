# Tasks — aiden-mcp

## Now
- **Espresso Series 1 support (branch claude/project-thread-rceylo, 2026-12-22)** — 8 new tools (`get_espresso_device_info`, `list_espresso_profiles`, `create/update/delete_espresso_profile`, `set_active_espresso_profile`, `share_espresso_profile`, `espresso_guidelines`) + `getDevice()` now skips `FS_` ids so Aiden tools keep working once an ES1 is on the account. Written from ehthayer/curvia FELLOW_API.md; NOT yet run against a real ES1. Merge onto the live v0.7.0 code on the Mac, test with the machine, then deploy. No live pressure/flow exists in Fellow's cloud; live weight + auto-stop would need a Bluetooth scale (later).
- [claude 2026-12-03] v0.7.0 deployed: every /mcp request now requires auth (initialize, tools/list and the 3 no-device tools were open before); tool annotations added. Rollback target: version 2da02b10-f05d-4e5a-9775-166fc08daf41 (`npx wrangler rollback 2da02b10-f05d-4e5a-9775-166fc08daf41`).
- **Deploy v0.6.1** (`npm run deploy`) — token-burn + error fixes are committed but NOT yet live.
- **Aiden is at 14/14 custom profile slots.** Every `create_profile` fails until a slot is freed. `p7 Flash Test 1to9 (ok to delete)` is flagged as disposable.
- **8 dead schedules on the device** (`s0`–`s7`) — all have no days set, so none can ever fire. Clear them with `delete_schedule`.

## Next
- **More roaster parsers** for `fetch_coffee_details` — Sey, Heart, Tim Wendelboe pages are untested and may not parse cleanly.
- Confirm the **Brew Talks 145-profile dataset** (latest harvest) is fully wired into `brewing_guidelines` temperature priors, not just the older 69 Fellow Drops set the README still cites.

## Someday
- **Multi-device Aiden support** — currently picks the first device the account returns.
- Revisit brewing heuristics in `brewing_guidelines` as real-world brews disagree with tool output.
- Broaden `fetch_coffee_details` beyond Shopify-shaped product pages.
