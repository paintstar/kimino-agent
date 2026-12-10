import { apiFetch } from './api.js';

interface PixelStateFrameSpec {
  row?: number;
  frames?: number | Array<{ x: number; y: number; w?: number; h?: number }>;
  fps?: number;
  frameWidth?: number;
  frameHeight?: number;
}

interface PixelMetaPayload {
  ok: boolean;
  configured: boolean;
  pixelState: string;
  badge: { symbol: string; labelZh: string };
  chattiness: number;
  spritesheetUrl?: string;
  meta?: {
    frameWidth?: number;
    frameHeight?: number;
    fps?: number;
    states?: Record<string, PixelStateFrameSpec>;
    animations?: Record<string, PixelStateFrameSpec>;
  };
}

const PIXEL_STATE_INDEX: Readonly<Record<string, number>> = {
  idle_gaze: 0,
  thinking_question: 1,
  singing_sunglasses: 2,
  jumping_celebrate: 3,
  protest_alert: 4,
};

const PIXEL_BADGE_MAP: Readonly<Record<string, { symbol: string; labelZh: string }>> = {
  idle_gaze: { symbol: '✦', labelZh: '安静待命' },
  thinking_question: { symbol: '?', labelZh: '歪头思考' },
  singing_sunglasses: { symbol: '♪✦', labelZh: '墨镜哼歌巡航' },
  jumping_celebrate: { symbol: '🙌', labelZh: '开心蹦跳' },
  protest_alert: { symbol: '><', labelZh: '叉手指抗议' },
};

/**
 * Drives the resident sidebar Pixel Avatar card:
 * - Renders animated spritesheet frames on `<canvas>` when `pet.json` + spritesheet exist
 * - Gracefully degrades to the 5-state CSS micro-animated badge stage otherwise
 */
export class PixelAvatarController {
  private readonly canvasEl: HTMLCanvasElement;
  private readonly fallbackEl: HTMLElement;
  private readonly symbolEl: HTMLElement;
  private readonly labelEl: HTMLElement;

  private currentState = 'idle_gaze';
  private spriteImage: HTMLImageElement | null = null;
  private meta: PixelMetaPayload['meta'] | null = null;
  private animTimer: number | null = null;
  private frameIndex = 0;

  constructor(elements: {
    canvas: HTMLCanvasElement;
    fallback: HTMLElement;
    symbol: HTMLElement;
    label: HTMLElement;
  }) {
    this.canvasEl = elements.canvas;
    this.fallbackEl = elements.fallback;
    this.symbolEl = elements.symbol;
    this.labelEl = elements.label;
  }

  async refreshFromServer(): Promise<void> {
    try {
      const res = await apiFetch<PixelMetaPayload>('/api/soul/assets/pixel-meta');
      this.setState(res.pixelState, res.badge);

      if (res.configured && res.spritesheetUrl) {
        this.meta = res.meta ?? {};
        await this.ensureSpritesheetLoaded(res.spritesheetUrl);
        this.startCanvasAnimation();
      } else {
        this.stopCanvasAnimation();
      }
    } catch {
      this.stopCanvasAnimation();
    }
  }

  setState(pixelState: string, badgeOverride?: { symbol: string; labelZh: string }): void {
    const validState = pixelState in PIXEL_BADGE_MAP ? pixelState : 'idle_gaze';
    this.currentState = validState;
    this.frameIndex = 0;

    const badge = badgeOverride ?? PIXEL_BADGE_MAP[validState] ?? PIXEL_BADGE_MAP.idle_gaze!;
    this.fallbackEl.dataset.pixelState = validState;
    this.symbolEl.textContent = badge.symbol;
    this.labelEl.textContent = `${badge.symbol} ${badge.labelZh}`;

    if (this.spriteImage) {
      this.drawCurrentFrame();
    }
  }

  private ensureSpritesheetLoaded(url: string): Promise<void> {
    if (this.spriteImage && this.spriteImage.complete && this.spriteImage.naturalWidth > 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        this.spriteImage = img;
        resolve();
      };
      img.onerror = () => {
        this.spriteImage = null;
        reject(new Error('Failed to load pixel avatar spritesheet'));
      };
      img.src = url;
    });
  }

  private startCanvasAnimation(): void {
    if (!this.spriteImage) {
      this.stopCanvasAnimation();
      return;
    }
    this.fallbackEl.hidden = true;
    this.canvasEl.hidden = false;

    if (this.animTimer !== null) {
      window.clearInterval(this.animTimer);
    }

    const stateSpec =
      this.meta?.states?.[this.currentState] ?? this.meta?.animations?.[this.currentState];
    const fps = Math.max(1, Math.min(24, stateSpec?.fps ?? this.meta?.fps ?? 6));
    this.drawCurrentFrame();
    this.animTimer = window.setInterval(() => {
      this.frameIndex += 1;
      this.drawCurrentFrame();
    }, Math.round(1000 / fps));
  }

  private stopCanvasAnimation(): void {
    if (this.animTimer !== null) {
      window.clearInterval(this.animTimer);
      this.animTimer = null;
    }
    this.canvasEl.hidden = true;
    this.fallbackEl.hidden = false;
  }

  private drawCurrentFrame(): void {
    const img = this.spriteImage;
    if (!img || img.naturalWidth === 0 || img.naturalHeight === 0) {
      return;
    }
    const ctx = this.canvasEl.getContext('2d');
    if (!ctx) {
      return;
    }
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);

    const stateMap = this.meta?.states ?? this.meta?.animations;
    const spec = stateMap?.[this.currentState];

    const defaultFw =
      spec?.frameWidth ?? this.meta?.frameWidth ?? Math.min(img.naturalWidth, img.naturalHeight);
    const defaultFh =
      spec?.frameHeight ?? this.meta?.frameHeight ?? Math.min(img.naturalWidth, img.naturalHeight);

    let sx = 0;
    let sy = 0;
    let sw = Math.max(1, defaultFw);
    let sh = Math.max(1, defaultFh);

    if (spec && Array.isArray(spec.frames) && spec.frames.length > 0) {
      const f = spec.frames[this.frameIndex % spec.frames.length]!;
      sx = f.x;
      sy = f.y;
      sw = f.w ?? sw;
      sh = f.h ?? sh;
    } else {
      const cols = Math.max(1, Math.floor(img.naturalWidth / sw));
      const rows = Math.max(1, Math.floor(img.naturalHeight / sh));
      const frameCount =
        typeof spec?.frames === 'number' && spec.frames > 0 ? spec.frames : cols;
      const rowIdx =
        typeof spec?.row === 'number'
          ? Math.min(rows - 1, spec.row)
          : Math.min(rows - 1, PIXEL_STATE_INDEX[this.currentState] ?? 0);
      const colIdx = this.frameIndex % Math.max(1, frameCount);
      sx = (colIdx % cols) * sw;
      sy = rowIdx * sh;
    }

    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, this.canvasEl.width, this.canvasEl.height);
  }
}
