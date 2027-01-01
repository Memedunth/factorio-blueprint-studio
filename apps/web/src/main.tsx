import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { SiteRoot } from './SiteRoot';
import { WorkerAnalyzer } from './analysis/workerAnalyzer';
import { CrashSafeImprover } from './improve/crashSafeImprover';
import { FreshImprover } from './improve/freshImprover';
import { createCrashGuard } from './generation/crashGuard';
import { LayoutFallbackGenerator } from './generation/layoutFallback';
import { isWarmupPage } from './generation/warmupPage';
import { WorkerGenerator } from './generation/workerGenerator';
import { GameAssetsProvider } from './graphics/GameAssets';
import { improverWorkers } from './improve/workerCount';
import { WorkerImprover } from './improve/workerImprover';
import { CrashSafeKindGenerator } from './kinds/crashSafeKindGenerator';
import { WorkerKindGenerator } from './kinds/workerKindGenerator';
import { IndexedDbResultStore } from './storage/indexedDbResultStore';
import { I18nProvider, startLocale } from './i18n/I18nProvider';
import { loadLocaleTexts } from './i18n/locale';
import './styles/base.css';
import './styles/form.css';
import './styles/result.css';
import './styles/kinds.css';
import './styles/map.css';

/** Tab storage; nothing in a browser where it is blocked. */
function tabStorage(): Storage | undefined {
  try {
    return sessionStorage;
  } catch {
    return undefined;
  }
}

// Composition point: here it is decided who generates blueprints. An HTTP implementation of the port would go here.
const generator = new WorkerGenerator(
  () => new Worker(new URL('./generation/engine.worker.ts', import.meta.url), { type: 'module' })
);

// Warm-up after page load: the first large factory does not wait for kernels and cold code.
if (isWarmupPage(window.location.search)) {
  if (document.readyState === 'complete') generator.warmUp();
  else window.addEventListener('load', () => generator.warmUp(), { once: true });
}

// Analysis of a finished blueprint (lane loads) is in a separate Worker, so as not to wait for generation or block the interface.
const analyzer = new WorkerAnalyzer(
  () => new Worker(new URL('./analysis/analysis.worker.ts', import.meta.url), { type: 'module' })
);

// A request the chosen layout does not build, computes too long or spoils becomes a book: the visitor gets a blueprint and a sentence why.
// The same goes for a request on which the tab crashed: a Worker that ran out of memory closes it along with itself.
const layoutGenerator = new LayoutFallbackGenerator(generator, { analyzer, guard: createCrashGuard('layout', tabStorage(), window) });

// Request changes advised by surface diagnostics are first built in their own Worker: it appears with the first such advice.
const checker = new WorkerGenerator(
  () => new Worker(new URL('./generation/engine.worker.ts', import.meta.url), { type: 'module' })
);

// Improver: each improvement has its own Workers, which stop at the time limit or with the "Stop" button.
const improver = new CrashSafeImprover(new FreshImprover(new WorkerImprover(
  () => new Worker(new URL('./improve/improve.worker.ts', import.meta.url), { type: 'module' }),
  ({ entities }) => improverWorkers(navigator.hardwareConcurrency, entities)
), analyzer), createCrashGuard('improve', tabStorage(), window));

// Factory kinds (mining, power plants…) have their own Worker: the belt `engine.worker.ts` and its warm-up do not know them.
const kindGenerator = new CrashSafeKindGenerator(new WorkerKindGenerator(
  () => new Worker(new URL('./kinds/kinds.worker.ts', import.meta.url), { type: 'module' })
), createCrashGuard('kind', tabStorage(), window));

// Storage of improved results for `?r=<ID>` links: the browser's IndexedDB.
const store = typeof indexedDB === 'undefined' ? undefined : new IndexedDbResultStore(indexedDB);

// The first render is already in the visitor's language; if its texts do not load, the page is in English.
void loadLocaleTexts(startLocale()).catch(() => undefined).then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <GameAssetsProvider>
        <I18nProvider>
          <SiteRoot app={<App generator={layoutGenerator} checker={checker} analyzer={analyzer} improver={improver} kindGenerator={kindGenerator} {...(store && { store })} />} />
        </I18nProvider>
      </GameAssetsProvider>
    </StrictMode>
  );
});
