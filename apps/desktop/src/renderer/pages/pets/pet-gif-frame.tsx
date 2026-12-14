import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { PetCatalogItem } from '@hi-harness/contracts';
import { decodePetGif } from './pet-gif.js';

const previews = new WeakMap<PetCatalogItem, Map<string, Promise<ImageData[]>>>();

async function readGif(source: string) {
  if (source.startsWith('data:image/gif;base64,')) {
    return Uint8Array.from(atob(source.slice('data:image/gif;base64,'.length)), (c) =>
      c.charCodeAt(0),
    ).buffer;
  }
  const response = await fetch(source);
  if (!response.ok) throw new Error('Pet GIF unavailable');
  return response.arrayBuffer();
}

export function PetGifFrame({
  item,
  source,
  frame,
  count,
  onError,
  onLoad,
}: {
  item: PetCatalogItem;
  source: string;
  frame: number;
  count: number;
  onError?: (() => void) | undefined;
  onLoad?: (() => void) | undefined;
}) {
  const { frameWidth, frameHeight } = item.definition!;
  const canvas = useRef<HTMLCanvasElement>(null);
  const [frames, setFrames] = useState<ImageData[]>();
  const failed = useEffectEvent(() => onError?.());
  const loaded = useEffectEvent(() => onLoad?.());
  useEffect(() => {
    let current = true;
    let cache = previews.get(item);
    if (!cache) {
      cache = new Map();
      previews.set(item, cache);
    }
    let loading = cache.get(source);
    if (!loading) {
      loading = readGif(source).then((bytes) =>
        decodePetGif(bytes, frameWidth, frameHeight, count).map(
          (pixels) => new ImageData(pixels, frameWidth, frameHeight),
        ),
      );
      cache.set(source, loading);
    }
    loading.then(
      (result) => {
        if (current) {
          setFrames(result);
          loaded();
        }
      },
      () => {
        if (cache.get(source) === loading) cache.delete(source);
        if (current) failed();
      },
    );
    return () => {
      current = false;
    };
  }, [source, item, frameWidth, frameHeight, count]);
  useLayoutEffect(() => {
    const image = frames?.[frame];
    if (image) canvas.current?.getContext('2d')?.putImageData(image, 0, 0);
  }, [frames, frame]);
  return <canvas ref={canvas} width={frameWidth} height={frameHeight} aria-hidden="true" />;
}
