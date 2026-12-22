import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Editor } from '@tiptap/react';
import type { OpenGrammarIssue } from '../extensions/GrammarCheck';
import { addWordToDictionary, ignoreIssue, type GrammarFix } from '../lib/grammar/checker';

interface GrammarPopupProps {
  editor: Editor;
  open: OpenGrammarIssue;
  onClose: () => void;
}

function fixLabel(fix: GrammarFix, problem: string): string {
  if (fix.kind === 'remove' || !fix.text) return problem.trim() ? `Remove “${problem}”` : 'Remove space';
  if (fix.kind === 'insertAfter') return `Add “${fix.text}”`;
  return fix.text.trim() ? fix.text : 'Use one space';
}

/** Suggestions for one underlined mistake, shown just below it. */
export function GrammarPopup({ editor, open, onClose }: GrammarPopupProps) {
  const { issue, from, to } = open;
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const start = editor.view.coordsAtPos(from);
    const margin = 8;
    const below = start.bottom + 6;
    const fitsBelow = below + box.offsetHeight + margin <= window.innerHeight;
    setPosition({
      top: fitsBelow ? below : Math.max(margin, start.top - box.offsetHeight - 6),
      left: Math.max(margin, Math.min(start.left, window.innerWidth - box.offsetWidth - margin)),
    });
  }, [editor, from, open]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
      }
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('resize', onClose);
    editor.on('update', onClose);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('resize', onClose);
      editor.off('update', onClose);
    };
  }, [editor, onClose]);

  const applyFix = (fix: GrammarFix) => {
    const { tr } = editor.state;
    if (fix.kind === 'insertAfter') tr.insertText(fix.text, to);
    else if (fix.kind === 'remove' || !fix.text) tr.delete(from, to);
    else tr.insertText(fix.text, from, to);
    editor.view.dispatch(tr);
    editor.view.focus();
    onClose();
  };

  const row = 'w-full text-left px-3 py-1.5 text-sm rounded hover:bg-[#2a2a2a] transition-colors';

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={`${issue.title} suggestion`}
      data-grammar-popup
      // Keep the cursor in the note.
      onMouseDown={(e) => e.preventDefault()}
      className="fixed z-[80] w-72 p-1.5 rounded-lg border border-[#2a2a2a] bg-[#1a1a1a] shadow-2xl"
      style={{ top: position?.top ?? 0, left: position?.left ?? 0, visibility: position ? 'visible' : 'hidden' }}
    >
      <div className="px-3 pt-1.5 pb-2">
        <div className="text-xs font-semibold" style={{ color: issue.isSpelling ? '#f87171' : '#60a5fa' }}>
          {issue.title}
        </div>
        <p className="mt-1 text-xs leading-relaxed text-[#a5a5a5] break-words">{issue.message}</p>
      </div>
      {issue.fixes.map((fix, i) => (
        <button key={i} type="button" className={`${row} font-medium text-[#e5e5e5] break-words`} onClick={() => applyFix(fix)}>
          {fixLabel(fix, issue.text)}
        </button>
      ))}
      <div className="mt-1 pt-1 border-t border-[#2a2a2a]">
        {issue.isSpelling && (
          <button
            type="button"
            className={`${row} text-[#a5a5a5]`}
            onClick={() => {
              addWordToDictionary(issue.text);
              onClose();
            }}
          >
            Add to dictionary
          </button>
        )}
        <button
          type="button"
          className={`${row} text-[#a5a5a5]`}
          onClick={() => {
            ignoreIssue(issue);
            onClose();
          }}
        >
          Ignore
        </button>
      </div>
    </div>,
    document.body,
  );
}
