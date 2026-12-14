import { FeedbackToast } from '../../ui/result-toast.js';
import { Input } from '@heroui/react/input';
import { useId, useState } from 'react';
import { Validator, type Schema } from '@cfworker/json-schema';
import type { ChannelCapability, ChannelChange } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { Icon } from '../../ui/components.js';
import { LoadingLabel } from '../../ui/loading.js';
import { t } from '../../i18n/locale.js';
import { UiSelect } from '../../ui/ui-select.js';

export function readableName(id: string, name?: string, app?: string) {
  if (name?.trim() && (name !== id || !/[_-]/.test(name))) return name.trim();
  let text = name?.trim() || id;
  if (app && text.toLowerCase().startsWith(app.toLowerCase() + '_'))
    text = text.slice(app.length + 1);
  return text
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}
type Values = Extract<ChannelChange, { action: 'subscribe' }>['config'];
type JsonValue = Values[string];
function record(v: JsonValue | undefined): Values {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Values) : {};
}
function update(values: Values, key: string, value: JsonValue | undefined) {
  const next = { ...values };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}
function resolveField(s: Schema | boolean, root: Schema): Schema {
  if (typeof s === 'boolean') return {};
  if (s.$ref?.startsWith('#/')) {
    let def: unknown = root;
    for (const part of s.$ref.slice(2).split('/')) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
      if (!def || typeof def !== 'object' || !Object.hasOwn(def, key)) return s;
      def = (def as Record<string, unknown>)[key];
    }
    if (def && typeof def === 'object') {
      const { $ref: _ref, ...rest } = s;
      return { ...(def as Schema), ...rest };
    }
  }
  const variants = (s.anyOf ?? s.oneOf)?.filter((x) => x.type !== 'null');
  if (variants?.length === 1) return { ...s, ...variants[0] };
  return s;
}
function visibleFields(schema: Schema) {
  return Object.entries(schema.properties ?? {}).filter(
    ([key, field]) =>
      typeof field !== 'object' || !field.deprecated || schema.required?.includes(key),
  );
}
function initialValues(schema: Schema, root: Schema): Values {
  return Object.fromEntries(
    visibleFields(schema).flatMap(([key, field]) => {
      const s = resolveField(field, root);
      if (!schema.required?.includes(key)) return [];
      if (s.const !== undefined) return [[key, s.const]];
      if (s.default !== undefined) return [[key, s.default]];
      if (s.type === 'array') return [[key, []]];
      if (s.type === 'object') return [[key, {}]];
      return [];
    }),
  );
}
function Fields({
  schema,
  root,
  values,
  change,
  depth = 0,
}: {
  schema: Schema;
  root: Schema;
  values: Values;
  change: (next: Values) => void;
  depth?: number;
}) {
  const entries = visibleFields(schema);
  const render = (pairs: typeof entries) =>
    pairs.map(([key, s]) => (
      <Field
        key={key}
        label={key}
        schema={resolveField(s, root)}
        root={root}
        required={schema.required?.includes(key) ?? false}
        value={values[key]}
        change={(val) => change(update(values, key, val))}
        depth={depth}
      />
    ));
  const required = entries.filter(([k]) => schema.required?.includes(k));
  const optional = entries.filter(([k]) => !schema.required?.includes(k));
  return (
    <>
      {render(required)}
      {optional.length > 0 && (
        <details className="cap-optional">
          <summary>
            <Icon name="chevron" />
            {t('cap.optional', { n: optional.length })}
          </summary>
          {render(optional)}
        </details>
      )}
    </>
  );
}
function Field({
  label,
  schema: s,
  root,
  required,
  value,
  change,
  depth,
}: {
  label: string;
  schema: Schema;
  root: Schema;
  required: boolean;
  value: JsonValue | undefined;
  change: (v: JsonValue | undefined) => void;
  depth: number;
}) {
  const id = useId();
  const type = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') : s.type;
  const name = readableName(label, s.title);
  const attrs = { id, 'aria-describedby': s.description ? id + '-hint' : undefined };
  const clearOption = { value: 'unset', label: t('cap.choose') };
  let control;
  const options = s.enum ?? (s.const !== undefined ? [s.const] : undefined);
  if (
    options &&
    options.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x))
  ) {
    const selected = value === undefined ? -1 : options.indexOf(value);
    control = (
      <UiSelect
        id={id}
        describedBy={attrs['aria-describedby']}
        appearance="compact"
        label={name}
        placeholder={clearOption.label}
        required={required}
        value={selected === -1 ? '' : String(selected)}
        options={[
          ...(required ? [] : [clearOption]),
          ...options.map((option, index) => ({ value: String(index), label: String(option) })),
        ]}
        onChange={(next) => change(next === clearOption.value ? undefined : options[Number(next)])}
      />
    );
  } else if (type === 'boolean') {
    control = (
      <UiSelect
        id={id}
        describedBy={attrs['aria-describedby']}
        appearance="compact"
        label={name}
        placeholder={clearOption.label}
        required={required}
        value={value === undefined ? '' : String(value)}
        options={[
          ...(required ? [] : [clearOption]),
          { value: 'true', label: t('cap.yes') },
          { value: 'false', label: t('cap.no') },
        ]}
        onChange={(next) => change(next === clearOption.value ? undefined : next === 'true')}
      />
    );
  } else if (type === 'string' || type === 'number' || type === 'integer') {
    const numeric = type !== 'string';
    control = (
      <Input
        {...attrs}
        variant="secondary"
        fullWidth
        required={required}
        type={numeric ? 'number' : 'text'}
        step={numeric ? (s.multipleOf ?? (type === 'integer' ? 1 : 'any')) : undefined}
        min={s.minimum}
        max={s.maximum}
        minLength={s.minLength}
        maxLength={s.maxLength}
        {...(s.default != null ? { placeholder: String(s.default) } : {})}
        value={typeof value === 'string' || typeof value === 'number' ? value : ''}
        onChange={(e) =>
          change(
            e.target.value === '' ? undefined : numeric ? e.target.valueAsNumber : e.target.value,
          )
        }
      />
    );
  } else if (depth < 8 && (type === 'object' || s.properties) && s.properties) {
    control = (
      <div className="cap-nested">
        {!required && value === undefined ? (
          <button type="button" className="pill" onClick={() => change(initialValues(s, root))}>
            {t('cap.set')}
          </button>
        ) : (
          <>
            <Fields
              schema={s}
              root={root}
              values={record(value)}
              change={change}
              depth={depth + 1}
            />
            {!required && (
              <button type="button" onClick={() => change(undefined)}>
                {t('cap.remove')}
              </button>
            )}
          </>
        )}
      </div>
    );
  } else if (depth < 8 && type === 'array' && s.items && !Array.isArray(s.items)) {
    const items = Array.isArray(value) ? value : [],
      item = resolveField(s.items, root);
    control = (
      <div className="cap-nested">
        {items.map((v, i) => (
          <div className="cap-array-row" key={i}>
            <Field
              label={String(i + 1)}
              schema={item}
              root={root}
              required
              value={v}
              depth={depth + 1}
              change={(x) => change(items.map((old, j) => (j === i ? (x ?? '') : old)))}
            />
            <button
              type="button"
              className="pill"
              onClick={() => {
                const next = items.filter((_, j) => j !== i);
                change(next.length || required ? next : undefined);
              }}
            >
              {t('cap.remove')}
            </button>
          </div>
        ))}
        <button
          className="pill"
          type="button"
          disabled={s.maxItems !== undefined && items.length >= s.maxItems}
          onClick={() =>
            change([
              ...items,
              item.default ?? (item.type === 'object' ? initialValues(item, root) : ''),
            ])
          }
        >
          {t('cap.addValue')}
        </button>
      </div>
    );
  } else {
    control = <p className="cap-hint">{t('cap.unsupported')}</p>;
  }
  return (
    <div className="cap-field">
      <label htmlFor={id}>
        {name} {required && <small>{t('cap.required')}</small>}
      </label>
      {control}
      {s.description && <p id={id + '-hint'}>{s.description}</p>}
    </div>
  );
}
export function EventForm({
  id,
  event,
  app,
  back,
  done,
}: {
  id: string;
  event: ChannelCapability;
  app: string;
  back: () => void;
  done: () => void;
}) {
  const schema: Schema = event.parameters ?? {};
  const [values, setValues] = useState<Values>(() => initialValues(schema, schema));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function submit() {
    if (busy) return;
    setError('');
    try {
      const result = new Validator(schema).validate(values);
      if (!result.valid) {
        const issue =
          result.errors
            .slice()
            .reverse()
            .find((e) => e.instanceLocation !== '#') ?? result.errors[0];
        const field = issue?.instanceLocation
          .split('/')
          .slice(1)
          .map((x) => readableName(x))
          .join(' / ');
        setError(field ? t('cap.invalidField', { field }) : t('cap.invalid'));
        return;
      }
    } catch {
      setError(t('cap.unsupported'));
      return;
    }
    setBusy(true);
    try {
      await client.configureChannel(id, { action: 'subscribe', trigger: event.id, config: values });
      done();
    } catch {
      setError(t('cap.createFailed'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="cap-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="cap-scroll">
        <h2>{readableName(event.id, event.name, app)}</h2>
        <p className="cap-desc">{event.description.split(/\n\s*\n/)[0]}</p>
        <fieldset disabled={busy}>
          <Fields schema={schema} root={schema} values={values} change={setValues} />
          {!visibleFields(schema).length && <p className="cap-hint">{t('cap.noFields')}</p>}
        </fieldset>
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </div>
      <footer className="cap-actions">
        <button type="button" className="pill" disabled={busy} onClick={back}>
          {t('cap.backEvents')}
        </button>
        <button className="pill primary" disabled={busy}>
          {busy ? <LoadingLabel>{t('cap.creating')}</LoadingLabel> : t('cap.create')}
        </button>
      </footer>
    </form>
  );
}
