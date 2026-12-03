<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { RunInputSnapshot } from '../../types';

const props = defineProps<{ snapshots: [RunInputSnapshot | null, RunInputSnapshot | null] }>();
const { t } = useI18n();
const prompts = computed(() => props.snapshots.map(snapshot => snapshot?.prompt ?? null));
const otherInputsDiffer = computed(() => {
  const [a, b] = props.snapshots;
  if (!a || !b) return false;
  return a.systemPrompt !== b.systemPrompt ||
    JSON.stringify(a.attachmentFiles ?? []) !== JSON.stringify(b.attachmentFiles ?? []);
});
</script>

<template>
  <div class="original-prompts">
    <template v-if="prompts[0] != null && prompts[0] === prompts[1]">
      <h3>{{ t('blind.sharedPrompt') }}</h3>
      <pre>{{ prompts[0] }}</pre>
      <p v-if="otherInputsDiffer" class="prompt-warning">{{ t('blind.otherInputsDiffer') }}</p>
    </template>
    <template v-else>
      <p class="prompt-warning">{{ t(prompts.includes(null) ? 'blind.missingPrompts' : 'blind.differentPrompts') }}</p>
      <div v-if="prompts.some(prompt => prompt != null)" class="prompt-grid">
        <section v-for="(prompt, i) in prompts" :key="i" :aria-label="t('blind.sidePrompt', { side: i === 0 ? 'A' : 'B' })">
          <h3>{{ t('blind.sidePrompt', { side: i === 0 ? 'A' : 'B' }) }}</h3>
          <pre v-if="prompt != null">{{ prompt }}</pre>
          <p v-else>{{ t('runInput.unavailable') }}</p>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.original-prompts { padding: 12px 16px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-card); }
.prompt-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.prompt-warning { margin: 0; font-weight: 600; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: 1.65; margin: 8px 0 0; }
@media (max-width: 700px) { .prompt-grid { grid-template-columns: 1fr; } }
</style>
