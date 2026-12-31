import { hostVersionInfo, normalizeK3sVersion } from '../types';

/**
 * k3k records the host's Kubernetes version in status.hostVersion once, at creation, and a
 * cluster with no spec.version runs that version. Two operations fix the drift safely:
 *
 * - pin:     set spec.version to what the cluster runs now. The server image tag k3k derives
 *            is identical, so no server restarts. Needs only update on the Cluster.
 * - refresh: pin, then write the live host version into status.hostVersion. k3k only fills
 *            that field when empty, so it keeps the new value. Needs patch on clusters/status.
 *
 * Refreshing without pinning first would make k3k upgrade the cluster to the host version
 * at once, possibly skipping minor versions, so refresh always pins first.
 */

// Fleet and Helm put these on what they deploy; they'd revert the pin and the cluster would
// then follow the refreshed host version (an unplanned upgrade)
const GITOPS_LABELS = ['objectset.rio.cattle.io/hash', 'fleet.cattle.io/bundle-name', 'fleet.cattle.io/bundle-namespace'];
const GITOPS_ANNOTATIONS = ['objectset.rio.cattle.io/id', 'meta.helm.sh/release-name'];
const GITOPS_MANAGERS = ['fleet-agent', 'helm'];

export function gitOpsOwner(cluster) {
  const labels = cluster?.metadata?.labels || {};
  const annotations = cluster?.metadata?.annotations || {};

  if (annotations['meta.helm.sh/release-name'] || labels['app.kubernetes.io/managed-by'] === 'Helm') {
    return 'Helm';
  }
  if (GITOPS_LABELS.some((k) => k in labels) || GITOPS_ANNOTATIONS.some((k) => k in annotations)) {
    return 'Fleet';
  }

  const manager = (cluster?.metadata?.managedFields || []).find((f) => GITOPS_MANAGERS.includes(f.manager) && f.operation === 'Apply');

  return manager ? manager.manager : '';
}

/**
 * What the actions may do for this cluster.
 * @returns {{ canPin: boolean, canRefresh: boolean, reason: string, pinTag: string }}
 */
export function hostVersionActions(cluster, liveGitVersion) {
  const info = hostVersionInfo(cluster, liveGitVersion);
  const owner = gitOpsOwner(cluster);
  const ready = cluster?.status?.phase === 'Ready';
  const pinTag = info.followsHost && info.recorded ? normalizeK3sVersion(info.recorded) : '';
  const out = {
    canPin: false, canRefresh: false, reason: '', pinTag
  };

  if (!info.recorded || !info.live || info.recorded === info.live) {
    out.reason = 'The recorded host version already matches the host.';

    return out;
  }
  if (owner) {
    out.reason = `This cluster is managed by ${ owner }. Change spec.version in its source instead, or it will be reverted.`;

    return out;
  }
  if (!ready) {
    out.reason = 'The cluster is not Ready.';

    return out;
  }

  out.canPin = info.followsHost;
  out.canRefresh = true;

  return out;
}

const CLUSTERS_PATH = (clusterId, ns, name) => `/k8s/clusters/${ clusterId }/apis/k3k.io/v1beta1/namespaces/${ ns }/clusters/${ name }`;

// Ask the host cluster whether the current user may patch the Cluster's status subresource
export async function canPatchStatus(dispatch, clusterId, ns, name) {
  try {
    const res = await dispatch('cluster/request', {
      url:    `/k8s/clusters/${ clusterId }/apis/authorization.k8s.io/v1/selfsubjectaccessreviews`,
      method: 'POST',
      data:   {
        apiVersion: 'authorization.k8s.io/v1',
        kind:       'SelfSubjectAccessReview',
        spec:       {
          resourceAttributes: {
            group: 'k3k.io', resource: 'clusters', subresource: 'status', verb: 'patch', namespace: ns, name
          }
        },
      },
    });

    return !!res?.status?.allowed;
  } catch (e) {
    return false;
  }
}

async function getRaw(dispatch, clusterId, ns, name) {
  return dispatch('cluster/request', { url: CLUSTERS_PATH(clusterId, ns, name), method: 'GET' });
}

async function patchRaw(dispatch, url, body) {
  return dispatch('cluster/request', {
    url,
    method:  'PATCH',
    headers: { 'content-type': 'application/merge-patch+json' },
    data:    body,
  });
}

/**
 * Pin spec.version to the version the cluster runs now (no restart).
 * Uses the raw API and checks resourceVersion, so a concurrent change isn't overwritten.
 * @returns {string} the pinned tag, or '' if the cluster already had a spec.version
 */
export async function pinCurrentVersion(dispatch, clusterId, ns, name) {
  const live = await getRaw(dispatch, clusterId, ns, name);

  if (live?.spec?.version) {
    return '';
  }

  const recorded = live?.status?.hostVersion;

  if (!recorded) {
    throw new Error('status.hostVersion is empty, nothing to pin to');
  }

  const tag = normalizeK3sVersion(recorded);

  await patchRaw(dispatch, CLUSTERS_PATH(clusterId, ns, name), {
    metadata: { resourceVersion: live.metadata.resourceVersion },
    spec:     { version: tag },
  });

  const after = await getRaw(dispatch, clusterId, ns, name);

  if (after?.spec?.version !== tag) {
    throw new Error(`spec.version did not stick (now "${ after?.spec?.version || '' }")`);
  }

  return tag;
}

/**
 * Pin (if needed), then write the live host version into status.hostVersion.
 * Refuses to touch status unless spec.version is set afterwards.
 */
export async function refreshHostVersion(dispatch, clusterId, ns, name, liveCoreVersion) {
  if (!/^v\d+\.\d+\.\d+$/.test(liveCoreVersion || '')) {
    throw new Error(`Unexpected host version "${ liveCoreVersion }"`);
  }

  const pinned = await pinCurrentVersion(dispatch, clusterId, ns, name);
  const before = await getRaw(dispatch, clusterId, ns, name);

  if (!before?.spec?.version) {
    throw new Error('spec.version is not set; refusing to change status.hostVersion (it would upgrade the cluster)');
  }

  await patchRaw(dispatch, `${ CLUSTERS_PATH(clusterId, ns, name) }/status`, { status: { hostVersion: liveCoreVersion } });

  const after = await getRaw(dispatch, clusterId, ns, name);

  if (after?.status?.hostVersion !== liveCoreVersion) {
    throw new Error(`status.hostVersion did not stick (now "${ after?.status?.hostVersion || '' }")`);
  }

  return { pinned, version: before.spec.version };
}
