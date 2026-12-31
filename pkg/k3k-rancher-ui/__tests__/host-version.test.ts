/* eslint-disable @typescript-eslint/no-explicit-any -- fake API objects in tests */
import {
  canPatchStatus, gitOpsOwner, hostVersionActions, pinCurrentVersion, refreshHostVersion
} from '../utils/host-version';

const base = (over: Record<string, unknown> = {}) => ({
  metadata: {
    name: 'arc', namespace: 'k3k', resourceVersion: '7'
  },
  spec:   {},
  status: { hostVersion: 'v1.35.4', phase: 'Ready' },
  ...over,
});

/**
 * Fake raw Kubernetes API for one Cluster: GET returns it, PATCH merges into spec/metadata
 * or (for /status) into status. Records the order of writes.
 */
function fakeApi(initial: any, { allowStatus = true } = {}) {
  const obj = JSON.parse(JSON.stringify(initial));
  const writes: string[] = [];
  const dispatch = jest.fn(async(_action: string, req: any) => {
    if (req.url.endsWith('/selfsubjectaccessreviews')) {
      return { status: { allowed: allowStatus } };
    }
    if (req.method === 'GET') {
      return JSON.parse(JSON.stringify(obj));
    }
    if (req.method === 'PATCH' && req.url.endsWith('/status')) {
      writes.push('status');
      Object.assign(obj.status, req.data.status);

      return obj;
    }
    if (req.method === 'PATCH') {
      writes.push('spec');
      Object.assign(obj.spec, req.data.spec);

      return obj;
    }
  });

  return {
    obj, writes, dispatch
  };
}

describe('hostVersionActions', () => {
  it('allows pin and refresh for a Ready cluster following an outdated host version', () => {
    expect(hostVersionActions(base(), 'v1.36.5+rke2r1')).toMatchObject({
      canPin: true, canRefresh: true, pinTag: 'v1.35.4-k3s1'
    });
  });

  it('allows refresh but not pin when the cluster already has a version', () => {
    expect(hostVersionActions(base({ spec: { version: 'v1.36.5-k3s1' } }), 'v1.36.5+rke2r1')).toMatchObject({ canPin: false, canRefresh: true });
  });

  it('refuses GitOps-managed, not-ready and up-to-date clusters', () => {
    const fleet = base({
      metadata: {
        name: 'arc', namespace: 'k3k', labels: { 'objectset.rio.cattle.io/hash': 'x' }
      }
    });

    expect(hostVersionActions(fleet, 'v1.36.5').canRefresh).toBe(false);
    expect(hostVersionActions(fleet, 'v1.36.5').reason).toMatch(/Fleet/);
    expect(hostVersionActions(base({ status: { hostVersion: 'v1.35.4', phase: 'Provisioning' } }), 'v1.36.5').canRefresh).toBe(false);
    expect(hostVersionActions(base(), 'v1.35.4+rke2r1').canRefresh).toBe(false);
  });

  it('detects Helm ownership', () => {
    expect(gitOpsOwner({ metadata: { annotations: { 'meta.helm.sh/release-name': 'vc' } } })).toBe('Helm');
    expect(gitOpsOwner({ metadata: { labels: {} } })).toBe('');
  });
});

describe('pinCurrentVersion', () => {
  it('sets spec.version to the recorded host version, guarded by resourceVersion', async() => {
    const { obj, dispatch } = fakeApi(base());

    expect(await pinCurrentVersion(dispatch, 'c-1', 'k3k', 'arc')).toBe('v1.35.4-k3s1');
    expect(obj.spec.version).toBe('v1.35.4-k3s1');

    const patch = (dispatch.mock.calls.find(([, r]: any) => r.method === 'PATCH') as any)[1];

    expect(patch.data.metadata.resourceVersion).toBe('7');
    expect(patch.headers['content-type']).toBe('application/merge-patch+json');
  });

  it('leaves a cluster that already has a version alone', async() => {
    const { writes, dispatch } = fakeApi(base({ spec: { version: 'v1.34.1-k3s1' } }));

    expect(await pinCurrentVersion(dispatch, 'c-1', 'k3k', 'arc')).toBe('');
    expect(writes).toStrictEqual([]);
  });
});

describe('refreshHostVersion', () => {
  it('pins before touching status, so the cluster never upgrades', async() => {
    const { obj, writes, dispatch } = fakeApi(base());

    const res = await refreshHostVersion(dispatch, 'c-1', 'k3k', 'arc', 'v1.36.5');

    expect(writes).toStrictEqual(['spec', 'status']);
    expect(obj.spec.version).toBe('v1.35.4-k3s1');
    expect(obj.status.hostVersion).toBe('v1.36.5');
    expect(res).toStrictEqual({ pinned: 'v1.35.4-k3s1', version: 'v1.35.4-k3s1' });
  });

  it('does not write status if the pin did not take', async() => {
    const { writes, dispatch } = fakeApi(base());
    const real = dispatch.getMockImplementation() as any;

    // spec PATCH silently ignored
    dispatch.mockImplementation(async(a: string, r: any) => (r.method === 'PATCH' && !r.url.endsWith('/status') ? {} : real(a, r)));

    await expect(refreshHostVersion(dispatch, 'c-1', 'k3k', 'arc', 'v1.36.5')).rejects.toThrow('did not stick');
    expect(writes).not.toContain('status');
  });

  it('rejects malformed host versions', async() => {
    const { writes, dispatch } = fakeApi(base());

    await expect(refreshHostVersion(dispatch, 'c-1', 'k3k', 'arc', 'Provisioning')).rejects.toThrow('Unexpected host version');
    expect(writes).toStrictEqual([]);
  });
});

describe('canPatchStatus', () => {
  it('reflects the SelfSubjectAccessReview answer', async() => {
    expect(await canPatchStatus(fakeApi(base()).dispatch, 'c-1', 'k3k', 'arc')).toBe(true);
    expect(await canPatchStatus(fakeApi(base(), { allowStatus: false }).dispatch, 'c-1', 'k3k', 'arc')).toBe(false);
  });
});
