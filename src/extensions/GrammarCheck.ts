import { Extension } from '@tiptap/core';
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import {
  checkText,
  getCachedIssues,
  isGrammarCheckEnabled,
  makeIssueFilter,
  type GrammarIssue,
} from '../lib/grammar/checker';

type GrammarState = {
  /** True once the checker has loaded and is marking this note. */
  active: boolean;
  /** True from a keystroke until the cursor is moved some other way. */
  typing: boolean;
  marks: DecorationSet;
};

export type OpenGrammarIssue = { issue: GrammarIssue; from: number; to: number };

const CHECK_DELAY_MS = 500;
const MAX_MARKS = 1000;
/** Stands in for images, formulas and anything else that isn't text. */
const OBJECT = '\ufffc';

export const grammarCheckKey = new PluginKey<GrammarState>('grammarCheck');

export const isGrammarCheckActive = (state: EditorState) => grammarCheckKey.getState(state)?.active ?? false;

type Block = { text: string; start: number; node: PMNode };

/** Every paragraph, heading, list item etc. with its text. Offsets in the text match document positions. */
function textBlocks(doc: PMNode): Block[] {
  const blocks: Block[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (!node.type.spec.code) {
      const text = node.textBetween(0, node.content.size, undefined, (leaf) =>
        leaf.type.name === 'hardBreak' ? '\n' : OBJECT.repeat(leaf.nodeSize),
      );
      if (/\p{L}/u.test(text) && text.length === node.content.size) blocks.push({ text, start: pos + 1, node });
    }
    return false;
  });
  return blocks;
}

function overlapsCode(block: Block, issue: GrammarIssue): boolean {
  let found = false;
  block.node.nodesBetween(issue.start, Math.max(issue.end, issue.start + 1), (node) => {
    if (node.marks.some((mark) => mark.type.spec.code)) found = true;
  });
  return found;
}

function buildMarks(doc: PMNode, previous: DecorationSet): DecorationSet {
  const keep = makeIssueFilter();
  const marks: Decoration[] = [];
  for (const block of textBlocks(doc)) {
    if (marks.length >= MAX_MARKS) break;
    const issues = getCachedIssues(block.text);
    if (!issues) {
      // Changed since it was sent for checking: leave its underlines until the next result.
      marks.push(...previous.find(block.start, block.start + block.text.length));
      continue;
    }
    for (const issue of issues) {
      if (issue.text.includes(OBJECT) || !keep(issue) || overlapsCode(block, issue)) continue;
      marks.push(
        Decoration.inline(
          block.start + issue.start,
          block.start + issue.end,
          { class: `grammar-issue ${issue.isSpelling ? 'grammar-issue-spelling' : 'grammar-issue-grammar'}` },
          { issue },
        ),
      );
    }
  }
  return DecorationSet.create(doc, marks);
}

function issueAt(state: EditorState, pos: number): OpenGrammarIssue | null {
  const mark = grammarCheckKey.getState(state)?.marks.find(pos, pos)[0];
  const issue = mark?.spec.issue as GrammarIssue | undefined;
  if (!mark || !issue) return null;
  // The text may have been edited in the moment before it is checked again.
  if (state.doc.textBetween(mark.from, mark.to, undefined, OBJECT) !== issue.text) return null;
  return { issue, from: mark.from, to: mark.to };
}

class GrammarCheckView {
  private view: EditorView;
  private timer: number | undefined;
  private running = false;
  private destroyed = false;

  constructor(view: EditorView) {
    this.view = view;
    window.addEventListener('pluginSettingsChanged', this.schedule);
    window.addEventListener('grammarListsChanged', this.refresh);
    this.schedule();
  }

  update(_view: EditorView, previous: EditorState) {
    if (!previous.doc.eq(this.view.state.doc)) this.schedule();
  }

  destroy() {
    this.destroyed = true;
    window.clearTimeout(this.timer);
    window.removeEventListener('pluginSettingsChanged', this.schedule);
    window.removeEventListener('grammarListsChanged', this.refresh);
  }

  private schedule = () => {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.check(), CHECK_DELAY_MS);
  };

  private setState(next: Partial<GrammarState>) {
    this.view.dispatch(this.view.state.tr.setMeta(grammarCheckKey, next).setMeta('addToHistory', false));
  }

  private refresh = () => {
    const current = grammarCheckKey.getState(this.view.state);
    if (this.destroyed || !current?.active) return;
    this.setState({ marks: buildMarks(this.view.state.doc, current.marks) });
  };

  private async check() {
    if (this.destroyed || this.running) return;
    if (!isGrammarCheckEnabled()) {
      if (isGrammarCheckActive(this.view.state)) this.setState({ active: false, marks: DecorationSet.empty });
      return;
    }

    this.running = true;
    const checkedDoc = this.view.state.doc;
    try {
      // Checks run in a worker; one paragraph at a time keeps the queue short.
      for (const { text } of textBlocks(checkedDoc)) {
        await checkText(text);
        if (this.destroyed) return;
      }
      // Typing in some languages uses a composition window, which a redraw would break.
      if (!this.view.composing && isGrammarCheckEnabled()) {
        const previous = grammarCheckKey.getState(this.view.state)?.marks ?? DecorationSet.empty;
        this.setState({ active: true, marks: buildMarks(this.view.state.doc, previous) });
      }
    } catch (error) {
      console.error('Grammar check failed:', error);
      return;
    } finally {
      this.running = false;
    }
    if (this.view.composing || !checkedDoc.eq(this.view.state.doc) || !isGrammarCheckEnabled()) this.schedule();
  }
}

/** Underlines spelling and grammar mistakes in the whole note; clicking one reports it through `onOpen`. */
export const GrammarCheck = Extension.create<{ onOpen: (open: OpenGrammarIssue) => void }>({
  name: 'grammarCheck',

  addOptions() {
    return { onOpen: () => {} };
  },

  addProseMirrorPlugins() {
    const { onOpen } = this.options;
    const openAt = (view: EditorView, target: EventTarget | null, pos: number) => {
      if (!view.editable || !(target instanceof HTMLElement) || !target.closest('.grammar-issue')) return false;
      const open = issueAt(view.state, pos);
      if (open) onOpen(open);
      return !!open;
    };

    return [
      new Plugin<GrammarState>({
        key: grammarCheckKey,
        state: {
          init: () => ({ active: false, typing: false, marks: DecorationSet.empty }),
          apply(tr, value) {
            const next = tr.getMeta(grammarCheckKey) as Partial<GrammarState> | undefined;
            if (next) return { ...value, ...next };
            if (tr.docChanged) return { ...value, typing: true, marks: value.marks.map(tr.mapping, tr.doc) };
            if (tr.selectionSet && value.typing) return { ...value, typing: false };
            return value;
          },
        },
        view: (view) => new GrammarCheckView(view),
        props: {
          decorations(state) {
            const value = grammarCheckKey.getState(state);
            if (!value) return null;
            // Don't flag a word while it is still being typed.
            const { empty, head } = state.selection;
            if (!value.typing || !empty) return value.marks;
            const current = value.marks.find(head, head).filter((mark) => mark.to === head);
            return current.length ? value.marks.remove(current) : value.marks;
          },
          handleClick(view, pos, event) {
            if (event.button === 0 && !event.metaKey && !event.ctrlKey) openAt(view, event.target, pos);
            return false;
          },
          handleDOMEvents: {
            contextmenu(view, event) {
              const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
              if (pos === undefined || !openAt(view, event.target, pos)) return false;
              event.preventDefault();
              return true;
            },
          },
        },
      }),
    ];
  },
});
