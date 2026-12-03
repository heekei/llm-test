<script lang="ts">
const receiptKey = 'llm-test:pending-task-create';
let inMemoryReceipt: string | null = null;
let storageUnavailable = false;

function loadPendingCreation(): string | null {
  if (!storageUnavailable) {
    try {
      const id = sessionStorage.getItem(receiptKey);
      inMemoryReceipt = id && /^[a-f0-9]{32}$/.test(id) ? id : null;
    } catch {
      storageUnavailable = true;
    }
  }
  return inMemoryReceipt;
}

function rememberPendingCreation(id: string) {
  inMemoryReceipt = id;
  if (storageUnavailable) return;
  try {
    sessionStorage.setItem(receiptKey, id);
  } catch {
    storageUnavailable = true;
  }
}

function clearPendingCreation(id: string) {
  if (inMemoryReceipt === id) inMemoryReceipt = null;
  if (storageUnavailable) return;
  try {
    if (sessionStorage.getItem(receiptKey) === id) sessionStorage.removeItem(receiptKey);
  } catch {
    storageUnavailable = true;
  }
}
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, reactive } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { ArrowLeft, Upload } from '@element-plus/icons-vue';
import type { RunTarget, CreateTaskInput, TaskCriterion, UploadAttachmentResponse } from '../types';
import type { TaskTemplate } from '../data/templates';
import { ApiError } from '../api/client';
import { createTask, getTask, uploadAttachment } from '../api/tasks';
import ModelSelector from '../components/tasks/ModelSelector.vue';
import CriteriaEditor from '../components/tasks/CriteriaEditor.vue';
import TemplateSelector from '../components/tasks/TemplateSelector.vue';
import { ElMessage, ElMessageBox, type InputInstance, type UploadFile, type UploadInstance } from 'element-plus';
import { decodeTaskDraft, encodeTaskDraft, MAX_DRAFT_BYTES, type TaskDraft } from '../utils/taskDraft';

const router = useRouter();
const { t } = useI18n();

const form = reactive<CreateTaskInput>({
  title: '',
  description: '',
  systemPrompt: '',
  prompt: '',
  temperature: 0.7,
  maxTokens: 4096,
  thinkingBudgetTokens: undefined,
  reasoningEffort: undefined,
  mode: 'simple',
  tools: [],
  maxIterations: undefined,
  agentTimeoutSec: undefined,
  dockerImage: undefined,
});

const criteria = ref<TaskCriterion[]>([]);
const criteriaEditor = ref<InstanceType<typeof CriteriaEditor> | null>(null);
const targets = ref<RunTarget[]>([]);
const modelSelector = ref<InstanceType<typeof ModelSelector>>();
const skippedDraftTargets = ref(false);
const saving = ref(false);
const error = ref('');
const titleInput = ref<InputInstance>();
const promptInput = ref<InputInstance>();
const showRequiredErrors = ref(false);
const titleError = computed(() => showRequiredErrors.value && !form.title.trim() ? t('tasks.titleRequired') : '');
const promptError = computed(() => showRequiredErrors.value && !form.prompt.trim() ? t('tasks.promptRequired') : '');
const advancedSummary = computed(() => {
  const items: string[] = [];
  if (form.description?.trim()) items.push(t('tasks.description'));
  if (form.systemPrompt?.trim()) items.push(t('tasks.systemPrompt'));
  if (criteria.value.length) items.push(t('tasks.criteriaCount', criteria.value.length));
  if (form.temperature != null && form.temperature !== 0.7) items.push(`${t('tasks.temperature')}: ${form.temperature}`);
  if (form.maxTokens != null && form.maxTokens !== 4096) items.push(`${t('tasks.maxTokens')}: ${form.maxTokens}`);
  if (form.thinkingBudgetTokens) items.push(`${t('tasks.thinkingBudgetTokens')}: ${form.thinkingBudgetTokens}`);
  if (form.reasoningEffort) items.push(`${t('tasks.reasoningEffort')}: ${t(`modelSelector.reasoningLevels.${form.reasoningEffort}`)}`);
  if (form.mode === 'agentic') items.push(t('tasks.agenticMode'));
  if (form.tools?.length) items.push(`${t('tasks.enabledTools')}: ${form.tools.join(', ')}`);
  if (form.maxIterations) items.push(`${t('tasks.maxIterations')}: ${form.maxIterations}`);
  if (form.agentTimeoutSec) items.push(`${t('tasks.timeout')}: ${form.agentTimeoutSec}`);
  if (form.dockerImage?.trim()) items.push(t('tasks.dockerImage'));
  return items;
});
const hasTemplateInput = computed(() => Boolean(form.title.trim() || form.prompt.trim() || advancedSummary.value.length));
type CreationReceipt = { state: 'checking' | 'notFound' | 'unavailable' } | { state: 'found'; taskId: string };
const receipt = ref<CreationReceipt>();
const pendingId = ref(loadPendingCreation());
let active = true;
let draftPicker: HTMLInputElement | undefined;

const attachingFile = ref(false);
const attachedFiles = ref<UploadAttachmentResponse[]>([]);
const uploadRef = ref<UploadInstance>();
const uploadVersion = ref(0);
const draftAttachmentNames = ref<string[]>([]);
const restoringDraft = ref(false);
const busy = computed(() => saving.value || receipt.value?.state === 'checking');
const fileActionBlocked = computed(() => busy.value || !!pendingId.value || attachingFile.value || restoringDraft.value);
const submitBlocked = computed(() => busy.value || (pendingId.value !== null && receipt.value?.state !== 'notFound')
  || attachingFile.value || restoringDraft.value || draftAttachmentNames.value.length > 0);

onMounted(checkCreationStatus);
onBeforeUnmount(() => {
  active = false;
  draftPicker?.remove();
  draftPicker = undefined;
});

async function verifyCreation(id: string) {
  receipt.value = { state: 'checking' };
  try {
    const task = await getTask(id, AbortSignal.timeout(5_000));
    receipt.value = task?.id === id ? { state: 'found', taskId: id } : { state: 'unavailable' };
  } catch (err) {
    receipt.value = { state: err instanceof ApiError && err.status === 404 ? 'notFound' : 'unavailable' };
  }
}

async function checkCreationStatus() {
  if (!pendingId.value || busy.value) return;
  await verifyCreation(pendingId.value);
}

async function navigateToCreatedTask(taskId: string, requestId: string) {
  try {
    const failure = await router.push({ name: 'task-detail', params: { id: taskId } });
    if (!failure) {
      clearPendingCreation(requestId);
      return;
    }
  } catch {
    // Keep the confirmed task available if navigation fails.
  }
  if (active) error.value = t('tasks.creationReceipt.openFailed');
}

async function openCreatedTask() {
  if (busy.value || !pendingId.value || receipt.value?.state !== 'found') return;
  saving.value = true;
  error.value = '';
  try {
    await navigateToCreatedTask(receipt.value.taskId, pendingId.value);
  } finally {
    saving.value = false;
  }
}

async function useNewRequestId() {
  const id = pendingId.value;
  if (!id || busy.value) return;
  try {
    await ElMessageBox.confirm(t('tasks.creationReceipt.startNewWarning'), t('tasks.creationReceipt.startNew'), {
      type: 'warning',
      confirmButtonText: t('tasks.creationReceipt.startNew'),
      cancelButtonText: t('common.cancel'),
    });
  } catch {
    return;
  }
  if (!active || busy.value || pendingId.value !== id) return;
  clearPendingCreation(id);
  pendingId.value = null;
  receipt.value = undefined;
  error.value = '';
}

function saveDraftFile() {
  if (attachingFile.value || restoringDraft.value) return;
  const draft: TaskDraft = {
    title: form.title,
    description: form.description ?? '',
    systemPrompt: form.systemPrompt ?? '',
    prompt: form.prompt,
    temperature: form.temperature,
    maxTokens: form.maxTokens,
    thinkingBudgetTokens: form.thinkingBudgetTokens,
    reasoningEffort: form.reasoningEffort || undefined,
    criteria: criteria.value,
    targets: targets.value,
    attachmentNames: [...attachedFiles.value.map(f => f.originalName), ...draftAttachmentNames.value],
  };
  try {
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob([encodeTaskDraft(draft)], { type: 'application/json' }));
    link.href = url;
    link.download = 'task-draft.json';
    try {
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  } catch {
    ElMessage.error(t('tasks.draftFile.saveFailed'));
  }
}

function chooseDraftFile() {
  if (fileActionBlocked.value) return;
  draftPicker?.remove();
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = '.json,application/json';
  picker.hidden = true;
  draftPicker = picker;
  const clearPicker = () => {
    picker.remove();
    if (draftPicker === picker) draftPicker = undefined;
  };
  picker.addEventListener('cancel', clearPicker, { once: true });
  picker.addEventListener('change', () => {
    if (draftPicker !== picker) return;
    const file = picker.files?.[0];
    clearPicker();
    if (file) void loadDraftFile(file);
  }, { once: true });
  document.body.append(picker);
  picker.click();
}

async function loadDraftFile(file: File) {
  if (!active || fileActionBlocked.value) return;
  if (file.size > MAX_DRAFT_BYTES) {
    ElMessage.error(t('tasks.draftFile.tooLarge'));
    return;
  }
  restoringDraft.value = true;
  try {
    const bytes = await file.arrayBuffer();
    if (!active) return;
    const draft = decodeTaskDraft(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const confirmed = await ElMessageBox.confirm(t('tasks.draftFile.replaceWarning'), t('tasks.draftFile.replaceTitle'), {
      type: 'warning',
      confirmButtonText: t('tasks.draftFile.restore'),
      cancelButtonText: t('common.cancel'),
      autofocus: false,
    }).then(() => true, () => false);
    if (!active || !confirmed) return;
    restoreDraft(draft);
  } catch {
    if (active) ElMessage.error(t('tasks.draftFile.loadFailed'));
  } finally {
    restoringDraft.value = false;
  }
}

function restoreDraft(draft: TaskDraft) {
  Object.assign(form, {
    title: draft.title,
    description: draft.description,
    systemPrompt: draft.systemPrompt,
    prompt: draft.prompt,
    temperature: draft.temperature ?? 0.7,
    maxTokens: draft.maxTokens ?? 4096,
    thinkingBudgetTokens: draft.thinkingBudgetTokens,
    reasoningEffort: draft.reasoningEffort,
    mode: 'simple',
    tools: [],
    maxIterations: undefined,
    agentTimeoutSec: undefined,
    dockerImage: undefined,
  });
  criteria.value = draft.criteria;
  targets.value = draft.targets.flatMap(target => {
    const providerName = modelSelector.value?.getProviderName(target.providerId);
    return providerName === undefined ? [] : [{ ...target, providerName }];
  });
  skippedDraftTargets.value = draft.targets.length !== targets.value.length;
  attachedFiles.value = [];
  uploadVersion.value++;
  draftAttachmentNames.value = draft.attachmentNames;
  showRequiredErrors.value = false;
  error.value = '';
}

function applyTemplate(template: TaskTemplate) {
  showRequiredErrors.value = false;
  form.title = template.title;
  form.description = template.description;
  form.prompt = template.prompt;
  criteria.value = (template.criteria ?? []).map(row => ({ ...row }));
  form.systemPrompt = template.systemPrompt ?? '';
  form.temperature = template.temperature ?? 0.7;
  form.maxTokens = template.maxTokens ?? 4096;
  form.thinkingBudgetTokens = template.thinkingBudgetTokens;
  form.reasoningEffort = template.reasoningEffort;
  form.mode = template.mode ?? 'simple';
  form.tools = [...(template.tools ?? [])];
  form.maxIterations = template.maxIterations;
  form.agentTimeoutSec = template.agentTimeoutSec;
  form.dockerImage = undefined;
}

async function handleSubmit() {
  if (submitBlocked.value) return;
  error.value = '';
  const firstInvalid = !form.title.trim() ? titleInput : !form.prompt.trim() ? promptInput : undefined;
  if (firstInvalid) {
    showRequiredErrors.value = true;
    await nextTick();
    const field = firstInvalid.value?.ref;
    field?.scrollIntoView({ block: 'center' });
    field?.focus({ preventScroll: true });
    return;
  }
  if (criteriaEditor.value?.invalid) return;
  const previousId = pendingId.value;
  const requestId = previousId ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  saving.value = true;
  try {
    const payload: CreateTaskInput = {
      requestId,
      criteria: criteria.value.map(({ kind, text }) => ({ kind, text: text.trim() })),
      title: form.title.trim(),
      prompt: form.prompt.trim(),
    };
    if (attachedFiles.value.length > 0) {
      payload.attachmentFiles = attachedFiles.value.map((f) => ({
        filename: f.filename,
        originalName: f.originalName,
        mimeType: f.mimeType,
      }));
    }
    if (form.description?.trim()) payload.description = form.description.trim();
    if (form.systemPrompt?.trim()) payload.systemPrompt = form.systemPrompt.trim();
    if (form.temperature !== 0.7) payload.temperature = form.temperature;
    if (form.maxTokens !== 4096) payload.maxTokens = form.maxTokens;
    if (form.thinkingBudgetTokens) payload.thinkingBudgetTokens = form.thinkingBudgetTokens;
    if (form.reasoningEffort) payload.reasoningEffort = form.reasoningEffort;
    if (form.mode) payload.mode = form.mode;
    if (form.tools && form.tools.length > 0) payload.tools = form.tools;
    if (form.maxIterations) payload.maxIterations = form.maxIterations;
    if (form.agentTimeoutSec) payload.agentTimeoutSec = form.agentTimeoutSec;
    if (form.dockerImage) payload.dockerImage = form.dockerImage;
    if (targets.value.length > 0) {
      payload.defaultTargets = form.mode === 'simple'
        ? targets.value
        : targets.value.map(({ providerId, providerName, modelId }) => ({ providerId, providerName, modelId }));
    }

    pendingId.value = requestId;
    rememberPendingCreation(requestId);
    receipt.value = undefined;
    const task = await createTask(payload);
    if (!active) return;
    receipt.value = { state: 'found', taskId: task.id };
    await navigateToCreatedTask(task.id, requestId);
  } catch (err) {
    if (!active) return;
    if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
      if (previousId) {
        // This rejection doesn't rule out an earlier submission with the same ID.
        receipt.value = { state: 'notFound' };
      } else {
        clearPendingCreation(requestId);
        pendingId.value = null;
      }
      error.value = err.message;
    } else {
      await verifyCreation(requestId);
    }
  } finally {
    saving.value = false;
  }
}

function goBack() {
  router.push({ name: 'tasks' });
}

function attachmentNameKey(name: string) {
  return name.normalize('NFC').toLowerCase();
}

async function handleUploadChange(file: UploadFile) {
  const raw = file.raw;
  if (!active || !raw || fileActionBlocked.value) return;
  const name = raw.name;
  const key = attachmentNameKey(name);
  if (attachedFiles.value.some(f => attachmentNameKey(f.originalName) === key)) {
    ElMessage.warning(t('tasks.uploadDuplicateName', { name }));
    uploadRef.value?.clearFiles?.();
    return;
  }
  attachingFile.value = true;
  try {
    const res = await uploadAttachment(raw);
    if (!active) return;
    attachedFiles.value = [...attachedFiles.value, res];
    if (attachmentNameKey(res.originalName) === key) {
      draftAttachmentNames.value = draftAttachmentNames.value.filter(name => attachmentNameKey(name) !== key);
    }
    ElMessage.success(t('tasks.uploadSuccess', { name: res.originalName }));
  } catch {
    if (active) ElMessage.error(t('tasks.uploadFailed', { name }));
  } finally {
    attachingFile.value = false;
    // Clear el-upload internal state
    uploadRef.value?.clearFiles?.();
  }
}

function removeAttachment(idx: number) {
  attachedFiles.value.splice(idx, 1);
}
</script>

<template>
  <div class="page">
    <div class="page-header">
      <el-button :icon="ArrowLeft" @click="goBack" text>{{ t('common.back') }}</el-button>
      <h1>{{ t('tasks.createTask') }}</h1>
    </div>

    <el-card class="form-card">
      <div class="draft-toolbar">
        <div class="draft-actions">
          <TemplateSelector :confirm-replacement="hasTemplateInput" @select="applyTemplate" />
          <el-button size="small" native-type="button" :disabled="attachingFile || restoringDraft" aria-describedby="draft-file-privacy" @click="saveDraftFile">
            {{ t('tasks.draftFile.save') }}
          </el-button>
          <el-button size="small" native-type="button" :disabled="fileActionBlocked" @click="chooseDraftFile">
            {{ t('tasks.draftFile.load') }}
          </el-button>
        </div>
        <p id="draft-file-privacy" class="form-hint">{{ t('tasks.draftFile.privacy') }}</p>
        <p v-if="pendingId" class="form-hint">{{ t('tasks.draftFile.pendingReceipt') }}</p>
      </div>
      <el-alert v-if="error" :title="error" type="error" show-icon style="margin-bottom: 16px" />
      <el-alert
        v-if="receipt"
        :title="t(`tasks.creationReceipt.${receipt.state}`)"
        :type="receipt.state === 'found' ? 'success' : receipt.state === 'checking' ? 'info' : 'warning'"
        :closable="false"
        show-icon
        style="margin-bottom: 16px"
      >
        <el-button v-if="receipt.state === 'found'" size="small" :disabled="busy" @click="openCreatedTask">
          {{ t('tasks.creationReceipt.open') }}
        </el-button>
        <el-button v-else-if="receipt.state !== 'checking'" size="small" :disabled="busy" @click="checkCreationStatus">
          {{ t('tasks.creationReceipt.check') }}
        </el-button>
        <el-button v-if="receipt.state !== 'checking'" size="small" :disabled="busy" @click="useNewRequestId">
          {{ t('tasks.creationReceipt.startNew') }}
        </el-button>
      </el-alert>

      <el-form label-position="top" @submit.prevent="handleSubmit">
        <el-form-item :label="t('tasks.title')" :error="titleError" required>
          <el-input
            ref="titleInput"
            v-model="form.title"
            :placeholder="t('tasks.titlePlaceholder')"
            aria-required="true"
            :aria-invalid="titleError ? 'true' : undefined"
            :aria-describedby="titleError ? 'task-title-error' : undefined"
          />
          <template #error="{ error: message }"><p id="task-title-error" class="field-error">{{ message }}</p></template>
        </el-form-item>

        <el-form-item :label="t('tasks.promptLabel')" :error="promptError" required>
          <el-input
            ref="promptInput"
            v-model="form.prompt"
            type="textarea"
            :rows="4"
            :placeholder="t('tasks.promptPlaceholder')"
            aria-required="true"
            :aria-invalid="promptError ? 'true' : undefined"
            :aria-describedby="promptError ? 'task-prompt-error' : undefined"
          />
          <template #error="{ error: message }"><p id="task-prompt-error" class="field-error">{{ message }}</p></template>
        </el-form-item>

        <div class="attachment-controls">
          <div v-if="attachedFiles.length > 0" class="attachment-list">
            <el-tag
              v-for="(f, i) in attachedFiles"
              :key="i"
              closable
              class="attachment-tag"
              @close="removeAttachment(i)"
            >
              {{ f.originalName }}
            </el-tag>
          </div>
          <div v-if="draftAttachmentNames.length" class="draft-reminders">
            <p id="draft-attachment-hint" class="form-hint">{{ t('tasks.draftFile.attachmentHint') }}</p>
            <ul aria-labelledby="draft-attachment-hint">
              <li v-for="(name, i) in draftAttachmentNames" :key="i">
                <span :id="`draft-attachment-${i}`">{{ name }}</span>
                <el-button
                  native-type="button"
                  link
                  :aria-describedby="`draft-attachment-${i}`"
                  @click="draftAttachmentNames.splice(i, 1)"
                >{{ t('tasks.draftFile.removeReminder') }}</el-button>
              </li>
            </ul>
          </div>
          <div class="upload-row">
            <el-upload
              :key="uploadVersion"
              ref="uploadRef"
              :show-file-list="false"
              :auto-upload="false"
              :on-change="handleUploadChange"
              :disabled="fileActionBlocked"
            >
              <el-button size="small" :icon="Upload" :loading="attachingFile" :disabled="fileActionBlocked">
                {{ attachingFile ? t('tasks.uploading') : t('tasks.uploadButton') }}
              </el-button>
            </el-upload>
            <span class="form-hint">{{ t('tasks.uploadHint') }}</span>
          </div>
        </div>

        <section aria-labelledby="task-model-targets" class="model-section">
          <h2 id="task-model-targets">{{ t('tasks.modelTargets') }}</h2>
          <p v-if="skippedDraftTargets" class="section-desc" role="status">{{ t('tasks.draftFile.skippedTargets') }}</p>
          <ModelSelector ref="modelSelector" v-model:targets="targets" :allow-reasoning-effort="form.mode === 'simple'" />
        </section>

        <details class="advanced-settings">
          <summary>
            <span>{{ t('tasks.advancedSettings') }}</span>
            <span class="advanced-hint">{{ t('tasks.advancedSettingsHint') }}</span>
            <span v-if="advancedSummary.length" class="advanced-status">
              <span v-for="item in advancedSummary" :key="item">{{ item }}</span>
              <span v-if="criteriaEditor?.invalid" class="advanced-warning">{{ t('tasks.criteriaNeedAttention') }}</span>
            </span>
          </summary>
          <div class="advanced-fields">
            <el-form-item :label="t('tasks.description')">
              <el-input
                v-model="form.description"
                type="textarea"
                :rows="2"
                :placeholder="t('tasks.descriptionPlaceholder')"
              />
            </el-form-item>

            <el-form-item :label="t('tasks.systemPrompt')">
              <el-input
                v-model="form.systemPrompt"
                type="textarea"
                :rows="3"
                :placeholder="t('tasks.systemPromptPlaceholder')"
              />
              <div class="form-hint">{{ t('tasks.systemPromptHint') }}</div>
            </el-form-item>

            <h3>{{ t('criteria.title') }}</h3>
            <CriteriaEditor ref="criteriaEditor" v-model="criteria" />
            <el-divider />
            <el-row :gutter="16">
              <el-col :span="12">
                <el-form-item :label="t('tasks.temperature')">
                  <el-input-number
                    v-model="form.temperature"
                    :min="0"
                    :max="2"
                    :step="0.1"
                    :precision="1"
                    style="width: 100%"
                  />
                  <div class="form-hint">{{ t('tasks.temperatureHint') }}</div>
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item :label="t('tasks.maxTokens')">
                  <el-input-number
                    v-model="form.maxTokens"
                    :min="1"
                    :max="128000"
                    style="width: 100%"
                  />
                  <div class="form-hint">{{ t('tasks.maxTokensHint') }}</div>
                </el-form-item>
              </el-col>
            </el-row>

            <el-form-item :label="t('tasks.thinkingBudgetTokens')">
              <el-input-number
                v-model="form.thinkingBudgetTokens"
                :min="1024"
                :placeholder="t('tasks.thinkingBudgetTokensPlaceholder')"
                style="width: 100%"
              />
              <div class="form-hint">{{ t('tasks.thinkingBudgetTokensHint') }}</div>
            </el-form-item>

            <el-form-item :label="t('tasks.reasoningEffort')">
              <el-select v-model="form.reasoningEffort" style="width: 100%" clearable :placeholder="t('tasks.reasoningEffortPlaceholder')">
                <el-option label="Low" value="low" />
                <el-option label="Medium" value="medium" />
                <el-option label="High" value="high" />
              </el-select>
              <div class="form-hint">{{ t('tasks.reasoningEffortHint') }}</div>
            </el-form-item>

            <el-divider />
            <h3>{{ t('tasks.agenticMode') }}</h3>
            <p class="section-desc">{{ t('tasks.agenticModeDesc') }}</p>

            <el-form-item :label="t('tasks.mode')">
              <el-switch
                v-model="form.mode"
                active-value="agentic"
                inactive-value="simple"
                :active-text="t('tasks.modeAgentic')"
                :inactive-text="t('tasks.modeSimple')"
              />
              <div class="form-hint">{{ t('tasks.modeHint') }}</div>
            </el-form-item>

            <template v-if="form.mode === 'agentic'">
              <el-form-item :label="t('tasks.enabledTools')">
                <el-checkbox-group v-model="form.tools">
                  <el-checkbox value="bash">Bash</el-checkbox>
                  <el-checkbox value="python">Python</el-checkbox>
                  <el-checkbox value="read_file">Read File</el-checkbox>
                  <el-checkbox value="write_file">Write File</el-checkbox>
                  <el-checkbox value="web_request">Web Request</el-checkbox>
                </el-checkbox-group>
                <div class="form-hint">{{ t('tasks.toolsHint') }}</div>
              </el-form-item>

              <el-row :gutter="16">
                <el-col :span="12">
                  <el-form-item :label="t('tasks.maxIterations')">
                    <el-input-number v-model="form.maxIterations" :min="1" :max="100" style="width: 100%" />
                    <div class="form-hint">{{ t('tasks.maxIterationsHint') }}</div>
                  </el-form-item>
                </el-col>
                <el-col :span="12">
                  <el-form-item :label="t('tasks.timeout')">
                    <el-input-number v-model="form.agentTimeoutSec" :min="10" :max="3600" style="width: 100%" />
                    <div class="form-hint">{{ t('tasks.timeoutHint') }}</div>
                  </el-form-item>
                </el-col>
              </el-row>

              <el-form-item :label="t('tasks.dockerImage')">
                <el-input v-model="form.dockerImage" :placeholder="t('tasks.dockerImagePlaceholder')" />
                <div class="form-hint">{{ t('tasks.dockerImageHint') }}</div>
              </el-form-item>
            </template>
          </div>
        </details>

        <div class="submit-row">
          <p class="submit-summary" role="status">
            {{ targets.length ? t('tasks.selectedModelCount', targets.length) : t('tasks.noSelectedModels') }}
          </p>
          <div class="form-actions">
            <el-button @click="goBack">{{ t('common.cancel') }}</el-button>
            <el-button
              type="primary"
              native-type="submit"
              :loading="saving"
              :disabled="criteriaEditor?.invalid || submitBlocked"
              :aria-describedby="draftAttachmentNames.length ? 'draft-attachment-hint' : undefined"
            >
              {{ saving ? t('tasks.creating') : t('tasks.createTask') }}
            </el-button>
          </div>
        </div>
      </el-form>
    </el-card>
  </div>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 760px;
}

.page-header {
  display: flex;
  align-items: center;
  gap: 12px;
}

.page-header h1 {
  margin: 0;
}

.form-card {
  --el-card-padding: 16px;
}

.draft-toolbar {
  margin-bottom: 16px;
}

.draft-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.draft-actions .el-button + .el-button,
.form-actions .el-button + .el-button {
  margin-inline-start: 0;
}

.draft-toolbar p {
  margin-bottom: 0;
}

.el-form > .el-form-item {
  margin-bottom: 12px;
}

.draft-reminders {
  width: 100%;
  overflow-wrap: anywhere;
}

.draft-reminders ul {
  margin: 0 0 8px;
  padding-inline-start: 20px;
}

.draft-reminders .el-button {
  margin-inline-start: 8px;
}

.form-hint {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 4px;
  line-height: 1.45;
}

.field-error {
  margin: 4px 0 0;
  width: 100%;
  color: var(--el-color-danger);
  font-size: 12px;
  line-height: 1.4;
}

.section-desc {
  color: var(--text-muted);
  font-size: 13px;
  margin: 4px 0 12px;
}

.model-section,
.submit-row {
  border-top: 1px solid var(--border);
  padding-top: 12px;
  margin-top: 16px;
}

.model-section h2 {
  margin: 0 0 8px;
  font-size: 16px;
}

.advanced-settings {
  margin-top: 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
}

.advanced-settings summary {
  padding: 10px 12px;
  cursor: pointer;
  color: var(--text-h);
  font-size: 14px;
  font-weight: 600;
}

.advanced-hint,
.advanced-status {
  font-size: 12px;
  color: var(--text);
  font-weight: 400;
}

.advanced-hint {
  margin-inline-start: 8px;
}

.advanced-status {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  margin: 4px 0 0 16px;
}

.advanced-status > span {
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--border-light);
}

.advanced-warning {
  color: var(--el-color-danger);
}

.advanced-fields {
  border-top: 1px solid var(--border);
  padding: 12px;
}

.submit-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}

.submit-summary {
  margin: 0;
  font-size: 13px;
  color: var(--text-muted);
}

.form-actions {
  display: flex;
  gap: 8px;
  margin-inline-start: auto;
}

.upload-row {
  display: flex;
  align-items: center;
  gap: 8px 12px;
}

.upload-row .form-hint {
  margin: 0;
}

.attachment-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}

.attachment-tag {
  font-size: 12px;
}

@media (max-width: 500px) {
  .form-card {
    --el-card-padding: 12px;
  }

  .advanced-hint {
    display: block;
    margin: 4px 0 0 16px;
  }
}
</style>
