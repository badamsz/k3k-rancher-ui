import { K3S_IMAGE_TAG, normalizeK3sVersion } from '../types';

describe('normalizeK3sVersion', () => {
  it.each([
    ['v1.36.5+k3s1', 'v1.36.5-k3s1'],
    ['v1.36.5-k3s1', 'v1.36.5-k3s1'],
    [' 1.36.5 ', 'v1.36.5-k3s1'],
    ['v1.36.6-rc1+k3s1', 'v1.36.6-rc1-k3s1'],
    ['', ''],
    [undefined, ''],
  ])('%p -> %p', (input, expected) => {
    expect(normalizeK3sVersion(input)).toBe(expected);
  });

  it('produces valid image tags and rejects garbage', () => {
    expect(K3S_IMAGE_TAG.test(normalizeK3sVersion('v1.36.5+k3s1'))).toBe(true);
    expect(K3S_IMAGE_TAG.test(normalizeK3sVersion('latest'))).toBe(false);
  });
});

describe('toReleaseName', () => {
  it('converts image tags back to K3s release names', () => {
    const { toReleaseName } = jest.requireActual('../types');

    expect(toReleaseName('v1.36.5-k3s1')).toBe('v1.36.5+k3s1');
    expect(toReleaseName('v1.36.6-rc1-k3s2')).toBe('v1.36.6-rc1+k3s2');
    expect(toReleaseName(undefined)).toBe('');
  });
});

describe('hostVersionInfo', () => {
  const { hostVersionInfo, k8sCoreVersion } = jest.requireActual('../types');

  it('reduces host versions like k3k does', () => {
    expect(k8sCoreVersion('v1.36.5+rke2r1')).toBe('v1.36.5');
    expect(k8sCoreVersion('v1.35.4-k3s1')).toBe('v1.35.4');
    expect(k8sCoreVersion('Provisioning')).toBe('');
  });

  it('flags a cluster that follows a host version recorded before an upgrade', () => {
    const info = hostVersionInfo({ spec: {}, status: { hostVersion: 'v1.35.4' } }, 'v1.36.5+rke2r1');

    expect(info).toMatchObject({
      recorded: 'v1.35.4', live: 'v1.36.5', followsHost: true, stale: true, liveTag: 'v1.36.5-k3s1', minorsBehind: 1
    });
  });

  it('is not stale when the versions match or the cluster pins its own version', () => {
    expect(hostVersionInfo({ spec: {}, status: { hostVersion: 'v1.36.5' } }, 'v1.36.5+rke2r1').stale).toBe(false);
    expect(hostVersionInfo({ spec: { version: 'v1.34.2-k3s1' }, status: { hostVersion: 'v1.35.4' } }, 'v1.36.5').stale).toBe(false);
    expect(hostVersionInfo({ spec: {}, status: {} }, 'v1.36.5').stale).toBe(false);
  });
});
