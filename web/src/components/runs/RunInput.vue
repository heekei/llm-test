<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { RunInputSnapshot } from '../../types';

const props = defineProps<{ snapshot?: RunInputSnapshot | null; error?: 'unreadable'; expanded?: boolean }>();
const { t } = useI18n();
const configuration = computed<[string, string | number | null][]>(() => {
  const input = props.snapshot;
  if (!input) return [];
  const effort = input.targetReasoningEffort;
  const notSent = t('runInput.notSent');
  return [
    [t('tasks.mode'), input.mode],
    [t('tasks.temperature'), effort ? notSent : input.temperature],
    [t('tasks.maxTokens'), input.maxTokens],
    [t('runInput.thinkingBudget'), effort ? notSent : input.thinkingBudgetTokens],
    effort
      ? [t('runInput.targetReasoningEffort'), t(`modelSelector.reasoningLevels.${effort}`)]
      : [t('runInput.reasoningEffort'), input.reasoningEffort],
    [t('tasks.enabledTools'), input.tools?.join(', ') || null],
    [t('tasks.maxIterations'), input.maxIterations],
    [t('tasks.timeout'), input.agentTimeoutSec],
    [t('tasks.dockerImage'), input.dockerImage],
  ];
});
</script>

<template>
  <component v-if="snapshot" :is="expanded ? 'div' : 'details'" class="run-input">
    <summary v-if="!expanded">{{ t('runInput.title') }}</summary>
    <p class="input-note">{{ t('runInput.description') }}</p>
    <dl>
      <dt>{{ t('tasks.prompt') }}</dt>
      <dd><pre>{{ snapshot.prompt }}</pre></dd>
      <dt>{{ t('tasks.systemPrompt') }}</dt>
      <dd v-if="snapshot.systemPrompt != null"><pre>{{ snapshot.systemPrompt }}</pre></dd>
      <dd v-else>{{ t('runInput.notSet') }}</dd>
    </dl>
    <dl class="configuration">
      <div v-for="([label, value]) in configuration" :key="label">
        <dt>{{ label }}</dt>
        <dd>{{ value ?? t('runInput.notSet') }}</dd>
      </div>
      <div>
        <dt>{{ t('runInput.attachments') }}</dt>
        <dd v-if="snapshot.attachmentFiles?.length">
          <ul>
            <li v-for="file in snapshot.attachmentFiles" :key="file.filename">
              <span>{{ file.originalName }}</span> <small>({{ file.mimeType }})</small>
            </li>
          </ul>
        </dd>
        <dd v-else>{{ t('runInput.notSet') }}</dd>
      </div>
    </dl>
  </component>
  <p v-else class="input-note">{{ t(error ? 'runInput.unreadable' : 'runInput.unavailable') }}</p>
</template>

<style scoped>
.run-input { padding: 8px 12px; border: 1px solid var(--border-light); border-radius: var(--radius); overflow-wrap: anywhere; }
summary { cursor: pointer; font-weight: 600; }
.input-note { color: var(--text-muted); font-size: 13px; }
.configuration { display: grid; gap: 10px 16px; grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr)); }
dt { font-size: 13px; font-weight: 600; }
dd { margin: 0 0 4px; }
pre { max-height: 300px; overflow: auto; white-space: pre-wrap; margin: 4px 0 10px; padding: 8px; background: var(--bg); }
ul { padding-inline-start: 18px; margin: 0; }
</style>
