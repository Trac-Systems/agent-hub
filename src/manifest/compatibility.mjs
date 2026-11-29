import { satisfiesVersion } from './semver.mjs';

export function unmetHubRequirement(manifest, hubVersion) {
  return [manifest.compatibility?.agentHub, manifest.compat?.hub]
    .find(range => range !== undefined && !satisfiesVersion(hubVersion, range));
}

export class HubCompatibilityError extends Error {
  constructor(manifest, range, hubVersion) {
    super(`Update AgentHub first. ${manifest.name} requires AgentHub ${range}. This hub runs ${hubVersion}.`);
    this.requirement = { id: manifest.id, range, currentVersion: hubVersion, message: this.message };
  }
}

export function checkCompatibility(manifest, hubVersion) {
  const range = unmetHubRequirement(manifest, hubVersion);
  if (range) throw new HubCompatibilityError(manifest, range, hubVersion);
}
