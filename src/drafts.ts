/** Session-scoped drafts for safe, non-secret form fields across sign-in (Muse M9). */
const PREFIX = 'croncoil-draft:';

export function saveDraft(key: string, value: unknown) {
  try { sessionStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* Drafts are optional. */ }
}
export function readDraft<T>(key: string): T | undefined {
  try {
    const raw = sessionStorage.getItem(PREFIX + key);
    if (!raw) return undefined;
    return JSON.parse(raw) as T;
  } catch { return undefined; }
}
export function clearDraft(key: string) {
  try { sessionStorage.removeItem(PREFIX + key); } catch { /* Drafts are optional. */ }
}
/** Merge persisted values over defaults only when the primitive shape matches. */
export function mergeTyped<T extends object>(base: T, saved: unknown): T {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return base;
  const result = { ...base } as Record<string, unknown>;
  for (const [key, current] of Object.entries(base)) {
    const value = (saved as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (Array.isArray(current)) {
      if (Array.isArray(value) && value.every(item => ['string', 'number', 'boolean'].includes(typeof item))) result[key] = value;
    } else if (typeof current === 'number') {
      if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
    } else if (typeof current === 'boolean') {
      if (typeof value === 'boolean') result[key] = value;
    } else if (typeof current === 'string') {
      if (typeof value === 'string') result[key] = value;
    }
  }
  return result as T;
}
