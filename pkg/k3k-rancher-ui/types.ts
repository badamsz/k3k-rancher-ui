export const PRODUCT_NAME = 'k3k';

export const K3K = {
  CLUSTER:  'k3k.io.cluster',
  POLICY:   'k3k.io.virtualclusterpolicy',
  SNAPSHOT: 'k3k.io.etcdsnapshot',
};

export const MODES = ['shared', 'virtual'];

export const PERSISTENCE_TYPES = ['dynamic', 'ephemeral'];

export const EXPOSE_TYPES = ['none', 'loadBalancer', 'nodePort', 'ingress'];

// rancher/k3s image tags look like v1.36.5-k3s1 (or v1.36.6-rc1-k3s1)
export const K3S_IMAGE_TAG = /^v\d+\.\d+\.\d+(-rc\d+)?-k3s\d+$/;

/**
 * k3k uses spec.version verbatim as the rancher/k3s image tag. Accept the forms
 * people naturally type (release name "v1.36.5+k3s1", "1.36.5") and return a
 * valid tag, or '' when left blank (k3k then follows the host version).
 */
export function normalizeK3sVersion(input?: string): string {
  let v = (input || '').trim();

  if (!v) {
    return '';
  }

  v = v.replace(/\+/g, '-');

  if (!v.startsWith('v')) {
    v = `v${ v }`;
  }

  if (!/-k3s\d+$/.test(v)) {
    v = `${ v }-k3s1`;
  }

  return v;
}

// Inverse of normalizeK3sVersion for display/matching against Rancher's release list
// (v1.36.5-k3s1 -> v1.36.5+k3s1)
export function toReleaseName(tag?: string): string {
  return (tag || '').replace(/-k3s(\d+)$/, '+k3s$1');
}

// Host Kubernetes version reduced the way k3k does it (v1.36.5+rke2r1 -> v1.36.5)
export function k8sCoreVersion(gitVersion?: string): string {
  const v = (gitVersion || '').trim();

  if (!/^v?\d+\.\d+\.\d+/.test(v)) {
    return '';
  }

  const core = v.split(/[+-]/)[0];

  return core.startsWith('v') ? core : `v${ core }`;
}

function minorOf(v: string): number {
  const m = /^v?\d+\.(\d+)\./.exec(v || '');

  return m ? parseInt(m[1], 10) : NaN;
}

export interface HostVersionInfo {
  // Version k3k recorded at creation; what a cluster with no spec.version runs
  recorded: string;
  // What the host runs now
  live: string;
  // spec.version is blank, so the cluster follows `recorded`
  followsHost: boolean;
  // followsHost and the host has since moved on
  stale: boolean;
  // Image tag that matches the live host version, e.g. v1.36.5-k3s1
  liveTag: string;
  // How many minor versions the cluster is behind the host (Kubernetes upgrades one minor at a time)
  minorsBehind: number;
}

/**
 * k3k stores the host version in status.hostVersion once, when the cluster is created,
 * and never updates it. A cluster with no spec.version runs that recorded version, so
 * after the host is upgraded the two drift apart.
 */
export function hostVersionInfo(cluster: { spec?: { version?: string }, status?: { hostVersion?: string } }, liveGitVersion?: string): HostVersionInfo {
  const recorded = k8sCoreVersion(cluster?.status?.hostVersion);
  const live = k8sCoreVersion(liveGitVersion);
  const followsHost = !cluster?.spec?.version;
  const stale = followsHost && !!recorded && !!live && recorded !== live;
  const behind = minorOf(live) - minorOf(recorded);

  return {
    recorded,
    live,
    followsHost,
    stale,
    liveTag:      live ? normalizeK3sVersion(live) : '',
    minorsBehind: stale && !Number.isNaN(behind) ? Math.max(behind, 0) : 0,
  };
}
