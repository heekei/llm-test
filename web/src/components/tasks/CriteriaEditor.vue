<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { TaskCriterion } from '../../types';

const rows = defineModel<TaskCriterion[]>({ required: true });
const { t } = useI18n();
const invalid = computed(() => {
  const texts = rows.value.map(r => r.text.trim());
  return texts.some(text => !text || text.length > 200) || new Set(texts).size !== texts.length;
});
defineExpose({ invalid });
</script>

<template>
  <div class="criteria-editor">
    <p>{{ t('criteria.hint') }}</p>
    <div v-for="(row, i) in rows" :key="i" class="criterion">
      <select v-model="row.kind" :aria-label="t('criteria.kindLabel', { n: i + 1 })">
        <option value="required">{{ t('criteria.required') }}</option>
        <option value="quality">{{ t('criteria.quality') }}</option>
      </select>
      <el-input v-model="row.text" :aria-label="t('criteria.textLabel', { n: i + 1 })" :placeholder="t('criteria.placeholder')" maxlength="200" />
      <el-button :aria-label="t('criteria.removeLabel', { n: i + 1 })" @click="rows.splice(i, 1)">{{ t('common.delete') }}</el-button>
    </div>
    <p v-if="invalid" role="status">{{ t('criteria.invalid') }}</p>
    <el-button :disabled="rows.length >= 8" @click="rows.push({ kind: 'required', text: '' })">{{ t('criteria.add') }}</el-button>
  </div>
</template>

<style scoped>
.criteria-editor { display: grid; gap: 10px; }
.criteria-editor > button { justify-self: start; }
.criteria-editor p { margin: 0; color: var(--text-muted); font-size: 13px; }
.criterion { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 8px; }
.criterion select { border: 1px solid var(--border); border-radius: 4px; background: var(--bg-card); color: inherit; padding: 6px; }
@media (max-width: 500px) { .criterion { grid-template-columns: 1fr auto; } .criterion .el-input { grid-row: 2; grid-column: 1 / -1; } }
</style>
