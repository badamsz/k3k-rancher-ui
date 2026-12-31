import SteveModel from '@shell/plugins/steve/steve-class';
import { SECRET, POD, PVC } from '@shell/config/types';
import { base64Decode } from '@shell/utils/crypto';
import { downloadFile } from '@shell/utils/download';
import { insertAt } from '@shell/utils/array';
import { hostVersionInfo } from '../types';
import { isAdminUser } from '@shell/store/type-map';
import { canPatchStatus, hostVersionActions, pinCurrentVersion, refreshHostVersion } from '../utils/host-version';
import {
  ANNOTATIONS, defaultRancherName, describeError, disableRancherVersionManagement, findRancherCluster, hasImportAddon, importSecretName,
  isManagedByHelm, loadRegistration, prepareRancherImport, refreshRegistration
} from '../utils/rancher-import';
import {
  DEFAULT_STORAGE_SIZE, isStuckTerminating, serverPods, serverPvcs, validateExpansion, withoutEtcdFinalizer
} from '../utils/server-health';

const KUBECONFIG_KEY = 'kubeconfig.yaml';
const MERGE_PATCH = { 'content-type': 'application/merge-patch+json' };

export default class K3kCluster extends SteveModel {
  // Use the k3k-reported phase (Pending/Provisioning/Ready/Failed/...) as the badge state
  get state() {
    const phase = this.status?.phase;

    return phase ? phase.toLowerCase() : super.state;
  }

  get stateObj() {
    const phase = this.status?.phase;

    if (!phase) {
      return super.stateObj;
    }

    return {
      name:          phase.toLowerCase(),
      error:         phase === 'Failed',
      transitioning: ['Pending', 'Provisioning', 'Terminating'].includes(phase),
    };
  }

  // Compares the host version k3k recorded at creation with what the host runs now
  get hostVersionInfo() {
    return hostVersionInfo(this, this.$rootGetters['currentCluster']?.kubernetesVersionRaw);
  }

  // What the virtual cluster runs: spec.version, else the host version recorded at creation
  get k3sVersionDisplay() {
    if (this.spec?.version) {
      return this.spec.version;
    }

    const recorded = this.hostVersionInfo.recorded;

    return recorded ? `${ recorded } (host version at creation)` : 'Host version';
  }

  get mode() {
    return this.spec?.mode || 'shared';
  }

  get isReady() {
    return this.status?.phase === 'Ready';
  }

  // "fleet-default/<name>" of the linked Rancher cluster, if imported by this extension
  get rancherClusterRef() {
    return this.metadata?.annotations?.[ANNOTATIONS.RANCHER_CLUSTER];
  }

  get isImported() {
    return !!this.rancherClusterRef;
  }

  // Ephemeral clusters lose their datastore when the server pod restarts, and adding
  // the import addon later restarts it, so only offer the after-the-fact import for dynamic.
  get canImportExisting() {
    return this.isReady && !this.isImported && this.spec?.persistence?.type !== 'ephemeral' && !!this.links?.update;
  }

  // Removing the addon restarts the servers, which an ephemeral cluster doesn't survive.
  // On a Fleet- or Helm-managed cluster the addon has to be removed at the source.
  get canFinishImport() {
    return this.isReady && this.isImported && hasImportAddon(this) && !isManagedByHelm(this) &&
      this.spec?.persistence?.type !== 'ephemeral' && !!this.links?.update;
  }

  get rootDispatch() {
    return (action, payload) => this.$dispatch(action, payload, { root: true });
  }

  get _availableActions() {
    const out = super._availableActions;

    insertAt(out, 0, {
      action:  'downloadKubeconfig',
      label:   'Download KubeConfig',
      icon:    'icon icon-download',
      enabled: this.isReady,
    });

    insertAt(out, 1, {
      action:  'importIntoRancher',
      label:   'Import into Rancher',
      icon:    'icon icon-upload',
      enabled: this.canImportExisting,
    });

    insertAt(out, 2, {
      action:  'goToRancherCluster',
      label:   'Open in Rancher',
      icon:    'icon icon-external-link',
      enabled: this.isImported,
    });

    insertAt(out, 3, {
      action:  'disableRancherVersionManagement',
      label:   'Disable Rancher Version Management',
      icon:    'icon icon-lock',
      enabled: this.isImported,
    });

    insertAt(out, 4, {
      action:  'reconnectToRancher',
      label:   'Reconnect to Rancher',
      icon:    'icon icon-refresh',
      enabled: this.isImported && hasImportAddon(this),
    });

    insertAt(out, 5, {
      action:  'finishRancherImport',
      label:   'Finish Rancher Import',
      icon:    'icon icon-checkmark',
      enabled: this.canFinishImport,
    });

    insertAt(out, 6, { divider: true });

    // Recovery actions. Not gated on Ready: they're needed exactly when the cluster isn't.
    insertAt(out, 7, {
      action:  'releaseStuckServers',
      label:   'Release Stuck Server Pods',
      icon:    'icon icon-unlock',
      enabled: !!this.links?.update,
    });

    insertAt(out, 8, {
      action:  'expandServerVolumes',
      label:   'Expand Server Volumes',
      icon:    'icon icon-storage',
      enabled: !!this.links?.update && this.spec?.persistence?.type !== 'ephemeral',
    });

    insertAt(out, 9, { divider: true });

    // Host version drift (k3k records the host version once, at creation). Rancher admins
    // get Refresh (pin + update status.hostVersion); other roles get Pin only. Placed next to
    // Disable Rancher Version Management, ahead of Rancher's own actions (Edit, Delete...).
    if (this.hostVersionInfo.recorded && this.hostVersionInfo.live && this.hostVersionInfo.recorded !== this.hostVersionInfo.live) {
      const hv = this.hostVersionActionState;
      let entry = null;

      if (this.isRancherAdmin) {
        entry = {
          action:  'refreshHostVersion',
          label:   'Refresh Host Version',
          icon:    'icon icon-refresh',
          enabled: hv.canRefresh && !!this.links?.update,
        };
      } else if (this.hostVersionInfo.followsHost) {
        entry = {
          action:  'pinCurrentVersion',
          label:   'Pin Current Version',
          icon:    'icon icon-pin',
          enabled: hv.canPin && !!this.links?.update,
        };
      }

      if (entry) {
        const after = out.findIndex((a) => a.action === 'disableRancherVersionManagement');

        insertAt(out, after >= 0 ? after + 1 : 0, entry);
      }
    }

    return out;
  }

  get isRancherAdmin() {
    return isAdminUser(this.$rootGetters);
  }

  get hostVersionActionState() {
    return hostVersionActions(this, this.$rootGetters['currentCluster']?.kubernetesVersionRaw);
  }

  async _reloadSelf() {
    await this.$dispatch('find', {
      type: this.type, id: this.id, opt: { force: true }
    }).catch(() => {});
  }

  _hostVersionPrompt(title, body, applyAction) {
    this.$dispatch('promptModal', {
      component:      'GenericPrompt',
      componentProps: {
        title, body, applyMode: 'update', applyAction
      },
    });
  }

  pinCurrentVersion() {
    const hv = this.hostVersionActionState;

    if (!hv.canPin) {
      this.$dispatch('growl/warning', { title: 'Cannot pin version', message: hv.reason }, { root: true });

      return;
    }

    const clusterId = this.$rootGetters['clusterId'];
    const { recorded, live } = this.hostVersionInfo;

    this._hostVersionPrompt(
      'Pin current version',
      `<p><b>${ this.metadata.name }</b> has no K3s version set, so it runs the host version k3k recorded when it was created (<b>${ recorded }</b>). The host now runs ${ live }.</p>` +
      `<p>This sets the cluster's K3s version to <b>${ hv.pinTag }</b>, the version it already runs. The servers don't restart. To upgrade later, edit the cluster and choose a version.</p>`,
      async() => {
        const tag = await pinCurrentVersion(this.rootDispatch, clusterId, this.metadata.namespace, this.metadata.name);

        await this._reloadSelf();
        this.$dispatch('growl/success', {
          title:   'Version pinned',
          message: tag ? `${ this.metadata.name } is pinned to ${ tag }.` : `${ this.metadata.name } already had a version set.`,
        }, { root: true });
      }
    );
  }

  async refreshHostVersion() {
    const hv = this.hostVersionActionState;

    if (!hv.canRefresh) {
      this.$dispatch('growl/warning', { title: 'Cannot refresh host version', message: hv.reason }, { root: true });

      return;
    }

    const clusterId = this.$rootGetters['clusterId'];
    const ns = this.metadata.namespace;
    const name = this.metadata.name;
    const { recorded, live, followsHost } = this.hostVersionInfo;

    // Being a Rancher admin is the gate for showing the action; the status subresource is
    // what's actually needed, so check that and fall back to pinning if it's missing.
    if (!await canPatchStatus(this.rootDispatch, clusterId, ns, name)) {
      if (followsHost) {
        this.$dispatch('growl/warning', {
          title:   'No permission to update status',
          message: 'You can\'t patch clusters/status on this host. Use Pin Current Version instead.',
        }, { root: true });
        this.pinCurrentVersion();
      } else {
        this.$dispatch('growl/error', {
          title:   'No permission to update status',
          message: 'Refreshing the host version needs patch on k3k.io clusters/status.',
        }, { root: true });
      }

      return;
    }

    const pinStep = followsHost ? `<li>Set the cluster's K3s version to <b>${ hv.pinTag }</b>, the version it already runs (no restart).</li>` : '';

    this._hostVersionPrompt(
      'Refresh host version',
      `<p>k3k recorded <b>${ recorded }</b> as the host version when <b>${ name }</b> was created. The host now runs <b>${ live }</b>.</p>` +
      `<p>This will:</p><ol>${ pinStep }<li>Update the recorded host version to <b>${ live }</b>.</li></ol>` +
      `<p>The cluster keeps running ${ followsHost ? hv.pinTag : this.spec.version }. It does <b>not</b> upgrade; to upgrade, edit the cluster and choose a version.</p>`,
      async() => {
        const res = await refreshHostVersion(this.rootDispatch, clusterId, ns, name, live);

        await this._reloadSelf();
        this.$dispatch('growl/success', {
          title:   'Host version refreshed',
          message: `${ name } now records host ${ live } and runs ${ res.version }.`,
        }, { root: true });
      }
    );
  }

  async findServerPods() {
    const pods = await this.$dispatch('findAll', { type: POD, opt: { namespaced: this.metadata.namespace, force: true } });

    return serverPods(pods, this);
  }

  async findServerPvcs() {
    const pvcs = await this.$dispatch('findAll', { type: PVC, opt: { namespaced: this.metadata.namespace, force: true } });

    return serverPvcs(pvcs, this);
  }

  async mergePatch(resource, data) {
    return this.$dispatch('request', {
      url: resource.linkFor('self'), method: 'PATCH', headers: MERGE_PATCH, data
    });
  }

  // When every server goes down at once (e.g. a host node drain), k3k can't reach the
  // virtual API to remove the deleted pods' etcd members, so their finalizer never
  // clears and drains hang. Removing it lets the StatefulSet recreate the pods on the
  // same volumes; the etcd membership is unchanged, which is what we want.
  async releaseStuckServers() {
    try {
      const stuck = (await this.findServerPods()).filter((p) => isStuckTerminating(p));

      if (!stuck.length) {
        this.$dispatch('growl/info', {
          title:   'Nothing to release',
          message: `No ${ this.metadata.name } server pods are stuck terminating.`,
        }, { root: true });

        return;
      }

      const names = stuck.map((p) => p.metadata.name).join(', ');

      // eslint-disable-next-line no-alert
      if (!window.confirm(`Remove the k3k etcd finalizer from ${ names }?\n\nOnly do this when k3k can't (the virtual cluster API is down). The pods are already deleted and not running; the StatefulSet recreates them on the same volumes.`)) {
        return;
      }

      for (const p of stuck) {
        await this.mergePatch(p, { metadata: { finalizers: withoutEtcdFinalizer(p.metadata.finalizers) } });
      }

      this.$dispatch('growl/success', { title: 'Released stuck server pods', message: names }, { root: true });
    } catch (err) {
      this.$dispatch('growl/error', {
        title:   'Could not release server pods',
        message: err?.message || String(err),
      }, { root: true });
    }
  }

  // spec.persistence.storageRequestSize is immutable in k3k, so grow the existing
  // PVCs directly (the storage class must allow expansion; Longhorn does it online).
  async expandServerVolumes() {
    try {
      const pvcs = await this.findServerPvcs();

      if (!pvcs.length) {
        throw new Error('No server volumes found');
      }

      const current = pvcs.map((p) => `${ p.metadata.name }: ${ p.status?.capacity?.storage || p.spec?.resources?.requests?.storage }`).join('\n');
      // eslint-disable-next-line no-alert
      const size = window.prompt(`Expand all ${ pvcs.length } server volumes of ${ this.metadata.name } to (volumes can't be shrunk later):\n\n${ current }`, DEFAULT_STORAGE_SIZE);

      if (!size) {
        return;
      }

      const invalid = validateExpansion(size.trim(), pvcs);

      if (invalid) {
        throw new Error(invalid);
      }

      for (const p of pvcs) {
        await this.mergePatch(p, { spec: { resources: { requests: { storage: size.trim() } } } });
      }

      this.$dispatch('growl/success', {
        title:   'Expanding server volumes',
        message: `${ pvcs.length } volumes requested at ${ size.trim() }. The filesystems grow online.`,
      }, { root: true });
    } catch (err) {
      this.$dispatch('growl/error', {
        title:   'Could not expand server volumes',
        message: err?.message || String(err),
      }, { root: true });
    }
  }

  // Import a cluster that is already running. k3k rolls the server StatefulSet to
  // mount the new addon; the k3s server applies the agent manifest when it comes back.
  async importIntoRancher() {
    try {
      const hostClusterId = this.$rootGetters['currentCluster']?.id;

      await prepareRancherImport(this.rootDispatch, this, {
        rancherName: defaultRancherName(this.metadata.name),
        hostClusterId,
      });
      await this.save();

      this.$dispatch('growl/success', {
        title:   'Importing into Rancher',
        message: `${ this.metadata.name } will register once its server pod restarts.`,
      }, { root: true });
    } catch (err) {
      this.$dispatch('growl/error', {
        title:   'Import into Rancher failed',
        message: err?.message || String(err),
      }, { root: true });
    }
  }

  // For clusters imported before 0.3.0: stop Rancher from running system-upgrade-controller
  // plans in the virtual cluster (in shared mode those jobs target the real host nodes)
  async disableRancherVersionManagement() {
    try {
      const prov = await findRancherCluster(this.rootDispatch, this.rancherClusterRef);
      const mgmtId = prov?.status?.clusterName;

      if (!mgmtId) {
        throw new Error(`Rancher cluster ${ this.rancherClusterRef } not found`);
      }

      await disableRancherVersionManagement(this.rootDispatch, mgmtId);

      this.$dispatch('growl/success', {
        title:   'Rancher version management disabled',
        message: `Rancher will remove system-upgrade-controller and its plans from ${ this.metadata.name }.`,
      }, { root: true });
    } catch (err) {
      this.$dispatch('growl/error', {
        title:   'Could not disable Rancher version management',
        message: err?.message || String(err),
      }, { root: true });
    }
  }

  async reconnectToRancher() {
    try {
      await refreshRegistration(this.rootDispatch, this, (resource, data) => this.mergePatch(resource, data));

      this.$dispatch('growl/success', {
        title:   'Reconnecting to Rancher',
        message: `${ this.metadata.name } will pick up the current registration in a minute or two. Rancher can take about 5 more to show it as connected.`,
      }, { root: true });
    } catch (err) {
      this.$dispatch('growl/error', {
        title:   'Could not reconnect to Rancher',
        message: describeError(err),
      }, { root: true });
    }
  }

  // Stop k3s from re-applying the registration manifest. k3s doesn't delete an addon's
  // resources when its file goes away, so the agent stays and Rancher keeps it up to date.
  async finishRancherImport() {
    try {
      const reg = await loadRegistration(this.rootDispatch, this);

      if (!reg?.connected) {
        throw new Error('Rancher is not connected to this cluster. Reconnect it first.');
      }

      // eslint-disable-next-line no-alert
      if (!window.confirm(`Remove the saved registration manifest from ${ this.metadata.name }?\n\nThis restarts its servers one at a time. Only do this while all of them are ready.`)) {
        return;
      }

      const secretName = importSecretName(this.metadata.name);

      await this.mergePatch(this, { spec: { addons: this.spec.addons.filter((a) => a.secretRef !== secretName) } });

      this.$dispatch('growl/success', {
        title:   'Rancher import finished',
        message: `The servers of ${ this.metadata.name } are restarting one at a time.`,
      }, { root: true });
    } catch (err) {
      this.$dispatch('growl/error', {
        title:   'Could not finish the Rancher import',
        message: describeError(err),
      }, { root: true });
    }
  }

  async goToRancherCluster() {
    const prov = await findRancherCluster(this.rootDispatch, this.rancherClusterRef);
    const mgmtId = prov?.status?.clusterName;

    if (!mgmtId) {
      this.$dispatch('growl/warning', {
        title:   'Rancher cluster not found',
        message: `${ this.rancherClusterRef } does not exist or is not registered yet.`,
      }, { root: true });

      return;
    }

    this.currentRouter().push({ name: 'c-cluster-explorer', params: { cluster: mgmtId } });
  }

  // Deleting the virtual cluster also removes what this extension created for it:
  // the linked Rancher cluster and the import Secret (which k3k doesn't own).
  async remove(...args) {
    const ref = this.rancherClusterRef;
    const ns = this.metadata.namespace;
    const secretName = importSecretName(this.metadata.name);

    const res = await super.remove(...args);

    if (ref) {
      const prov = await findRancherCluster(this.rootDispatch, ref);

      await prov?.remove().catch(() => {});

      try {
        const secret = await this.$dispatch('find', { type: SECRET, id: `${ ns }/${ secretName }` });

        await secret.remove();
      } catch (e) {}
    }

    return res;
  }

  // k3k writes the admin kubeconfig to a Secret in the cluster's namespace,
  // owned by the Cluster. Its name is normally k3k-<name>-kubeconfig, but k3k
  // hashes long names, so fall back to matching the owner reference.
  async findKubeconfigSecret() {
    const ns = this.metadata.namespace;
    const expected = `k3k-${ this.metadata.name }-kubeconfig`;

    try {
      return await this.$dispatch('find', { type: SECRET, id: `${ ns }/${ expected }` });
    } catch (e) {
      const secrets = await this.$dispatch('findAll', { type: SECRET, opt: { namespaced: ns } });

      return secrets.find((s) => s.metadata?.namespace === ns &&
        (s.metadata?.ownerReferences || []).some((o) => o.kind === 'Cluster' && o.uid === this.metadata.uid) &&
        s.data?.[KUBECONFIG_KEY]
      );
    }
  }

  async downloadKubeconfig() {
    try {
      const secret = await this.findKubeconfigSecret();
      const encoded = secret?.data?.[KUBECONFIG_KEY];

      if (!encoded) {
        throw new Error('kubeconfig secret not found yet');
      }

      await downloadFile(`${ this.metadata.name }-kubeconfig.yaml`, base64Decode(encoded), 'application/yaml');
    } catch (err) {
      this.$dispatch('growl/error', {
        title:   'Unable to download kubeconfig',
        message: err?.message || String(err),
      }, { root: true });
    }
  }
}
