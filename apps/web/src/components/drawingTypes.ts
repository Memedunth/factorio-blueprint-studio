import type { FocusTarget } from '@fbs/renderer';
import type { LaneLoadsState } from '../analysis/useLaneLoads';

/** A request to show a place on the blueprint; `seq` distinguishes a repeated click on the same place. */
export interface DrawingFocus {
  layoutId: string;
  target?: FocusTarget;
  seq: number;
}

/** Lane load overlay: enabled, computation state and toggle. */
export interface LaneView {
  enabled: boolean;
  state: LaneLoadsState;
  onToggle(): void;
}

/** The place a report or diagnostic asks to show. */
export type ShowOnDrawing = (location: { layoutId: string; target?: FocusTarget }) => void;
