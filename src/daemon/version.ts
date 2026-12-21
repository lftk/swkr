import { version } from "../../package.json";

// Inlined at compile time. A running daemon keeps its original identity after an upgrade.
declare const SWKR_BUILD_ID: string;
export const DAEMON_CAPABILITIES = ["ai-v1", "db-v1", "fetch-v1", "account-ctx-v1"] as const;

export const runtimeVersion = {
  version,
  buildId: typeof SWKR_BUILD_ID === "string" ? SWKR_BUILD_ID : "source",
  protocolVersion: 1,
};

export type DaemonVersion = typeof runtimeVersion;

export function describeVersion(peer: DaemonVersion) {
  return `${peer.version} (${peer.buildId})`;
}

export function checkProtocol(peer: DaemonVersion) {
  if (peer.protocolVersion !== runtimeVersion.protocolVersion) {
    throw new Error(
      `Incompatible daemon IPC v${peer.protocolVersion} (CLI v${runtimeVersion.protocolVersion}). Run swkr restart or restart the managed service.`,
    );
  }
}

export function checkDaemonVersion(peer: DaemonVersion | null) {
  if (!peer) return;
  checkProtocol(peer);
  if (peer.version !== version || peer.buildId !== runtimeVersion.buildId) {
    console.warn(
      `[swkr] Running daemon: ${describeVersion(peer)}. CLI: ${describeVersion(runtimeVersion)}. Run swkr restart or restart the managed service to use the current build.`,
    );
  }
}
