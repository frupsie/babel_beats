import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LANG_CODES, languageInfo, type LangCode } from './data/languages';
import { AboutDialog } from './components/AboutDialog';
import { GuessBox } from './components/GuessBox';
import { Ladder } from './components/Ladder';
import { LanguagePicker } from './components/LanguagePicker';
import { PoolSwitch } from './components/PoolSwitch';
import { Reveal } from './components/Reveal';
import { Segmented } from './components/Segmented';
import { StatsDialog } from './components/StatsDialog';
import { Vinyl } from './components/Vinyl';
import { VolumeControl } from './components/VolumeControl';
import { VOICE } from './lib/voice';
import { engine } from './lib/engine';
import { cx, fmtSeconds, formatChartDate, langStyle } from './lib/format';
import {
  AUTOPLAY_AFTER_SKIP_MS,
  DIFFICULTIES,
  ERAS,
  FULL_PREVIEW_SECONDS,
  applyGuess,
  currentClip,
  eraCounts,
  giveUp,
  ladderFor,
  languageCounts,
  newRound,
  poolFor,
  skipGain,
  type GuessEntry,
  type RoundState,
} from './lib/game';
import { resolveTrack } from './lib/itunes';
import { isCorrectTitle } from './lib/match';
import { pickNext, poolSongs as poolSongsIn } from './lib/pools';
import { ageInDays } from './lib/sgNow';
import { INDEX, POOLS, SG_SNAPSHOT } from './lib/songData';
import { PartyView } from './party/PartyView';
import { roomFromUrl } from './party/useParty';
import {
  emptyStats,
  loadAudioPrefs,
  loadSettings,
  loadStats,
  recordResult,
  saveAudioPrefs,
  saveSettings,
  saveStats,
} from './lib/storage';
import { gainFor } from './lib/volume';
import type { Difficulty, Era, Pool, Settings, Song, Stats } from './types';

// The song lists (see lib/songData.ts and lib/pools.ts).
// "Popular" (this week's Singapore chart): the snapshot is written by scripts/snapshot-sg.mjs, which npm runs before `dev` and `build`
// whenever the file is 7+ days old. It is a static file because Apple's chart feed can't be read from a browser.
// "My playlists": your Spotify playlists, resolved to songs Apple can preview by scripts/build-playlists.mjs.
const { catalog: CATALOG, sg: SG, mine: MINE, playlists: PLAYLISTS } = POOLS;
const SG_CHART_DATE = formatChartDate(SG_SNAPSHOT.chartUpdated);
const SG_STALE = SG.pool.length > 0 && ageInDays(SG_SNAPSHOT.fetchedAt) > 10;

/** The songs a round can draw from for each list. */
const poolSongs = (pool: Pool): readonly Song[] => poolSongsIn(POOLS, pool);

/** How many different songs to try before giving up when previews fail to load. */
const MAX_LOAD_TRIES = 4;

type Phase = 'loading' | 'ready' | 'empty' | 'error';

/** "5 tries left", "1 try left". */
function triesLeft(n: number): string {
  return `${n} ${n === 1 ? 'try' : 'tries'} left`;
}

/** Filter that roughens edges so stamps and the wordmark look printed rather than typeset. */
function InkFilter() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" focusable="false">
      <filter id="ink-rough" x="-5%" y="-5%" width="110%" height="110%">
        <feTurbulence type="fractalNoise" baseFrequency="0.04" numOctaves="2" seed="7" result="noise" />
        <feDisplacementMap in="SourceGraphic" in2="noise" scale="3" xChannelSelector="R" yChannelSelector="G" />
      </filter>
    </svg>
  );
}

export default function App() {
  const [settings, setSettings] = useState<Settings>(() => {
    const saved = loadSettings();
    // A saved "My playlists" choice is no use if the playlist data is missing (say, the file was reset).
    return saved.pool === 'mine' && MINE.pool.length === 0 ? { ...saved, pool: 'mix' } : saved;
  });
  const [stats, setStats] = useState<Stats>(loadStats);
  const [audio, setAudio] = useState(loadAudioPrefs);
  const [phase, setPhase] = useState<Phase>('loading');
  const [round, setRound] = useState<RoundState | null>(null);
  const [art, setArt] = useState<string | null>(null);
  const [playing, setPlaying] = useState<{ id: number; seconds: number } | null>(null);
  /** How much of the next song has downloaded (0–1) while a round loads. */
  const [loadProgress, setLoadProgress] = useState<number | null>(null);
  /** Whether the current song has been heard at all (until then the status line says "Tap to play"). */
  const [heard, setHeard] = useState(false);
  /** The longer clip after a skip is about to start by itself; pressing the record meanwhile would play it twice. */
  const [autoPending, setAutoPending] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  // "Play with friends": a party room instead of the solo game. A shared room link (?room=CODE) opens it directly.
  const [mode, setMode] = useState<'solo' | 'party'>(() => (roomFromUrl() ? 'party' : 'solo'));

  const bufferRef = useRef<AudioBuffer | null>(null);
  const playedRef = useRef<Set<string>>(new Set());
  const loadTokenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const playIdRef = useRef(0);
  /** The longer clip waiting to play after a skip; any other action cancels it. */
  const autoplayRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statsDialogRef = useRef<HTMLDialogElement>(null);
  const aboutDialogRef = useRef<HTMLDialogElement>(null);
  /** Set by the party view while it is open: leaves the room (after asking, if in one) and returns to solo play. */
  const leavePartyRef = useRef<(() => void) | null>(null);

  // Songs per language in the list and era being played (a language with none can't be switched on), and songs per era for
  // the languages switched on (an era with none is greyed out). The chart ignores both filters.
  const counts = useMemo(
    () => languageCounts(poolSongs(settings.pool), settings.pool === 'sg-now' ? 'any' : settings.era),
    [settings.pool, settings.era],
  );
  const eraSongs = useMemo(() => eraCounts(poolSongs(settings.pool), settings.langs), [settings.pool, settings.langs]);
  const poolSize = useMemo(
    () => (settings.pool === 'sg-now' ? SG.pool.length : poolFor(poolSongs(settings.pool), settings).length),
    [settings],
  );

  // ---------------------------------------------------------------- playback
  const cancelAutoplay = () => {
    if (autoplayRef.current) clearTimeout(autoplayRef.current);
    autoplayRef.current = null;
    setAutoPending(false);
  };

  const playClip = useCallback((buffer: AudioBuffer, seconds: number) => {
    setHeard(true);
    const id = ++playIdRef.current;
    setPlaying({ id, seconds: Math.min(seconds, buffer.duration) });
    engine.play(buffer, seconds, () => setPlaying((p) => (p?.id === id ? null : p)));
  }, []);

  // ---------------------------------------------------------------- rounds
  /** `autoplay`: play the first clip once the song is ready (Next song); not after a settings change. */
  const startRound = useCallback(async (s: Settings, autoplay = false) => {
    const token = ++loadTokenRef.current;
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;

    if (autoplayRef.current) clearTimeout(autoplayRef.current);
    autoplayRef.current = null;
    setAutoPending(false);
    engine.stop();
    setPlaying(null);
    setPhase('loading');
    setLoadProgress(0);
    setRound(null);
    setArt(null);
    bufferRef.current = null;

    for (let attempt = 0; attempt < MAX_LOAD_TRIES; attempt++) {
      const song = pickNext(POOLS, s, playedRef.current);
      if (!song) {
        if (token === loadTokenRef.current) setPhase('empty');
        return;
      }
      playedRef.current.add(song.id);
      try {
        const track = await resolveTrack(song, abort.signal);
        if (token === loadTokenRef.current) setLoadProgress(0.1);
        const buffer = await engine.load(track.previewUrl, abort.signal, (done) => {
          if (token === loadTokenRef.current) setLoadProgress(0.1 + 0.9 * done);
        });
        if (token !== loadTokenRef.current) return;
        bufferRef.current = buffer;
        setArt(track.artworkUrl);
        const fresh = newRound(song, ladderFor(s.difficulty), s.pool);
        setRound(fresh);
        setPhase('ready');
        setLoadProgress(null);
        setHeard(false);
        // After "Next song" the first clip plays by itself once the song is ready (if the browser allows sound yet).
        // A new song from a settings change waits for a tap: the player is still choosing.
        if (autoplay && engine.ready) playClip(buffer, currentClip(fresh));
        return;
      } catch (err) {
        if (token !== loadTokenRef.current || abort.signal.aborted) return;
        console.warn(`Skipping "${song.title}": preview could not be loaded`, err);
      }
    }
    if (token === loadTokenRef.current) setPhase('error');
  }, [playClip]);

  // A new round starts on mount and whenever the list, language, difficulty or era changes.
  useEffect(() => {
    void startRound(settings);
  }, [settings, startRound]);

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  // Volume is deliberately separate from `settings`: it must never start a new round.
  useEffect(() => {
    engine.setVolume(gainFor(audio));
    saveAudioPrefs(audio);
  }, [audio]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      if (autoplayRef.current) clearTimeout(autoplayRef.current);
      engine.stop();
    },
    [],
  );

  const togglePlay = () => {
    const buffer = bufferRef.current;
    if (!round || !buffer || autoPending) return;
    cancelAutoplay();
    if (playing) {
      engine.stop();
      setPlaying(null);
      return;
    }
    playClip(buffer, round.status === 'playing' ? currentClip(round) : FULL_PREVIEW_SECONDS);
  };

  // ---------------------------------------------------------------- guessing
  // Solo rounds and party rounds both end up here. The ref keeps two results in quick succession from overwriting each other.
  const statsRef = useRef(stats);
  const addResult = useCallback((lang: LangCode | null, won: boolean) => {
    const updated = recordResult(statsRef.current, lang, won);
    statsRef.current = updated;
    setStats(updated);
    saveStats(updated);
  }, []);

  const conclude = (next: RoundState) => {
    if (next.status === 'playing') return;
    // Chart songs have no curated language, so they only count toward the totals and the streak.
    addResult(next.pool === 'sg-now' ? null : next.song.lang, next.status === 'won');
  };

  const commit = (current: RoundState, entry: GuessEntry) => {
    cancelAutoplay();
    engine.stop();
    setPlaying(null);
    const next = applyGuess(current, entry);
    setRound(next);
    conclude(next);

    // A skip is a request to hear more: the longer clip follows by itself after a short pause, which leaves time to
    // skip again or give up instead.
    const buffer = bufferRef.current;
    if (entry.kind === 'skip' && next.status === 'playing' && buffer) {
      setAutoPending(true);
      autoplayRef.current = setTimeout(() => {
        autoplayRef.current = null;
        setAutoPending(false);
        playClip(buffer, currentClip(next));
      }, AUTOPLAY_AFTER_SKIP_MS);
    }

    const left = next.ladder.length - next.guesses.length;
    if (next.status === 'won') setAnnouncement('Correct!');
    else if (next.status === 'lost') setAnnouncement(`Out of tries. It was ${next.song.title} by ${next.song.artist}.`);
    else if (entry.kind === 'skip') setAnnouncement(`Skipped. The clip is now ${fmtSeconds(currentClip(next))} long. ${left} tries left.`);
    else setAnnouncement(`Not that one. The clip is now ${fmtSeconds(currentClip(next))} long. ${left} tries left.`);
  };

  const guess = (song: Song | null, typed: string): boolean => {
    if (!round || round.status !== 'playing') return false;
    if (song?.id === round.song.id || (typed !== '' && isCorrectTitle(typed, round.song))) {
      commit(round, { kind: 'right', text: typed || round.song.title });
      return true;
    }
    if (!song) return false;
    commit(round, { kind: 'wrong', song, text: song.title });
    return true;
  };

  const skip = () => {
    if (round?.status === 'playing') commit(round, { kind: 'skip' });
  };

  const giveUpRound = () => {
    if (round?.status !== 'playing') return;
    cancelAutoplay();
    engine.stop();
    setPlaying(null);
    const next = giveUp(round);
    setRound(next);
    conclude(next);
    setAnnouncement(`Given up. It was ${next.song.title} by ${next.song.artist}.`);
  };

  // ---------------------------------------------------------------- settings
  const setLangs = (langs: LangCode[]) => setSettings((s) => ({ ...s, langs }));
  const setDifficulty = (difficulty: Difficulty) => setSettings((s) => ({ ...s, difficulty }));
  const setEra = (era: Era) => setSettings((s) => ({ ...s, era }));
  const setPool = (pool: Pool) =>
    setSettings((s) => {
      if (pool !== 'mine') return { ...s, pool };
      // Coming from a list with other languages: make sure a language that has songs here is switched on.
      const have = LANG_CODES.filter((code) => MINE.pool.some((song) => song.lang === code));
      return { ...s, pool, langs: s.langs.some((code) => have.includes(code)) ? s.langs : have };
    });

  /** The title is the way home: out of a party room back to the solo game, or back to the top of the page. */
  const goHome = () => {
    if (mode === 'party') {
      if (leavePartyRef.current) leavePartyRef.current();
      else setMode('solo');
      return;
    }
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' });
  };

  // ---------------------------------------------------------------- derived view state
  const sgMode = settings.pool === 'sg-now';
  const finished = round !== null && round.status !== 'playing';
  const clip = round ? currentClip(round) : 0;
  const ladder = ladderFor(settings.difficulty);
  // After a skip, the record says "Loading" for the second before the longer clip starts by itself.
  const vinylLabel = phase === 'loading' ? 'Tuning' : autoPending ? 'Loading' : finished ? `${FULL_PREVIEW_SECONDS}s` : fmtSeconds(clip);
  const vinylAria = phase === 'loading'
    ? 'Loading the song'
    : autoPending
    ? 'Loading the next clip'
    : finished
      ? playing ? 'Stop the preview' : 'Play the 30 second preview'
      : playing ? 'Stop the clip' : `Play a ${fmtSeconds(clip)} clip`;
  // The language hint only makes sense for the curated mix; a chart song's language isn't known.
  const showHint = round?.status === 'playing' && round.pool !== 'sg-now' && settings.langs.length > 1 && round.guesses.length >= 2;
  const difficultyNote = ladder.map((n) => fmtSeconds(n)).join(' → ');

  return (
    <div className="app">
      <InkFilter />

      <header className="masthead">
        <h1 className="wordmark">
          <button type="button" className="wordmark__home" aria-label="Babel Beats, back to the home page" onClick={goHome}>
            <span className="wordmark__line" data-text="Babel" aria-hidden="true">
              Babel
            </span>
            <span className="wordmark__line wordmark__line--b" data-text="Beats" aria-hidden="true">
              Beats
            </span>
          </button>
        </h1>
        {/* The title in the three languages of the game; it sits beside the lettering, not above it. */}
        <p className="masthead__tagline">
          <span>Guess the song</span>
          <i aria-hidden="true">/</i>
          <span lang="zh-Hant">猜歌</span>
          <i aria-hidden="true">/</i>
          <span lang="ja">イントロクイズ</span>
        </p>
        <div className="masthead__actions">
          {mode === 'solo' && (
            <button
              type="button"
              className="btn btn--small btn--primary"
              onClick={() => {
                engine.stop();
                setPlaying(null);
                setMode('party');
              }}
            >
              Play with friends
            </button>
          )}
          <span className="chip" title="Songs guessed in a row">
            <svg className="chip__icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M12 3c1.3 3.2 5.2 5.2 5.2 9.6a5.2 5.2 0 0 1-10.4 0c0-1.9.8-3.2 1.7-4.3.5 1.4 1.1 2 1.9 2.3C10.2 8 10.7 5.4 12 3z" />
            </svg>
            <span className="chip__word">Streak</span>
            <b>{stats.streak}</b>
          </span>
          <button type="button" className="btn btn--small" onClick={() => statsDialogRef.current?.showModal()}>
            Stats
          </button>
        </div>
      </header>

      {mode === 'party' ? (
        <PartyView
          soloSettings={settings}
          audio={audio}
          onAudioChange={setAudio}
          onExit={() => setMode('solo')}
          onResult={addResult}
          leaveRef={leavePartyRef}
        />
      ) : (
        <main className="board">
          {/* On phones the two halves of the setup sit either side of the game: languages, game, then the rest. */}
          <section className="setup" aria-label="Game setup">
            <div className="setup__langs">
              <PoolSwitch
                pool={settings.pool}
                onChange={setPool}
                mixCount={CATALOG.length}
                mineCount={MINE.pool.length}
                sgCount={SG.pool.length}
                chartDate={SG_CHART_DATE}
              />

              <h2 className="kicker">
                <span className="kicker__n">01</span>Pick your tongues
              </h2>
              <LanguagePicker selected={settings.langs} counts={counts} onChange={setLangs} disabled={sgMode} />
              <p className="note">
                {sgMode ? (
                  <>
                    Popular right now: this week’s Apple Music Singapore top {poolSize}. Chart songs mix languages and eras, so the language and
                    era filters are off.
                    {SG_STALE &&
                      (import.meta.env.DEV
                        ? ' This snapshot is over 10 days old: restart npm run dev to refresh it.'
                        : ` This is the chart from ${SG_CHART_DATE}; a newer one is on its way.`)}
                  </>
                ) : settings.pool === 'mine' ? (
                  <>
                    Songs from your Spotify playlists ({PLAYLISTS.map((l) => l.name).join(', ')}), drawn evenly from each language you
                    switch on. {poolSize} in play right now.
                  </>
                ) : (
                  <>Songs are drawn evenly from every language you switch on. {poolSize} in play right now.</>
                )}
              </p>
            </div>

            <div className="setup__rest">
              <Segmented
                name="difficulty"
                number="02"
                legend="How much do you get"
                value={settings.difficulty}
                options={DIFFICULTIES.map((d) => ({ id: d.id, label: d.label }))}
                onChange={setDifficulty}
              />
              <p className="note note--mono">{difficultyNote}</p>

              <Segmented
                name="era"
                number="03"
                legend="Era"
                value={settings.era}
                options={ERAS.map((e) => ({
                  id: e.id,
                  label: e.label,
                  title: e.title,
                  count: sgMode ? undefined : eraSongs[e.id],
                  disabled: !sgMode && eraSongs[e.id] === 0 && e.id !== settings.era,
                }))}
                onChange={setEra}
                disabled={sgMode}
              />

            </div>
          </section>

          <section className="stage" aria-label="Game">
            {phase === 'empty' && sgMode && (
              <div className="notice">
                <h2>No chart yet</h2>
                <p>
                  The Popular list hasn’t been downloaded. Run <code>npm run snapshot:sg</code>, or switch back to All Time.
                </p>
                <button type="button" className="btn btn--primary" onClick={() => setPool('mix')}>
                  Back to All Time
                </button>
              </div>
            )}

            {phase === 'empty' && !sgMode && (
              <div className="notice">
                <h2>{VOICE.nothingToPlay}</h2>
                <p>
                  There are no {ERAS.find((e) => e.id === settings.era)?.label} songs in the languages you picked. Try another era or switch on
                  more languages.
                </p>
                <button type="button" className="btn btn--primary" onClick={() => setEra('any')}>
                  Any era
                </button>
              </div>
            )}

            {phase === 'error' && (
              <div className="notice">
                <h2>{VOICE.previewFailed}</h2>
                <p>Song previews come from Apple’s servers. Check your connection and try again.</p>
                <button type="button" className="btn btn--primary" onClick={() => void startRound(settings)}>
                  Try again
                </button>
              </div>
            )}

            {(phase === 'loading' || phase === 'ready') && (
              <div className="play">
                <Vinyl
                  loading={phase === 'loading' || autoPending}
                  playing={playing}
                  label={vinylLabel}
                  ariaLabel={vinylAria}
                  art={finished ? art : null}
                  disabled={phase !== 'ready' || autoPending}
                  onToggle={togglePlay}
                  progress={loadProgress}
                />
                <div className="play__side">

                  <div className="deck">
                    <p className="tries" aria-hidden="true">
                      {phase === 'loading'
                        ? VOICE.loadingSong
                        : round && !finished
                          ? round.guesses.length === 0 && !heard
                            ? 'Tap to play'
                            : triesLeft(round.ladder.length - round.guesses.length)
                          : finished
                            ? 'Round over'
                            : ''}
                    </p>
                    <VolumeControl prefs={audio} onChange={setAudio} />
                  </div>

                  {round ? (
                    <Ladder round={round} />
                  ) : (
                    <ol className="ladder is-skeleton" aria-hidden="true">
                      {ladder.map((n, i) => (
                        <li key={i} className="ladder__cell is-future">
                          <span className="ladder__time">{fmtSeconds(n)}</span>
                        </li>
                      ))}
                    </ol>
                  )}

                  {finished && round ? (
                    <Reveal
                      round={round}
                      art={art}
                      rank={round.pool === 'sg-now' ? SG.rank.get(round.song.id) : undefined}
                      playingFull={playing !== null}
                      onPlayFull={togglePlay}
                      onNext={() => void startRound(settings, true)}
                    />
                  ) : (
                    <>
                      {showHint && round && (
                        <div className="hint" style={langStyle(round.song.lang)}>
                          {round.hint ? (
                            <p>
                              Hint: it’s a{' '}
                              <span className="tag">
                                <span lang={languageInfo(round.song.lang).htmlLang}>{languageInfo(round.song.lang).glyph}</span>{' '}
                                {languageInfo(round.song.lang).name}
                              </span>{' '}
                              song.
                            </p>
                          ) : (
                            <button type="button" className="linkish" onClick={() => setRound({ ...round, hint: true })}>
                              Stuck? Reveal the language
                            </button>
                          )}
                        </div>
                      )}
                      <GuessBox
                        index={INDEX}
                        disabled={phase !== 'ready' || !round}
                        skipGain={round ? skipGain(round) : null}
                        onGuess={guess}
                        onSkip={skip}
                        onGiveUp={giveUpRound}
                      />
                    </>
                  )}
                </div>
              </div>
            )}
          </section>
        </main>
      )}

      <footer className="footer">
        <p className="footer__links">
          <button type="button" className="linkish" onClick={() => aboutDialogRef.current?.showModal()}>
            How to play &amp; about
          </button>
        </p>
        <p className="footer__copy">© {new Date().getFullYear()} Babel Beats. All rights reserved.</p>
      </footer>

      <AboutDialog dialogRef={aboutDialogRef} />

      <StatsDialog
        dialogRef={statsDialogRef}
        stats={stats}
        onReset={() => {
          const fresh = emptyStats();
          statsRef.current = fresh;
          setStats(fresh);
          saveStats(fresh);
        }}
      />
      <p className={cx('sr-only')} role="status" aria-live="polite">
        {announcement}
      </p>
    </div>
  );
}
