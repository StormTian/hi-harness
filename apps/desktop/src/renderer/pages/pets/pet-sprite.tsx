import { PetGifFrame } from './pet-gif-frame.js';
import { petText } from './pet-text.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  PetMotionChoices,
  type PetSequence,
  type PetAction,
  type PetCatalogItem,
} from '@hi-harness/contracts';
import { petAssetURL } from './pet-client.js';
import { petPoseAt } from './pet-playback.js';

type Playback = {
  digest: string;
  choices: PetMotionChoices;
  action: PetAction;
  eventKey: string | number | undefined;
  clip: PetSequence;
  started: number;
  urgent: number;
  greeting: number;
  greetClip: PetSequence;
};
const hoverExitDelayMs = 250;
const continuousPlayback = new Map<string, Playback>();
function restorePlayback(key: string): Playback | null {
  const cached = continuousPlayback.get(key);
  if (cached) return cached;
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const value = JSON.parse(raw);
      if (
        typeof value.digest === 'string' &&
        Number.isFinite(value.started) &&
        Array.isArray(value.clip?.frames) &&
        Array.isArray(value.clip?.durationsMs)
      ) {
        const state = { ...value, choices: new PetMotionChoices() } as Playback;
        continuousPlayback.set(key, state);
        return state;
      }
    }
  } catch {
    /* Playback continuity is optional when storage is unavailable. */
  }
  return null;
}

export function PetFrame({
  item,
  frame,
  atlas,
  source,
  onError,
  onLoad,
}: {
  item: PetCatalogItem;
  frame: number;
  atlas?: string;
  source?: string | ((path: string) => string);
  onError?(): void;
  onLoad?(): void;
}) {
  const definition = item.definition!;
  const path = atlas ?? definition.atlas;
  const grid = definition.sheets?.find((g) => g.atlas === path) ?? definition;
  const url = useMemo(
    () =>
      typeof source === 'function'
        ? source(path)
        : source
          ? source.slice(0, -definition.atlas.length) + path
          : petAssetURL(item, path),
    [source, path, item, definition.atlas],
  );
  const standalone = path === definition.lookForward;
  const atlasImage = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { frameWidth, frameHeight } = definition;
  const paint = useCallback(() => {
    const image = atlasImage.current;
    const context = canvas.current?.getContext('2d');
    if (!context || !image?.complete || !image.naturalWidth) return;
    // Crop in source pixels before scaling or applying the avatar's drop shadow.
    const x = (frame % grid.columns) * frameWidth;
    const y = Math.floor(frame / grid.columns) * frameHeight;
    context.clearRect(0, 0, frameWidth, frameHeight);
    context.drawImage(image, x, y, frameWidth, frameHeight, 0, 0, frameWidth, frameHeight);
  }, [frame, frameWidth, frameHeight, grid.columns]);
  useLayoutEffect(paint, [paint, url]);
  return (
    <span
      className="pet-frame"
      role="img"
      aria-label={petText(item).name}
      style={
        {
          aspectRatio: `${definition.frameWidth} / ${definition.frameHeight}`,
          '--pet-aspect': definition.frameWidth / definition.frameHeight,
        } as CSSProperties
      }
    >
      {standalone ? (
        <img
          key={url}
          className="pet-forward-image"
          alt=""
          src={url}
          onError={onError}
          onLoad={onLoad}
        />
      ) : path.endsWith('.gif') ? (
        <PetGifFrame
          key={url}
          item={item}
          source={url}
          frame={frame}
          count={grid.columns}
          onError={onError}
          onLoad={onLoad}
        />
      ) : (
        <>
          <img
            key={url}
            ref={atlasImage}
            hidden
            alt=""
            src={url}
            onError={onError}
            onLoad={() => {
              paint();
              onLoad?.();
            }}
          />
          <canvas ref={canvas} width={frameWidth} height={frameHeight} aria-hidden="true" />
        </>
      )}
    </span>
  );
}

export function PetSprite({
  item,
  source,
  action = 'idle',
  greeting = 0,
  eventKey,
  continuityKey,
  direction,
  onError,
  onLoad,
}: {
  item: PetCatalogItem;
  source?: string | ((path: string) => string);
  action?: PetAction;
  greeting?: number;
  eventKey?: string | number | undefined;
  continuityKey?: string | undefined;
  direction?: number;
  onError?(): void;
  onLoad?(): void;
}) {
  const definition = item.definition!;
  const area = useRef<HTMLSpanElement>(null);
  const playback = useRef<Playback | null>(continuityKey ? restorePlayback(continuityKey) : null);
  const clock = () => (continuityKey ? Date.now() : performance.now());
  const [pose, setPose] = useState(() => {
    const state = playback.current;
    if (state?.digest === item.contentDigest && state.action === action) {
      return {
        frame: petPoseAt(state.clip, clock() - state.started).frame,
        atlas: state.clip.atlas ?? definition.atlas,
      };
    }
    return { frame: definition.posterFrame, atlas: definition.atlas };
  });
  const [look, setLook] = useState<number | 'forward'>();
  const pendingHoverExit = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelHoverExit = () => {
    clearTimeout(pendingHoverExit.current);
    pendingHoverExit.current = undefined;
  };

  const [visible, setVisible] = useState(false);
  const [reduced, setReduced] = useState(
    () => matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    let intersecting = false;
    const visibilityChanged = () => setVisible(intersecting && !document.hidden);
    const motionChanged = () => setReduced(motion.matches);
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = entry!.isIntersecting;
      visibilityChanged();
    });
    observer.observe(area.current!);
    motion.addEventListener('change', motionChanged);
    document.addEventListener('visibilitychange', visibilityChanged);
    motionChanged();
    return () => {
      clearTimeout(pendingHoverExit.current);
      observer.disconnect();
      motion.removeEventListener('change', motionChanged);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, []);
  const [clicked, setClicked] = useState(() => playback.current?.greeting ?? 0);
  const requested = Math.max(clicked, greeting);
  const gaze = direction ?? look;
  const forward = definition.lookForward;
  const gazeAtlas = gaze === 'forward' && typeof forward === 'string' ? forward : definition.atlas;
  const gazeFrame =
    gaze !== undefined &&
    (direction !== undefined || action === 'idle' || action === 'working' || action === 'waiting')
      ? gaze === 'forward'
        ? typeof forward === 'string'
          ? 0
          : forward
        : definition.lookDirections?.[gaze]
      : undefined;
  useEffect(() => {
    const now = clock();
    let state = playback.current;
    if (!state || state.digest !== item.contentDigest) {
      const choices = new PetMotionChoices();
      state = playback.current = {
        digest: item.contentDigest,
        choices,
        action,
        eventKey,
        clip: choices.choose(definition, action, now),
        started: now,
        urgent: 0,
        greeting: 0,
        greetClip: definition.clips.greet,
      };
    } else if (state.action !== action || state.eventKey !== eventKey) {
      state.action = action;
      state.eventKey = eventKey;
      state.started = now;
      state.clip = state.choices.choose(definition, action, now);
      if (action === 'failed' || action === 'waiting') state.urgent = now;
    }
    if (requested > state.greeting) {
      state.greeting = requested;
      state.greetClip = state.choices.choose(definition, 'greet', now);
    }
    if (continuityKey) {
      continuousPlayback.set(continuityKey, state);
      try {
        const { choices: _, ...saved } = state;
        localStorage.setItem(continuityKey, JSON.stringify(saved));
      } catch {
        /* Keep in-memory playback if storage is unavailable. */
      }
    }
    const active = state;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const greetEnds = requested + active.greetClip.durationsMs.reduce((sum, ms) => sum + ms, 0);
    const show = (frame: number, atlas: string) => {
      setPose((previous) =>
        previous.frame === frame && previous.atlas === atlas ? previous : { frame, atlas },
      );
    };
    const update = () => {
      clearTimeout(timer);
      if (reduced) {
        show(
          action === 'sleeping' ? active.clip.frames[0]! : definition.posterFrame,
          action === 'sleeping' ? (active.clip.atlas ?? definition.atlas) : definition.atlas,
        );
        return;
      }
      if (!visible || document.hidden) return;
      const now = clock();
      const waving = requested > active.urgent && now < greetEnds;
      if (!waving && gazeFrame !== undefined) {
        show(gazeFrame, gazeAtlas);
        return;
      }
      const clip = waving ? active.greetClip : active.clip;
      const { frame, delay } = petPoseAt(clip, now - (waving ? requested : active.started));
      show(frame, clip.atlas ?? definition.atlas);
      const next = waving ? Math.min(delay, greetEnds - now) : delay;
      if (Number.isFinite(next)) timer = setTimeout(update, Math.max(1, Math.ceil(next)));
    };
    update();
    return () => clearTimeout(timer);
  }, [
    definition,
    item.contentDigest,
    action,
    eventKey,
    requested,
    gazeFrame,
    gazeAtlas,
    reduced,
    visible,
    continuityKey,
  ]);
  return (
    <span
      ref={area}
      className="pet-sprite"
      onClick={() => setClicked(clock())}
      onPointerEnter={cancelHoverExit}
      onPointerMove={(event) => {
        if (reduced || (!definition.lookDirections && definition.lookForward === undefined)) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const x = event.clientX - rect.left - rect.width / 2,
          y = rect.height / 2 - (event.clientY - rect.top);
        setLook(
          !definition.lookDirections || Math.hypot(x, y) < 5
            ? 'forward'
            : Math.round(((Math.atan2(x, y) + Math.PI * 2) / (Math.PI * 2)) * 16) % 16,
        );
      }}
      onPointerLeave={() => {
        cancelHoverExit();
        pendingHoverExit.current = setTimeout(() => {
          pendingHoverExit.current = undefined;
          setLook(undefined);
        }, hoverExitDelayMs);
      }}
    >
      <PetFrame
        item={item}
        {...(source === undefined ? {} : { source })}
        frame={pose.frame}
        atlas={pose.atlas}
        {...(onError ? { onError } : {})}
        {...(onLoad ? { onLoad } : {})}
      />
    </span>
  );
}
