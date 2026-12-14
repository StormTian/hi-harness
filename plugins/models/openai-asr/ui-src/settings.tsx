import { mediaModelForm } from '@hi-harness/plugin-sdk/browser';
export const mount = mediaModelForm({
  kind: 'asr',
  zh: ['语音转写模型', '配置听写和实时转写，也可让助手转写 OpenAI 兼容服务支持的音频文件。'],
  en: [
    'Speech transcription model',
    'Configure dictation and live transcription. OpenAI-compatible services also support audio file tools.',
  ],
});
