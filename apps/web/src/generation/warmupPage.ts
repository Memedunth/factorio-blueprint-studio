import { resultIdFromSearch } from '../storage/resultStore';

/** Whether to warm up the engine at this address: a saved result (`?r=<ID>`) generates nothing. */
export function isWarmupPage(search: string): boolean {
  return resultIdFromSearch(search) === undefined;
}
