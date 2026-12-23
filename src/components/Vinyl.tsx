import type { CSSProperties } from 'react';
import { cx } from '../lib/format';

interface Props {
  loading: boolean;
  /** Set while audio is playing; `id` changes per play so the progress ring restarts. */
  playing: { id: number; seconds: number } | null;
  /** Text under the icon: clip length, "Tuning", ... */
  label: string;
  ariaLabel: string;
  /** Cover art shown on the record label once the song is revealed. */
  art?: string | null;
  disabled?: boolean;
  onToggle: () => void;
  /** While loading: how much of the song has downloaded (0–1), shown as the ring filling up. */
  progress?: number | null;
}

const PlayIcon = () => (
  <svg className="vinyl__icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M7 4.5v15L20 12z" fill="currentColor" />
  </svg>
);

const StopIcon = () => (
  <svg className="vinyl__icon" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" />
  </svg>
);

/**
 * The tonearm: parked beside the record, and lowered onto the grooves while a clip plays (the swing is in the CSS, keyed to
 * `.is-playing`). Drawn in the record's own 100-unit box with its pivot in the bottom-right corner, so it scales with it.
 */
function Tonearm() {
  return (
    <svg className="vinyl__arm" viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <g className="vinyl__swing">
        <path className="arm__tube-ink" d="M96 96 76 78" />
        <path className="arm__tube-fill" d="M96 96 76 78" />
        <path className="arm__head-ink" d="M76.5 78.4 67.5 70.4" />
        <path className="arm__head-fill" d="M76.5 78.4 67.5 70.4" />
      </g>
      <rect className="arm__base" x="91.2" y="91.2" width="9.6" height="9.6" rx="2.6" />
      <circle className="arm__pin" cx="96" cy="96" r="1.9" />
    </svg>
  );
}

/** The record: press the label to play. The ring around it fills in real time as the clip plays. */
export function Vinyl({ loading, playing, label, ariaLabel, art, disabled, onToggle, progress = null }: Props) {
  const showProgress = loading && progress !== null;
  return (
    <div className={cx('vinyl', playing && 'is-playing', loading && 'is-loading')}>
      <svg className="vinyl__ring" viewBox="0 0 100 100" aria-hidden="true">
        <circle className="vinyl__track" cx="50" cy="50" r="48" />
        {showProgress && (
          <circle className="vinyl__load" cx="50" cy="50" r="48" pathLength={1} style={{ strokeDashoffset: 1 - progress }} />
        )}
        {playing && (
          <circle
            key={playing.id}
            className="vinyl__progress"
            cx="50"
            cy="50"
            r="48"
            pathLength={1}
            style={{ animationDuration: `${playing.seconds}s` } as CSSProperties}
          />
        )}
      </svg>
      <div className="vinyl__disc" aria-hidden="true">
        <div className="vinyl__label" style={art ? { backgroundImage: `url("${art}")` } : undefined}>
          <i className="vinyl__notch" />
        </div>
      </div>
      <Tonearm />
      <button type="button" className={cx('vinyl__btn', art && 'has-art')} onClick={onToggle} disabled={disabled} aria-label={ariaLabel}>
        {playing ? <StopIcon /> : <PlayIcon />}
        <span className="vinyl__time">{showProgress ? `${Math.round(progress * 100)}%` : label}</span>
      </button>
    </div>
  );
}
