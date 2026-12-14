# Raspberry Pi health alerts

## Enable

On the Pi, from the deployed DeskNest project, as its normal service user:

```sh
bash scripts/install-pi-health.sh
systemctl status desknest-health
journalctl -u desknest-health -f
```

The installer asks for sudo to install and start **only** the health unit. It
does not restart DeskNest, alter Syncthing, or modify credentials, notes, or SQLite.
The general `install-pi-services.sh` installer includes this worker as well.

The worker uses `TELEGRAM_BOT_TOKEN` and privately notifies every numeric user
in `ALLOWED_TELEGRAM_USER_IDS`. Empty/invalid-only allowlists prevent startup;
duplicate IDs are removed. Users must have sent `/start` to the bot and not
blocked it. This is system-health information, not other users' note/event content.
No chat history, tokens, raw journal messages, or attachment content is sent.
The worker sends messages only; it never calls Telegram `getUpdates`.

The first successful check sends “Pi health monitoring started.” Subsequent
worker restarts reuse state instead of repeating this announcement. A changed
kernel boot ID produces a Pi-restarted notification.

## Checks and timing

Default interval: 30 seconds after each check completes. Configure
`PI_HEALTH_INTERVAL_SECONDS` (integer, 10–3600) in the Pi's local `.env`, then
restart `desknest-health`. Slow network delivery can extend a check.

| Check | Notification |
| --- | --- |
| Firmware bit 0 | Current undervoltage; check the power supply and cable. |
| Firmware bits 1–3 | Frequency limiting, CPU throttling, or temperature limiting. |
| Firmware bits 16–19 | An event occurred since boot, even if it cleared between checks. Reported once per newly observed flag per boot. |
| CPU temperature | At least 80 °C for two checks; recovery below 80 °C for two checks. |
| Disk | Less than 10% available on the project filesystem for two checks. |
| systemd | DeskNest not active/running for two checks; automatic restart counter increases reported separately. |
| HTTP | `/audio-level` is unreachable or invalid for two checks. Uses configured `HOST`/`PORT`; wildcard addresses become loopback. |
| Telegram connectivity | Public HTTPS HEAD fails for two checks. Does not send credentials or poll updates. |
| Journal | Counts recent bot startup/polling, calendar request, note-sync, and watcher errors. Expected user-input validation errors are excluded. |
| Missing tools/permissions | A health-probe-unavailable warning after two checks, rather than pretending readings are healthy. |

Hardware flag changes are reported immediately when observed. Other checks
require consecutive observations in both directions to reduce brief alarms.
An unreadable sensor **cannot** generate a false recovery notification.
Active incidents get a reminder at most once an hour. Operational journal
errors are aggregated with a ten-minute notification cooldown.

Journal reads are bounded to the latest 100 matching-unit records per check.
A saved cursor avoids replay; a missing/rotated cursor falls back to the last
two minutes, which can repeat a recent error summary. This is alerting, not a
complete log archive. Full journal contents remain on the Pi.

## Offline delivery and state

Alerts are persisted **before** sending. Each recipient is tracked separately,
so one blocked/unreachable user does not cause successful deliveries to repeat.
Failures back off from 30 seconds to 15 minutes; Telegram rate-limit delays are
honored up to one hour. One queued message per recipient is attempted per check.
An alert's UTC observation time distinguishes an old queued alert from a new fault.

The queue holds up to 100 notifications. At capacity, oldest notifications are
dropped and later messages explicitly report that loss; consult the Pi journal
for history. Delivery is at-least-once: a crash after Telegram accepts a message
but before state is saved can cause a duplicate.

State lives at `/var/lib/desknest-health/state.json` with private directory/file
permissions. Atomic replacement prevents half-written JSON. An unchanged healthy
sample does not rewrite the SD card. A corrupt state file stops the worker rather
than silently forgetting pending alerts. Preserve it before investigating or
resetting monitoring. Do not copy this directory into an Obsidian/Syncthing vault.

Removing an allowed user and restarting the worker removes their pending deliveries.
New users receive future observations, not the existing queue intended for other users.

## Independence and permissions

The systemd worker runs separately from DeskNest, without `Requires=` or
`BindsTo=` coupling. It can report an app crash or hang while the Pi itself and
network still work. It uses a file lock to prevent duplicate systemd workers,
restarts after failure, runs as the normal project user, and has a read-only
filesystem except its private state directory and temporary files. Its service
receives `video` and `systemd-journal` supplementary groups to read Pi firmware
status and service logs; the user's global group memberships are not changed.

Required: Linux/systemd, Node.js, `flock`, Pi `vcgencmd`, and standard thermal/proc
files. Missing sensors are reported, not installed or configured automatically.
The installer does not change networking, power, clock, or sudo configuration.

For a **single manual instance** only, `npm run health:pi` uses `.health/` under
the project, or `PI_HEALTH_STATE_DIRECTORY`. Do not run it alongside the systemd
worker: manual instances do not share its file lock. `--once` performs one check
and may send real messages; it is not a dry run. Test fixtures never contact Telegram.

```sh
sudo systemctl restart desknest-health
sudo systemctl disable --now desknest-health
```

## What this cannot determine

- A dead, frozen, or network-isolated Pi cannot send an immediate notification.
  An external always-on watchdog is required to detect that outage from outside.
- Hard power loss can erase unobserved, firmware-latched flags at reboot. A reboot
  message is **not** proof of undervoltage, a crash, or a particular shutdown cause.
- The worker cannot see a voltage dip below the firmware's detection threshold,
  nor diagnose the cable versus PSU from a flag alone.
- Telegram delivery needs working internet, a valid bot token, and recipient access.
  Queued alerts do not guarantee delivery while those are unavailable.
