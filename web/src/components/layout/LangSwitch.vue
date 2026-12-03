<script setup lang="ts">
import { useI18n } from 'vue-i18n';

const { locale } = useI18n();

function toggle() {
  locale.value = locale.value === 'zh-CN' ? 'en' : 'zh-CN';
  try {
    localStorage.setItem('lang', locale.value);
  } catch {
    // 语言仍在当前页面生效，只是不会保留到下次访问。
  }
}
</script>

<template>
  <el-button text size="small" class="lang-switch" @click="toggle">
    {{ locale === 'zh-CN' ? 'English' : '中文' }}
  </el-button>
</template>

<style scoped>
.lang-switch {
  font-size: 12px;
  color: var(--text-muted);
}
</style>
