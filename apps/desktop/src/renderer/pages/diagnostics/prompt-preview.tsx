import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { TextArea } from '@heroui/react/textarea';
import type { PromptCapture } from '@hi-harness/contracts';
import { desktopLanguage, t } from '../../i18n/locale.js';
import type {
  PromptTokenEstimate,
  PromptTokenFields,
  PromptTokenResponse,
} from './prompt-token-estimate.js';

let tokenWorker: Worker | undefined;
let tokenRequestId = 0;
let tokenWorkerUnavailable = false;

function usePromptTokenEstimate(fields: PromptTokenFields) {
  const [result, setResult] = useState<PromptTokenEstimate | null>();
  useEffect(() => {
    let active = true;
    const finish = (estimate: PromptTokenEstimate | null) => {
      if (active) setResult(estimate);
    };
    const fallback = () => {
      // Some installed WebKit versions cannot start a worker on the bundled hh: origin.
      void import('./prompt-token-estimate.js')
        .then(({ estimatePromptTokens }) => (active ? estimatePromptTokens(fields) : null))
        .then(finish, () => finish(null));
    };
    let worker: Worker | undefined;
    if (!tokenWorkerUnavailable) {
      try {
        if (!tokenWorker) {
          const created = new Worker(new URL('./prompt-tokens.worker.ts', import.meta.url), {
            type: 'module',
          });
          created.addEventListener(
            'error',
            (event) => {
              event.preventDefault();
              created.terminate();
              tokenWorker = undefined;
              tokenWorkerUnavailable = true;
            },
            { once: true },
          );
          tokenWorker = created;
        }
        worker = tokenWorker;
      } catch {
        tokenWorkerUnavailable = true;
      }
    }
    if (worker) {
      const id = ++tokenRequestId;
      const onMessage = ({ data }: MessageEvent<PromptTokenResponse>) => {
        if (data.id === id) finish(data.estimate);
      };
      const onError = () => fallback();
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      worker.postMessage({ id, fields });
      return () => {
        active = false;
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
      };
    }
    fallback();
    return () => {
      active = false;
    };
  }, [fields]);
  return result;
}

const formatted = (value: number) => value.toLocaleString(desktopLanguage());
const estimateLabel = (value: number) => '≈ ' + formatted(value) + ' Token';

const structuredFields = new Set([
  'messages',
  'input',
  'contents',
  'tools',
  'tool_choice',
  'toolConfig',
  'configuredToolNames',
  'response_format',
  'questions',
  'state',
]);

function parseField(name: string, value: string, serialized: boolean): unknown {
  if (!serialized && (!structuredFields.has(name) || !/^[\[{]/.test(value.trimStart())))
    return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function parseModelOutput(text: string): unknown {
  const fenced = /^\s*```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n\s*```\s*$/i.exec(text);
  return parseField('modelOutput', fenced?.[1] ?? text, true);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function fieldLabel(name: string) {
  switch (name) {
    case 'instructions':
      return t('desktop.developerTools.promptInstructions');
    case 'criteria':
      return t('desktop.developerTools.promptCriteria');
    case 'questions':
      return t('desktop.developerTools.decisionQuestions');
    case 'content':
      return t('desktop.developerTools.contents');
    default:
      return name;
  }
}

function Disclosure({
  label,
  initiallyOpen = false,
  tokens,
  children,
}: {
  label: ReactNode;
  initiallyOpen?: boolean;
  tokens?: number | undefined;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      className="developer-prompt-block"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {label}
        {tokens !== undefined && (
          <span className="developer-token-badge">{estimateLabel(tokens)}</span>
        )}
      </summary>
      {open && <div className="developer-prompt-block-body">{children}</div>}
    </details>
  );
}

function arrayItemLabel(value: Record<string, unknown>, index: number) {
  const name = record(value.function)?.name ?? value.name ?? value.role ?? value.type;
  return typeof name === 'string' ? `${index + 1} · ${name}` : String(index + 1);
}

function PromptValue({
  value,
  name,
  itemTokens,
}: {
  value: unknown;
  name: string;
  itemTokens?: number[] | undefined;
}) {
  if (typeof value === 'string')
    return <div className="developer-prompt-text">{value || <code>""</code>}</div>;
  if (Array.isArray(value)) {
    if (!value.length) return <code>[]</code>;
    return (
      <ul className="developer-prompt-list">
        {value.map((item: unknown, index) => {
          const object = record(item);
          return (
            <li key={index}>
              {object ? (
                <Disclosure
                  label={arrayItemLabel(object, index)}
                  tokens={itemTokens?.[index]}
                  initiallyOpen={index === 0 && !['tools', 'configuredToolNames'].includes(name)}
                >
                  <PromptValue value={object} name={name} />
                </Disclosure>
              ) : (
                <>
                  {itemTokens?.[index] !== undefined && (
                    <span className="developer-token-badge">
                      {estimateLabel(itemTokens[index])}
                    </span>
                  )}
                  <PromptValue value={item} name={name} />
                </>
              )}
            </li>
          );
        })}
      </ul>
    );
  }
  const object = record(value);
  if (!object) return <code>{JSON.stringify(value)}</code>;
  const entries = Object.entries(object);
  if (!entries.length) return <code>{'{}'}</code>;
  if (name === 'questions') {
    return (
      <div className="developer-prompt-fields">
        {entries.map(([id, question], index) => {
          const kind = record(question)?.type;
          return (
            <Disclosure
              key={id}
              label={typeof kind === 'string' ? `${id} · ${kind}` : id}
              initiallyOpen={index === 0}
            >
              <PromptValue value={question} name={id} />
            </Disclosure>
          );
        })}
      </div>
    );
  }
  return (
    <dl className="developer-prompt-fields">
      {entries.map(([key, field]) => (
        <div key={key} className="developer-prompt-field">
          <dt>{fieldLabel(key)}</dt>
          <dd>
            {(record(field) || Array.isArray(field)) &&
            !['content', 'criteria', 'questions'].includes(key) &&
            !(name === 'modelOutput' && Array.isArray(field)) ? (
              <Disclosure label={t('desktop.developerTools.promptViewField', { field: key })}>
                <PromptValue value={field} name={key} />
              </Disclosure>
            ) : (
              <PromptValue value={field} name={key} />
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ModelReceiptBody({ prompt }: { prompt: PromptCapture }) {
  return (
    <div className="developer-prompt-selection">
      <PromptValue value={parseModelOutput(prompt.content.modelOutput ?? '')} name="modelOutput" />
    </div>
  );
}

export function PromptPreview({
  prompt,
  sectionLabel,
}: {
  prompt: PromptCapture;
  sectionLabel(name: string): string;
}) {
  const [view, setView] = useState<'structured' | 'breakdown' | 'output' | 'raw'>('structured');
  const [sectionName, setSectionName] = useState('');
  const outbound = prompt.source === 'provider_request';
  const modelOutput = prompt.content.modelOutput;
  const fields = useMemo(
    () =>
      Object.entries(prompt.content)
        .filter(([name]) => name !== 'modelOutput')
        .map(([name, value]) => [name, parseField(name, value, outbound)] as const),
    [prompt, outbound],
  );
  const estimate = usePromptTokenEstimate(fields);
  const sections = prompt.sections
    .filter(({ name }) => name !== 'modelOutput')
    .map((section) => ({ ...section, tokens: estimate?.[section.name]?.tokens }))
    .sort((a, b) =>
      estimate ? (b.tokens ?? 0) - (a.tokens ?? 0) || b.bytes - a.bytes : b.bytes - a.bytes,
    );
  const firstField = outbound
    ? fields.find(([name]) => ['messages', 'input', 'contents'].includes(name))?.[0]
    : fields.find(([name]) => name === 'response_format' || name === 'questions')?.[0];
  const active = sections.find((section) => section.name === sectionName) ?? sections[0];
  const unit = estimate ? 'tokens' : 'bytes';
  const total = sections.reduce((sum, section) => sum + (section[unit] ?? 0), 0);
  const raw = useMemo(
    () =>
      view === 'raw'
        ? JSON.stringify(
            outbound ? { ...Object.fromEntries(fields), modelOutput } : prompt.content,
            null,
            2,
          )
        : '',
    [fields, modelOutput, outbound, prompt.content, view],
  );
  return (
    <>
      <div className="developer-source-options" role="group" aria-label="Prompt">
        <button
          type="button"
          aria-pressed={view === 'structured'}
          onClick={() => setView('structured')}
        >
          {t('desktop.developerTools.promptStructured')}
        </button>
        <button
          type="button"
          aria-pressed={view === 'breakdown'}
          onClick={() => setView('breakdown')}
        >
          {t('desktop.developerTools.promptBreakdown')}
        </button>
        {modelOutput !== undefined && (
          <button type="button" aria-pressed={view === 'output'} onClick={() => setView('output')}>
            {t('desktop.developerTools.modelOutput')}
          </button>
        )}
        <button type="button" aria-pressed={view === 'raw'} onClick={() => setView('raw')}>
          {t('desktop.developerTools.requestContext')}
        </button>
      </div>
      {(view === 'structured' || view === 'breakdown') && (
        <p
          className="developer-note developer-token-scope"
          role="status"
          data-ui-tooltip={t('desktop.developerTools.promptTokenMethod')}
        >
          {estimate
            ? t('desktop.developerTools.promptTokenEstimate', { total: estimateLabel(total) })
            : t(
                estimate === null
                  ? 'desktop.developerTools.promptTokenUnavailable'
                  : 'desktop.developerTools.promptTokenCalculating',
              )}
        </p>
      )}
      {view === 'structured' && (
        <div className="developer-prompt-fields">
          {fields.map(([name, value]) => (
            <Disclosure
              key={name}
              label={sectionLabel(name)}
              tokens={estimate?.[name]?.tokens}
              initiallyOpen={name === (firstField ?? sections[0]?.name ?? fields[0]?.[0])}
            >
              <PromptValue value={value} name={name} itemTokens={estimate?.[name]?.items} />
            </Disclosure>
          ))}
        </div>
      )}
      {view === 'output' && modelOutput !== undefined && (
        <div className="developer-prompt-selection">
          <PromptValue value={parseModelOutput(modelOutput)} name="modelOutput" />
        </div>
      )}
      {view === 'raw' && (
        <TextArea
          variant="secondary"
          className="developer-raw-json"
          aria-label={t('desktop.developerTools.requestContext')}
          readOnly
          spellCheck={false}
          wrap="off"
          value={raw}
        />
      )}
      {view === 'breakdown' && active && (
        <>
          <div className="developer-prompt-caption">
            <strong>{t('desktop.developerTools.promptBreakdown')}</strong>
            <span>
              {t(
                estimate
                  ? 'desktop.developerTools.estimatedTokenColumn'
                  : 'desktop.developerTools.sizeInBytes',
              )}
            </span>
          </div>
          <div
            className="developer-prompt-sections"
            role="group"
            aria-label={t('desktop.developerTools.promptBreakdown')}
          >
            {sections.map((section) => (
              <button
                key={section.name}
                type="button"
                aria-pressed={section.name === active.name}
                onClick={() => setSectionName(section.name)}
              >
                <span>{sectionLabel(section.name)}</span>
                <span className="developer-size-bar" aria-hidden="true">
                  <span
                    style={{ width: (100 * (section[unit] ?? 0)) / Math.max(1, total) + '%' }}
                  />
                </span>
                <span className="developer-breakdown-size">
                  {section.tokens !== undefined && <b>{estimateLabel(section.tokens)}</b>}
                  <small>{formatted(section.bytes)} B</small>
                </span>
              </button>
            ))}
          </div>
          <div className="developer-prompt-selection" key={active.name}>
            <PromptValue
              value={fields.find(([name]) => name === active.name)?.[1]}
              name={active.name}
              itemTokens={estimate?.[active.name]?.items}
            />
          </div>
        </>
      )}
    </>
  );
}
