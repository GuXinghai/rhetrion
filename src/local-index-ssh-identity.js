import { createHash } from "node:crypto";

export const SSH_ROLLOUT_SOURCE_PREFIX = "codex-ssh-rollout:";

export function isSshRolloutSource(path) {
  return typeof path === "string" && path.startsWith(SSH_ROLLOUT_SOURCE_PREFIX);
}

// An owner declaration about the SSH sources enrolled in this profile.
// Keep it separate from provider-reported evidence and stored account IDs.
export function declaredSharedSshQuota(environment = process.env) {
  return environment.USAGE_MONITOR_CODEX_SSH_QUOTA_ACCOUNT === "local"
    && typeof environment.USAGE_MONITOR_CODEX_SSH_TARGETS === "string"
    && environment.USAGE_MONITOR_CODEX_SSH_TARGETS.trim().length > 0;
}

export function sshRolloutThreadKey(threadId) {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
  return createHash("sha256").update("codex-ssh-thread/v1\0")
    .update(uuid.test(threadId) ? threadId.toLowerCase() : threadId).digest("hex");
}
