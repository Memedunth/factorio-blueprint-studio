/** On a phone the form is above the result: after the player's request the page scrolls to the status and the blueprint. */
export function showResultOnPhone(): void {
  if (window.matchMedia?.('(max-width: 860px)').matches) document.querySelector('.result')?.scrollIntoView?.({ block: 'start' });
}
