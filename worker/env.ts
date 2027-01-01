import type { Scheduler } from './scheduler';

export interface Env {
  SCHEDULER: DurableObjectNamespace<Scheduler>;
  ASSETS: Fetcher;
  CRONCOIL_OWNER_TOKEN: string;
  CRONCOIL_ENCRYPTION_KEY: string;
  CRONCOIL_INSTALL_ID?: string;
  CRONCOIL_RELEASE?: string;
  CRONCOIL_PROXY_RELAY_URL?: string;
  CRONCOIL_PROXY_RELAY_TOKEN?: string;
  CRONCOIL_LOG_ARCHIVE?: KVNamespace;
}
