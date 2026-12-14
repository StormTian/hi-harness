import { hhTheme, type HhTheme } from '@hi-harness/design-tokens';
import { useEffect, useLayoutEffect, useState } from 'react';
import { wbText } from './style-workbench-copy.js';
import {
  applyWorkbenchMode,
  persistWorkbenchMode,
  readWorkbenchMode,
  workbenchModeStorageKey,
  type WorkbenchMode,
} from './style-workbench-mode.js';

type ThemeSnapshot = { theme: HhTheme; revision: string; canSave: boolean; source: string };

export function applyWorkbenchTheme(theme: HhTheme, mode: WorkbenchMode) {
  applyWorkbenchMode(mode, theme);
}

export function useWorkbenchTheme() {
  const [mode, setModeState] = useState<WorkbenchMode>(readWorkbenchMode);
  const [theme, setTheme] = useState<HhTheme>(() => structuredClone(hhTheme));
  const [saved, setSaved] = useState<HhTheme>(() => structuredClone(hhTheme));
  const [snapshot, setSnapshot] = useState<ThemeSnapshot>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void fetch('/__ui-workbench/tokens', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(wbText('loadError'));
        const next = (await response.json()) as ThemeSnapshot;
        if (controller.signal.aborted) return;
        setSnapshot(next);
        setTheme(structuredClone(next.theme));
        setSaved(structuredClone(next.theme));
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : wbText('loadError'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [reload]);
  useLayoutEffect(() => {
    applyWorkbenchTheme(theme, mode);
  }, [theme, mode]);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === workbenchModeStorageKey || event.key === null)
        setModeState(readWorkbenchMode());
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);

  const changed =
    Object.entries(theme.colors).filter(
      ([key, value]) => value !== saved.colors[key as keyof HhTheme['colors']],
    ).length +
    Object.entries(theme.metrics).filter(
      ([key, value]) => value !== saved.metrics[key as keyof HhTheme['metrics']],
    ).length;

  function update(group: 'colors' | 'metrics', key: string, value: string) {
    setNotice('');
    setTheme((current) => ({ ...current, [group]: { ...current[group], [key]: value } }));
  }

  async function save() {
    if (!snapshot?.canSave || saving) return;
    if (Object.values(theme.colors).some((value) => !CSS.supports('color', value))) {
      setError(wbText('invalid'));
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/__ui-workbench/tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hh-style-workbench': '1' },
        body: JSON.stringify({ theme, revision: snapshot.revision }),
      });
      if (response.status === 409) throw new Error(wbText('conflict'));
      if (!response.ok) throw new Error(wbText('saveError'));
      const next = (await response.json()) as ThemeSnapshot;
      setSnapshot(next);
      setTheme(structuredClone(next.theme));
      setSaved(structuredClone(next.theme));
      setNotice(wbText('savedHint'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : wbText('saveError'));
    } finally {
      setSaving(false);
    }
  }

  return {
    theme,
    mode,
    loading,
    saving,
    error,
    notice,
    changed,
    update,
    save,
    setMode(next: WorkbenchMode) {
      persistWorkbenchMode(next);
      setModeState(next);
    },
    canSave: snapshot?.canSave ?? false,
    source: snapshot?.source ?? 'packages/design-tokens/src/theme.ts',
    reset() {
      setTheme(structuredClone(saved));
      setError('');
      setNotice('');
    },
    refresh() {
      setReload((value) => value + 1);
      setNotice('');
    },
  };
}
