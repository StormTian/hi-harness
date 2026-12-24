import { useCallback, useEffect, useRef, useState } from 'react';
import { client } from '../../host/chat-client.js';

export function useGoalVersions(identity: string) {
  const [versions, setVersions] = useState<{ goalsVersion: string; tasksVersion: string }>();
  useEffect(() => {
    let live = true;
    let busy = false;
    let timer: ReturnType<typeof setTimeout>;
    let fallback = 0;
    async function probe() {
      clearTimeout(timer);
      if (!live || document.hidden || busy) return;
      busy = true;
      try {
        const next = await client.goalTaskVersions();
        if (live)
          setVersions((current) =>
            current?.goalsVersion === next.goalsVersion &&
            current.tasksVersion === next.tasksVersion
              ? current
              : next,
          );
      } catch (error) {
        if (
          live &&
          /not_found|404|unsupported|invalid_request|not_implemented|501/.test(String(error))
        ) {
          const value = 'legacy-' + ++fallback;
          setVersions({ goalsVersion: value, tasksVersion: value });
        }
      } finally {
        busy = false;
        if (live && !document.hidden) timer = setTimeout(() => void probe(), 4000);
      }
    }
    setVersions(undefined);
    void probe();
    document.addEventListener('visibilitychange', probe);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', probe);
    };
  }, [identity]);
  return versions;
}

// An in-flight page may predate a successful manual edit.
export function preserveNewerGoals<T extends { goalId: string; revision: number }>(
  current: readonly T[],
  incoming: readonly T[],
) {
  const saved = new Map(current.map((goal) => [goal.goalId, goal]));
  return incoming.map((goal) => {
    const local = saved.get(goal.goalId);
    return local && local.revision > goal.revision ? local : goal;
  });
}

export function useGoalPages<T>(
  read: (
    cursor?: string,
  ) => Promise<{ items: readonly T[]; nextCursor?: string; version?: string }>,
  observedVersion: string | undefined,
  active = true,
  reconcile?: (current: readonly T[], incoming: readonly T[]) => readonly T[],
) {
  const [items, setItems] = useState<readonly T[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const busy = useRef(false);
  // 当前读取完成后再处理新版本，慢请求也能返回首屏。
  const newest = useRef(observedVersion);
  const [version, setVersion] = useState(observedVersion);
  useEffect(() => {
    newest.current = observedVersion;
    if (!busy.current) setVersion(observedVersion);
  }, [observedVersion]);
  const comparableVersion = useRef<string | undefined>(undefined);
  const applied = useRef<
    { read: typeof read; version: string | undefined; refresh: number } | undefined
  >(undefined);
  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  useEffect(() => {
    let retry: ReturnType<typeof setTimeout>;
    const id = ++generation.current;
    busy.current = false;
    if (!active) return;
    if (
      applied.current?.read === read &&
      applied.current.refresh === refresh &&
      applied.current.version === version &&
      version !== undefined
    ) {
      comparableVersion.current = version;
      return () => {
        generation.current++;
      };
    }
    if (applied.current?.read !== read) {
      setItems([]);
      setCursor(undefined);
      setLoading(true);
    }
    busy.current = true;
    void read()
      .then((page) => {
        if (id !== generation.current) return;
        setItems((current) => (reconcile ? reconcile(current, page.items) : page.items));
        setCursor(page.nextCursor);
        setFailed(false);
        comparableVersion.current = page.version === version ? version : undefined;
        applied.current = { read, version: page.version ?? version, refresh };
      })
      .catch(() => {
        if (id === generation.current) {
          setFailed(true);
          setCursor(undefined);
          retry = setTimeout(reload, 4000);
        }
      })
      .finally(() => {
        if (id === generation.current) {
          busy.current = false;
          setLoading(false);
          setVersion(newest.current);
        }
      });
    return () => {
      clearTimeout(retry);
      generation.current++;
    };
  }, [active, read, refresh, version, reload, reconcile]);
  async function more() {
    if (busy.current || !active || !cursor) return;
    busy.current = true;
    const id = generation.current;
    try {
      const page = await read(cursor);
      if (generation.current !== id) return;
      if (comparableVersion.current && page.version && page.version !== comparableVersion.current) {
        reload();
        return;
      }
      setItems((current) => [...current, ...page.items]);
      setCursor(page.nextCursor);
      setFailed(false);
    } catch {
      if (id === generation.current) setFailed(true);
    } finally {
      if (id === generation.current) {
        busy.current = false;
        setVersion(newest.current);
      }
    }
  }
  return { items, setItems, loading, failed, reload, more, cursor };
}
