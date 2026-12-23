# AI Management Console

[中文](README.md) · **English**

A **magpie page plugin** (not a provider) for managing AI Coding welfare / relay sites from one local dashboard: accounts, check-ins, balances, quota evidence, schedules, issues, and monthly reports. Version `2.6.0`.

## Install

```sh
magpie plugin add github:nircikt/magpie-aicoding-console
```

The page opens on `127.0.0.1` with a per-install key (`x-acb-key`), Host/Origin gates, body limits, and a tight CSP. No credentials are returned by any API.

## What it does

- **16 registered sites** with a per-site protocol matrix: New API / New API re-login / Sub2API / NBAPI check-in / balance-only / manual-only / Telegram (KEY RUO). Balance-only sites never receive check-in POSTs; Turnstile and region-blocked failures are reported honestly.
- **Accounts & credentials**: create/edit/group/tag/filter, batch enable/disable/check-in/balance check, CSV export, per-account credential expiry, and separate credential storage.
- **Browser login import**: reads local Chrome/Edge Local Storage, CDP debug browser cookies, and magpie host accounts; auto-renews selected cookies every 60 seconds for 30 days; one-click relogin opens the registered site in the debug browser and re-reads session state.
- **Advanced scheduling**: multiple `HH:MM` times (Asia/Shanghai), weekday selection, same-period catch-up, per-account custom schedules and retry delays, and crash-safe resume (`autoSlots` / `accountRetry`).
- **Issue center** (`/api/issues`): high/medium priority issues for auth failures, expired or expiring sessions, captcha, interface changes, and exhausted retries, with sanitized messages and actionable "relogin" / "open site" buttons.
- **Monthly report** (`/api/report?month=YYYY-MM[&format=csv]`): day/site/account summaries. Only ledger-confirmed quota increases (`quotaEvidence.kind === "increased"` with confirmed check-in) count as `confirmedQuota`; site-reported rewards without balance evidence are listed separately as `reportedQuota`.
- **Evidence-based quota ledger**: never invents "before" balances; records delayed balance reviews and quota snapshots; distinguishing confirmed, pending, and unknown evidence.

## Data location & migration

State and credentials always live in `~/.config/magpie/aicoding-console` (Windows: `%USERPROFILE%\.config\magpie\aicoding-console`), independent of the host's `XDG_CONFIG_HOME` or cwd. If that directory has no accounts/events/credentials and a legacy XDG directory has data, it is migrated once (with `.before-migrate-*.bak` backups). An explicit `configDir` is used as-is.

## Development

```sh
node --test --test-concurrency=4 tests/*.test.mjs   # 510 tests
node scripts/check.mjs                              # 345 static checks
node scripts/smoke-ui.mjs                           # 24 API/UI smoke checks
python -X utf8 scripts/test-ui-buttons.py           # 55 real-browser button checks (Playwright + Chromium)
```

Test processes (`NODE_TEST_CONTEXT` set by `node --test`) disable real browser side effects by default; `startService` accepts `openImpl`, `openInCdpImpl`, `launchBrowserImpl`, `takeoverImpl`, and `persistCookiesImpl` for injection.

## License

See `LICENSE` in the repository.
