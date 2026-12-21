/**
 * shared/config/apiKeys.ts — the provider keys' getters, kept at this path for their importers
 *
 * TASK-241 (ADR-063): each key is a secret, read only by platform/providers/secrets.ts
 * (server-only) and handed out as a Secret, revealed by name inside the call that sends it. This
 * file re-exports the getters so existing imports keep working; it reads nothing itself.
 * getAnthropicApiKey returns undefined when unset (it threw before; it had no caller).
 */

export {
  getAnthropicApiKey,
  getGoogleApiKey,
  getGoogleApiKeySetting,
} from "@/platform/providers/secrets";
