<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { updateTaskCriteria } from '../../api/tasks';
import type { TaskCriterion } from '../../types';
import CriteriaEditor from './CriteriaEditor.vue';

const props = defineProps<{ taskId: string; criteria: TaskCriterion[] }>();
const emit = defineEmits<{ saved: [criteria: TaskCriterion[]] }>();
const { t } = useI18n();
const draft = ref<TaskCriterion[] | null>(null);
const saving = ref(false);
const error = ref('');
const editor = ref<InstanceType<typeof CriteriaEditor> | null>(null);

function edit() {
  error.value = '';
  draft.value = props.criteria.map(row => ({ ...row }));
}

async function save() {
  if (!draft.value || editor.value?.invalid || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const task = await updateTaskCriteria(props.taskId, draft.value);
    emit('saved', task.criteria ?? []);
    draft.value = null;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <section :aria-label="t('criteria.title')">
    <el-card>
      <h2>{{ t('criteria.title') }}</h2>
      <form v-if="draft" @submit.prevent="save">
        <fieldset :disabled="saving">
          <CriteriaEditor ref="editor" v-model="draft" />
        </fieldset>
        <el-alert v-if="error" :title="error" type="error" :closable="false" />
        <el-button :disabled="saving" @click="draft = null">{{ t('common.cancel') }}</el-button>
        <el-button native-type="submit" type="primary" :disabled="editor?.invalid || saving" :loading="saving">{{ t('common.save') }}</el-button>
      </form>
      <template v-else>
        <ul v-if="criteria.length"><li v-for="row in criteria" :key="row.text">{{ t(`criteria.${row.kind}`) }} · {{ row.text }}</li></ul>
        <p v-else>{{ t('criteria.empty') }}</p>
        <el-button @click="edit">{{ t('common.edit') }}</el-button>
      </template>
    </el-card>
  </section>
</template>

<style scoped>
fieldset { padding: 0; border: 0; margin: 10px 0; min-width: 0; }
li, p { overflow-wrap: anywhere; margin-block: 6px; }
</style>
