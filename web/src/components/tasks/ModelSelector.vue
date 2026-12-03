<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ModelInfo, Provider, ReasoningEffort, RunTarget } from '../../types';
import { fetchProviderModels, getAllModels, listProviders } from '../../api/providers';
import { ElMessage } from 'element-plus';

const props = defineProps<{
  targets: RunTarget[];
  allowReasoningEffort?: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:targets', value: RunTarget[]): void;
}>();

const { t } = useI18n();
const reasoningLevels = ['low', 'medium', 'high'] as const;
const maxTargets = 8;
const atLimit = computed(() => props.targets.length >= maxTargets);

const selectedModelId = ref<string>('');
const manualModelId = ref<string>('');
const manualProviderId = ref<string>('');
const allModels = ref<ModelInfo[]>([]);
const loadingModels = ref(false);
const modelError = ref('');
const inputMode = ref<'select' | 'manual'>('select');

const modelsByProvider = computed(() => {
  const groups: Record<string, ModelInfo[]> = {};
  for (const m of allModels.value) {
    if (!groups[m.providerId]) groups[m.providerId] = [];
    groups[m.providerId].push(m);
  }
  return groups;
});

const providers = ref<Provider[]>([]);
const fetching = ref(false);

defineExpose({
  getProviderName: (id: string) => providers.value.find(provider => provider.id === id)?.name,
});

async function loadModels() {
  loadingModels.value = true;
  modelError.value = '';
  const results = await Promise.allSettled([
    getAllModels().then(models => { allModels.value = models; }),
    listProviders().then(configured => {
      providers.value = configured;
      if (!configured.some(p => p.id === manualProviderId.value)) {
        manualProviderId.value = configured.length === 1 ? configured[0]!.id : '';
      }
    }),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') modelError.value = String(result.reason?.message || result.reason);
  }
  if (!allModels.value.length) inputMode.value = 'manual';
  else if (!providers.value.length) inputMode.value = 'select';
  loadingModels.value = false;
}

async function fetchSelectedModels() {
  if (!manualProviderId.value || fetching.value) return;
  fetching.value = true;
  modelError.value = '';
  try {
    const models = await fetchProviderModels(manualProviderId.value);
    await loadModels();
    if (models.length && allModels.value.length) inputMode.value = 'select';
  } catch (err) {
    modelError.value = err instanceof Error ? err.message : String(err);
  } finally {
    fetching.value = false;
  }
}

function addManualTargetOnEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  addTarget();
}

function addTarget() {
  if (atLimit.value) return;
  let providerId = '';
  let providerName = '';
  let modelId = '';

  if (inputMode.value === 'manual' || !allModels.value.length) {
    providerId = manualProviderId.value;
    const provider = providers.value.find(p => p.id === providerId);
    if (!provider || !manualModelId.value.trim()) return;
    providerName = provider.name;
    modelId = manualModelId.value.trim();
  } else {
    if (!selectedModelId.value) return;
    const model = allModels.value.find(m => m.id === selectedModelId.value);
    if (!model || !model.provider) return;
    providerId = model.providerId;
    providerName = model.provider.name;
    modelId = model.modelId;
  }

  if (props.targets.some(t => t.providerId === providerId && t.modelId === modelId)) {
    ElMessage.warning(t('modelSelector.alreadySelected'));
    return;
  }

  const newTarget: RunTarget = { providerId, providerName, modelId };
  emit('update:targets', [...props.targets, newTarget]);
  selectedModelId.value = '';
  manualModelId.value = '';
}

function setReasoningEffort(index: number, value: ReasoningEffort | 'inherit') {
  emit('update:targets', props.targets.map((target, i) =>
    i === index ? { ...target, reasoningEffort: value === 'inherit' ? undefined : value } : target,
  ));
}

function removeTarget(idx: number) {
  const next = props.targets.slice();
  next.splice(idx, 1);
  emit('update:targets', next);
}

onMounted(loadModels);
</script>

<template>
  <div class="model-selector">
    <div v-if="loadingModels" class="loading-banner">
      <el-icon class="is-loading"><i class="el-icon-loading" /></el-icon>
      {{ t('modelSelector.loadingModels') }}
    </div>

    <el-alert v-if="modelError" :title="modelError" type="error" show-icon>
      <template #default>
        <el-button size="small" @click="loadModels">{{ t('common.retry') }}</el-button>
      </template>
    </el-alert>

    <p v-if="!loadingModels && !allModels.length && !modelError" class="model-empty" role="status">
      {{ providers.length ? t('modelSelector.noModelsCached') : t('providers.noProviders') }}
    </p>
    <div v-if="!loadingModels && (!providers.length || inputMode === 'manual')" class="add-row">
      <router-link :to="{ name: 'provider-new' }" target="_blank" rel="noopener">{{ t('modelSelector.addProviderTab') }}</router-link>
      <el-button size="small" @click="loadModels">{{ t('modelSelector.refreshList') }}</el-button>
    </div>

    <el-radio-group v-if="allModels.length && providers.length" v-model="inputMode" class="mode-toggle">
      <el-radio-button value="select">{{ t('modelSelector.selectCached') }}</el-radio-button>
      <el-radio-button value="manual">{{ t('modelSelector.manualInput') }}</el-radio-button>
    </el-radio-group>

    <div v-if="inputMode === 'select' && allModels.length > 0" class="add-row">
      <el-select
        v-model="selectedModelId"
        :placeholder="t('modelSelector.selectPlaceholder')"
        style="flex: 1"
        filterable
      >
        <el-option-group
          v-for="(models, providerId) in modelsByProvider"
          :key="providerId"
          :label="models[0].provider?.name || providerId"
        >
          <el-option
            v-for="m in models"
            :key="m.id"
            :label="m.name || m.modelId"
            :value="m.id"
          />
        </el-option-group>
      </el-select>
      <el-button
        type="primary"
        :disabled="atLimit || !selectedModelId"
        @click="addTarget"
      >{{ t('modelSelector.addTarget') }}</el-button>
    </div>

    <div v-if="(inputMode === 'manual' || !allModels.length) && providers.length" class="manual-input" @focusin="inputMode = 'manual'">
      <div class="add-row">
        <el-select v-model="manualProviderId" :placeholder="t('modelSelector.selectProviderPlaceholder')" style="flex: 1">
          <el-option
            v-for="p in providers"
            :key="p.id"
            :label="p.name"
            :value="p.id"
          />
        </el-select>
        <el-button :disabled="!manualProviderId" :loading="fetching" @click="fetchSelectedModels">
          {{ t('providers.fetchModels') }}
        </el-button>
      </div>
      <div class="add-row">
        <el-input
          v-model="manualModelId"
          @keydown.enter="addManualTargetOnEnter"
          :placeholder="t('modelSelector.modelIdPlaceholder')"
          :disabled="!manualProviderId"
          style="flex: 1"
        />
        <el-button
          type="primary"
          :disabled="atLimit || !manualProviderId || !manualModelId.trim()"
          @click="addTarget"
        >{{ t('modelSelector.addTarget') }}</el-button>
      </div>
    </div>

    <div v-if="targets.length > 0" class="targets">
      <label>{{ t('modelSelector.selectedTargets') }} ({{ targets.length }})</label>
      <p v-if="atLimit" role="status">{{ t('modelSelector.targetLimit', { max: maxTargets }) }}</p>
      <p v-if="allowReasoningEffort" class="reasoning-hint">{{ t('modelSelector.reasoningHint') }}</p>
      <div class="chips">
        <div v-for="(target, i) in targets" :key="`${target.providerId}-${target.modelId}`" class="target-chip">
          <el-tag closable class="chip-tag" @close="removeTarget(i)">
            <span class="chip-provider">{{ target.providerName }}</span>
            <span class="chip-sep">/</span>
            <span class="chip-model">{{ target.modelId }}</span>
          </el-tag>
          <div v-if="allowReasoningEffort" class="reasoning-setting">
            <span aria-hidden="true">{{ t('modelSelector.reasoningLabel') }}</span>
            <el-select
              :model-value="target.reasoningEffort ?? 'inherit'"
              :aria-label="t('modelSelector.reasoningFor', { target: `${target.providerName} / ${target.modelId}` })"
              class="reasoning-select"
              size="small"
              @update:model-value="setReasoningEffort(i, $event)"
            >
              <el-option value="inherit" :label="t('modelSelector.reasoningInherit')" />
              <el-option v-for="level in reasoningLevels" :key="level" :value="level" :label="t(`modelSelector.reasoningLevels.${level}`)" />
            </el-select>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.model-selector {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.model-empty {
  color: var(--text);
  font-size: 13px;
}

.add-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.add-row > .el-input,
.add-row > .el-select {
  min-width: 0;
}

.manual-input {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.loading-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 13px;
}

.mode-toggle {
  margin-bottom: 4px;
}

.targets {
  margin-top: 8px;
}

.targets label {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-h);
  margin-bottom: 6px;
}

.chips,
.target-chip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.target-chip {
  width: 100%;
  align-items: center;
  gap: 6px 12px;
}

.reasoning-setting {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-muted);
  font-size: 12px;
}

.reasoning-hint {
  font-size: 12px;
  color: var(--text-muted);
  margin: 0 0 8px;
}

.reasoning-select {
  width: 145px;
}

.chip-tag {
  font-size: 12px;
}

.chip-provider {
  font-weight: 600;
}

.chip-sep {
  opacity: 0.5;
  margin: 0 4px;
}

.chip-model {
  font-family: var(--mono);
}
</style>
