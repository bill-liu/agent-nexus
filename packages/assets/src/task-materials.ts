import { statSync } from 'node:fs';
import { policyLocations, type AssetBinding, type AssetVersion } from './registry';

export interface TaskMaterials {
  required: { assetId: string; version: number; reason: string }[];
  topics?: string[];
  processingLocation?: string;
}

export interface BoundMaterial {
  binding: AssetBinding;
  metadata: AssetVersion;
  selectionReason?: string;
  matchedPhrase?: string;
}

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim();
}

function containsPhrase(text: string, phrase: string): boolean {
  if (!phrase) return false;
  // Latin identifiers have word boundaries. CJK titles can appear inside an unspaced request.
  const word = /[a-z0-9_]/;
  let index = text.indexOf(phrase);
  while (index !== -1) {
    const preceding = text[index - 1] ?? '';
    const following = text[index + phrase.length] ?? '';
    if (
      !(word.test(phrase[0]) && word.test(preceding)) &&
      !(word.test(phrase[phrase.length - 1]) && word.test(following))
    )
      return true;
    index = text.indexOf(phrase, index + 1);
  }
  return false;
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const genericWords = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'task',
  'this',
  'that',
  'guide',
  '文档',
  '规范',
  '要求',
  '说明',
  '规则',
  '任务',
  '功能',
  '参考',
  '资料',
  '根据',
  '需要',
  '进行',
]);

function topicWords(text: string): Set<string> {
  const words = new Set<string>();
  let previousHan = '';
  for (const part of segmenter.segment(text)) {
    const token = part.segment;
    if (part.isWordLike && token.length >= 2 && !genericWords.has(token)) words.add(token);
    // Some ICU dictionaries segment compounds such as 时区 into individual Han characters.
    const singleHan = /^\p{Script=Han}$/u.test(token);
    if (singleHan && previousHan && !genericWords.has(previousHan + token)) words.add(previousHan + token);
    previousHan = singleHan ? token : '';
  }
  return words;
}

function requiredReferences(policy: TaskMaterials): Map<string, TaskMaterials['required'][number]> {
  if (!policy || !Array.isArray(policy.required)) throw new Error('INVALID_TASK_MATERIALS');
  const required = new Map<string, TaskMaterials['required'][number]>();
  for (const ref of policy.required) {
    if (
      !ref ||
      typeof ref.assetId !== 'string' ||
      !ref.assetId.trim() ||
      !Number.isSafeInteger(ref.version) ||
      ref.version < 1 ||
      typeof ref.reason !== 'string' ||
      !ref.reason.trim() ||
      required.has(ref.assetId)
    ) {
      throw new Error('INVALID_TASK_MATERIALS');
    }
    required.set(ref.assetId, ref);
  }
  return required;
}

/** Candidates have already been restricted to the Bot/project binding and enabled Skill set. */
export function selectTaskMaterials(
  candidates: BoundMaterial[],
  policy: TaskMaterials,
  query: string | undefined,
  locations: string[],
  maxBytes: number,
): BoundMaterial[] {
  const required = requiredReferences(policy);
  if (
    policy.topics !== undefined &&
    (!Array.isArray(policy.topics) || policy.topics.some((value) => typeof value !== 'string'))
  )
    throw new Error('INVALID_TASK_MATERIALS');
  const topics = [...new Set([...(policy.topics ?? []), query ?? ''].map(normalize).filter(Boolean))];
  if (policy.processingLocation !== undefined && !locations.includes(policy.processingLocation)) {
    throw new Error('DATA_POLICY_DENIED');
  }
  const wordsByTopic = topics.map(topicWords);
  const selected: BoundMaterial[] = [];
  const optional: { rank: number; strength: number; material: BoundMaterial }[] = [];

  for (const material of candidates) {
    const { binding, metadata } = material;
    const explicit = required.get(binding.assetId);
    if (explicit && explicit.version !== binding.version) throw new Error('ASSET_ACCESS_DENIED');
    if (explicit || metadata.kind === 'rule') {
      selected.push({ ...material, selectionReason: explicit?.reason ?? 'applicable-rule' });
      required.delete(binding.assetId);
      continue;
    }
    const fields = [metadata.title, binding.assetId].map(normalize).filter(Boolean);
    const titleWords = topicWords(normalize(metadata.title));
    for (const [rank, topic] of topics.entries()) {
      const matched = fields.find((field) => containsPhrase(topic, field) || containsPhrase(field, topic));
      const words = [...titleWords].filter((word) => wordsByTopic[rank].has(word));
      if (!matched && !words.length) continue;
      const matchedPhrase = matched ? (containsPhrase(topic, matched) ? matched : topic) : words.join(' ');
      optional.push({
        rank,
        strength: matched ? Number.MAX_SAFE_INTEGER : words.length,
        material: { ...material, selectionReason: 'topic-match', matchedPhrase },
      });
      break;
    }
  }
  if (required.size) throw new Error('ASSET_ACCESS_DENIED');

  let allowed = locations;
  let remaining = maxBytes;
  // Inspect sizes locally before reading bodies; required references have first claim on the budget.
  const fit = (material: BoundMaterial, mandatory: boolean): boolean => {
    const nextLocations = allowed.filter((location) => policyLocations(material.metadata.policy).includes(location));
    if (
      !nextLocations.length ||
      (policy.processingLocation !== undefined && !nextLocations.includes(policy.processingLocation))
    ) {
      if (mandatory) throw new Error('DATA_POLICY_DENIED');
      return false;
    }
    const bytes = statSync(material.metadata.contentPath).size;
    if (bytes > remaining) {
      if (mandatory) throw new Error('CONTEXT_BUDGET_EXCEEDED');
      return false;
    }
    allowed = nextLocations;
    remaining -= bytes;
    return true;
  };
  for (const material of selected) fit(material, true);
  // Candidate order is the stable asset-ID order from the scoped binding registry.
  optional.sort((a, b) => a.rank - b.rank || b.strength - a.strength);
  for (const { material } of optional) {
    if (fit(material, false)) selected.push(material);
  }
  return selected;
}
