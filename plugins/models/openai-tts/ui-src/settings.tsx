import { mediaModelForm } from '@hi-harness/plugin-sdk/browser';
export const mount = mediaModelForm({
  kind: 'tts',
  zh: ['朗读模型', '配置语音供应商和音色，点击回答旁的朗读按钮播放。'],
  en: [
    'Text-to-speech model',
    'Configure a provider and voice, then use Read aloud beside an answer.',
  ],
});
