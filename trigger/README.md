# Trigger

`validateTrigger(trigger)` checks the definition. `next(trigger, last, now, end)` returns the next planned Unix millisecond or `null` when done. Pass `null` for the first `last`, then the previous planned millisecond. `now` is in milliseconds. Optional `end` is the job’s `ends_at` ISO timestamp with a zone offset or `Z`, inclusive. Invalid settings give code 78.

| Trigger | Schedule |
| --- | --- |
| `{"type":"at","at":"2028-06-01 09:00","tz":"Europe/Paris"}` | Once, strictly in the future. An explicit offset or `Z` takes precedence. Unix seconds and milliseconds also work. |
| `{"type":"at","at":"in 20 minutes"}` | Once. Save the first deadline so a restart does not move it. |
| `{"type":"every","every":"1.5h"}` | Fixed elapsed time. Skip missed ticks without moving the original schedule. `interval` also works in place of `every`. |
| `{"type":"cron","cron":"0 9 * * 1-5","tz":"Europe/Paris"}` | At 09:00 on weekdays in local time. |

Intervals take numeric seconds or a number with a unit (`s`, `m`, `h`, `d` or full words). A day is 24 hours. `tz` is an IANA zone and defaults to UTC. A missing local time is invalid for `at`; cron skips it and schedules a repeated clock time only once.

Cron uses minute, hour, day of month, month and weekday. Use numbers, `*`, comma lists, ranges and `/` steps. Sunday is 0 or 7. If both day fields are restricted, either can match.
