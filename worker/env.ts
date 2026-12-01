export interface Env {
  SCHEDULER: DurableObjectNamespace;
  ASSETS: Fetcher;
  CRONCOIL_OWNER_TOKEN: string;
  CRONCOIL_ENCRYPTION_KEY: string;
  CRONCOIL_PROXY_RELAY_URL?: string;
  CRONCOIL_PROXY_RELAY_TOKEN?: string;
}
