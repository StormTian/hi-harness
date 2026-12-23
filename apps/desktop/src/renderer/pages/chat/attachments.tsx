import {
  desktopBridge,
  installedWindows,
  windowsHost,
  windowsRequest,
} from '../../host/desktop-bridge.js';
import { t } from '../../i18n/locale.js';
import { attachmentImage, ChatImage } from './chat-image.js';
import { desktopIdentity } from '../../host/account-client.js';

export interface Attachment {
  path: string;
  name: string;
  kind: 'file' | 'image';
}
export async function attachmentRequest<T>(
  method: string,
  input: Record<string, unknown> = {},
  expectedIdentity?: string | null,
): Promise<T> {
  const identity = expectedIdentity === undefined ? desktopIdentity() : expectedIdentity;
  if (installedWindows() && ['copyImage', 'openLocalFile', 'revealLocalFile'].includes(method)) {
    await windowsRequest('windowsFile', JSON.stringify({ ...input, method, identity }));
    return undefined as T;
  }
  if (
    windowsHost() &&
    method === 'addFileAttachment' &&
    typeof input.path === 'string' &&
    identity
  ) {
    const query = new URLSearchParams({ path: input.path });
    if (typeof input.conversationId === 'string') query.set('conversationId', input.conversationId);
    const response = await fetch('/hh-attachments/add?' + query, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hh-identity': identity },
      body: '{}',
    });
    if (!response.ok) throw new Error('file_unavailable');
    const result = (await response.json()) as T;
    if (identity !== desktopIdentity()) throw new Error('identity_changed');
    return result;
  }
  const bridge = desktopBridge();
  if (!bridge) throw new Error(t('desktop.attachments.nativeRequired'));
  return (await bridge.postMessage({
    method,
    ...input,
    identity,
  })) as T;
}
export function chooseChatFiles(): Promise<Attachment[]> {
  if (!windowsHost()) return attachmentRequest<Attachment[]>('chooseAttachments');
  const identity = desktopIdentity();
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.multiple = true;
  return new Promise((resolve, reject) => {
    picker.oncancel = () => resolve([]);
    picker.onchange = () =>
      uploadWindowsFiles(Array.from(picker.files ?? []), identity).then(resolve, reject);
    picker.showPicker();
  });
}

async function uploadWindowsFiles(files: File[], identity: string | null): Promise<Attachment[]> {
  if (!identity || identity !== desktopIdentity())
    throw new Error(t('desktop.chat.attachmentUnavailable'));
  if (files.length > 8) throw new Error(t('desktop.attachments.limit'));
  if (files.some((file) => file.size > 20 * 1024 * 1024))
    throw new Error(t('desktop.attachments.sizeLimit'));
  const saved: Attachment[] = [];
  for (const file of files) {
    const response = await fetch(
      '/hh-attachments/import?' + new URLSearchParams({ name: file.name }),
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-hh-identity': identity },
        body: file,
      },
    );
    if (!response.ok || identity !== desktopIdentity())
      throw new Error(t('desktop.chat.attachmentUnavailable'));
    saved.push((await response.json()) as Attachment);
  }
  return saved;
}

export { attachmentMarkdown } from '@hi-harness/contracts/chat-attachment';
export function attachmentSummary(text: string): string {
  return text.replace(
    /(!?)\[((?:\\.|[^\]\\])*)\]\(<((?:\/|[A-Za-z]:\/)[^>\r\n]+)>\)/g,
    (source, image, name, path) =>
      image || path.includes('/.hh-attachments/')
        ? `${image ? t('desktop.attachments.imageMarker') : t('desktop.attachments.fileMarker')} ${name.replace(/\\([\[\]\\])/g, '$1')}`
        : source,
  );
}

export async function savePastedFiles(files: File[], clipboard = false): Promise<Attachment[]> {
  const identity = desktopIdentity();
  if (windowsHost()) return uploadWindowsFiles(files, identity);
  if (files.length > 8) throw new Error(t('desktop.attachments.limit'));
  if (clipboard && files.length === 1) {
    const gif = await attachmentRequest<Attachment | null>('pasteGif', {}, identity);
    if (gif) return [gif];
  }
  // Read sequentially so multiple large clipboard images do not multiply peak memory.
  const result: Attachment[] = [];
  for (const file of files) {
    if (file.size > 20 * 1024 * 1024) throw new Error(t('desktop.attachments.sizeLimit'));
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]!);
      reader.onerror = () => reject(new Error(t('desktop.attachments.readFailed')));
      reader.readAsDataURL(file);
    });
    result.push(
      await attachmentRequest<Attachment>(
        'saveAttachment',
        {
          name: file.name || t('desktop.attachments.pastedImageName'),
          base64,
        },
        identity,
      ),
    );
  }
  return result;
}

export function AttachmentDrafts({
  attachments,
  attachmentBusy,
  disabled,
  onRemove,
}: {
  attachments: Attachment[];
  attachmentBusy: boolean;
  disabled?: boolean;
  onRemove(path: string): void;
}) {
  return (
    <>
      {attachments.length > 0 && (
        <div className="attachment-drafts">
          {attachments.map((file) => (
            <span className="attachment-draft" key={file.path}>
              {file.kind === 'image' ? (
                <ChatImage image={attachmentImage(file)} name={file.name} />
              ) : (
                <span>{file.name}</span>
              )}
              <button
                type="button"
                disabled={disabled}
                aria-label={t('desktop.chat.remove') + file.name}
                onClick={() => onRemove(file.path)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {attachmentBusy && <p role="status">{t('desktop.chat.attachingFiles')}</p>}
    </>
  );
}
