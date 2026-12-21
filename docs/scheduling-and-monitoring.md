# Scheduling and monitoring semantics

This page records the agreed meaning of CronCoil's schedules and monitoring states. Where the implementation differs from this policy, the difference is a defect, not a different policy.

## Schedules (S2)

- **Cron** is a nominal local-calendar cadence. Occurrences are computed on the wall clock of the job's timezone, so `0 9 * * *` means 09:00 local time every day. Across a daylight-saving transition the elapsed gap between two daily runs can be 23 or 25 hours; that is still one occurrence per day, and the schedule has not changed.
- **Interval** is elapsed time. The next run is the configured number of minutes after the previous scheduled slot, anchored at the schedule's anchor, independent of timezone and daylight saving.
- **Random** is elapsed time as well: each run waits a random number of minutes between the configured minimum and maximum after the previous run.
- **One-time** runs at a single instant inside its schedule bounds.
- The workspace minimum interval is a floor on scheduled frequency. Because cron is calendar-based, a cron cadence is judged in calendar terms rather than by raw elapsed milliseconds across a daylight-saving transition; interval and random schedules are judged by their elapsed minutes.

## Monitoring (S1)

| Situation | Behavior |
| --- | --- |
| Confirmed success | Healthy; counts toward the recovery threshold. |
| Confirmed failure | Failing according to the failure threshold. |
| Interrupted request | Unknown delivery, not a confirmed endpoint failure. It is reported separately from completed checks and does not prove that the endpoint failed or succeeded. |
| Repeated failure | Updates the failure streak without creating a duplicate incident. |
| Recovery | Resolves the incident and notifies according to the configured policy. |
| Paused | Monitoring is suspended. An existing incident stays open, and pausing never marks the subject recovered. |
| Maintenance | Observed health is preserved and applicable alerts are suppressed. Maintenance does not by itself record a success or resolve an incident. |
| Endpoint changed | Starts a new monitoring generation. Runs from the previous configuration keep their history, but they do not update the current job's health streak, incident, or notifications. |

Heartbeat monitors follow the same policy where it applies: a missed deadline is a failure, a ping after the deadline records the missed and recovered events, and a paused monitor shows Unknown rather than Operational.
