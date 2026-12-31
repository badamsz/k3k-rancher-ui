<script>
import CreateEditView from '@shell/mixins/create-edit-view';
import CruResource from '@shell/components/CruResource';
import NameNsDescription from '@shell/components/form/NameNsDescription';
import LabeledSelect from '@shell/components/form/LabeledSelect';
import { LabeledInput } from '@components/Form/LabeledInput';
import { RadioGroup } from '@components/Form/Radio';
import { Banner } from '@components/Banner';
import { Checkbox } from '@components/Form/Checkbox';
import { STORAGE_CLASS, MANAGEMENT } from '@shell/config/types';
import {
  MODES, PERSISTENCE_TYPES, EXPOSE_TYPES, K3S_IMAGE_TAG, normalizeK3sVersion, toReleaseName, hostVersionInfo
} from '../types';
import { getAllOptionsAfterCurrentVersion, filterOutDeprecatedPatchVersions } from '@shell/utils/cluster';
import sortBy from 'lodash/sortBy';
import impl from '@shell/mixins/create-edit-view/impl';
import { ANNOTATIONS, defaultRancherName, prepareRancherImport } from '../utils/rancher-import';
import {
  DEFAULT_STORAGE_SIZE, MIN_RECOMMENDED_BYTES, hasServerSpread, parseQuantity, setServerSpread
} from '../utils/server-health';

export default {
  name:         'EditK3kCluster',
  inheritAttrs: false,

  components: {
    CruResource, NameNsDescription, LabeledSelect, LabeledInput, RadioGroup, Banner, Checkbox
  },

  mixins: [CreateEditView],

  async fetch() {
    // K3s releases Rancher supports (same KDM data as Cluster Management's version dropdown)
    try {
      const [releases, defaultSetting] = await Promise.all([
        this.$store.dispatch('management/request', { url: '/v1-k3s-release/releases' }),
        this.$store.dispatch('management/find', { type: MANAGEMENT.SETTING, id: 'k3s-default-version' }).catch(() => null),
      ]);

      this.k3sReleases = releases?.data || [];
      this.defaultK3s = defaultSetting?.value || defaultSetting?.default || '';
    } catch (e) {
      this.k3sReleases = [];
    }

    try {
      const classes = await this.$store.dispatch('cluster/findAll', { type: STORAGE_CLASS });

      this.storageClasses = classes.map((sc) => sc.metadata.name);
    } catch (e) {
      this.storageClasses = [];
    }
  },

  data() {
    const v = this.value;

    v.spec = v.spec || {};
    v.spec.mode = v.spec.mode || 'shared';
    v.spec.servers = v.spec.servers ?? 1;
    v.spec.agents = v.spec.agents ?? 0;
    v.spec.persistence = v.spec.persistence || { type: 'dynamic' };

    // k3k's 2G default fills up: k3s keeps etcd snapshots and an etcd-backup-* copy
    // of the data each time a server re-joins. The size can't be changed later.
    if (this.mode === 'create' && v.spec.persistence.type === 'dynamic' && !v.spec.persistence.storageRequestSize) {
      v.spec.persistence.storageRequestSize = DEFAULT_STORAGE_SIZE;
    }

    let exposeType = 'none';

    if (v.spec.expose?.loadBalancer) {
      exposeType = 'loadBalancer';
    } else if (v.spec.expose?.nodePort) {
      exposeType = 'nodePort';
    } else if (v.spec.expose?.ingress) {
      exposeType = 'ingress';
    }

    return {
      k3sReleases:        null,
      defaultK3s:         '',
      showDeprecated:     false,
      // Applied in a before-save hook, since the anti-affinity term needs the final name
      spreadServers:      this.mode === 'create' ? true : hasServerSpread(v.spec, v.metadata?.name),
      initialSpread:      this.mode === 'create' ? null : hasServerSpread(v.spec, v.metadata?.name),
      importIntoRancher:  this.mode === 'create',
      rancherName:        '',
      createdProvCluster: null,
      storageClasses:     [],
      exposeType,
      modeOptions:        MODES,
      persistenceOptions: PERSISTENCE_TYPES,
      exposeOptions:      EXPOSE_TYPES.map((t) => ({ value: t, label: t === 'none' ? 'None (ClusterIP)' : t })),
    };
  },

  created() {
    this.registerBeforeHook(this.normalizeVersion, 'normalizeVersion', 100);
    this.registerBeforeHook(this.applyServerSpread, 'serverSpread', 150);
    // Run after NameNsDescription's hooks (which may create the namespace)
    this.registerBeforeHook(this.doRancherImport, 'rancherImport', 200);
  },

  computed: {
    // What the host (the cluster this page is on) runs right now, e.g. v1.36.5+rke2r1
    liveHostVersion() {
      return this.$store.getters['currentCluster']?.kubernetesVersionRaw || '';
    },

    // Compared against the saved cluster, not unsaved edits in the form
    hostInfo() {
      return hostVersionInfo(this.isCreate ? this.value : (this.initialValue || this.value), this.liveHostVersion);
    },

    // Version the cluster runs today, in Rancher's release-name form. With no spec.version
    // that's the host version k3k recorded at creation, not the host's current one.
    currentRelease() {
      if (this.isCreate) {
        return null;
      }

      const pinned = toReleaseName(this.initialValue?.spec?.version);

      if (pinned) {
        return pinned;
      }

      return this.hostInfo.recorded ? toReleaseName(normalizeK3sVersion(this.hostInfo.recorded)) : null;
    },

    hostVersionLabel() {
      if (this.isCreate) {
        const live = this.hostInfo.live;

        return live ? `Match host cluster (${ live }, fixed at creation)` : 'Match host cluster (fixed at creation)';
      }

      const recorded = this.hostInfo.recorded;

      return recorded ? `Host version at creation (${ recorded })` : 'Match host cluster';
    },

    // Saved cluster follows a host version that the host has since moved past
    showStaleHostBanner() {
      return !this.isView && this.hostInfo.stale && !this.value.spec.version;
    },

    staleHostMessage() {
      const { recorded, live, minorsBehind } = this.hostInfo;
      const base = `k3k recorded the host's Kubernetes version (${ recorded }) when this cluster was created and never updates it, so this cluster still runs ${ recorded }. The host now runs ${ live }.`;

      if (minorsBehind > 1) {
        return `${ base } Kubernetes upgrades one minor version at a time: pick the latest ${ this.nextMinor } release below, save, wait for all servers to be ready, then repeat.`;
      }

      return `${ base } Choose a K3s version below to upgrade, or keep it as is.`;
    },

    nextMinor() {
      const m = /^v(\d+)\.(\d+)\./.exec(this.hostInfo.recorded || '');

      return m ? `v${ m[1] }.${ parseInt(m[2], 10) + 1 }` : '';
    },

    // Offered only for a one-minor-or-less step, and only if Rancher lists that release
    // Make the version the cluster already runs explicit (no restart)
    pinRelease() {
      const recorded = this.hostInfo.recorded;

      return recorded ? toReleaseName(normalizeK3sVersion(recorded)) : '';
    },

    upgradeToHostRelease() {
      const { liveTag, minorsBehind } = this.hostInfo;

      if (!liveTag || minorsBehind > 1) {
        return '';
      }

      const release = toReleaseName(liveTag);
      const listed = !this.hasReleaseList || (this.k3sReleases || []).some((r) => r.id === release);

      return listed ? release : '';
    },

    versionOptions() {
      let opts = getAllOptionsAfterCurrentVersion(this.$store, this.k3sReleases || [], this.currentRelease, this.defaultK3s);

      if (!this.showDeprecated) {
        opts = filterOutDeprecatedPatchVersions(opts, this.currentRelease);
      }

      opts = sortBy(opts, 'sort').reverse();

      // A version typed by hand or no longer offered by Rancher stays selectable
      const selected = this.selectedRelease;

      if (selected && !opts.find((o) => o.value === selected)) {
        opts.unshift({ label: selected, value: selected });
      }

      return [{ label: this.hostVersionLabel, value: '' }, ...opts];
    },

    hasReleaseList() {
      return !!this.k3sReleases?.length;
    },

    selectedRelease: {
      get() {
        return toReleaseName(this.value.spec.version);
      },
      set(release) {
        if (release) {
          this.value.spec.version = normalizeK3sVersion(release);
        } else {
          delete this.value.spec.version;
        }
      },
    },

    linkedRancherCluster() {
      return this.value.metadata?.annotations?.[ANNOTATIONS.RANCHER_CLUSTER];
    },

    rancherNamePlaceholder() {
      return defaultRancherName(this.value.metadata?.name) || 'Defaults to the cluster name';
    },

    isVirtual() {
      return this.value.spec.mode === 'virtual';
    },

    isDynamic() {
      return this.value.spec.persistence?.type === 'dynamic';
    },

    // Mode, persistence and networking are immutable once the cluster exists
    lockedAfterCreate() {
      return this.isEdit || this.isView;
    },

    storageTooSmall() {
      const bytes = parseQuantity(this.value.spec.persistence?.storageRequestSize || '2G');

      return !Number.isNaN(bytes) && bytes < MIN_RECOMMENDED_BYTES;
    },

    // An even server count adds a failure without adding tolerance (2 servers tolerate 0 failures)
    evenServers() {
      const n = this.value.spec.servers;

      return n > 1 && n % 2 === 0;
    },
  },

  watch: {
    exposeType(type) {
      if (type === 'none') {
        delete this.value.spec.expose;

        return;
      }
      this.value.spec.expose = { [type]: this.value.spec.expose?.[type] || {} };
    },
  },

  methods: {
    upgradeToHost() {
      this.selectedRelease = this.upgradeToHostRelease;
    },

    // k3k uses spec.version as the image tag; "+" (as in K3s release names) is invalid there
    normalizeVersion() {
      const v = normalizeK3sVersion(this.value.spec.version);

      if (!v) {
        delete this.value.spec.version;

        return;
      }

      if (!K3S_IMAGE_TAG.test(v)) {
        throw new Error(`K3s version "${ this.value.spec.version }" is not a valid rancher/k3s image tag (expected e.g. v1.36.5-k3s1)`);
      }

      this.value.spec.version = v;
    },

    applyServerSpread() {
      // Only touch spec.serverAffinity when there's something to do, so editing an
      // unrelated field never rolls the server StatefulSet
      const want = this.spreadServers && this.value.spec.servers > 1;

      if (want !== hasServerSpread(this.value.spec, this.value.metadata.name)) {
        setServerSpread(this.value.spec, this.value.metadata.name, want);
      }
    },

    async doRancherImport() {
      if (!this.isCreate || !this.importIntoRancher) {
        return;
      }

      const rancherName = defaultRancherName(this.rancherName || this.value.metadata.name);

      this.createdProvCluster = await prepareRancherImport(
        (action, payload) => this.$store.dispatch(action, payload),
        this.value,
        { rancherName, hostClusterId: this.$store.getters['currentCluster']?.id }
      );
    },

    // If creating the k3k Cluster fails, remove the Rancher cluster we just made
    async actuallySave(url) {
      try {
        return await impl.methods.actuallySave.call(this, url);
      } catch (err) {
        if (this.createdProvCluster) {
          await this.createdProvCluster.remove().catch(() => {});
          this.createdProvCluster = null;
        }
        throw err;
      }
    },

    setInt(field, val) {
      const n = parseInt(val, 10);

      this.value.spec[field] = Number.isNaN(n) ? 0 : n;
    },

    setStorageClass(val) {
      if (val) {
        this.value.spec.persistence.storageClassName = val;
      } else {
        delete this.value.spec.persistence.storageClassName;
      }
    },

    setStorageSize(val) {
      if (val) {
        this.value.spec.persistence.storageRequestSize = val;
      } else {
        delete this.value.spec.persistence.storageRequestSize;
      }
    },
  },
};
</script>

<template>
  <CruResource
    :done-route="doneRoute"
    :mode="mode"
    :resource="value"
    :subtypes="[]"
    :errors="errors"
    @error="e=>errors = e"
    @finish="save"
    @cancel="done"
  >
    <NameNsDescription
      :value="value"
      :mode="mode"
      :register-before-hook="registerBeforeHook"
    />

    <h3>Mode</h3>
    <div class="row mb-10">
      <div class="col span-12">
        <RadioGroup
          v-model:value="value.spec.mode"
          name="mode"
          :options="modeOptions"
          :labels="['Shared', 'Virtual']"
          :mode="mode"
          :disabled="lockedAfterCreate"
        />
      </div>
    </div>
    <Banner
      v-if="isVirtual && !isView"
      color="warning"
      label="Virtual mode runs k3s agent pods privileged on the host nodes. A privileged pod inside the virtual cluster is effectively privileged on the host."
    />

    <h3>Nodes</h3>
    <div class="row mb-20">
      <div class="col span-3">
        <LabeledInput
          :value="value.spec.servers"
          type="number"
          min="1"
          label="Servers"
          :mode="mode"
          @update:value="v => setInt('servers', v)"
        />
      </div>
      <div
        v-if="isVirtual"
        class="col span-3"
      >
        <LabeledInput
          :value="value.spec.agents"
          type="number"
          min="0"
          label="Agents"
          :mode="mode"
          @update:value="v => setInt('agents', v)"
        />
      </div>
      <div class="col span-6">
        <template v-if="hasReleaseList">
          <LabeledSelect
            v-model:value="selectedRelease"
            label="K3s version"
            :options="versionOptions"
            :mode="mode"
          />
          <Checkbox
            v-if="!isView"
            v-model:value="showDeprecated"
            class="mt-5"
            label="Show deprecated patch versions"
            :mode="mode"
          />
        </template>
        <LabeledInput
          v-else
          v-model:value="value.spec.version"
          label="K3s version"
          placeholder="Blank = host version at creation. e.g. v1.36.5-k3s1 ('+' is converted to '-')"
          :mode="mode"
        />
      </div>
    </div>
    <div
      v-if="showStaleHostBanner"
      class="mb-20"
    >
      <Banner
        color="warning"
        :label="staleHostMessage"
      />
      <button
        v-if="upgradeToHostRelease"
        class="btn role-secondary mr-10"
        type="button"
        @click="upgradeToHost"
      >
        Upgrade to {{ upgradeToHostRelease }}
      </button>
      <button
        v-if="pinRelease"
        class="btn role-secondary"
        type="button"
        @click="selectedRelease = pinRelease"
      >
        Pin to {{ pinRelease }}
      </button>
    </div>
    <Banner
      v-else-if="isCreate && !value.spec.version && !isView"
      color="info"
      label="Matching the host uses the host's version as it is now. k3k doesn't follow later host upgrades: upgrade this cluster by picking a version here."
    />

    <div
      v-if="value.spec.servers > 1"
      class="row mb-10"
    >
      <div class="col span-12">
        <Checkbox
          v-model:value="spreadServers"
          label="Spread servers across host nodes"
          tooltip="Required pod anti-affinity: each server gets its own host node. A server that can't is left Pending, which keeps etcd quorum; two servers on one node lose it when that node reboots."
          :mode="mode"
        />
      </div>
    </div>
    <Banner
      v-if="isEdit && initialSpread !== null && spreadServers !== initialSpread && value.spec.servers > 1"
      color="warning"
      label="Changing server placement restarts the server pods one at a time. Save only while all servers are ready."
    />
    <Banner
      v-if="evenServers && !isView"
      color="warning"
      :label="`${ value.spec.servers } servers tolerate no more failures than ${ value.spec.servers - 1 }. Use an odd number (3 or 5) for HA.`"
    />

    <h3>Storage</h3>
    <div class="row mb-20">
      <div class="col span-3">
        <LabeledSelect
          v-model:value="value.spec.persistence.type"
          label="Persistence"
          :options="persistenceOptions"
          :mode="mode"
          :disabled="lockedAfterCreate"
        />
      </div>
      <template v-if="isDynamic">
        <div class="col span-5">
          <LabeledSelect
            :value="value.spec.persistence.storageClassName"
            label="Storage class"
            placeholder="Host default"
            :options="storageClasses"
            :clearable="true"
            :mode="mode"
            :disabled="lockedAfterCreate"
            @update:value="setStorageClass"
          />
        </div>
        <div class="col span-4">
          <LabeledInput
            :value="value.spec.persistence.storageRequestSize"
            label="Size"
            placeholder="e.g. 10Gi"
            :mode="mode"
            :disabled="lockedAfterCreate"
            @update:value="setStorageSize"
          />
        </div>
      </template>
    </div>
    <template v-if="isDynamic && !isView">
      <Banner
        v-if="isCreate"
        :color="storageTooSmall ? 'warning' : 'info'"
        label="The size can't be changed after creation. Each server volume holds etcd plus k3s's etcd snapshots and an etcd-backup copy every time a server re-joins (e.g. after a node drain), so small volumes fill up. 10Gi or more is recommended."
      />
      <Banner
        v-else
        color="info"
        label="To grow existing server volumes, use the Expand Server Volumes action on the cluster list."
      />
    </template>

    <h3>API server exposure</h3>
    <div class="row mb-20">
      <div class="col span-4">
        <LabeledSelect
          v-model:value="exposeType"
          label="Expose via"
          :options="exposeOptions"
          :mode="mode"
        />
      </div>
      <div
        v-if="exposeType === 'ingress'"
        class="col span-4"
      >
        <LabeledInput
          v-model:value="value.spec.expose.ingress.ingressClassName"
          label="Ingress class"
          :mode="mode"
        />
      </div>
    </div>

    <h3>Rancher</h3>
    <div
      v-if="isCreate"
      class="row mb-20"
    >
      <div class="col span-4">
        <Checkbox
          v-model:value="importIntoRancher"
          label="Import into Rancher"
          :mode="mode"
        />
      </div>
      <div
        v-if="importIntoRancher"
        class="col span-6"
      >
        <LabeledInput
          v-model:value="rancherName"
          label="Rancher cluster name"
          :placeholder="rancherNamePlaceholder"
          :mode="mode"
        />
      </div>
    </div>
    <p
      v-else-if="linkedRancherCluster"
      class="mb-20"
    >
      Imported into Rancher as <code>{{ linkedRancherCluster }}</code>.
    </p>
    <p
      v-else
      class="mb-20 text-muted"
    >
      Not imported. Use the <b>Import into Rancher</b> action on the cluster list.
    </p>
  </CruResource>
</template>
