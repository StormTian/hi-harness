import type { CSSProperties } from 'react';
import type { HhTheme } from '@hi-harness/design-tokens';
import { desktopLanguage } from '../renderer/i18n/locale.js';
import type { WorkbenchMode } from './style-workbench-mode.js';
import './style-workbench-colors.css';

type Localized = readonly [string, string];
type ColorSample = {
  name: Localized;
  property: string;
  edit?: string;
  darkEdit?: string | null;
  kind?: 'text' | 'selected-text' | 'user-message' | 'field' | 'line';
};

const groups: { name: Localized; samples: ColorSample[] }[] = [
  {
    name: ['底座', 'Surfaces'],
    samples: [
      { name: ['主体', 'Content'], property: 'app', edit: 'app', darkEdit: 'app-dark' },
      {
        name: ['导航', 'Navigation'],
        property: 'navigation',
        edit: 'navigation',
        darkEdit: 'navigation-dark',
      },
      { name: ['字段', 'Field'], property: 'field', edit: 'field', darkEdit: null, kind: 'field' },
      { name: ['浮层', 'Overlay'], property: 'overlay' },
    ],
  },
  {
    name: ['文字与图标', 'Text and icons'],
    samples: [
      {
        name: ['默认文字', 'Default text'],
        property: 'ink',
        edit: 'ink',
        darkEdit: 'ink-dark',
        kind: 'text',
      },
      {
        name: ['选中文字', 'Selected text'],
        property: 'ink-selected',
        edit: 'ink-selected',
        darkEdit: 'ink-selected-dark',
        kind: 'selected-text',
      },
      { name: ['次级文字', 'Secondary text'], property: 'muted', edit: 'muted', kind: 'text' },
    ],
  },
  {
    name: ['消息', 'Messages'],
    samples: [
      {
        name: ['助手消息', 'Assistant message'],
        property: 'bubble',
        edit: 'bubble',
        darkEdit: 'bubble-dark',
      },
      {
        name: ['用户消息', 'User message'],
        property: 'user',
        edit: 'user',
        darkEdit: 'user-dark',
        kind: 'user-message',
      },
    ],
  },
  {
    name: ['主行动', 'Primary actions'],
    samples: [
      {
        name: ['按钮底色', 'Button background'],
        property: 'hh-primary-background',
        edit: 'hh-primary-background',
      },
      {
        name: ['按钮文字', 'Button text'],
        property: 'hh-primary-foreground',
        edit: 'hh-primary-foreground',
      },
      {
        name: ['按钮边界', 'Button boundary'],
        property: 'hh-primary-border',
        edit: 'hh-primary-border',
      },
    ],
  },
  {
    name: ['强调与状态', 'Accent and status'],
    samples: [
      { name: ['强调', 'Accent'], property: 'blue', edit: 'blue' },
      { name: ['选中', 'Selection'], property: 'blue-soft', edit: 'blue-soft' },
      { name: ['成功', 'Success'], property: 'green', edit: 'green' },
      { name: ['警告', 'Warning'], property: 'warning' },
      { name: ['错误', 'Error'], property: 'danger' },
    ],
  },
  {
    name: ['边界', 'Boundaries'],
    samples: [
      {
        name: ['描边 / 分割线', 'Borders / dividers'],
        property: 'line',
        edit: 'line',
        kind: 'line',
      },
    ],
  },
];

function focusColor(name: string) {
  document.getElementById('wb-inspector-colors')?.click();
  requestAnimationFrame(() => {
    const control = document.getElementById('wb-token-' + name);
    if (!control) return;
    for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement)
      if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
    control.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
    control
      .querySelector<HTMLInputElement>('input.wb-value:not(:disabled), input:not(:disabled)')
      ?.focus({ preventScroll: true });
  });
}

function ColorSwatch({
  sample,
  mode,
  english,
}: {
  sample: ColorSample;
  mode: WorkbenchMode;
  english: boolean;
}) {
  const name = sample.name[english ? 1 : 0];
  const edit = mode === 'dark' && sample.darkEdit !== undefined ? sample.darkEdit : sample.edit;
  const style = { '--wb-cf-color': `var(--${sample.property})` } as CSSProperties;
  const content = (
    <span className="wb-cf-checker">
      <span className="wb-cf-paint" data-kind={sample.kind ?? 'color'}>
        {sample.kind === 'text' || sample.kind === 'selected-text'
          ? english
            ? 'Aa'
            : 'Aa 字'
          : sample.kind === 'field'
            ? english
              ? 'Input'
              : '输入文字'
            : sample.kind === 'user-message'
              ? english
                ? 'User'
                : '用户消息'
              : null}
      </span>
    </span>
  );
  return edit ? (
    <button
      type="button"
      className="wb-cf-swatch"
      style={style}
      data-ui-tooltip={name + ' · ' + (english ? 'Edit in inspector' : '在右侧编辑')}
      aria-label={name + ' · ' + (english ? 'Edit color' : '编辑颜色')}
      onClick={() => focusColor(edit)}
    >
      {content}
    </button>
  ) : (
    <div
      className="wb-cf-swatch"
      style={style}
      data-ui-tooltip={
        english ? 'HeroUI derived color · see source details' : 'HeroUI 派生颜色 · 见来源说明'
      }
    >
      {content}
    </div>
  );
}

function InteractionSamples({ english }: { english: boolean }) {
  const states = [
    { id: 'default', name: english ? 'Default' : '默认', value: 'transparent' },
    {
      id: 'hover',
      name: english ? 'Hover · 4%' : '悬停 · 4%',
      value: 'var(--hover)',
      edit: 'hover',
    },
    {
      id: 'pressed',
      name: english ? 'Pressed · 8%' : '按压 · 8%',
      value: 'var(--hover-pressed)',
      edit: 'hover-pressed',
    },
  ];
  return (
    <div className="wb-cf-interaction">
      <div className="wb-cf-states">
        {states.map((state) => (
          <button
            key={state.id}
            type="button"
            className="wb-cf-state"
            data-state={state.id}
            style={{ '--wb-cf-state': state.value } as CSSProperties}
            onClick={() => {
              if (state.edit) focusColor(state.edit);
            }}
          >
            <span className="wb-cf-state-paint">
              <i>Aa</i>
              <i>Aa</i>
            </span>
            <small>{state.name}</small>
          </button>
        ))}
      </div>
      <p>
        {english ? 'Each sample: content left, navigation right.' : '每格左侧为主体，右侧为导航。'}
      </p>
    </div>
  );
}

export function ColorFoundations({ theme, mode }: { theme: HhTheme; mode: WorkbenchMode }) {
  const english = desktopLanguage() === 'en';
  const contentColor = mode === 'dark' ? theme.colors['app-dark'] : theme.colors.app;
  const navigationColor =
    mode === 'dark' ? theme.colors['navigation-dark'] : theme.colors.navigation;
  return (
    <div className="wb-color-foundations">
      <p className="wb-cf-intro">
        {english
          ? 'Select an editable sample to find its color token in the inspector.'
          : '点击可编辑色样，在右侧找到对应的颜色参数。'}
      </p>
      <div className="wb-cf-groups">
        {groups.map((group) => (
          <section className="wb-cf-group" key={group.name[1]}>
            <h4>{group.name[english ? 1 : 0]}</h4>
            <div className="wb-cf-palette">
              {group.samples.map((sample) => (
                <div className="wb-cf-sample" key={sample.property}>
                  <strong>{sample.name[english ? 1 : 0]}</strong>
                  <ColorSwatch sample={sample} mode={mode} english={english} />
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
      <section className="wb-cf-group wb-cf-interaction-group">
        <h4>{english ? 'Interaction layers' : '交互状态层'}</h4>
        <p className="wb-cf-hint">
          {english
            ? 'Product baseline: transparent default, foreground at 4% on hover and 8% on press. Ordinary controls share this one set.'
            : '产品统一基准：默认透明，悬停叠加前景色 4%，按压 8%。普通控件共用这一组。'}
        </p>
        <InteractionSamples english={english} />
      </section>
      <details className="wb-cf-source">
        <summary>
          {english ? 'Sources, aliases and API names' : '来源、兼容别名与 API 名称'}
        </summary>
        <p>
          {english ? 'Current theme content / navigation ' : '当前主题的主体与导航底色为 '}
          <code>
            {contentColor} / {navigationColor}
          </code>
          {english ? '.' : '。'}
          {english
            ? ' Text and message colors are separate product roles. Fields keep the product border and no-shadow rule; warning, error and overlay colors follow HeroUI.'
            : ' 文字与消息颜色是独立产品规范。字段保留产品描边与无影规则；警告、错误和浮层颜色沿用 HeroUI。'}
        </p>
        <p>
          {english
            ? 'HeroUI defaults differ: default-soft-hover mixes default with transparent at 60%; field-hover is a 90% background + 2% foreground mix (92% alpha). default-hover mixes 96% default + 4% foreground and is opaque. None is an extra product hover palette.'
            : '官方默认有所不同：default-soft-hover 为 default 的 60% 透明混合；field-hover 为背景 90% + 前景 2%（alpha 92%）；default-hover 为 default 96% + 前景 4%，本身不透明。这些只作来源说明，不另列一套产品 hover。'}
        </p>
        <p>
          <a
            href="https://heroui.com/en/docs/react/getting-started/colors"
            target="_blank"
            rel="noreferrer"
          >
            {english ? 'HeroUI color documentation' : 'HeroUI 官方颜色文档'} ↗
          </a>
        </p>
        <div className="wb-cf-api">
          <table>
            <thead>
              <tr>
                <th>API</th>
                <th>{english ? 'Source value' : '源码值'}</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(theme.colors).map(([name, value]) => (
                <tr key={name}>
                  <th>
                    <button type="button" onClick={() => focusColor(name)}>
                      {name}
                    </button>
                  </th>
                  <td>
                    <code>{value}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
