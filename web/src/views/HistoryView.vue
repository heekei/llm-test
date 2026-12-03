<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import type { Sort } from 'element-plus';
import type { TaskRun } from '../types';
import { getHistoryPage, type HistorySort, type HistorySortKey } from '../api/runs';
import RunInput from '../components/runs/RunInput.vue';

const router = useRouter();
const { t } = useI18n();
const runs = ref<TaskRun[]>([]);
const loading = ref(false);
const error = ref('');
const statusFilter = ref<TaskRun['status'] | ''>('');
const activeSort = ref<Sort>();
const selectedRun = ref<TaskRun>();
const showRunInput = ref(false);
const pageNumber = ref(1);
const hasNext = ref(false);
const sortKeys: Record<string, HistorySortKey> = { 'task.title': 'task', totalMs: 'duration', score: 'score', createdAt: 'created' };
let activeRequest: AbortController | undefined;

function rememberSort({ prop, order }: { prop: string | null; order: Sort['order'] | null }) {
  const next = prop && sortKeys[prop] && order ? { prop, order } : undefined;
  if (next?.prop === activeSort.value?.prop && next?.order === activeSort.value?.order) return;
  activeSort.value = next;
  void loadRuns(1);
}

async function loadRuns(page: number) {
  activeRequest?.abort();
  const request = new AbortController();
  activeRequest = request;
  pageNumber.value = page;
  loading.value = true;
  error.value = '';
  try {
    const key = activeSort.value && sortKeys[activeSort.value.prop];
    const sort: HistorySort | undefined = key && activeSort.value?.order === 'descending' ? `-${key}` : key;
    const result = await getHistoryPage({ page, sort, status: statusFilter.value || undefined }, request.signal);
    if (request.signal.aborted) return;
    if (!Array.isArray(result?.items) || result.page !== page || typeof result.hasNext !== 'boolean') {
      throw new Error(t('history.invalidPage'));
    }
    runs.value = result.items;
    hasNext.value = result.hasNext;
  } catch (err) {
    if (!request.signal.aborted) error.value = err instanceof Error ? err.message : t('history.invalidPage');
  } finally {
    if (!request.signal.aborted) loading.value = false;
  }
}

function formatDate(s: string | null | undefined) {
  if (!s) return '';
  try {
    return new Date(s).toLocaleString();
  } catch {
    return s;
  }
}

function formatLatency(ms: number | null | undefined) {
  if (ms == null) return '-';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function goTask(run: TaskRun) {
  router.push({ name: 'task-detail', params: { id: run.taskId } });
}

const statusTagType: Record<string, string> = {
  completed: 'success',
  error: 'danger',
  running: 'primary',
  pending: 'warning',
  cancelling: 'warning',
  cancelled: 'info',
  interrupted: 'warning',
};

watch(statusFilter, () => loadRuns(1));
onMounted(() => loadRuns(1));
onUnmounted(() => activeRequest?.abort());
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <h1>{{ t('history.title') }}</h1>
        <p class="subtitle">{{ t('history.subtitle') }}</p>
      </div>
      <div class="filters">
        <span class="filter-label">{{ t('history.status') }}</span>
        <el-select v-model="statusFilter" :placeholder="t('history.filterAll')" clearable style="width: 140px">
          <el-option :label="t('history.filterCompleted')" value="completed" />
          <el-option :label="t('history.filterError')" value="error" />
          <el-option :label="t('history.filterRunning')" value="running" />
          <el-option :label="t('history.filterPending')" value="pending" />
          <el-option :label="t('status.cancelling')" value="cancelling" />
          <el-option :label="t('status.cancelled')" value="cancelled" />
          <el-option :label="t('status.interrupted')" value="interrupted" />
        </el-select>
      </div>
    </div>

    <div v-if="loading && !runs.length" class="loading">
      <el-icon class="is-loading"><i class="el-icon-loading" /></el-icon>
      <span>{{ t('history.loading') }}</span>
    </div>

    <el-alert v-else-if="error" :title="error" type="error" show-icon :closable="false">
      <el-button size="small" @click="loadRuns(pageNumber)">{{ t('common.retry') }}</el-button>
    </el-alert>

    <el-empty v-else-if="!runs.length" :description="t(pageNumber > 1 ? 'history.emptyPage' : statusFilter ? 'history.emptyFilter' : 'history.emptyAll')">
      <template v-if="statusFilter && pageNumber === 1">
        <el-button @click="statusFilter = ''">{{ t('history.clearFilter') }}</el-button>
      </template>
    </el-empty>

    <el-card v-else v-loading="loading" :aria-busy="loading" :element-loading-text="t('history.loading')" class="runs-table-wrap" shadow="never">
      <el-table
        :data="loading ? [] : runs"
        :default-sort="activeSort"
        stripe
        style="width: 100%"
        @row-click="goTask"
        @sort-change="rememberSort"
        :row-style="{ cursor: 'pointer' }"
      >
        <el-table-column :label="t('history.task')" prop="task.title" sortable="custom">
          <template #default="{ row }">
            <span class="task-title">{{ row.task?.title || t('common.unknown') }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('history.provider')" prop="provider.name">
          <template #default="{ row }">
            {{ row.provider?.name || '-' }}
          </template>
        </el-table-column>
        <el-table-column :label="t('history.model')" prop="modelId">
          <template #default="{ row }">
            <span class="mono">{{ row.modelId }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('history.status')" prop="status" width="110">
          <template #default="{ row }">
            <el-tag :type="statusTagType[row.status] || 'info'" size="small">
              {{ t(`status.${row.status}`) }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('history.duration')" prop="totalMs" width="115" sortable="custom">
          <template #default="{ row }">
            <span class="mono">{{ formatLatency(row.totalMs) }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('history.score')" prop="score" width="80" sortable="custom">
          <template #default="{ row }">
            <span v-if="row.score != null" class="score">★ {{ row.score }}</span>
            <span v-else class="muted">-</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('history.created')" prop="createdAt" width="170" sortable="custom">
          <template #default="{ row }">
            <span class="muted">{{ formatDate(row.createdAt) }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('runInput.title')" min-width="130">
          <template #default="{ row }">
            <el-button text size="small" @click.stop="selectedRun = row; showRunInput = true">{{ t('runInput.view') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>
    <nav v-if="!loading && (pageNumber > 1 || (!error && hasNext))" class="history-pages" :aria-label="t('history.title')">
      <el-button :disabled="pageNumber === 1" @click="loadRuns(pageNumber - 1)">{{ t('history.previousPage') }}</el-button>
      <span aria-live="polite">{{ t('history.pageNumber', { page: pageNumber }) }}</span>
      <el-button :disabled="!!error || !hasNext" @click="loadRuns(pageNumber + 1)">{{ t('history.nextPage') }}</el-button>
    </nav>
    <el-dialog v-model="showRunInput" :title="t('runInput.title')" width="min(720px, 92vw)">
      <RunInput :snapshot="selectedRun?.inputSnapshot" :error="selectedRun?.inputSnapshotError" expanded />
    </el-dialog>
  </div>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.subtitle {
  color: var(--text-muted);
  margin-top: 4px;
  font-size: 14px;
}

.filters {
  display: flex;
  align-items: center;
  gap: 8px;
}

.filter-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}

.loading {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--text-muted);
  padding: 24px;
}

.task-title {
  font-weight: 600;
}

.mono {
  font-family: var(--mono);
  font-size: 12.5px;
}

.muted {
  color: var(--text-muted);
}

.score {
  color: var(--warning);
  font-weight: 600;
}

.history-pages {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 16px;
}

.runs-table-wrap :deep(.el-card__body) {
  padding: 0;
}
</style>
