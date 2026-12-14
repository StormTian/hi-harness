import { useSyncExternalStore } from 'react';
import { client } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';
import type { JsonValue } from '@hi-harness/contracts';
export const speechRequest = <T>(id: 'openai-asr' | 'openai-tts', path: string, body?: JsonValue) =>
  client.pluginRequest(id, body === undefined ? 'GET' : 'POST', path, body) as Promise<T>;
type Capabilities = { dictation: boolean; realtime: boolean; tts: boolean };
const empty: Capabilities = { dictation: false, realtime: false, tts: false };
let current = empty,
  owner: string | null = null,
  generation = 0,
  loaded = false;
const observers = new Set<() => void>();
function publish(value: Capabilities) {
  current = value;
  for (const observer of observers) observer();
}
async function refresh() {
  const revision = ++generation,
    identity = desktopIdentity();
  if (identity !== owner) {
    owner = identity;
    publish(empty);
  }
  try {
    const { items } = await client.plugins();
    const enabled = (id: string) =>
      items.some((item) => item.manifest.id === id && item.state === 'enabled');
    const [asr, tts] = await Promise.all([
      enabled('openai-asr')
        ? speechRequest<{ dictation: boolean; realtime: boolean }>(
            'openai-asr',
            '/capabilities',
          ).catch(() => empty)
        : empty,
      enabled('openai-tts')
        ? speechRequest<{ available: boolean }>('openai-tts', '/capabilities').catch(() => ({
            available: false,
          }))
        : { available: false },
    ]);
    if (revision === generation && identity === desktopIdentity())
      publish({ dictation: asr.dictation, realtime: asr.realtime, tts: tts.available });
  } catch {
    if (revision === generation) publish(empty);
  }
}
const snapshot = () => current;
function subscribe(observer: () => void) {
  observers.add(observer);
  if (observers.size === 1) {
    window.addEventListener('focus', refresh);
    window.addEventListener('hh-speech-settings-changed', refresh);
    window.addEventListener('hh-identity-changed', refresh);
  }
  if (!loaded || owner !== desktopIdentity()) {
    loaded = true;
    void refresh();
  }
  return () => {
    observers.delete(observer);
    if (!observers.size) {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('hh-speech-settings-changed', refresh);
      window.removeEventListener('hh-identity-changed', refresh);
      loaded = false;
      generation++;
      current = empty;
    }
  };
}
export const useSpeechCapabilities = () => useSyncExternalStore(subscribe, snapshot, () => empty);
