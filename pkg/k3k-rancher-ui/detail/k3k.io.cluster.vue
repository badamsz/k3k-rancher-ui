<script>
import { Banner } from '@components/Banner';
import Loading from '@shell/components/Loading';
import { POD, PVC } from '@shell/config/types';
import { serverHealth, sharedNamespaceWarning } from '../utils/server-health';
import { loadRegistration, registrationWarnings } from '../utils/rancher-import';

const BANNER_COLOR = {
  error: 'error', warning: 'warning', info: 'info'
};

export default {
  name: 'DetailK3kCluster',

  components: { Banner, Loading },

  props: {
    value: {
      type:     Object,
      required: true,
    },
    mode: {
      type:    String,
      default: 'view',
    },
  },

  async fetch() {
    const ns = this.value.metadata.namespace;

    // Live (watched) lists, so the panel updates as pods come and go
    const [pods, pvcs] = await Promise.all([
      this.$store.dispatch('cluster/findAll', { type: POD, opt: { namespaced: ns } }),
      this.$store.dispatch('cluster/findAll', { type: PVC, opt: { namespaced: ns } }),
    ]);

    this.pods = pods;
    this.pvcs = pvcs;

    // Neither of these should keep the rest of the page from showing
    this.clusters = await this.$store.dispatch('cluster/findAll', { type: this.value.type }).catch(() => []);
    await this.checkRegistration();
  },

  data() {
    return {
      pods: [], pvcs: [], clusters: [], registration: null, now: Date.now(), timer: null
    };
  },

  mounted() {
    // "stuck" depends on how long a pod has been terminating
    this.timer = setInterval(() => {
      this.now = Date.now();
      this.checkRegistration();
    }, 30000);
  },

  beforeUnmount() {
    clearInterval(this.timer);
  },

  computed: {
    health() {
      return serverHealth(this.value, this.pods, this.pvcs, this.now);
    },

    warnings() {
      return [
        ...(this.registration ? registrationWarnings(this.registration) : []),
        ...this.health.warnings,
        sharedNamespaceWarning(this.value, this.clusters),
      ].filter(Boolean);
    },

    canReconnect() {
      return !!this.registration?.hasAddon &&
        this.warnings.some((w) => ['rancher-disconnected', 'registration-stale'].includes(w.id));
    },

    hasStuck() {
      return this.health.warnings.some((w) => w.id === 'stuck');
    },

    hasSmallVolumes() {
      return this.health.warnings.some((w) => w.id === 'small-volumes');
    },
  },

  methods: {
    async checkRegistration() {
      try {
        this.registration = await loadRegistration((action, payload) => this.$store.dispatch(action, payload), this.value);
      } catch (e) {
        // e.g. a user who can't read registration tokens
        this.registration = null;
      }
    },

    bannerColor(level) {
      return BANNER_COLOR[level] || 'info';
    },

    serverState(s) {
      if (s.stuck) {
        return { label: 'Stuck terminating', cls: 'text-error' };
      }
      if (s.deleting) {
        return { label: 'Terminating', cls: 'text-warning' };
      }

      return s.ready ? { label: 'Ready', cls: 'text-success' } : { label: 'Not ready', cls: 'text-warning' };
    },
  },
};
</script>

<template>
  <Loading v-if="$fetchState.pending" />
  <div v-else>
    <h3>Version</h3>
    <p class="mb-10">
      Kubernetes: <b>{{ value.k3sVersionDisplay }}</b>
      <span
        v-if="value.hostVersionInfo.live"
        class="text-muted"
      >&nbsp;· host now runs {{ value.hostVersionInfo.live }}</span>
    </p>
    <div
      v-if="value.hostVersionInfo.stale"
      class="mb-20"
    >
      <Banner
        color="warning"
        :label="`k3k recorded the host version (${ value.hostVersionInfo.recorded }) when this cluster was created and doesn't update it after host upgrades. Edit the cluster and choose a K3s version to upgrade it.`"
      />
      <button
        v-if="value.canUpdate"
        class="btn role-secondary mr-10"
        type="button"
        @click="value.goToEdit()"
      >
        Edit version
      </button>
      <button
        v-if="value.isRancherAdmin && value.hostVersionActionState.canRefresh"
        class="btn role-secondary"
        type="button"
        @click="value.refreshHostVersion()"
      >
        Refresh host version
      </button>
      <button
        v-else-if="!value.isRancherAdmin && value.hostVersionActionState.canPin"
        class="btn role-secondary"
        type="button"
        @click="value.pinCurrentVersion()"
      >
        Pin current version
      </button>
      <p
        v-if="value.hostVersionActionState.reason && !value.hostVersionActionState.canRefresh"
        class="text-muted mt-5"
      >
        {{ value.hostVersionActionState.reason }}
      </p>
    </div>

    <h3>Server health</h3>
    <p class="mb-10 text-muted">
      {{ health.ready }}/{{ health.desired }} servers ready.
      "Ready" here is the pod's readiness probe, which only checks that the API port is open;
      a server can be ready while etcd has no quorum.
    </p>

    <Banner
      v-for="w in warnings"
      :key="w.id"
      :color="bannerColor(w.level)"
      :label="w.message"
    />

    <div
      v-if="canReconnect || hasStuck || hasSmallVolumes"
      class="mb-20"
    >
      <button
        v-if="canReconnect"
        class="btn role-primary mr-10"
        type="button"
        @click="value.reconnectToRancher()"
      >
        Reconnect to Rancher
      </button>
      <button
        v-if="hasStuck"
        class="btn role-primary mr-10"
        type="button"
        @click="value.releaseStuckServers()"
      >
        Release stuck server pods
      </button>
      <button
        v-if="hasSmallVolumes"
        class="btn role-secondary"
        type="button"
        @click="value.expandServerVolumes()"
      >
        Expand server volumes
      </button>
    </div>

    <table
      v-if="health.servers.length"
      class="sortable-table mb-20"
      width="100%"
    >
      <thead>
        <tr>
          <th>Server pod</th>
          <th>State</th>
          <th>Host node</th>
          <th>Restarts</th>
          <th>Volume</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="s in health.servers"
          :key="s.name"
        >
          <td>{{ s.name }}</td>
          <td :class="serverState(s).cls">
            {{ serverState(s).label }}
          </td>
          <td>{{ s.node || '—' }}</td>
          <td>{{ s.restarts }}</td>
          <td>{{ s.volume || '—' }}</td>
        </tr>
      </tbody>
    </table>
    <p
      v-else
      class="text-muted"
    >
      No server pods found.
    </p>
  </div>
</template>
