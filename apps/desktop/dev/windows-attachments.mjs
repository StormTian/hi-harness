import {
  canonicalWorkspaceRoot,
  createPrivateFile,
  installPrivateDirectory,
  prepareAgentWorkspace,
  readWorkspaceBytes,
  resolveWorkspaceFile,
} from '@hi-harness/fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const limit = 20 * 1024 * 1024;
const invalid = () => Object.assign(new Error('invalid_attachment'), { status: 400 });

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  return null;
}

function validName(name) {
  return (
    name &&
    name.length <= 255 &&
    !/[<>:"/\\|?*\u0000-\u001f\u007f]/.test(name) &&
    !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
  );
}

export async function windowsAttachment(
  request,
  url,
  workspace,
  checkIdentity,
  roots = [workspace],
) {
  if (url.pathname === '/hh-attachments/import') {
    const name = url.searchParams.get('name');
    if (!validName(name) || request.headers['content-type'] !== 'application/octet-stream')
      throw invalid();
    let size = 0;
    const chunks = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error('attachment_too_large'), { status: 413 });
      chunks.push(chunk);
    }
    return saveAttachment(Buffer.concat(chunks, size), name, workspace, checkIdentity);
  }
  const filename = url.searchParams.get('path');
  if (!filename || !path.isAbsolute(filename) || filename.length > 8192) throw invalid();
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(filename)) throw invalid();
  const root = roots.find((candidate) => {
    const relative = path.relative(candidate, filename);
    return !path.isAbsolute(relative) && relative.split(path.sep).every(validName);
  });
  if (!root) throw invalid();
  const relative = path.relative(root, filename);
  if (url.pathname === '/windows-host/file') return resolveWorkspaceFile(root, relative);
  const adding = url.pathname === '/hh-attachments/add';
  if (!adding && url.searchParams.get('message') !== 'true') {
    const parts = path.relative(workspace, filename).split(path.sep);
    if (
      parts.length !== 3 ||
      parts[0] !== '.hh-attachments' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(parts[1])
    )
      throw invalid();
  }
  const bytes = Buffer.from(await readWorkspaceBytes(root, relative, limit));
  checkIdentity();
  if (adding)
    return [await saveAttachment(bytes, path.basename(filename), workspace, checkIdentity)];
  const mime = imageType(bytes);
  if (!mime) throw invalid();
  return 'data:' + mime + ';base64,' + bytes.toString('base64');
}

async function saveAttachment(bytes, name, workspace, checkIdentity) {
  checkIdentity();
  await prepareAgentWorkspace(workspace);
  const root = await canonicalWorkspaceRoot(workspace);
  const directory = path.join(root, '.hh-attachments');
  await prepareAgentWorkspace(directory);
  if ((await canonicalWorkspaceRoot(directory)) !== directory) throw invalid();
  const id = randomUUID();
  // Packaged Windows apps can resolve LocalAppData to a much longer physical path.
  await installPrivateDirectory(
    path.toNamespacedPath(path.join(directory, id)),
    async (payload) => {
      const file = await createPrivateFile(path.join(payload, name));
      try {
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
      checkIdentity();
    },
  );
  return {
    path: path.join(workspace, '.hh-attachments', id, name).split(path.sep).join('/'),
    name,
    kind: imageType(bytes) ? 'image' : 'file',
  };
}
