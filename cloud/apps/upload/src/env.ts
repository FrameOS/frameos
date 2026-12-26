// The relay's settings, all from the environment, all with working defaults
// (cloud/docs/deployment.md "Upload relay").
import { defaultLimits, type RelayLimits } from "./relay";

export interface UploadConfig {
  port: number;
  host: string;
  /** Where phones open the page: what a frame's QR code and its words show. */
  publicUrl: string;
  /** Proxies in front whose X-Forwarded-For entry is believed (auth-web's RATE_LIMIT_TRUSTED_PROXY_COUNT). */
  trustedProxyCount: number;
  limits: RelayLimits;
}

const MB = 1024 * 1024;

function positive(raw: string | undefined, fallback: number) {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): UploadConfig {
  const proxies = Number.parseInt(env.RATE_LIMIT_TRUSTED_PROXY_COUNT ?? "", 10);
  const maxMemoryBytes = Math.floor(positive(env.UPLOAD_MAX_MEMORY_MB, defaultLimits.maxMemoryBytes / MB) * MB);
  const maxFileBytes = Math.floor(positive(env.UPLOAD_MAX_FILE_MB, defaultLimits.maxFileBytes / MB) * MB);
  const publicUrl = (env.UPLOAD_PUBLIC_URL || "https://upload.frameos.net").replace(/\/+$/, "");
  return {
    port: positive(env.UPLOAD_PORT, 3200),
    host: env.UPLOAD_HOST || "127.0.0.1",
    publicUrl,
    trustedProxyCount: Number.isFinite(proxies) && proxies >= 0 ? proxies : 1,
    limits: {
      ...defaultLimits,
      maxMemoryBytes,
      // Half of it for one address, and one whole file whatever that is.
      maxAddressBytes: Math.max(Math.floor(maxMemoryBytes / 2), maxFileBytes),
      maxFileBytes,
      maxSessions: Math.floor(positive(env.UPLOAD_MAX_SESSIONS, defaultLimits.maxSessions)),
    },
  };
}
