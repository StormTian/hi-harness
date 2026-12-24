import type { MemoryCandidate, MemoryDocument, MemorySource } from './generation-api.js';

// Only the conversation host can attest to an unquoted, direct request.
export function forgetSubject(source: MemorySource): string | undefined {
  if (source.origin !== 'session' || source.role !== 'user' || !source.preferenceEligible) return;
  const text = source.text.trim();
  const match =
    /^(?:(?:请|麻烦)?(?:帮我)?(?:忘掉|忘记|遗忘|不要再记住|别再记住|删除(?:关于)?|撤回)|(?:please\s+)?(?:forget|delete)\s+)(.+)$/iu.exec(
      text,
    );
  if (!match || /[？?]$/u.test(text)) return;
  // Generic file/task deletion and withdrawal are not memory management commands.
  if (
    /^(?:(?:请|麻烦)?(?:帮我)?(?:删除|撤回)|(?:please\s+)?delete\s)/iu.test(text) &&
    !/(?:记忆|偏好|档案|画像|memory|preference|profile)/iu.test(text)
  )
    return;
  return normalize(match[1]!) || undefined;
}

function normalize(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/[。.!！]+$/u, '')
    .replace(/^(?:that\s+|(?:the|my) (?:preference|detail|fact) (?:about|that|for) |关于)/u, '')
    .replace(
      /(?:\s+from (?:your )?memory|这件事|这条记忆|(?:的|这个|这项)(?:偏好|习惯|记忆))$/u,
      '',
    )
    .replace(/^(?:我|用户)(?=喜欢|偏好|习惯|爱好|希望|要求)/u, '')
    .replace(/^[“"「]|[”"」]$/gu, '')
    .trim();
}

type SubjectRecord = Pick<MemoryCandidate, 'title' | 'content' | 'evidence'>;
function matches(record: SubjectRecord, subject: string) {
  return [record.title, record.content, ...record.evidence.map((e) => e.quote)].some(
    (value) => normalize(value) === subject,
  );
}

// A paraphrase may share only a specific noun with the user's original words.
// Restrict this fallback to a model-selected record and the request's longest term.
function groundedTarget(doc: MemoryDocument, subject: string) {
  const fields = [doc.title, doc.content, ...doc.evidence.map((e) => e.quote)];
  if (subject.length >= 3 && fields.some((value) => normalize(value).includes(subject)))
    return true;
  const terms = subject.match(/[a-z]{6,}/g) ?? [];
  const longest = terms.sort((a, b) => b.length - a.length)[0]?.replace(/s$/, '');
  if (
    !longest ||
    /^(?:preference|personal|information|specific|detail|memory|previously|remember)$/.test(longest)
  )
    return false;
  return doc.evidence.some(
    (e) =>
      doc.sources.some((s) => s.sourceId === e.sourceId && s.role === 'user') &&
      e.quote
        .toLowerCase()
        .match(/[a-z]+/g)
        ?.some((word) => word.replace(/s$/, '') === longest),
  );
}

function inScope(doc: MemoryDocument, source: MemorySource) {
  return (
    doc.origin === 'memory-compress' &&
    (doc.applicability === 'user' ||
      doc.sources.some((old) =>
        doc.applicability === 'workspace' && old.goalId
          ? old.goalId === source.goalId
          : !!old.conversationId && old.conversationId === source.conversationId,
      )) &&
    !doc.sources.some((old) => Date.parse(old.sourceTime) > Date.parse(source.sourceTime))
  );
}

export function planForgetting(
  sources: MemorySource[],
  documents: MemoryDocument[],
  suggested: ReadonlyMap<string, Set<string>>,
  visibleIds: ReadonlySet<string> | undefined,
) {
  const requests = sources.flatMap((source) => {
    const subject = forgetSubject(source);
    return subject ? [{ source, subject }] : [];
  });
  const forgottenIds = new Set<string>();
  const excluded = new Set<string>();
  for (const { source, subject } of requests) {
    excluded.add(source.sourceId);
    const targets = suggested.get(source.sourceId);
    const exact: MemoryDocument[] = [];
    const selected: MemoryDocument[] = [];
    for (const doc of documents) {
      if (!inScope(doc, source)) continue;
      if (matches(doc, subject)) exact.push(doc);
      else if (targets?.has(doc.memoryId) && groundedTarget(doc, subject)) selected.push(doc);
    }
    // Only a direct selection can disambiguate the matches shown to the organizer.
    const narrow = exact.some((doc) => visibleIds?.has(doc.memoryId) && targets?.has(doc.memoryId));
    for (const doc of exact) {
      if (!narrow || !visibleIds?.has(doc.memoryId) || targets?.has(doc.memoryId))
        selected.push(doc);
    }
    for (const doc of selected) {
      forgottenIds.add(doc.memoryId);
      for (const old of doc.sources) excluded.add(old.sourceId);
    }
  }
  // An acknowledgement can repeat the very detail the user asked us to forget.
  const replying = new Set<string>();
  const requestIds = new Set(requests.map((r) => r.source.sourceId));
  for (const source of sources) {
    if (!source.conversationId) continue;
    if (source.role === 'user') {
      if (requestIds.has(source.sourceId)) replying.add(source.conversationId);
      else replying.delete(source.conversationId);
    } else if (source.role === 'assistant' && replying.has(source.conversationId)) {
      excluded.add(source.sourceId);
    }
  }
  function suppress(candidate: MemoryCandidate) {
    if (!requests.length) return false;
    if (candidate.evidence.some((e) => excluded.has(e.sourceId))) return true;
    return requests.some(
      ({ source, subject }) =>
        matches(candidate, subject) &&
        !candidate.evidence.some((e) =>
          sources.some(
            (s) =>
              s.sourceId === e.sourceId && Date.parse(s.sourceTime) > Date.parse(source.sourceTime),
          ),
        ),
    );
  }
  return { forgottenIds, excluded, suppress };
}
