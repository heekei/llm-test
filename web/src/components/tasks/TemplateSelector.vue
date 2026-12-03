<script setup lang="ts">
import { ref, computed, nextTick } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ButtonInstance } from 'element-plus';
import { TASK_TEMPLATES, type TaskTemplate } from '../../data/templates';

const props = defineProps<{ confirmReplacement: boolean }>();
const emit = defineEmits<{
  (e: 'select', template: TaskTemplate): void;
}>();

const { t } = useI18n();

const showDialog = ref(false);
const trigger = ref<ButtonInstance>();
const keepButton = ref<ButtonInstance>();
const pendingTemplate = ref<TaskTemplate>();
const dialogTitle = computed(() => t(pendingTemplate.value ? 'tasks.templateReplaceTitle' : 'tasks.templateDialogTitle'));
const selectedCategory = ref<string>('all');

const categories = [
  { value: 'all', labelKey: 'categories.all' },
  { value: 'reasoning', labelKey: 'categories.reasoning' },
  { value: 'coding', labelKey: 'categories.coding' },
  { value: 'agentic', labelKey: 'categories.agentic' },
  { value: 'creative', labelKey: 'categories.creative' },
  { value: 'knowledge', labelKey: 'categories.knowledge' },
  { value: 'instruction', labelKey: 'categories.instruction' },
  { value: 'safety', labelKey: 'categories.safety' },
];

const filteredTemplates = computed(() => {
  if (selectedCategory.value === 'all') {
    return TASK_TEMPLATES;
  }
  return TASK_TEMPLATES.filter(t => t.category === selectedCategory.value);
});

function openDialog() {
  pendingTemplate.value = undefined;
  showDialog.value = true;
}

function closeDialog() {
  showDialog.value = false;
}

function applyTemplate(template: TaskTemplate) {
  closeDialog();
  emit('select', template);
}

async function selectTemplate(template: TaskTemplate) {
  if (!props.confirmReplacement) {
    applyTemplate(template);
    return;
  }
  pendingTemplate.value = template;
  await nextTick();
  keepButton.value?.ref?.focus();
}

function confirmTemplate() {
  if (showDialog.value && pendingTemplate.value) applyTemplate(pendingTemplate.value);
}

function restoreFocus() {
  trigger.value?.ref?.focus();
}
</script>

<template>
  <div>
    <el-button ref="trigger" size="small" native-type="button" @click="openDialog">
      {{ t('tasks.templateButton') }}
    </el-button>

    <el-dialog
      v-model="showDialog"
      :title="dialogTitle"
      width="min(900px, calc(100% - 32px))"
      :close-on-click-modal="false"
      @close-auto-focus="restoreFocus"
    >
      <template #header>
        <h2>{{ dialogTitle }}</h2>
      </template>

      <p v-if="pendingTemplate" class="template-warning">
        {{ t('tasks.templateReplaceWarning', { title: pendingTemplate.title }) }}
      </p>
      <template v-else>
        <div class="category-filter">
          <el-button
            v-for="cat in categories"
            :key="cat.value"
            :type="selectedCategory === cat.value ? 'primary' : 'default'"
            :aria-pressed="selectedCategory === cat.value"
            size="small"
            round
            @click="selectedCategory = cat.value"
          >
            {{ t(cat.labelKey) }}
          </el-button>
        </div>

        <div class="templates-grid">
          <el-card v-for="template in filteredTemplates" :key="template.title" class="template-card" shadow="never">
            <div class="template-header">
              <h3>
                <button type="button" class="template-choice" @click="selectTemplate(template)">{{ template.title }}</button>
              </h3>
              <div class="template-tags">
                <el-tag v-if="template.mode === 'agentic'" size="small" type="danger" effect="dark">Agent</el-tag>
                <el-tag size="small" :type="template.category === 'reasoning' ? 'primary' : template.category === 'coding' ? 'primary' : template.category === 'agentic' ? 'danger' : template.category === 'creative' ? 'warning' : template.category === 'knowledge' ? 'success' : template.category === 'safety' ? 'danger' : 'info'">
                  {{ t(`categories.${template.category}`) }}
                </el-tag>
              </div>
            </div>
            <p class="template-desc">{{ template.description }}</p>
            <div class="template-preview">
              {{ template.prompt.slice(0, 120) }}{{ template.prompt.length > 120 ? '...' : '' }}
            </div>
          </el-card>
        </div>
      </template>

      <template #footer>
        <template v-if="pendingTemplate">
          <el-button ref="keepButton" @click="closeDialog">{{ t('tasks.templateKeep') }}</el-button>
          <el-button type="primary" @click="confirmTemplate">{{ t('tasks.templateApply') }}</el-button>
        </template>
        <el-button v-else @click="closeDialog">{{ t('tasks.templateCancel') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.category-filter {
  display: flex;
  gap: 8px;
  margin-bottom: 20px;
  flex-wrap: wrap;
}

.templates-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 16px;
}

.template-card {
  position: relative;
}

.template-card:hover {
  border-color: var(--primary);
}

.template-card:focus-within {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}

.template-choice {
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.template-choice::after {
  position: absolute;
  inset: 0;
  content: '';
}

.template-warning {
  margin: 0;
  overflow-wrap: anywhere;
}

.template-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 8px;
}

.template-tags {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}

.template-header h3 {
  margin: 0;
  font-size: 15px;
  line-height: 1.4;
  flex: 1;
}

.template-desc {
  font-size: 13px;
  color: var(--text-muted);
  margin: 8px 0;
  line-height: 1.5;
}

.template-preview {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.6;
  margin-top: 12px;
  padding: 8px;
  border-top: 1px solid var(--border);
  font-family: var(--mono);
  background: var(--border-light);
  border-radius: 4px;
}

h2 {
  margin: 0;
}

@media (max-width: 768px) {
  .templates-grid {
    grid-template-columns: 1fr;
  }
}
</style>
