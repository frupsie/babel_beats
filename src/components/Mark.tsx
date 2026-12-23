export type MarkKind = 'skip' | 'wrong' | 'right';

/** Drawn marks for an attempt (skipped, wrong, right): one stroke weight everywhere, instead of whatever font supplies "✕". */
export function Mark({ kind }: { kind: MarkKind }) {
  return (
    <svg className={`mark mark--${kind}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {kind === 'skip' && <path d="M5 6.5l5.5 5.5L5 17.5M13.5 6.5l5.5 5.5-5.5 5.5" />}
      {kind === 'wrong' && <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />}
      {kind === 'right' && <path d="M5 12.8l4.6 4.6L19 7.2" />}
    </svg>
  );
}
