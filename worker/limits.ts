// Shared hard limits for owner-managed resources.
// Job capacity is settings-driven (`settings.maxJobs`), so it is not listed here.
export const MAX_HEARTBEATS = 20;
export const MAX_MAINTENANCE_WINDOWS = 20;
export const MAX_NOTIFICATIONS = 20;
export const MAX_STATUS_PAGES = 20;
export const MAX_STATUS_COMPONENTS = 30;
export const MAX_ALLOWLIST_HOSTS = 100;
// Estimated lifecycle reservations, calibrated against the local write-budget fixtures.
// Leave room below the account's daily row cap for housekeeping and other Worker activity.
export const DISPATCH_WRITE_BUDGET = 80_000;
export const DAILY_RETRY_LIMIT = 500;
export const DAILY_DELIVERY_LIMIT = 500;
export const SAVE_MODE_RUN_WRITE_COST = 30;
export const FULL_MODE_RUN_WRITE_COST = 40;
export const DELIVERY_WRITE_COST = 18;
// One bound shared by workspace backup export and import, so an exported backup is restorable.
// It bounds the whole payload; individual encrypted fields are capped separately by
// MAX_ENCRYPTED_FIELD below. 32 MiB is a quarter of the 128 MiB Durable Object memory limit,
// leaving room for the parsed payload and the restore transaction.
export const BACKUP_LIMIT = 32 * 1024 * 1024;
// Maximum length of one encrypted backup field (job request or notification payload).
// Derived from the save-API caps in src/model.ts and worker/headers.ts:
//   headers 24 x (100 + 2048), query 24 x (256 + 2048), body 24,000,
//   assertions 12 x (256 + 4096 or 1024 of text), auth 128 + 2048 + 2048,
//   URL 2,048, wake text 1,024, expected 80, proxy 64, scalar fields < 1 KiB
//   -> ~187 KiB of raw JSON before escaping.
// Worst-case JSON string escaping (a control character expands to six characters)
// keeps the raw payload below ~700 KiB. AES-GCM adds a 12-byte IV and a 16-byte tag,
// and base64 expands by 4/3 -> below ~950 KiB. 1 MiB leaves slack for keys and ids,
// and stays bounded: the whole backup is still limited by BACKUP_LIMIT.
export const MAX_ENCRYPTED_FIELD = 1024 * 1024;
