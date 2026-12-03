import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Eye, EyeOff } from 'lucide-react';
import { Amount } from '../../components/Amount';

/** How long the eye must be held to reveal the balance. */
const HOLD_MS = 2000;
/** The balance hides itself again after this long. */
const AUTO_HIDE_MS = 15000;

const RING_R = 18;
const RING_C = 2 * Math.PI * RING_R;

/**
 * "Saldo conti" card on Home. The balance is always hidden when the page opens (privacy when
 * showing the app to others): hold the eye for 2 seconds to reveal it; tap again, wait
 * `AUTO_HIDE_MS` or leave the app to hide it.
 */
export function BalanceCard({ cents }: { cents: number | undefined }) {
  const [visible, setVisible] = useState(false);
  const [holding, setHolding] = useState(false);
  const holdTimer = useRef<number | undefined>(undefined);

  const cancelHold = useCallback(() => {
    window.clearTimeout(holdTimer.current);
    holdTimer.current = undefined;
    setHolding(false);
  }, []);

  const startHold = useCallback(() => {
    if (visible || holdTimer.current !== undefined) return;
    setHolding(true);
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = undefined;
      setHolding(false);
      setVisible(true);
      navigator.vibrate?.(15);
    }, HOLD_MS);
  }, [visible]);

  // Auto-hide after a while.
  useEffect(() => {
    if (!visible) return;
    const t = window.setTimeout(() => setVisible(false), AUTO_HIDE_MS);
    return () => window.clearTimeout(t);
  }, [visible]);

  // Hide as soon as the app goes to the background; clear any pending hold on unmount.
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) {
        cancelHold();
        setVisible(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearTimeout(holdTimer.current);
    };
  }, [cancelHold]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (e.repeat) return;
    if (visible) setVisible(false);
    else startHold();
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (e.key === ' ' || e.key === 'Enter') cancelHold();
  };

  const Icon = visible ? EyeOff : Eye;

  return (
    <div className="flex items-stretch rounded-2xl bg-surface">
      <Link
        to="/altro/conti"
        className="flex min-h-11 flex-1 items-center gap-3 rounded-2xl p-4 hover:bg-surface-2"
      >
        <span className="flex flex-1 flex-col">
          <span className="text-xs text-muted">Saldo conti</span>
          <span className="text-2xl font-semibold" aria-live="polite">
            {!visible ? (
              <span className="tabular-nums tracking-widest text-muted">
                <span aria-hidden="true">••••• €</span>
                <span className="sr-only">nascosto</span>
              </span>
            ) : cents !== undefined ? (
              <Amount cents={cents} />
            ) : (
              '…'
            )}
          </span>
        </span>
        <ChevronRight size={18} className="text-muted" aria-hidden="true" />
      </Link>

      <button
        type="button"
        aria-label={visible ? 'Nascondi saldo' : 'Mostra saldo (tieni premuto 2 secondi)'}
        title={visible ? 'Nascondi saldo' : 'Tieni premuto per mostrare il saldo'}
        className="relative flex min-h-11 w-16 shrink-0 touch-none select-none items-center justify-center rounded-2xl text-muted hover:bg-surface-2 [-webkit-touch-callout:none]"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          if (visible) setVisible(false);
          else startHold();
        }}
        onPointerUp={cancelHold}
        onPointerLeave={cancelHold}
        onPointerCancel={cancelHold}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBlur={cancelHold}
        onContextMenu={(e) => e.preventDefault()}
      >
        <svg
          width="44"
          height="44"
          viewBox="0 0 44 44"
          className="pointer-events-none absolute -rotate-90"
          aria-hidden="true"
        >
          <circle
            cx="22"
            cy="22"
            r={RING_R}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            className="text-accent"
            strokeDasharray={RING_C}
            strokeDashoffset={holding ? 0 : RING_C}
            style={{
              transition: holding ? `stroke-dashoffset ${HOLD_MS}ms linear` : 'none',
              opacity: holding ? 1 : 0,
            }}
          />
        </svg>
        <Icon size={22} aria-hidden="true" />
      </button>
    </div>
  );
}
