import { selectRuntimeModel } from '@hi-harness/contracts/model';
import { currentModelChoice, runtimeModelChoices, runtimeModelKey } from './model-choices.ts';

export function modelPicker(trigger, menu, { t, load, save, changed, error, opening }) {
  let route,
    settings,
    items = [],
    rows = [],
    language,
    source,
    levels,
    revision = 0,
    pending;
  const label = (level) => {
    const key = 'effort_' + level;
    return t(key) === key ? level : t(key);
  };
  const chosen = (rows) =>
    currentModelChoice(rows, settings?.model) ??
    (!settings?.model
      ? rows.find(
          (m) =>
            m.isDefault && (!m.reasoningEffort || m.reasoningEffort === m.defaultReasoningEffort),
        )
      : undefined);
  const sourceId = (m) => JSON.stringify([m.source, m.accountProviderId, m.catalogSource?.id]);
  function button(text, click, className) {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = text;
    el.title = text;
    el.onclick = click;
    if (className) el.className = className;
    return el;
  }
  function caption(text) {
    const el = document.createElement('div');
    el.className = 'menu-caption';
    el.textContent = text;
    return el;
  }
  function close(focus = false) {
    revision++;
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  }
  function title() {
    const model = chosen(rows);
    const text =
      model?.name ??
      [
        settings?.model?.id,
        settings?.model?.reasoningEffort && label(settings.model.reasoningEffort),
      ]
        .filter(Boolean)
        .join(' · ');
    trigger.firstElementChild.textContent = text || t('chooseModel');
    trigger.title = trigger.ariaLabel = [t('chooseModel'), text].filter(Boolean).join(' · ');
  }
  async function select(m) {
    if (pending?.route === route || m.available === false) return;
    const request = { route };
    pending = request;
    close(true);
    changed();
    try {
      await save(selectRuntimeModel(m), settings.profileId);
    } catch (e) {
      if (route === request.route) error(e);
    } finally {
      if (pending === request) pending = undefined;
      changed();
    }
  }
  function draw() {
    const selected = chosen(rows),
      sources = new Map(),
      keys = new Set();
    for (const model of rows) {
      const key = runtimeModelKey(model);
      if (keys.has(key)) continue;
      keys.add(key);
      const id = sourceId(model);
      if (!sources.has(id)) sources.set(id, { model, groups: new Map() });
      const groups = sources.get(id).groups,
        group = model.groupKey ?? key;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(model);
    }
    source = sources.has(source)
      ? source
      : ((selected && sourceId(selected)) ?? sources.keys().next().value);
    const groups = sources.get(source)?.groups;
    menu.replaceChildren();
    if (levels && groups?.has(levels)) {
      const back = button(
        t('reasoningEffort'),
        () => {
          const old = levels;
          levels = undefined;
          draw();
          [...menu.querySelectorAll('.effort-open')]
            .find((el) => el.dataset.group === old)
            ?.focus();
        },
        'model-back',
      );
      menu.append(back);
      for (const m of groups.get(levels)) {
        const b = button(m.levelLabel || m.levelKey || m.name, () => select(m), 'model-option');
        b.disabled = m.available === false;
        b.setAttribute('aria-pressed', String(selected === m));
        menu.append(b);
      }
      return;
    }
    if (sources.size > 1) {
      const tabs = document.createElement('div');
      tabs.className = 'model-sources';
      for (const [id, { model: m }] of [...sources].sort(
        (a, b) =>
          (a[1].model.catalogSource?.order ?? Infinity) -
          (b[1].model.catalogSource?.order ?? Infinity),
      )) {
        const name =
          m.catalogSource?.label ||
          (m.catalogSource?.id === 'COMPANY' ? t('companyModels') : m.catalogSource?.id) ||
          m.sourceName ||
          (m.source === 'native' ? settings.kind : t('customModels'));
        const tab = button(name, () => {
          source = id;
          draw();
          menu.querySelector('.model-sources [aria-pressed=true]')?.focus();
        });
        tab.setAttribute('aria-pressed', String(id === source));
        tabs.append(tab);
      }
      menu.append(tabs);
    } else menu.append(caption(t('models')));
    if (!groups?.size) {
      menu.append(caption(t('noModels')));
      return;
    }
    for (const [id, group] of groups) {
      const m =
        group.find((entry) => entry === selected) ??
        group.find(
          (entry) =>
            entry.available !== false &&
            entry.reasoningEffort &&
            entry.reasoningEffort === entry.defaultReasoningEffort,
        ) ??
        group.find((entry) => entry.available !== false) ??
        group[0];
      const name = m.groupLabel || m.name,
        row = document.createElement('div');
      row.className = 'model-row';
      const pick = button(name, () => select(m), 'model-option');
      pick.setAttribute('aria-pressed', String(m === selected));
      pick.disabled = m.available === false;
      pick.title = m.unavailableReason || m.name;
      const text = document.createElement('span');
      text.textContent = name;
      pick.replaceChildren(text);
      const detail =
        m.available === false
          ? t('modelUnavailable')
          : m.consumptionLabel || m.levelLabel || m.budgetLabel;
      if (detail) {
        const small = document.createElement('small');
        small.textContent = detail;
        pick.append(small);
      }
      row.append(pick);
      if (group.length > 1) {
        const next = button(
          '',
          () => {
            levels = id;
            draw();
            (
              menu.querySelector('[aria-pressed=true]') ??
              menu.querySelector('.model-option:not(:disabled)') ??
              menu.firstElementChild
            ).focus();
          },
          'effort-open icon',
        );
        next.dataset.group = id;
        next.ariaLabel = next.title = name + ' · ' + t('reasoningEffort');
        const symbol = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        symbol.setAttribute('viewBox', '0 0 24 24');
        symbol.setAttribute('aria-hidden', 'true');
        symbol.innerHTML =
          '<path d="M4 8h6m4 0h6M4 16h9m4 0h3"/><circle cx="12" cy="8" r="2"/><circle cx="15" cy="16" r="2"/>';
        next.append(symbol);
        row.append(next);
      }
      menu.append(row);
    }
  }
  async function open() {
    opening();
    const rev = ++revision;
    levels = source = undefined;
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    menu.replaceChildren(caption(t('loading')));
    try {
      const result = await load();
      if (rev !== revision) return;
      settings = result;
      items = result.items;
      rows = runtimeModelChoices(items, label);
      title();
      draw();
      (
        menu.querySelector('.model-option[aria-pressed=true]') ??
        menu.querySelector('button:not(:disabled)')
      )?.focus({ preventScroll: true });
    } catch (e) {
      if (rev !== revision) return;
      menu.replaceChildren(caption(t('modelUnavailable')), button(t('refreshModels'), open));
      error(e);
    }
  }
  trigger.onclick = () => (menu.hidden ? open() : close(true));
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'ArrowLeft' && levels)) {
      e.preventDefault();
      if (levels) menu.querySelector('.model-back').click();
      else close(true);
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
      const buttons = [...menu.querySelectorAll('button:not(:disabled)')];
      if (!buttons.length) return;
      e.preventDefault();
      const i = buttons.indexOf(document.activeElement);
      buttons[
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? buttons.length - 1
            : (i + (e.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
      ].focus();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && !trigger.contains(e.target)) close();
  });
  document.addEventListener('focusin', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== trigger) close();
  });
  return {
    close,
    get saving() {
      return !!pending && pending.route === route;
    },
    update(key, state, visible, enabled) {
      if (route !== key || (state && settings && state.profileId !== settings.profileId)) {
        close();
        items = [];
        rows = [];
        settings = undefined;
        route = key;
      }
      const modified = state && JSON.stringify(state.model) !== JSON.stringify(settings?.model);
      if (state) settings = state;
      if (language !== document.documentElement.lang) {
        language = document.documentElement.lang;
        rows = runtimeModelChoices(items, label);
      }
      trigger.hidden = !visible;
      trigger.disabled = !enabled || this.saving;
      if ((!visible || !enabled) && !menu.hidden) close();
      if (modified && items.length && !menu.hidden) draw();
      if (visible) title();
    },
  };
}
