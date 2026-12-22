// Shared hard limits for owner-managed resources.
// Job capacity is settings-driven (`settings.maxJobs`), so it is not listed here.
export const MAX_HEARTBEATS = 20;
export const MAX_MAINTENANCE_WINDOWS = 20;
export const MAX_NOTIFICATIONS = 20;
export const MAX_STATUS_PAGES = 20;
export const MAX_STATUS_COMPONENTS = 30;
export const MAX_ALLOWLIST_HOSTS = 100;
// One bound shared by workspace backup export and import, so an exported backup is restorable.
// Jobs dominate: 100 jobs x (128 KiB encrypted request + 64 KiB config) is ~19 MiB of the
// per-entry import caps, and 20 status pages with bounded incident history, heartbeats,
// maintenance and JSON overhead fit in the remainder. 32 MiB is a quarter of the 128 MiB
// Durable Object memory limit, leaving room for the parsed payload and the restore transaction.
export const BACKUP_LIMIT = 32 * 1024 * 1024;
