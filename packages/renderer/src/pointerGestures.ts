/** A point of the browser window in CSS pixels. */
export interface ScreenPoint { readonly x: number; readonly y: number }

export interface GestureEvents {
  /** A press that can become a drag or a click. `false` means there is nothing to move, and the press is ignored. */
  press(at: ScreenPoint, isTouch: boolean): boolean;
  /** One pointer went from `from` to `to`; the press was at `start`. */
  drag(to: ScreenPoint, from: ScreenPoint, start: ScreenPoint, isTouch: boolean): void;
  /** A second finger joined: what the first one started is no longer a drag. */
  pinchStart(): void;
  /** What was under `from`, the middle between two fingers, is now under `to` and `factor` times larger. */
  pinch(from: ScreenPoint, to: ScreenPoint, factor: number): void;
  /** A press that stayed in place. */
  click(at: ScreenPoint, isTouch: boolean): void;
  /** The last pointer is up. It comes before the click. */
  release(): void;
  hover(at: ScreenPoint): void;
  leave(): void;
}

/** A finger trembles: a tap may shift this far, in CSS pixels. */
const touchSlop = 8;
/** Fingers that almost touch would change the scale in leaps. */
const minSpread = 24;

/** A pen also taps: not every one reports that it hovers. */
const isTouch = ({ pointerType }: PointerEvent) => pointerType === 'touch' || pointerType === 'pen';
const middle = (a: ScreenPoint, b: ScreenPoint): ScreenPoint => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const spread = (a: ScreenPoint, b: ScreenPoint) => Math.max(minSpread, Math.hypot(a.x - b.x, a.y - b.y));

/** Turns pointer events of a canvas into drags, pinches and clicks; the same rules for the blueprint and the map. */
export class PointerGestures {
  /** One pointer or two fingers; the rest are ignored. */
  private held: Array<{ readonly id: number; readonly type: string; at: ScreenPoint }> = [];
  private start: ScreenPoint = { x: 0, y: 0 };
  private moved = false;
  private isHovering = false;
  private readonly listeners: Record<string, (event: PointerEvent) => void>;

  /** `mouseSlop` is how far a mouse goes before a press becomes a drag. */
  constructor(private readonly canvas: HTMLCanvasElement, private readonly events: GestureEvents, private readonly mouseSlop: number) {
    this.listeners = {
      pointerdown: this.onDown, pointermove: this.onMove, pointerleave: this.onLeave, pointercancel: this.onCancel, lostpointercapture: this.onUp
    };
    for (const [type, listener] of Object.entries(this.listeners)) canvas.addEventListener(type, listener as EventListener);
  }

  get isHeld(): boolean {
    return this.held.length > 0;
  }

  detach(): void {
    for (const [type, listener] of Object.entries(this.listeners)) this.canvas.removeEventListener(type, listener as EventListener);
    this.held = [];
  }

  private readonly onDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const at = { x: event.clientX, y: event.clientY };
    const [first] = this.held;
    this.isHovering = false;
    if (first) {
      if (this.held.length > 1 || first.type !== 'touch' || event.pointerType !== 'touch') return;
      this.moved = true;
      this.events.pinchStart();
    } else {
      if (!this.events.press(at, isTouch(event))) return;
      this.start = at;
      this.moved = false;
    }
    this.held.push({ id: event.pointerId, type: event.pointerType, at });
    this.canvas.setPointerCapture(event.pointerId);
  };

  private readonly onMove = (event: PointerEvent): void => {
    const at = { x: event.clientX, y: event.clientY };
    const pointer = this.held.find(({ id }) => id === event.pointerId);
    if (!pointer) {
      if (this.isHeld || event.pointerType === 'touch') return;
      this.isHovering = true;
      this.events.hover(at);
      return;
    }
    const from = pointer.at;
    const other = this.held.find((one) => one !== pointer);
    if (other) {
      pointer.at = at;
      this.events.pinch(middle(from, other.at), middle(at, other.at), spread(at, other.at) / spread(from, other.at));
      return;
    }
    const touch = isTouch(event);
    if (!this.moved && Math.hypot(at.x - this.start.x, at.y - this.start.y) < (touch ? touchSlop : this.mouseSlop)) return;
    pointer.at = at;
    // The view follows a finger from where the tap ended, without a leap by the slop.
    this.events.drag(at, touch && !this.moved ? at : from, this.start, touch);
    this.moved = true;
  };

  /** The system took the finger away: that is not a tap. */
  private readonly onCancel = (event: PointerEvent): void => {
    if (this.held.some(({ id }) => id === event.pointerId)) this.moved = true;
  };

  private readonly onUp = (event: PointerEvent): void => {
    if (!this.held.some(({ id }) => id === event.pointerId)) return;
    // The finger that stays goes on as a drag from its own last place.
    this.held = this.held.filter(({ id }) => id !== event.pointerId);
    if (this.isHeld) return;
    this.events.release();
    if (!this.moved) this.events.click(this.start, isTouch(event));
  };

  /** A lifted finger also leaves the canvas, and what its tap opened must stay. A pen that hovers leaves as a mouse does. */
  private readonly onLeave = (event: PointerEvent): void => {
    if (!this.isHeld && (this.isHovering || !isTouch(event))) this.events.leave();
  };
}
