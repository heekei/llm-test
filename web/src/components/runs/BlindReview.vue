<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { compareRuns, saveBlindReview, type BlindReview, type BlindReviewInput } from '../../api/runs';
import type { CriterionAssessment, CriterionMark, TaskCriterion, TaskRun } from '../../types';
import BlindReviewPrompts from './BlindReviewPrompts.vue';

const props = defineProps<{ taskId: string; runs: TaskRun[]; labels: Map<string, string>; criteria: TaskCriterion[] }>();
const emit = defineEmits<{ saved: [review: BlindReview] }>();
const { t } = useI18n();
const eligible = computed(() => props.runs.filter(r => r.status === 'completed' && r.output?.trim()));
const selected = ref([eligible.value[0]?.id ?? '', eligible.value[1]?.id ?? '']);
const pair = ref<[TaskRun, TaskRun] | null>(null);
const verdicts = ['a', 'b', 'tie', 'neither'] as const;
const verdict = ref<BlindReviewInput['verdict']>();
const reason = ref('');
const sides = ['a', 'b'] as const;
const marks = ['pass', 'fail', 'unclear'] as const;
const checks = ref<Array<TaskCriterion & { a: CriterionMark | ''; b: CriterionMark | '' }>>([]);
const assessment = computed(() => {
  const completed: CriterionAssessment[] = [];
  for (const { kind, text, a, b } of checks.value) {
    if (!a || !b) return null;
    completed.push({ kind, text, a, b });
  }
  return completed;
});
const saving = ref(false);
const error = ref('');
const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
defineExpose({ saving });

function begin() {
  const a = eligible.value.find(r => r.id === selected.value[0]);
  const b = eligible.value.find(r => r.id === selected.value[1]);
  if (!a || !b || a.id === b.id) return;
  checks.value = props.criteria.map(row => ({ ...row, a: '', b: '' }));
  pair.value = Math.random() < 0.5 ? [a, b] : [b, a];
}

const reloaded = ref(false);

async function reloadChecklist() {
  if (!pair.value || saving.value) return;
  saving.value = true;
  try {
    const latest = await compareRuns(props.taskId);
    const saved = latest.blindReviews.find(r => r.id === requestId && r.runAId === pair.value?.[0].id && r.runBId === pair.value?.[1].id);
    if (saved) { emit('saved', saved); return; }
    const previous = checks.value;
    checks.value = latest.task.criteria.map(row => previous.find(old => old.kind === row.kind && old.text === row.text) ?? { ...row, a: '', b: '' });
    reloaded.value = true;
    error.value = '';
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    saving.value = false;
  }
}

async function submit() {
  if (!pair.value || !verdict.value || !reason.value.trim() || !assessment.value || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const review = await saveBlindReview(props.taskId, {
      requestId, runAId: pair.value[0].id, runBId: pair.value[1].id, verdict: verdict.value, reason: reason.value.trim(),
      assessment: assessment.value,
    });
    emit('saved', review);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <el-empty v-if="eligible.length < 2" :description="t('blind.needTwo')" />
  <section v-else-if="!pair" class="blind-setup">
    <h2>{{ t('blind.title') }}</h2>
    <p>{{ t('blind.instructions') }}</p>
    <div class="pair-grid">
      <label v-for="(key, i) in ['first', 'second']" :key="key" class="field">
        {{ t(`blind.${key}`) }}
        <select v-model="selected[i]" :aria-label="t(`blind.${key}`)">
          <option v-for="r in eligible" :key="r.id" :value="r.id" :disabled="r.id === selected[1 - i]">
            {{ labels.get(r.id) }}
          </option>
        </select>
      </label>
    </div>
    <el-button type="primary" @click="begin">{{ t('blind.begin') }}</el-button>
  </section>
  <template v-else>
    <BlindReviewPrompts :snapshots="[pair[0].inputSnapshot ?? null, pair[1].inputSnapshot ?? null]" />
    <div class="pair-grid">
      <section v-for="(answer, i) in pair" :key="i" :aria-label="t('blind.answer', { side: i === 0 ? 'A' : 'B' })" class="answer">
        <h2>{{ t('blind.answer', { side: i === 0 ? 'A' : 'B' }) }}</h2>
        <pre>{{ answer.output }}</pre>
      </section>
    </div>
    <form class="decision" @submit.prevent="submit">
      <fieldset v-if="checks.length" :disabled="saving">
        <legend>{{ t('criteria.checkBoth') }}</legend>
        <div v-for="row in checks" :key="row.text" class="check">
          <strong>{{ t(`criteria.${row.kind}`) }} · {{ row.text }}</strong>
          <div class="pair-grid">
            <label v-for="side in sides" :key="side" class="field">
              {{ t('blind.answer', { side: side.toUpperCase() }) }}
              <select v-model="row[side]" :aria-label="`${t('blind.answer', { side: side.toUpperCase() })}: ${row.text}`" required>
                <option value="" disabled>{{ t('criteria.choose') }}</option>
                <option v-for="mark in marks" :key="mark" :value="mark">{{ t(`criteria.${mark}`) }}</option>
              </select>
            </label>
          </div>
        </div>
      </fieldset>
      <fieldset :disabled="saving">
        <legend>{{ t('blind.choose') }}</legend>
        <label v-for="v in verdicts" :key="v"><input v-model="verdict" type="radio" name="verdict" :value="v" /> {{ t(`blind.verdict.${v}`) }}</label>
      </fieldset>
      <label class="field">{{ t('blind.reason') }}
        <textarea v-model="reason" :aria-label="t('blind.reason')" :disabled="saving" maxlength="1000" required rows="3" :placeholder="t('blind.reasonHint')" />
      </label>
      <el-alert v-if="error" :title="error" type="error" :closable="false">
        <el-button :disabled="saving" size="small" @click="reloadChecklist">{{ t('criteria.reload') }}</el-button>
      </el-alert>
      <p v-else-if="reloaded" role="status">{{ t('criteria.reloaded') }}</p>
      <el-button type="primary" native-type="submit" :loading="saving" :disabled="!verdict || !reason.trim() || !assessment || saving">{{ t('blind.save') }}</el-button>
    </form>
  </template>
</template>

<style scoped>
.blind-setup, .decision, .field { display: grid; gap: 12px; }
.blind-setup > button, .decision > button { justify-self: start; }
.pair-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.field { min-width: 0; gap: 6px; }
select, textarea { width: 100%; box-sizing: border-box; padding: 8px; font: inherit; color: inherit; background: var(--bg-card); border: 1px solid var(--border); border-radius: 4px; }
textarea { resize: vertical; }
.answer { min-width: 0; padding: 18px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-card); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: 1.65; margin: 10px 0 0; }
fieldset { margin: 0; padding: 12px; border: 1px solid var(--border); }
.check + .check { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px; }
.check strong { overflow-wrap: anywhere; }
fieldset label { display: inline-block; margin: 4px 16px 4px 0; }
@media (max-width: 700px) { .pair-grid { grid-template-columns: 1fr; } }
</style>
