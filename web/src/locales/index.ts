import { createI18n } from 'vue-i18n';
import en from './en';
import zhCN from './zh-CN';

let saved = 'en';
try {
  if (localStorage.getItem('lang') === 'zh-CN') saved = 'zh-CN';
} catch {
  // 浏览器禁用存储时仍使用默认语言。
}

const i18n = createI18n({
  legacy: false,
  locale: saved,
  fallbackLocale: 'en',
  messages: { en, 'zh-CN': zhCN },
});

export default i18n;
