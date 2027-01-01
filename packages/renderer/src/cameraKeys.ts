/** What a key does with the camera: moves the view (CSS pixels), changes the scale or shows everything. */
export type CameraKey = { readonly pan: readonly [number, number] } | { readonly zoom: number } | 'fit';

const panStep = 64;
/** One press of a zoom key or button. */
export const zoomStep = 1.6;

const cameraKeys: Readonly<Record<string, CameraKey>> = {
  ArrowLeft: { pan: [-panStep, 0] }, ArrowRight: { pan: [panStep, 0] }, ArrowUp: { pan: [0, -panStep] }, ArrowDown: { pan: [0, panStep] },
  // `=` is `+` without Shift on most keyboards.
  '+': { zoom: zoomStep }, '=': { zoom: zoomStep }, '-': { zoom: 1 / zoomStep }, 0: 'fit'
};

/** `undefined` for other keys and for the browser's own shortcuts: Ctrl and + is the page zoom, Alt and ← goes back. */
export function cameraKey({ key, ctrlKey, metaKey, altKey }: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>): CameraKey | undefined {
  return ctrlKey || metaKey || altKey ? undefined : cameraKeys[key];
}
