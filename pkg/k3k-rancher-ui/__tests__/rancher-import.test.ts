import { addImportAddon, defaultRancherName, importSecretName, safeName } from '../utils/rancher-import';

describe('rancher import helpers', () => {
  it('builds valid Kubernetes names', () => {
    expect(safeName('Rancher_Import', 'My.Cluster')).toBe('rancher-import-my-cluster');
    expect(safeName('a'.repeat(80))).toHaveLength(63);
    expect(safeName('-x-', '')).toBe('x');
  });

  it('derives secret and Rancher cluster names from the k3k name', () => {
    expect(importSecretName('rustdesk')).toBe('rancher-import-rustdesk');
    expect(defaultRancherName('rustdesk')).toBe('rustdesk');
  });

  it('adds the import addon once, keeping other addons', () => {
    const cluster = { spec: { addons: [{ secretRef: 'other' }] } };

    addImportAddon(cluster, 'rancher-import-x');
    addImportAddon(cluster, 'rancher-import-x');

    expect(cluster.spec.addons).toStrictEqual([{ secretRef: 'other' }, { secretRef: 'rancher-import-x' }]);
  });
});

describe('describeError', () => {
  it('formats Rancher store error objects', () => {
    const { describeError } = jest.requireActual('../utils/rancher-import');

    expect(describeError({ _status: 403, message: 'forbidden' })).toBe('forbidden (HTTP 403)');
    expect(describeError(new Error('boom'))).toBe('boom');
    expect(describeError('plain')).toBe('plain');
  });
});

describe('waitForRegistrationToken', () => {
  const { waitForRegistrationToken } = jest.requireActual('../utils/rancher-import');
  const prov = { metadata: { namespace: 'fleet-default', name: 'vc' }, status: {} };

  it('polls until the mgmt cluster ID and token appear', async() => {
    let finds = 0;
    const dispatch = jest.fn(async(action: string) => {
      if (action === 'management/find') {
        finds++;

        return { status: finds >= 2 ? { clusterName: 'c-abc' } : {} };
      }
      if (action === 'rancher/findAll') {
        return [{ clusterId: 'c-other', manifestUrl: 'x' }, { clusterId: 'c-abc', manifestUrl: 'https://r/v3/import/t_c-abc.yaml' }];
      }
    });

    const token = await waitForRegistrationToken(dispatch, prov, 1000, 1);

    expect(token.manifestUrl).toBe('https://r/v3/import/t_c-abc.yaml');
    expect(finds).toBe(2);
  });

  it('times out with a clear message when no ID is assigned', async() => {
    const dispatch = jest.fn(async() => ({ status: {} }));

    await expect(waitForRegistrationToken(dispatch, prov, 20, 1)).rejects.toThrow('did not assign a management cluster ID');
  });
});

describe('disableRancherVersionManagement', () => {
  const { disableRancherVersionManagement, VERSION_MANAGEMENT_ANNOTATION } = jest.requireActual('../utils/rancher-import');

  it('writes the annotation on the Norman cluster and verifies it', async() => {
    const stored: Record<string, string> = {};
    const norman = {
      annotations: {} as Record<string, string>,
      save:        jest.fn(async() => {
        Object.assign(stored, norman.annotations);
      }),
    };
    const dispatch = jest.fn(async(action: string) => {
      if (action === 'management/find') {
        return { metadata: { annotations: { ...stored } } };
      }
      if (action === 'rancher/find') {
        return norman;
      }
    });

    await disableRancherVersionManagement(dispatch, 'c-abc');

    expect(norman.save).toHaveBeenCalledTimes(1);
    expect(stored[VERSION_MANAGEMENT_ANNOTATION]).toBe('false');
  });

  it('does nothing when already disabled', async() => {
    const dispatch = jest.fn(async() => ({ metadata: { annotations: { [VERSION_MANAGEMENT_ANNOTATION]: 'false' } } }));

    await disableRancherVersionManagement(dispatch, 'c-abc');

    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('registration', () => {
  const {
    ANNOTATIONS, hasImportAddon, loadRegistration, manifestToken, refreshRegistration, registrationWarnings
  } = jest.requireActual('../utils/rancher-import');
  const b64 = (v: string) => Buffer.from(v).toString('base64');
  const manifest = (token: string) => `---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: cattle
---
apiVersion: v1
kind: Secret
metadata:
  name: cattle-credentials-abc123
  namespace: cattle-system
type: Opaque
data:
  url: "${ b64('https://rancher.example') }"
  token: "${ b64(token) }"
  namespace: ""
---
apiVersion: apps/v1
kind: Deployment
`;
  const k3k = (addons = [{ secretRef: 'rancher-import-vc' }]) => ({
    metadata: {
      name: 'vc', namespace: 'ns', annotations: { [ANNOTATIONS.RANCHER_CLUSTER]: 'fleet-default/vc' }
    },
    spec: { addons },
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function store(saved: string, connected = 'True', norman: any = { save: jest.fn() }): any {
    return jest.fn(async(action: string, { type }: { type: string }) => {
      if (action === 'rancher/find') {
        return norman;
      }
      if (action === 'cluster/find') {
        return { id: 'ns/rancher-import-vc', data: { 'rancher-import.yaml': b64(manifest(saved)) } };
      }
      if (action === 'rancher/findAll') {
        return [
          {
            clusterId: 'c-vc', token: 'current', manifestUrl: 'https://rancher.example/v3/import/current_c-vc.yaml'
          },
          {
            clusterId: 'c-other', token: 'foreign', manifestUrl: 'x'
          },
        ];
      }

      return type.startsWith('provisioning') ? { metadata: { namespace: 'fleet-default', name: 'vc' }, status: { clusterName: 'c-vc' } } : { status: { conditions: [{ type: 'Connected', status: connected }] } };
    });
  }

  const ids = (w: { id: string }[]) => w.map((x) => x.id);

  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (global as any).fetch;
  });

  it('reads the token from a manifest', () => {
    expect(manifestToken(manifest('tok'))).toBe('tok');
    expect(manifestToken('<html>error</html>')).toBeNull();
    expect(manifestToken(undefined)).toBeNull();
  });

  it('warns about a stale token before and after it disconnects the cluster', async() => {
    expect(ids(registrationWarnings(await loadRegistration(store('old'), k3k())))).toStrictEqual(['registration-stale']);

    const down = registrationWarnings(await loadRegistration(store('old', 'False'), k3k()));

    expect(ids(down)).toStrictEqual(['rancher-disconnected']);
    expect(down[0].message).toContain('Reconnect to Rancher');
  });

  it('does not accept another cluster\'s token', async() => {
    expect(ids(registrationWarnings(await loadRegistration(store('foreign'), k3k())))).toStrictEqual(['registration-stale']);
  });

  it('suggests finishing the import, and is quiet once that is done', async() => {
    expect(ids(registrationWarnings(await loadRegistration(store('current'), k3k())))).toStrictEqual(['registration-addon']);
    expect(registrationWarnings(await loadRegistration(store('old'), k3k([])))).toStrictEqual([]);
  });

  it('does not call a token stale when Rancher\'s tokens cannot be read', () => {
    expect(ids(registrationWarnings({
      connected: true, hasAddon: true, savedToken: 'x', validTokens: []
    }))).not.toContain('registration-stale');
  });

  it('patches the current manifest into the existing Secret', async() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).fetch = jest.fn(async() => ({ ok: true, text: async() => manifest('current') }));
    const patch = jest.fn(async() => {});
    const save = jest.fn().mockRejectedValueOnce({ _status: 409 }).mockResolvedValue({});
    const norman = { annotations: { keep: 'me' }, save };

    await refreshRegistration(store('old', 'False', norman), k3k(), patch);

    // Rancher must redeploy the agent, and a conflict with its own updates is retried
    expect(norman.annotations).toStrictEqual({ keep: 'me', 'io.cattle.agent.force.deploy': 'true' });
    expect(save).toHaveBeenCalledTimes(2);

    expect(patch).toHaveBeenCalledWith(expect.objectContaining({ id: 'ns/rancher-import-vc' }), { data: { 'rancher-import.yaml': b64(manifest('current')) } });
  });

  it('leaves the Secret alone when Rancher does not return a manifest', async() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).fetch = jest.fn(async() => ({ ok: true, text: async() => '<html></html>' }));
    const patch = jest.fn();

    await expect(refreshRegistration(store('old'), k3k(), patch)).rejects.toThrow('without a token');
    await expect(refreshRegistration(store('old'), k3k([]), patch)).rejects.toThrow('no longer mounts');
    expect(patch).not.toHaveBeenCalled();
    expect(hasImportAddon(k3k([]))).toBe(false);
  });
});
