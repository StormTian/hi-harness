import { useState } from 'react';
import type { AccountView, PetCatalogItem } from '@hi-harness/contracts';
import { AccountAvatar } from '../renderer/pages/accounts/account-avatar.js';
import { LoadingSpinner } from '../renderer/ui/loading.js';
import { desktopLanguage } from '../renderer/i18n/locale.js';
import { PetFrame } from '../renderer/pages/pets/pet-sprite.js';
import { petText } from '../renderer/pages/pets/pet-text.js';
import {
  defaultMainChatColor,
  mainChatColorStyle,
} from '../renderer/pages/settings/main-chat-appearance.js';
import './style-workbench-avatar.css';

declare const __HH_DEFAULT_PET__: PetCatalogItem;

const copy = {
  'zh-CN': {
    account: '用户默认头像',
    accountNote:
      '没有上传图片时，显示姓名的首个完整字符；按账号原色系反色，使用同色系深底、浅色字和纯圆形轮廓。',
    sampleName: '示例姓名',
    sampleNameHint: '只影响本页样例，不修改账号。',
    regularAccount: '导航中的用户头像',
    largeAccount: '账号设置中的用户头像',
    navigationHint: '头像 32px，按钮 36px，与导航按钮等高。',
    failedAccount: '用户图片加载失败',
    failedAccountHint: '回退到相同姓名字符，保持账号色系的深底浅色字与纯圆形轮廓。',
    assistant: '助手默认头像',
    assistantNote:
      '使用真实默认 Pet 的海报帧。主聊浮动帧为 86.4px，柔光沿角色透明轮廓向外扩散。会话入口使用 40px 圆形头像区域，居中放大角色五官。',
    basicAssistant: '基础角色',
    headerAssistant: '主聊头像',
    welcomeAssistant: '欢迎态头像',
    inlineAssistant: '会话列表内嵌角色',
    inlineHint: '40px 圆形头像搭配名称和单行摘要。默认选中底色跟随主题表面，浅色模式为白色。',
    inlineSize: '头像 40 × 40 · 行高 56',
    entryHint: '悬停主聊头像入口时，只加深角色轮廓和名称的投影，不增加底色。',
    loading: '加载占位',
    loadingHint: '素材尚未可见时只显示加载指示；不将灰色圆圈作为默认角色。',
    noPet: '未选择有效 Pet 时',
    noPetHint: '回到发行默认角色，而不是另一个人物剪影。',
    petFailure: '自选 Pet 图片失败时',
    petFailureHint:
      '已有头像则保留旧图；首次加载失败尝试默认角色。图片仍不可见时继续显示加载占位并重试。',
    presence: '连接状态标识',
    online: '在线',
    connecting: '连接中',
    offline: '离线',
    presenceHint: '10px 圆点，2px 衬底色边；这是状态外观样板，不代表当前服务状态。',
    groundTitle: '浮动入口的轮廓柔光',
    lightGround: '浅色浮动入口',
    darkGround: '深色浮动入口',
    groundHint:
      '白色或黑色柔光跟随当前帧的透明轮廓，向外柔和扩散，不再使用脚下椭圆。滤镜只作用于角色帧，不包含名称和在线点；列表、信息弹窗和面板内嵌角色不带柔光。',
    dimensions: '现有尺寸与轮廓',
    scene: '场景',
    size: '布局占位 / 角色',
    shape: '轮廓',
    accountNavigation: '用户 · 导航',
    accountSettings: '用户 · 账号设置',
    assistantBasic: '助手 · 基础',
    assistantHeader: '助手 · 主聊',
    assistantWelcome: '助手 · 欢迎态',
    assistantWelcomeCompact: '助手 · 欢迎态（有推荐）',
    assistantPanel: '助手 · 侧面板',
    assistantPopup: '助手 · 信息弹窗',
    assistantNavigation: '助手 · 会话导航',
    accountCircle: '纯圆形',
    transparent: '透明角色，保持比例',
    fullFigure: '完整角色，无圆形底',
    regularSelected: '未选中 → 选中',
    parameters: '参数与修改入口',
    parameterHint:
      '用户头像配色由账号色系反色生成。导航头像 32px，按钮 36px，设置头像 64px，轮廓为圆形。助手会话入口使用 40px 圆形头像与 56px 行高。',
    editable: '已有主题参数',
    editableValue: 'green → 在线色；muted → 离线色与加载指示；white → 浅色助手衬底与状态点边。',
    direct: '助手展示变量',
    directValue:
      '浮动角色的轮廓柔光使用 --hh-assistant-ground，浅色跟随 --white，深色跟随 --black；连接中色使用 --warning。',
    generated: '账号原色系反色',
    generatedValue:
      '底色 hsl(色相 32% 30%)，文字 hsl(同色相 36% 89%)；色相继续由 tenantId/accountId 保持稳定。',
    sources: '真实组件与素材来源',
    defaultId: '发行默认角色',
    sourceFrame: '素材单帧',
  },
  en: {
    account: 'Default user avatar',
    accountNote:
      'Without an uploaded image, the avatar shows the first complete character of the name. Its original account colors are reversed into a dark background and light text, with a fully circular shape.',
    sampleName: 'Sample name',
    sampleNameHint: 'Changes this sample only, not the account.',
    regularAccount: 'User avatar in navigation',
    largeAccount: 'User avatar in account settings',
    navigationHint: '32px avatar inside a 36px button, matching the navigation buttons.',
    failedAccount: 'User image failed to load',
    failedAccountHint:
      'Falls back to the same character, retaining the account’s dark and light colors and circular shape.',
    assistant: 'Default assistant avatar',
    assistantNote:
      'Uses the real default Pet poster. The floating chat frame is 86.4px, with a soft halo around the silhouette. Session entries frame the face in a 40px circle.',
    basicAssistant: 'Base character',
    headerAssistant: 'Chat avatar',
    welcomeAssistant: 'Welcome avatar',
    inlineAssistant: 'Inline session-list character',
    inlineHint:
      'A 40px circular avatar with a name and single-line preview. By default, the selected row uses the theme surface, which is white in light mode.',
    inlineSize: '40 × 40 avatar · 56px row',
    entryHint:
      'Hovering the chat entry only deepens the character silhouette and name shadows, with no background fill.',
    loading: 'Loading placeholder',
    loadingHint:
      'Only the loading indicator is shown while the artwork is unavailable. A gray circle is not the default character.',
    noPet: 'No valid Pet selected',
    noPetHint: 'Falls back to the release default character, not a separate silhouette.',
    petFailure: 'Selected Pet image failed',
    petFailureHint:
      'Keeps an existing visible avatar, or tries the bundled default on first load. If no image is visible, the loading placeholder remains while the image is retried.',
    presence: 'Connection indicators',
    online: 'Online',
    connecting: 'Connecting',
    offline: 'Offline',
    presenceHint:
      'A 10px dot with a 2px ground-colored border. These are appearance samples, not the current service status.',
    groundTitle: 'Silhouette halo for floating entries',
    lightGround: 'Light floating entry',
    darkGround: 'Dark floating entry',
    groundHint:
      'The white or black glow follows the current frame’s alpha silhouette and fades outward, replacing the ellipse below it. Only the character frame is filtered, excluding names and presence dots. Inline characters have no halo.',
    dimensions: 'Existing sizes and shapes',
    scene: 'Context',
    size: 'Layout / character',
    shape: 'Shape',
    accountNavigation: 'User · navigation',
    accountSettings: 'User · account settings',
    assistantBasic: 'Assistant · base',
    assistantHeader: 'Assistant · chat',
    assistantWelcome: 'Assistant · welcome',
    assistantWelcomeCompact: 'Assistant · welcome with recommendations',
    assistantPanel: 'Assistant · side panel',
    assistantPopup: 'Assistant · profile dialog',
    assistantNavigation: 'Assistant · session navigation',
    accountCircle: 'Fully circular',
    transparent: 'Transparent artwork, aspect ratio preserved',
    fullFigure: 'Full character, no circular shell',
    regularSelected: 'Unselected → selected',
    parameters: 'Parameters and editing',
    parameterHint:
      'User avatar colors come from the reversed account palette. The circular navigation avatar is 32px within a 36px button, and the settings avatar is 64px. Assistant session entries use a 40px circular avatar in a 56px row.',
    editable: 'Existing theme parameters',
    editableValue:
      'green → online; muted → offline and loading indicator; white → light assistant ground and status border.',
    direct: 'Assistant presentation variables',
    directValue:
      'Floating silhouette halos use --hh-assistant-ground, following --white in light mode and --black in dark mode. Connecting uses --warning.',
    generated: 'Reversed account palette',
    generatedValue:
      'Background: hsl(hue 32% 30%). Text: hsl(hue 36% 89%). tenantId/accountId keep the hue stable.',
    sources: 'Real components and artwork',
    defaultId: 'Release default',
    sourceFrame: 'Artwork frame',
  },
} as const;

/** 使用与产品相同的帧渲染器，不接入账号、PetProvider 或服务请求。 */
function DefaultPetPoster() {
  const item = __HH_DEFAULT_PET__;
  const definition = item.definition!;
  return (
    <span className="pet-portrait">
      <span className="avatar pet-avatar">
        <span className="pet-sprite">
          <PetFrame
            item={item}
            frame={definition.posterFrame}
            source={`./hh-default-pet/${definition.atlas}`}
          />
        </span>
      </span>
    </span>
  );
}

export function AvatarSamples() {
  const language = desktopLanguage();
  const text = copy[language];
  const [name, setName] = useState(language === 'zh-CN' ? '小林' : 'Alex');
  const account: AccountView = {
    tenantId: 'style-workbench',
    accountId: 'avatar-sample',
    username: 'avatar-sample',
    displayName: name,
    kind: 'local',
  };
  // 无外部请求的损坏图片，复用真实 AccountAvatar 的 onError 回退路径。
  const failedAccount: AccountView = { ...account, avatarDataUrl: 'data:image/png;base64,invalid' };
  const item = __HH_DEFAULT_PET__;
  const definition = item.definition!;
  const sizes: readonly (readonly [string, string, string])[] = [
    [text.accountNavigation, '36 / 32', text.accountCircle],
    [text.accountSettings, '64 × 64', text.accountCircle],
    [text.assistantBasic, '40 × 40', text.transparent],
    [text.assistantHeader, '94.4 / 86.4', text.fullFigure],
    [text.assistantWelcome, '88 / 80', text.fullFigure],
    [text.assistantWelcomeCompact, '56 / 48', text.fullFigure],
    [text.assistantPanel, '80 / 72', text.fullFigure],
    [text.assistantPopup, '76 × 76', text.transparent],
    [text.assistantNavigation, '56 / 40 × 40', text.accountCircle],
  ];
  return (
    <div className="wb-avatar-gallery">
      <section className="wb-avatar-section">
        <h4>{text.account}</h4>
        <p className="wb-avatar-note">{text.accountNote}</p>
        <label className="wb-avatar-name">
          <span>{text.sampleName}</span>
          <input value={name} onChange={(event) => setName(event.target.value)} />
          <small>{text.sampleNameHint}</small>
        </label>
        <div className="wb-avatar-cases">
          <figure>
            <div className="wb-avatar-visual">
              <div className="rail wb-avatar-rail-sample">
                <button type="button" className="account-switch" aria-label={text.regularAccount}>
                  <AccountAvatar account={account} />
                </button>
              </div>
            </div>
            <figcaption>
              {text.regularAccount}
              <code>32 × 32 · 36 × 36</code>
              <small>{text.navigationHint}</small>
            </figcaption>
          </figure>
          <figure>
            <div
              className="wb-avatar-visual account-settings-panel"
              role="img"
              aria-label={text.largeAccount}
            >
              <AccountAvatar account={account} />
            </div>
            <figcaption>
              {text.largeAccount}
              <code>64 × 64 · {text.accountCircle}</code>
            </figcaption>
          </figure>
          <figure>
            <div className="wb-avatar-visual">
              <div className="rail wb-avatar-rail-sample">
                <button type="button" className="account-switch" aria-label={text.failedAccount}>
                  <AccountAvatar account={failedAccount} />
                </button>
              </div>
            </div>
            <figcaption>
              {text.failedAccount}
              <small>{text.failedAccountHint}</small>
            </figcaption>
          </figure>
        </div>
      </section>
      <section className="wb-avatar-section">
        <h4>
          {text.assistant} · {petText(item).name}
        </h4>
        <p className="wb-avatar-note">{text.assistantNote}</p>
        <div className="wb-avatar-cases">
          <figure>
            <div className="wb-avatar-visual">
              <DefaultPetPoster />
            </div>
            <figcaption>
              {text.basicAssistant}
              <code>40 × 40</code>
            </figcaption>
          </figure>
          <figure>
            <div className="wb-avatar-visual">
              <button
                type="button"
                className="persona wb-avatar-persona-entry"
                aria-label={`${text.headerAssistant} · ${petText(item).name}`}
                data-ui-tooltip={text.entryHint}
              >
                <span className="persona-avatar">
                  <DefaultPetPoster />
                </span>
                <strong>{petText(item).name}</strong>
              </button>
            </div>
            <figcaption>
              {text.headerAssistant}
              <code>94.4 / 86.4</code>
            </figcaption>
          </figure>
          <figure>
            <div className="wb-avatar-visual">
              <div className="chat-persona in-welcome wb-avatar-welcome">
                <span className="persona-avatar">
                  <DefaultPetPoster />
                </span>
              </div>
            </div>
            <figcaption>
              {text.welcomeAssistant}
              <code>88 / 80</code>
            </figcaption>
          </figure>
          <figure className="wb-avatar-session-figure">
            <div className="wb-avatar-visual">
              <div className="chat-drawer wb-avatar-session-samples">
                {([false, true] as const).map((selected) => (
                  <button
                    key={String(selected)}
                    type="button"
                    className={`main-chat-card${selected ? ' selected' : ''}`}
                    aria-current={selected ? 'page' : undefined}
                    style={mainChatColorStyle(defaultMainChatColor)}
                  >
                    <span className="main-chat-avatar">
                      <DefaultPetPoster />
                    </span>
                    <span className="main-chat-copy">
                      <span className="main-chat-label">{petText(item).name}</span>
                      <span className="main-chat-preview">{text.inlineHint}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
            <figcaption>
              {text.inlineAssistant}
              <code>
                {text.inlineSize} · {text.regularSelected}
              </code>
              <small>{text.inlineHint}</small>
            </figcaption>
          </figure>
        </div>
        <p className="wb-avatar-note wb-avatar-hover-note">{text.entryHint}</p>
        <h4 className="wb-assistant-ground-title">{text.groundTitle}</h4>
        <div className="wb-assistant-ground-samples">
          {(['light', 'dark'] as const).map((mode) => (
            <figure key={mode}>
              <div className={`wb-assistant-ground-stage is-${mode}`}>
                <button
                  type="button"
                  className="persona wb-avatar-persona-entry"
                  aria-label={`${text.headerAssistant} · ${petText(item).name}`}
                  data-ui-tooltip={text.entryHint}
                >
                  <span className="persona-avatar">
                    <DefaultPetPoster />
                    <span className="persona-status" data-state="online" aria-hidden="true" />
                  </span>
                  <strong>{petText(item).name}</strong>
                </button>
              </div>
              <figcaption>{mode === 'light' ? text.lightGround : text.darkGround}</figcaption>
            </figure>
          ))}
        </div>
        <p className="wb-avatar-note wb-avatar-hover-note">{text.groundHint}</p>
        <div className="wb-avatar-fallbacks">
          <div className="wb-avatar-fallback-visual">
            <span className="avatar pet-avatar">
              <span className="pet-placeholder" role="img" aria-label={text.loading}>
                <LoadingSpinner />
              </span>
            </span>
          </div>
          <div>
            <strong>{text.loading}</strong>
            <p>{text.loadingHint}</p>
          </div>
          <div>
            <strong>{text.noPet}</strong>
            <p>{text.noPetHint}</p>
          </div>
          <div>
            <strong>{text.petFailure}</strong>
            <p>{text.petFailureHint}</p>
          </div>
        </div>
        <p className="wb-avatar-source-line">
          {text.defaultId} <code>{item.id}</code> · {text.sourceFrame}{' '}
          <code>
            {definition.frameWidth} × {definition.frameHeight}
          </code>
        </p>
      </section>
      <section className="wb-avatar-section">
        <h4>{text.presence}</h4>
        <p className="wb-avatar-note">{text.presenceHint}</p>
        <div className="wb-avatar-cases">
          {(['online', 'connecting', 'offline'] as const).map((state) => (
            <figure key={state}>
              <div className="wb-avatar-visual">
                <span className="persona-avatar">
                  <DefaultPetPoster />
                  <span className="persona-status" data-state={state} aria-hidden="true" />
                </span>
              </div>
              <figcaption>
                {text[state]}
                <code>
                  {state === 'online'
                    ? '--success'
                    : state === 'connecting'
                      ? '--warning'
                      : '--muted'}
                </code>
              </figcaption>
            </figure>
          ))}
        </div>
      </section>
      <section className="wb-avatar-section">
        <h4>{text.dimensions}</h4>
        <table className="wb-avatar-size-table">
          <thead>
            <tr>
              <th>{text.scene}</th>
              <th>{text.size} (px)</th>
              <th>{text.shape}</th>
            </tr>
          </thead>
          <tbody>
            {sizes.map(([scene, size, shape]) => (
              <tr key={scene}>
                <td>{scene}</td>
                <td>
                  <code>{size}</code>
                </td>
                <td>{shape}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="wb-avatar-section">
        <h4>{text.parameters}</h4>
        <p className="wb-avatar-note">{text.parameterHint}</p>
        <dl className="wb-avatar-parameters">
          <div>
            <dt>{text.editable}</dt>
            <dd>{text.editableValue}</dd>
          </div>
          <div>
            <dt>{text.direct}</dt>
            <dd>{text.directValue}</dd>
          </div>
          <div>
            <dt>{text.generated}</dt>
            <dd>{text.generatedValue}</dd>
          </div>
        </dl>
        <details className="wb-avatar-sources">
          <summary>{text.sources}</summary>
          <code>
            pages/accounts/account-avatar.tsx · pages/pets/pet-avatar.tsx ·
            pages/pets/pet-sprite.tsx
          </code>
          <code>plugins/pets/xiaohai/pet.json · {definition.atlas}</code>
          <code>
            styles.css · pets.css · ui-refinement.css · chat-layout.css · assistant-presentation.css
          </code>
        </details>
      </section>
    </div>
  );
}
