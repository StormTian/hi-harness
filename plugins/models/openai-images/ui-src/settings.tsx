import { mediaModelForm } from '@hi-harness/plugin-sdk/browser';
export const mount = mediaModelForm({
  kind: 'image',
  zh: ['生图模型', '可使用 GPT 内置生图，也可选择独立供应商供当前聊天模型调用。'],
  en: [
    'Image generation model',
    'Use built-in GPT image generation or a separately configured provider.',
  ],
});
