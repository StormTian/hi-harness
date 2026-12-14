import { FeedbackToast } from '../renderer/ui/result-toast.js';
import type { HhTheme } from '@hi-harness/design-tokens';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../renderer/ui/components.js';
import { workbenchColorModeRequest } from '../renderer/app/desktop-color-mode.js';
import { desktopLanguage } from '../renderer/i18n/locale.js';
import { applyWorkbenchMode, type WorkbenchMode } from './style-workbench-mode.js';
import { UiSelect } from '../renderer/ui/ui-select.js';
import './style-workbench-pages.css';

const pages = [
  { id: 'chat', icon: 'chat' },
  { id: 'ideas', icon: 'rail-ideas' },
  { id: 'goals', icon: 'goals' },
  { id: 'updates', icon: 'progress-feed' },
  { id: 'todo', icon: 'rail-items' },
  { id: 'about', icon: 'sliders' },
  { id: 'model-usage', icon: 'chart' },
] as const;
type PreviewPage = (typeof pages)[number]['id'];
type PreviewRoute = PreviewPage;
type LoadState = 'loading' | 'ready' | 'error';
const viewportWidths = [768, 1024, 1280, 1440] as const;
const viewportHeight = 820;
const copy = {
  'zh-CN': {
    title: '关键页面预览',
    description: '切换真实产品页面，横向查看整体布局；调整基础参数会同步到预览。',
    chat: '主聊',
    ideas: '点子',
    goals: '目标',
    updates: '进展',
    todo: '事项',
    about: '通用设置',
    'model-usage': '模型用量',
    pages: '选择预览页面',
    viewport: '视口宽度',
    display: '显示方式',
    fit: '适应宽度',
    actual: '100% 滚动查看',
    reload: '重新加载',
    current: '当前视口',
    scale: '显示比例',
    loading: '正在加载产品页面…',
    loadError: '无法加载产品预览。请确认本机预览服务可用后重新加载。',
    timeout: '产品页面尚未就绪。请确认本机预览服务可用后重新加载。',
    account: '请确认本机服务已连接，并使用可用账号登录后重新加载。',
    data: '内容与控件来自实际产品页面，读取当前账号在本机服务中的数据。',
    frame: '产品页面交互预览',
  },
  en: {
    title: 'Key page previews',
    description:
      'Compare layouts in the real product. Foundation changes update the preview immediately.',
    chat: 'Chat',
    ideas: 'Ideas',
    goals: 'Goals',
    updates: 'Progress',
    todo: 'Items',
    about: 'General settings',
    'model-usage': 'Model usage',
    pages: 'Choose a preview page',
    viewport: 'Viewport width',
    display: 'Display mode',
    fit: 'Fit to width',
    actual: '100% with scrolling',
    reload: 'Reload',
    current: 'Current viewport',
    scale: 'Display scale',
    loading: 'Loading the product page…',
    loadError: 'The product preview could not load. Check the local preview service, then reload.',
    timeout: 'The product page is not ready. Check the local preview service, then reload.',
    account: 'Connect the local service and sign in with an available account, then reload.',
    data: 'Content and controls come from the real product and use the current account’s data from the local service.',
    frame: 'Interactive product page preview',
  },
} as const;

function previewSource(page: PreviewRoute) {
  return `${window.location.pathname}?ui-workbench-preview=1#${page}`;
}

function isPreviewPage(value: string): value is PreviewPage {
  return pages.some((page) => page.id === value);
}

/** 一个真实 App 实例持续切换 hash，避免每张页面预览建立独立会话。 */
export function PagesGallery({
  theme,
  colorMode,
  onColorModeChange,
}: {
  theme: HhTheme;
  colorMode: WorkbenchMode;
  onColorModeChange(mode: WorkbenchMode): void;
}) {
  const text = copy[desktopLanguage()];
  const id = useId();
  const frame = useRef<HTMLIFrameElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const latestTheme = useRef(theme);
  latestTheme.current = theme;
  const latestMode = useRef(colorMode);
  latestMode.current = colorMode;
  // 初次文档仍为 about:blank 时也保留选择，加载后优先应用该 hash。
  const preferredPage = useRef<PreviewRoute>('chat');
  const detachFrame = useRef<() => void>(() => {});
  const loadTimer = useRef<number | undefined>(undefined);
  const [source] = useState(() => previewSource('chat'));
  const [active, setActive] = useState<PreviewPage>('chat');
  const [width, setWidth] = useState<number>(1280);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [mode, setMode] = useState<'fit' | 'actual'>('fit');
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [failure, setFailure] = useState<'loadError' | 'timeout'>('loadError');
  const [accountUnavailable, setAccountUnavailable] = useState(false);
  const scale = mode === 'actual' || availableWidth === 0 ? 1 : Math.min(1, availableWidth / width);

  function stopLoadTimer() {
    window.clearTimeout(loadTimer.current);
    loadTimer.current = undefined;
  }

  function waitForLoad() {
    stopLoadTimer();
    loadTimer.current = window.setTimeout(() => {
      setFailure('timeout');
      setLoadState((current) => (current === 'loading' ? 'error' : current));
    }, 20_000);
  }

  useEffect(() => {
    const host = viewport.current;
    if (!host) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setAvailableWidth(entry.contentRect.width);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    waitForLoad();
    return () => {
      stopLoadTimer();
      detachFrame.current();
    };
  }, []);

  useEffect(() => {
    try {
      const doc = frame.current?.contentDocument;
      if (doc && doc.URL !== 'about:blank')
        applyWorkbenchMode(latestMode.current, latestTheme.current, doc);
    } catch {
      setFailure('loadError');
      setLoadState('error');
    }
  }, [theme, colorMode]);

  function handleLoad() {
    stopLoadTimer();
    detachFrame.current();
    try {
      const target = frame.current?.contentWindow;
      const doc = frame.current?.contentDocument;
      if (!target || !doc || target.location.origin !== window.location.origin)
        throw new Error('preview_unavailable');
      applyWorkbenchMode(latestMode.current, latestTheme.current, doc);
      if (target.location.hash.slice(1) !== preferredPage.current)
        target.location.hash = preferredPage.current;
      const syncPage = () => {
        const page = target.location.hash.slice(1);
        if (isPreviewPage(page)) {
          preferredPage.current = page;
          setActive(page);
        }
        setAccountUnavailable(Boolean(doc.querySelector('.account-welcome')));
        if (doc.querySelector('vite-error-overlay')) {
          stopLoadTimer();
          setFailure('loadError');
          setLoadState('error');
        } else if (doc.getElementById('root')?.childElementCount) {
          stopLoadTimer();
          setLoadState('ready');
        }
      };
      // App 的内部导航使用 replaceState；只观察页面结构，不读取账号或业务数据。
      const observer = new MutationObserver(syncPage);
      observer.observe(doc.documentElement, { childList: true, subtree: true });
      const changeColorMode = (event: Event) => {
        const mode = (event as CustomEvent<unknown>).detail;
        if (mode === 'light' || mode === 'dark') onColorModeChange(mode);
      };
      doc.addEventListener(workbenchColorModeRequest, changeColorMode);
      target.addEventListener('hashchange', syncPage);
      target.addEventListener('popstate', syncPage);
      detachFrame.current = () => {
        observer.disconnect();
        doc.removeEventListener(workbenchColorModeRequest, changeColorMode);
        target.removeEventListener('hashchange', syncPage);
        target.removeEventListener('popstate', syncPage);
      };
      syncPage();
      if (!doc.getElementById('root')?.childElementCount) waitForLoad();
    } catch {
      setFailure('loadError');
      setLoadState('error');
    }
  }

  function navigate(page: PreviewRoute) {
    preferredPage.current = page;
    setActive(page);
    try {
      const target = frame.current?.contentWindow;
      if (target && target.location.href !== 'about:blank') target.location.hash = page;
    } catch {
      setFailure('loadError');
      setLoadState('error');
    }
  }

  function reload() {
    if (!frame.current) return;
    detachFrame.current();
    setLoadState('loading');
    setAccountUnavailable(false);
    waitForLoad();
    frame.current.src = previewSource(preferredPage.current);
  }

  function tabKeyDown(event: KeyboardEvent<HTMLButtonElement>, page: PreviewPage) {
    const current = pages.findIndex((item) => item.id === page);
    const next =
      event.key === 'ArrowRight'
        ? (current + 1) % pages.length
        : event.key === 'ArrowLeft'
          ? (current + pages.length - 1) % pages.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? pages.length - 1
              : -1;
    if (next < 0) return;
    const nextPage = pages[next];
    if (!nextPage) return;
    event.preventDefault();
    navigate(nextPage.id);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      [next]?.focus();
  }

  return (
    <article className="wb-pages" aria-labelledby={`${id}-title`}>
      <header className="wb-pages-header">
        <div>
          <h3 id={`${id}-title`}>{text.title}</h3>
          <p>{text.description}</p>
        </div>
        <button type="button" className="wb-pages-reload" onClick={reload}>
          <Icon name="reset" />
          {text.reload}
        </button>
      </header>
      <div className="wb-pages-tabs" role="tablist" aria-label={text.pages}>
        {pages.map((page) => (
          <button
            key={page.id}
            id={`${id}-${page.id}`}
            type="button"
            role="tab"
            aria-selected={active === page.id}
            aria-controls={`${id}-preview`}
            tabIndex={active === page.id ? 0 : -1}
            onClick={() => navigate(page.id)}
            onKeyDown={(event) => tabKeyDown(event, page.id)}
          >
            <Icon name={page.icon} />
            <span>{text[page.id]}</span>
          </button>
        ))}
      </div>
      <div className="wb-pages-toolbar">
        <UiSelect
          label={text.viewport}
          appearance="toolbar"
          value={String(width)}
          options={viewportWidths.map((value) => ({ value: String(value), label: `${value} px` }))}
          onChange={(value) => setWidth(Number(value))}
        />
        <div className="wb-pages-modes" role="group" aria-label={text.display}>
          <button type="button" aria-pressed={mode === 'fit'} onClick={() => setMode('fit')}>
            {text.fit}
          </button>
          <button type="button" aria-pressed={mode === 'actual'} onClick={() => setMode('actual')}>
            {text.actual}
          </button>
        </div>
      </div>
      <div className="wb-pages-meta" role="status">
        <span>
          {text.current}{' '}
          <strong>
            {width} × {viewportHeight}
          </strong>
        </span>
        <span>
          {text.scale} <strong>{Math.round(scale * 100)}%</strong>
        </span>
      </div>
      {accountUnavailable && loadState === 'ready' && (
        <div className="wb-pages-account" role="status">
          <Icon name="person" />
          <span>{text.account}</span>
          <button type="button" onClick={reload}>
            {text.reload}
          </button>
        </div>
      )}
      <div
        className={`wb-pages-viewport is-${mode}`}
        ref={viewport}
        id={`${id}-preview`}
        role="tabpanel"
        aria-labelledby={`${id}-${active}`}
        aria-busy={loadState === 'loading'}
      >
        <div
          className="wb-pages-stage"
          style={{ width: width * scale, height: viewportHeight * scale }}
        >
          <iframe
            ref={frame}
            src={source}
            title={text.frame}
            width={width}
            height={viewportHeight}
            style={{
              width,
              height: viewportHeight,
              transform: `scale(${scale})`,
              visibility: loadState === 'error' ? 'hidden' : undefined,
            }}
            onLoad={handleLoad}
            onError={() => {
              stopLoadTimer();
              setFailure('loadError');
              setLoadState('error');
            }}
          />
        </div>
        {loadState === 'error' ? (
          <FeedbackToast tone="danger" action={{ children: text.reload, onPress: reload }}>
            {text[failure]}
          </FeedbackToast>
        ) : (
          loadState !== 'ready' && (
            <div className="wb-pages-placeholder" role="status">
              <Icon name="computer" />
              <p>{text.loading}</p>
            </div>
          )
        )}
      </div>
      <p className="wb-pages-data">
        <Icon name="link" />
        {text.data}
      </p>
    </article>
  );
}
