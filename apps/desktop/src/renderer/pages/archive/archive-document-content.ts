const managedBlock = /<!-- hh-memory:start -->[\s\S]*?<!-- hh-memory:end -->/;

function removeProfileScaffold(text: string, template: string) {
  const [title, ...templateLines] = template.trim().split(/\r?\n/);
  const [firstLine, ...lines] = text.trimStart().split(/\r?\n/);
  if (firstLine !== title) return text;

  // Keep custom Markdown and fields with a value. Only remove exact lines from the seed.
  const emptyFields = new Set(templateLines.filter((line) => /^(?:> |- )/.test(line)));
  const emptyHeadings = new Set(templateLines.filter((line) => line.startsWith('## ')));
  return lines
    .filter((line) => !emptyFields.has(line.trimEnd()))
    .join('\n')
    .split(/(?=^#{1,6}\s)/m)
    .filter((section) => !emptyHeadings.has(section.trim()))
    .join('')
    .trim();
}

export function archiveDocumentContent(file: 'agent' | 'user', text: string, userTemplate: string) {
  const managed = file === 'user' ? text.match(managedBlock)?.[0] : undefined;
  const rawManual = managed ? text.replace(managed, '').trimEnd() : text;
  const manual = file === 'user' ? removeProfileScaffold(rawManual, userTemplate) : rawManual;
  const prose = manual.replace(/^\s*# [^\n]+(?:\n|$)/, '');
  const preferences = managed
    ?.replace(/<!-- hh-memory:(?:start|end) -->/g, '')
    .replace(/[ \t]*\[偏好 Wiki\]\(<[^>]*>\)/g, '')
    .trim();
  const readable = [preferences, prose.trim()].filter(Boolean).join('\n\n');
  const summary = readable
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !/^#{1,6}\s/.test(line))
    ?.replace(/^(?:[-*+]|>)\s+/, '');
  const preview =
    file === 'user' && preferences
      ? summary?.replace(/^\*\*(.+?)\*\*：/, '$1：').replace(/（\[详情\]\(<[^>]*>\)）$/, '')
      : summary;
  return { readable, summary: preview, manual, managed, preferences };
}
