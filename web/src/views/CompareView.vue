<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { ArrowLeft } from '@element-plus/icons-vue';
import type { TaskCriterion, TaskRun } from '../types';
import { compareRuns, type BlindReview } from '../api/runs';
import BlindReviewPanel from '../components/runs/BlindReview.vue';
import { renderAnswer } from '../utils/renderAnswer';
import AiScorePanel from '../components/runs/AiScorePanel.vue';
import BlindReviewPrompts from '../components/runs/BlindReviewPrompts.vue';
import RunInput from '../components/runs/RunInput.vue';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const taskId = computed(() => (route.params.taskId as string) || '');

const taskTitle = ref('');
const taskCriteria = ref<TaskCriterion[]>([]);
const runs = ref<TaskRun[]>([]);
const loading = ref(false);
const error = ref('');

const averageScore = computed(() => {
  const scored = runs.value.filter((r) => r.score != null);
  if (scored.length === 0) return null;
  return scored.reduce((sum, r) => sum + (r.score ?? 0), 0) / scored.length;
});

function stoppedEarly(status: TaskRun['status']) {
  return status === 'error' || status === 'cancelled' || status === 'interrupted';
}

function renderMarkdown(content: string | null | undefined): string {
  if (!content?.trim()) return `<p class="placeholder">${t('compare.noOutput')}</p>`;
  return renderAnswer(content);
}

function formatLatency(ms: number | null | undefined) {
  if (ms == null) return '-';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatDate(s: string | null | undefined) {
  if (!s) return '';
  try {
    return new Date(s).toLocaleString();
  } catch {
    return s;
  }
}

const reviews = ref<BlindReview[]>([]);
const blind = computed(() => route.query.mode === 'blind');
const historyOnly = computed(() => route.query.mode === 'reviews');
const ballot = ref<InstanceType<typeof BlindReviewPanel> | null>(null);
const byId = computed(() => new Map(runs.value.map(r => [r.id, r])));
const labels = computed(() => new Map(runs.value.map(r => [r.id,
  `${r.provider?.name ?? t('common.unknown')} / ${r.modelId} · ${formatDate(r.createdAt)} · #${r.id.slice(0, 8)}`,
])));

function setBlind(enabled: boolean) {
  const query = { ...route.query };
  if (enabled) query.mode = 'blind';
  else delete query.mode;
  void router.replace({ query });
}

function reveal(review: BlindReview) {
  reviews.value = [review, ...reviews.value.filter(r => r.id !== review.id)];
  void router.replace({ query: { ...route.query, mode: 'reviews' } });
}

let loadVersion = 0;
async function loadData(id: string) {
  const version = ++loadVersion;
  if (!id) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await compareRuns(id);
    if (version !== loadVersion) return;
    taskTitle.value = result.task?.title || '';
    taskCriteria.value = result.task?.criteria ?? [];
    runs.value = result.runs || [];
    reviews.value = result.blindReviews || [];
  } catch (err) {
    if (version === loadVersion) error.value = err instanceof Error ? err.message : 'Failed to load comparison';
  } finally {
    if (version === loadVersion) loading.value = false;
  }
}

watch(taskId, loadData, { immediate: true });
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <el-button :icon="ArrowLeft" :disabled="ballot?.saving" @click="router.back()" text>{{ t('common.back') }}</el-button>
        <h1>{{ blind ? t('blind.title') : historyOnly ? t('blind.history') : t('compare.title') }}</h1>
        <el-button v-if="taskId && !loading && !error" :disabled="ballot?.saving" @click="setBlind(!blind)">
          {{ blind ? t('blind.leave') : t('blind.title') }}
        </el-button>
        <el-button v-if="historyOnly" @click="setBlind(false)">{{ t('blind.leave') }}</el-button>
      </div>
    </div>

    <el-empty v-if="!taskId" :description="t('compare.selectTask')">
      <template #extra>
        <p>{{ t('compare.selectTaskHint') }}</p>
      </template>
    </el-empty>

    <div v-else-if="loading" class="loading">
      <el-icon class="is-loading"><i class="el-icon-loading" /></el-icon>
      <span>{{ t('compare.loading') }}</span>
    </div>

    <el-alert v-else-if="error" :title="error" type="error" show-icon :closable="false">
      <el-button size="small" @click="loadData(taskId)">{{ t('common.retry') }}</el-button>
    </el-alert>

    <BlindReviewPanel ref="ballot" v-else-if="blind" :key="taskId" :task-id="taskId" :criteria="taskCriteria" :runs="runs" :labels="labels" @saved="reveal" />
    <template v-else>
      <section v-if="reviews.length" :aria-label="t('blind.history')" class="review-history">
        <h2 v-if="!historyOnly">{{ t('blind.history') }}</h2>
        <el-card v-for="review in reviews" :key="review.id" shadow="never">
          <strong>{{ t(`blind.verdict.${review.verdict}`) }}</strong> · <time :datetime="review.createdAt">{{ formatDate(review.createdAt) }}</time>
          <p>{{ t('blind.answer', { side: 'A' }) }}: {{ labels.get(review.runAId) ?? review.runAId }}</p>
          <p>{{ t('blind.answer', { side: 'B' }) }}: {{ labels.get(review.runBId) ?? review.runBId }}</p>
          <blockquote>{{ review.reason }}</blockquote>
          <table v-if="review.assessment?.length" class="assessment">
            <caption>{{ t('criteria.snapshot') }}</caption>
            <thead><tr><th scope="col">{{ t('criteria.title') }}</th><th scope="col">{{ t('blind.answer', { side: 'A' }) }}</th><th scope="col">{{ t('blind.answer', { side: 'B' }) }}</th></tr></thead>
            <tbody><tr v-for="row in review.assessment" :key="row.text">
              <th scope="row">{{ t(`criteria.${row.kind}`) }} · {{ row.text }}</th>
              <td>{{ t(`criteria.${row.a}`) }}</td><td>{{ t(`criteria.${row.b}`) }}</td>
            </tr></tbody>
          </table>
          <details v-if="historyOnly">
            <summary>{{ t('blind.readAnswers') }}</summary>
            <BlindReviewPrompts :snapshots="[byId.get(review.runAId)?.inputSnapshot ?? null, byId.get(review.runBId)?.inputSnapshot ?? null]" />
            <template v-for="(id, i) in [review.runAId, review.runBId]" :key="id">
              <strong>{{ t('blind.answer', { side: i === 0 ? 'A' : 'B' }) }}</strong>
              <pre>{{ byId.get(id)?.output }}</pre>
            </template>
          </details>
        </el-card>
      </section>
      <el-empty v-if="historyOnly && !reviews.length" :description="t('blind.noHistory')" />
      <el-empty v-else-if="!historyOnly && runs.length === 0" :description="t('compare.noRuns')">
        <template #extra>
          <el-button type="primary" @click="router.push({ name: 'task-detail', params: { id: taskId } })">
            {{ t('compare.goToTask') }}
          </el-button>
        </template>
      </el-empty>

      <template v-else-if="!historyOnly">
        <div class="summary-bar">
          <div class="summary-item">
            <span class="summary-label">{{ t('compare.task') }}</span>
            <span class="summary-value">{{ taskTitle }}</span>
          </div>
          <div class="summary-item">
            <span class="summary-label">{{ t('compare.runs') }}</span>
            <span class="summary-value">{{ runs.length }}</span>
          </div>
          <div v-if="averageScore != null" class="summary-item">
            <span class="summary-label">{{ t('compare.averageScore') }}</span>
            <span class="summary-value score">★ {{ averageScore.toFixed(1) }} / 5</span>
          </div>
        </div>

        <div class="compare-grid">
          <el-card v-for="r in runs" :key="r.id" class="compare-col" shadow="hover">
            <div class="col-header">
              <div class="col-title">
                <span class="provider-name">{{ r.provider?.name || 'Unknown' }}</span>
                <span class="sep">/</span>
                <span class="model-name">{{ r.modelId }}</span>
              </div>
              <el-tag
                :type="r.status === 'completed' ? 'success' : r.status === 'error' ? 'danger' : r.status === 'running' ? 'primary' : 'warning'"
                size="small"
              >{{ t(`status.${r.status}`) }}</el-tag>
            </div>

            <div class="col-stats">
              <div v-if="r.totalMs != null" class="stat">
                <span class="stat-label">{{ t('compare.duration') }}</span>
                <span class="stat-value mono">{{ formatLatency(r.totalMs) }}</span>
              </div>
              <div v-if="r.score != null" class="stat">
                <span class="stat-label">{{ t('compare.score') }}</span>
                <span class="stat-value score">★ {{ r.score }}/5</span>
              </div>
              <div v-if="r.scoreNote" class="stat full">
                <span class="stat-label">{{ t('compare.note') }}</span>
                <span class="stat-value">{{ r.scoreNote }}</span>
              </div>
            </div>

            <RunInput class="col-input" :snapshot="r.inputSnapshot" :error="r.inputSnapshotError" />
            <template v-if="stoppedEarly(r.status)">
              <p v-if="r.error" class="col-diagnostic">{{ r.error }}</p>
              <strong v-if="r.output?.trim()" class="partial-label">{{ t('compare.partialOutput') }}</strong>
            </template>
            <div class="col-output markdown-body" v-html="renderMarkdown(r.output)"></div>

            <div v-if="r.aiScores && r.aiScores.length > 0" class="col-ai-scores">
              <el-card
                v-for="(score, idx) in r.aiScores"
                :key="idx"
                class="compare-ai-score"
                shadow="never"
              >
                <div class="compare-ai-score-header">
                  <span>Judge: {{ score.judgeModelId }}</span>
                </div>
                <AiScorePanel :ai-scores="score" />
              </el-card>
            </div>

            <div class="col-footer">
              {{ formatDate(r.createdAt) }}
            </div>
          </el-card>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.review-history { display: grid; gap: 10px; overflow-wrap: anywhere; }
.review-history p { margin: 5px 0; }
.assessment { margin-block: 14px; border-collapse: collapse; width: 100%; text-align: start; }
.assessment caption { text-align: start; font-weight: 600; }
.assessment :is(th, td) { text-align: start; padding: 6px; border-bottom: 1px solid var(--border); }
.review-history details { margin-top: 10px; }
.review-history summary { cursor: pointer; }
.review-history pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
.review-history blockquote { white-space: pre-wrap; margin: 10px 0 0; padding-inline-start: 12px; border-inline-start: 3px solid var(--border); }
.page {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.page-header > div {
  display: flex;
  align-items: center;
  gap: 12px;
}

.page-header h1 {
  margin: 0;
}

.loading {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--text-muted);
  padding: 24px;
}

.summary-bar {
  display: flex;
  gap: 24px;
  align-items: center;
  flex-wrap: wrap;
  padding: 14px 20px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
}

.summary-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 16px;
  border-left: 2px solid var(--border);
  min-width: 100px;
  text-align: left;
}

.summary-item:first-child {
  border-left: none;
  padding-left: 0;
}

.summary-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  color: var(--text-muted);
  font-weight: 700;
}

.summary-value {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-h);
}

.summary-value.score {
  color: var(--warning);
}

.compare-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 16px;
}

.compare-col {
  display: flex;
  flex-direction: column;
  gap: 0;
  padding: 0;
  overflow: hidden;
}

.compare-col :deep(.el-card__body) {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 0;
}

.col-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  background: var(--border-light);
  border-bottom: 1px solid var(--border);
}

.col-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-h);
}

.provider-name {
  color: var(--primary);
}

.sep {
  color: var(--text-muted);
}

.model-name {
  font-family: var(--mono);
  font-size: 12px;
}

.col-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  padding: 0 16px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.stat.full {
  width: 100%;
}

.stat-label {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  color: var(--text-muted);
  font-weight: 700;
}

.stat-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-h);
}

.stat-value.score {
  color: var(--warning);
}

.mono {
  font-family: var(--mono);
}

.col-input { margin: 0 16px; }
.col-diagnostic, .partial-label { margin: 0 16px; font-size: 13px; }
.col-diagnostic { white-space: pre-wrap; overflow-wrap: anywhere; }

.col-output {
  padding: 0 16px;
  font-size: 14px;
  line-height: 1.6;
  color: var(--text-h);
  max-height: 500px;
  overflow-y: auto;
  flex: 1;
}

.col-output :deep(p) {
  margin: 0 0 12px;
}

.col-output :deep(p:last-child) {
  margin-bottom: 0;
}

.col-output :deep(pre) {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 13px;
  margin: 0 0 12px;
}

.col-output :deep(code) {
  font-family: var(--mono);
  font-size: 13px;
  padding: 2px 6px;
  background: var(--border-light);
  border-radius: 4px;
}

.col-output :deep(pre code) {
  padding: 0;
  background: none;
  border-radius: 0;
}

.col-output :deep(.placeholder) {
  color: var(--text-muted);
  font-style: italic;
}

.col-footer {
  padding: 10px 16px;
  border-top: 1px solid var(--border-light);
  font-size: 12px;
  color: var(--text-muted);
}

.col-ai-scores {
  padding: 0 16px 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.compare-ai-score-header {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  margin-bottom: 6px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border-light);
}
</style>
