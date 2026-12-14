import { FeedbackToast } from '../../ui/result-toast.js';
import { desktopBridge, installedWindows, windowsRequest } from '../../host/desktop-bridge.js';
import { t } from '../../i18n/locale.js';
import { useEffect, useState } from 'react';
import type { DiagnosticUploadStatus } from '@hi-harness/contracts';
import { IconButton, Drawer } from '../../ui/components.js';
import { desktopIdentity } from '../../host/account-client.js';
import { client } from '../../host/chat-client.js';
import { UiSelect } from '../../ui/ui-select.js';
import { DateInput } from '../../ui/date-input.js';

const pad = (n: number) => String(n).padStart(2, '0');
const hours = Array.from({ length: 24 }, (_, n) => ({ value: pad(n), label: pad(n) }));
const minutes = Array.from({ length: 60 }, (_, n) => ({ value: pad(n), label: pad(n) }));

const localTime = (date: Date) => {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

function localIso(time: number) {
  const date = new Date(time);
  const offset = -date.getTimezoneOffset();
  return `${localTime(date)}:00${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function TimeField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onChange(value: string): void;
}) {
  const [date, time] = value.split('T');
  const [hour, minute] = time!.split(':');
  return (
    <fieldset className="diagnostics-time-field" disabled={disabled}>
      <legend>{label}</legend>
      <div className="diagnostics-time-controls">
        <DateInput
          aria-label={t('settings.diagnostics.date', { label: label })}
          required
          disabled={disabled}
          value={date ?? ''}
          onValueChange={(next) => onChange(`${next}T${time}`)}
        />
        <UiSelect
          label={t('settings.diagnostics.hour')}
          accessibleLabel={t('settings.diagnostics.hour24HourClock', { label: label })}
          value={hour!}
          options={hours}
          disabled={disabled}
          onChange={(hour) => onChange(`${date}T${hour}:${minute}`)}
        />
        <span className="diagnostics-time-colon" aria-hidden="true">
          :
        </span>
        <UiSelect
          label={t('settings.diagnostics.minute')}
          accessibleLabel={t('settings.diagnostics.minute2', { label: label })}
          value={minute!}
          options={minutes}
          disabled={disabled}
          onChange={(minute) => onChange(`${date}T${hour}:${minute}`)}
        />
      </div>
    </fieldset>
  );
}

export function DiagnosticsDialog({ onClose }: { onClose(): void }) {
  const [end] = useState(() => Math.ceil(Date.now() / 60000) * 60000);
  const [from, setFrom] = useState(() => localTime(new Date(end - 3600_000)));
  const [to, setTo] = useState(() => localTime(new Date(end)));
  const [submitting, setBusy] = useState(false);
  const [status, setStatus] = useState<DiagnosticUploadStatus>();
  const [refresh, setRefresh] = useState(0);
  const upload = status?.upload;
  const running = upload?.state === 'preparing' || upload?.state === 'uploading';
  const busy = submitting || running || !status;
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const current = await client.diagnosticUploadStatus();
        if (closed) return;
        setStatus(current);
        if (current.upload?.state === 'preparing' || current.upload?.state === 'uploading') {
          setFrom(localTime(new Date(current.upload.range.from)));
          setTo(localTime(new Date(current.upload.range.to)));
          timer = setTimeout(() => void read(), 1000);
        }
      } catch {
        if (!closed) setError(t('settings.diagnostics.couldNotLoadFeedbackStatus'));
      }
    }
    void read();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [refresh]);
  async function exportArchive(saveLocally = false) {
    const start = new Date(from).getTime(),
      stop = new Date(to).getTime();
    setError('');
    setSaved('');
    setWarnings([]);
    if (!Number.isFinite(start) || !Number.isFinite(stop) || start >= stop) {
      setError(t('settings.diagnostics.selectAValidStartAnd'));
      return;
    }
    setBusy(true);
    try {
      const input = { from: localIso(start), to: localIso(stop) };
      if (status?.available && !saveLocally) {
        const current = await client.uploadDiagnostics(input);
        setStatus({ available: true, upload: current });
        setRefresh((value) => value + 1);
        return;
      }
      const native = desktopBridge();
      if (native) {
        const result = (await native.postMessage({
          method: 'exportDiagnostics',
          identity: desktopIdentity(),
          ...input,
        })) as {
          cancelled: boolean;
          filename?: string;
          warnings?: string[];
          warningCodes?: string[];
        };
        if (!result.cancelled) {
          setSaved(result.filename ?? 'HH-diagnostics.zip');
          setWarnings(diagnosticWarnings(result));
        }
      } else if (installedWindows()) {
        const response = await windowsRequest(
          'exportDiagnostics',
          JSON.stringify({ identity: desktopIdentity(), ...input }),
        );
        if (response === null) throw new Error('invalid_response');
        const saved = JSON.parse(response) as {
          cancelled: boolean;
          filename?: string;
          warnings?: string[];
          warningCodes?: string[];
        };
        if (!saved.cancelled) {
          setSaved(saved.filename ?? 'HH-diagnostics.zip');
          setWarnings(diagnosticWarnings(saved));
        }
      } else {
        const result = await client.exportDiagnostics(input);
        const bytes = Uint8Array.from(atob(result.archiveBase64), (c) => c.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = result.filename;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setSaved(result.filename);
        setWarnings(diagnosticWarnings(result));
      }
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : String(failure);
      setError(diagnosticError(code));
      setRefresh((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Drawer
      title={t('settings.diagnostics.sendFeedback')}
      onClose={onClose}
      className="diagnostics-drawer"
    >
      <p>
        {status?.available
          ? t('settings.diagnostics.selectWhenTheIssueOccurred')
          : t('settings.diagnostics.selectWhenTheIssueOccurred2')}
      </p>
      <div
        className="diagnostics-presets"
        role="group"
        aria-label={t('settings.refinement.feedbackRange')}
      >
        {([1, 24] as const).map((hours) => (
          <button
            type="button"
            className="pill"
            disabled={busy}
            key={hours}
            onClick={() => {
              const now = Math.ceil(Date.now() / 60000) * 60000;
              setFrom(localTime(new Date(now - hours * 3600_000)));
              setTo(localTime(new Date(now)));
            }}
          >
            {t(hours === 1 ? 'settings.refinement.lastHour' : 'settings.refinement.lastDay')}
          </button>
        ))}
      </div>
      <form
        className="diagnostics-form"
        onSubmit={(event) => {
          event.preventDefault();
          void exportArchive();
        }}
      >
        <TimeField
          label={t('settings.diagnostics.startTime')}
          value={from}
          disabled={busy}
          onChange={setFrom}
        />
        <TimeField
          label={t('settings.diagnostics.endTime')}
          value={to}
          disabled={busy}
          onChange={setTo}
        />
        <p className="diagnostics-hint">{t('settings.diagnostics.timesUseThisDeviceS')}</p>
        <button className="pill primary" type="submit" disabled={busy}>
          {submitting
            ? t('settings.diagnostics.working')
            : running
              ? t('settings.diagnostics.workingInTheBackground')
              : status?.available
                ? t('settings.diagnostics.uploadFeedback')
                : t('settings.diagnostics.exportArchive')}
        </button>
        {installedWindows() && (
          <>
            {status?.available && (
              <button
                className="pill"
                type="button"
                disabled={busy}
                onClick={() => void exportArchive(true)}
              >
                {t('settings.diagnostics.exportArchive')}
              </button>
            )}
            <button
              className="pill"
              type="button"
              onClick={() =>
                void windowsRequest('openDiagnosticLogs', desktopIdentity() ?? undefined).catch(
                  () => setError(t('settings.diagnostics.couldNotOpenLogs')),
                )
              }
            >
              {t('settings.diagnostics.openLogs')}
            </button>
          </>
        )}
        {running && (
          <div className="diagnostics-progress" role="status">
            <span>
              {upload.state === 'preparing'
                ? t('settings.diagnostics.collectingAndCompressingLogs')
                : upload.uploadedBytes === upload.bytes
                  ? t('settings.diagnostics.confirmingUploadResult')
                  : t('settings.diagnostics.uploading', {
                      value: Math.floor((upload.uploadedBytes / upload.bytes) * 100),
                    })}
            </span>
            <progress
              aria-label={t('settings.diagnostics.feedbackUploadProgress')}
              max={upload.bytes || 1}
              value={upload.state === 'uploading' ? upload.uploadedBytes : undefined}
            />
            {upload.state === 'uploading' && (
              <span>
                {(upload.uploadedBytes / 1048576).toFixed(1)} /{' '}
                {(upload.bytes / 1048576).toFixed(1)} MB
              </span>
            )}
            <p className="diagnostics-hint">{t('settings.diagnostics.theTaskContinuesIfYou')}</p>
          </div>
        )}
        {upload?.state === 'succeeded' && (
          <FeedbackToast description={t('settings.diagnostics.feedbackId') + upload.id}>
            {t('settings.diagnostics.feedbackUploaded')}
          </FeedbackToast>
        )}
        {upload?.state === 'failed' && (
          <FeedbackToast
            tone="danger"
            description={t('settings.diagnostics.feedbackId') + upload.id}
          >
            {diagnosticError(upload.error ?? 'upload_failed')}
          </FeedbackToast>
        )}
        {error && (
          <>
            <FeedbackToast tone="danger">{error}</FeedbackToast>
            <IconButton
              icon="refresh"
              label={t('settings.diagnostics.refreshStatus')}
              onClick={() => {
                setError('');
                setRefresh((value) => value + 1);
              }}
            />
          </>
        )}
        {saved && (
          <FeedbackToast>
            {t('settings.diagnostics.exported')}
            {saved}
          </FeedbackToast>
        )}
        {(upload?.warnings.length || upload?.warningCodes?.length
          ? diagnosticWarnings(upload)
          : warnings
        ).map((warning) => (
          <FeedbackToast key={warning}>{warning}</FeedbackToast>
        ))}
      </form>
    </Drawer>
  );
}

function diagnosticWarnings(result: { warnings?: string[]; warningCodes?: string[] }) {
  if (!result.warningCodes) {
    return result.warnings?.length ? [t('settings.diagnostics.warningLegacy')] : [];
  }
  return result.warningCodes.map((code) => {
    switch (code) {
      case 'runtime_logs_unavailable':
        return t('settings.diagnostics.warningLogsUnavailable');
      case 'runtime_logs_missing_timestamps':
        return t('settings.diagnostics.warningLogsMissingTimestamps');
      default:
        return t('settings.diagnostics.warningLegacy');
    }
  });
}

function diagnosticError(code: string) {
  if (code === 'too_large') return t('settings.diagnostics.theArchiveExceeds200Mb');
  if (code === 'conflict') return t('settings.diagnostics.feedbackIsAlreadyBeingProcessed');
  if (['unauthenticated', 'identity_changed'].includes(code))
    return t('settings.diagnostics.yourAccountChangedOrYour');
  if (code === 'unknown_outcome') return t('settings.diagnostics.theUploadIsUnconfirmedShare');
  return t('settings.diagnostics.feedbackDidNotCompleteTry');
}
