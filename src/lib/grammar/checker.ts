/**
 * Spelling and grammar checking with Harper (https://writewithharper.com).
 *
 * Harper runs on this device in a background worker: note text is never sent
 * anywhere, and checking can't hold up typing. It is only loaded once the
 * check is switched on, because its English dictionary is large.
 */
import type { Lint, WorkerLinter } from 'harper.js';
import { isDesktopApp, isIOSApp } from '../platform';
import { readPluginSetting } from '../../utils/pluginSettings';

export type GrammarFix = { kind: 'replace' | 'remove' | 'insertAfter'; text: string };

export type GrammarIssue = {
  /** Offsets into the checked text. */
  start: number;
  end: number;
  text: string;
  isSpelling: boolean;
  title: string;
  message: string;
  fixes: GrammarFix[];
};

export type EnglishVariant = 'american' | 'british' | 'australian' | 'canadian' | 'indian';

const ENABLED_KEY = 'grammarCheckEnabled';
const GRAMMAR_RULES_KEY = 'grammarRulesEnabled';
const VARIANT_KEY = 'grammarEnglish';
const WORDS_KEY = 'grammarWords';
const IGNORED_KEY = 'grammarIgnored';

/** Style preferences rather than mistakes; too noisy for notes. */
const RULES_OFF = [
  'AvoidCurses',
  'EllipsisLength',
  'ExpandMemoryShorthands',
  'ExpandMinimum',
  'ExpandTimeShorthands',
  'LongSentences',
  'OxfordComma',
  'SpelledNumbers',
  'UnclosedQuotes',
  'UseEllipsisCharacter',
];

/** On by default in the computer apps. Browsers and iPhone already have their own spellcheck. */
export function isGrammarCheckEnabled(): boolean {
  return readPluginSetting(ENABLED_KEY, isDesktopApp() && !isIOSApp());
}

/** Grammar suggestions on top of spelling. Off unless asked for. */
export function areGrammarRulesEnabled(): boolean {
  return readPluginSetting(GRAMMAR_RULES_KEY, false);
}

export function getEnglishVariant(): EnglishVariant {
  const saved = localStorage.getItem(VARIANT_KEY) as EnglishVariant | null;
  if (saved) return saved;
  switch (navigator.language) {
    case 'en-US':
      return 'american';
    case 'en-AU':
      return 'australian';
    case 'en-CA':
      return 'canadian';
    case 'en-IN':
      return 'indian';
    default:
      return 'british';
  }
}

export function setEnglishVariant(variant: EnglishVariant): void {
  localStorage.setItem(VARIANT_KEY, variant);
  window.dispatchEvent(new Event('pluginSettingsChanged'));
}

function readList(key: string): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function addToList(key: string, value: string) {
  const list = readList(key);
  if (!list.includes(value)) localStorage.setItem(key, JSON.stringify([...list, value]));
  window.dispatchEvent(new Event('grammarListsChanged'));
}

const issueKey = (issue: GrammarIssue) => `${issue.title}|${issue.text}|${issue.message}`;

/** "Bostrom's" and "Bostrom" are the same dictionary word. */
const dictionaryForm = (word: string) => word.toLowerCase().replace(/['’]s$/, '');

export const addWordToDictionary = (word: string) => addToList(WORDS_KEY, dictionaryForm(word));
export const ignoreIssue = (issue: GrammarIssue) => addToList(IGNORED_KEY, issueKey(issue));

/** Drops grammar unless it's switched on, and anything the user added to their dictionary or chose to ignore. */
export function makeIssueFilter(): (issue: GrammarIssue) => boolean {
  const grammar = areGrammarRulesEnabled();
  const words = new Set(readList(WORDS_KEY).map(dictionaryForm));
  const ignored = new Set(readList(IGNORED_KEY));
  return (issue) =>
    (issue.isSpelling ? !words.has(dictionaryForm(issue.text)) : grammar) && !ignored.has(issueKey(issue));
}

let linterPromise: Promise<WorkerLinter> | null = null;
let linterVariant: EnglishVariant | null = null;
let variantReady: Promise<void> | null = null;

/** Results by paragraph text, so only paragraphs that changed are checked again. */
const cache = new Map<string, GrammarIssue[]>();
const CACHE_LIMIT = 3000;

async function createLinter(): Promise<WorkerLinter> {
  const [{ WorkerLinter, createBinaryModuleFromUrl }, { default: wasmUrl }] = await Promise.all([
    import('harper.js'),
    // By path, because the package doesn't export this file by name.
    import('../../../node_modules/harper.js/dist/harper_wasm_bg.wasm?url'),
  ]);
  // Fetched here and handed over as a blob: the worker can't always load files
  // from the desktop app's own address.
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error(`Could not load the grammar checker (${response.status})`);
  const bytes = await response.arrayBuffer();
  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/wasm' }));

  const linter = new WorkerLinter({ binary: createBinaryModuleFromUrl(blobUrl, 'full') });
  await linter.setup();
  return linter;
}

async function applyVariant(linter: WorkerLinter, variant: EnglishVariant): Promise<void> {
  cache.clear();
  const { Dialect } = await import('harper.js');
  await linter.setDialect(
    {
      american: Dialect.American,
      british: Dialect.British,
      australian: Dialect.Australian,
      canadian: Dialect.Canadian,
      indian: Dialect.Indian,
    }[variant],
  );
  // Has to come after setDialect, which puts every rule back to its default.
  const config = await linter.getLintConfig();
  for (const rule of RULES_OFF) config[rule] = false;
  await linter.setLintConfig(config);
}

async function getLinter(): Promise<WorkerLinter> {
  linterPromise ??= createLinter().catch((error) => {
    linterPromise = null;
    throw error;
  });
  const linter = await linterPromise;
  const variant = getEnglishVariant();
  if (variant !== linterVariant) {
    linterVariant = variant;
    variantReady = applyVariant(linter, variant);
  }
  // In split view two notes check at once: neither may start before the rules are set.
  await variantReady;
  return linter;
}

/** The whitespace-separated chunk around a word, e.g. the full URL it sits in. */
function surroundingToken(text: string, start: number, end: number): string {
  const before = text.slice(0, start).match(/\S*$/)?.[0] ?? '';
  const after = text.slice(end).match(/^\S*/)?.[0] ?? '';
  return before + text.slice(start, end) + after;
}

function toIssue(text: string, lint: Lint): GrammarIssue | null {
  const { start, end } = lint.span();
  const kind = lint.lint_kind();
  const problem = text.slice(start, end);
  // "teh" and "alot" come back as other kinds, but they're spelling mistakes too.
  const isSpelling =
    kind === 'Spelling' || ((kind === 'Typo' || kind === 'BoundaryError') && /^\p{L}[\p{L}'’]*$/u.test(problem));

  if (isSpelling) {
    // Acronyms, links, emails, file names and codes aren't misspellings.
    if (/^[A-Z]{2,6}s?$/.test(problem)) return null;
    if (/[@/\\_\d]|\w\.\w/.test(surroundingToken(text, start, end))) return null;
  }
  // Bullet points and labels often start in lower case on purpose.
  if (kind === 'Capitalization' && !text.slice(0, start).trim() && !/[.!?]["'”’)]*\s*$/.test(text)) return null;

  const fixes = lint.suggestions().map((s): GrammarFix => {
    // 0 = replace, 1 = remove, 2 = insert after (Harper's SuggestionKind).
    const suggestion = Number(s.kind());
    return {
      kind: suggestion === 1 ? 'remove' : suggestion === 2 ? 'insertAfter' : 'replace',
      text: s.get_replacement_text(),
    };
  });

  return {
    start,
    end,
    text: problem,
    isSpelling,
    title: isSpelling ? 'Spelling' : lint.lint_kind_pretty(),
    message: lint.message().replace(/`([^`]*)`/g, '“$1”'),
    fixes: fixes.slice(0, 5),
  };
}

/**
 * A paragraph in another language would otherwise be underlined throughout.
 * Harper's own `isLikelyEnglish` isn't used because it also rejects English
 * with a few mistakes in it, which is exactly what needs checking.
 */
function looksForeign(text: string, unknownWords: number): boolean {
  const words = text.match(/\p{L}[\p{L}'’]*/gu)?.length ?? 0;
  return words >= 6 && unknownWords / words >= 0.5;
}

export const getCachedIssues = (text: string): GrammarIssue[] | undefined => cache.get(text);

export async function checkText(text: string): Promise<GrammarIssue[]> {
  const linter = await getLinter();
  const cached = cache.get(text);
  if (cached) return cached;

  const lints = await linter.lint(text, { language: 'plaintext' });
  const isForeign = looksForeign(text, lints.filter((lint) => lint.lint_kind() === 'Spelling').length);
  const issues = isForeign ? [] : lints.map((lint) => toIssue(text, lint)).filter((issue) => issue !== null);
  for (const lint of lints) lint.free();

  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(text, issues);
  return issues;
}
