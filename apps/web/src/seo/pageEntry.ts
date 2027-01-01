import type { GameDataId } from '../catalog/gameDataId';
import { isLocale } from '../i18n/locale';
import type { Locale } from '../i18n/locale';
import { factoryKindIds } from '../kinds/contract';
import type { FactoryKindId } from '../kinds/contract';

export type SeoTopicId = 'belts' | FactoryKindId | 'space-age' | 'map' | 'analysis';

export interface PageEntry {
  readonly locale?: Locale;
  readonly page?: 'map' | 'analysis';
  readonly kind?: FactoryKindId;
  readonly game?: GameDataId;
}

interface PageMeta {
  readonly title: string;
  readonly description: string;
}

/**
 * Localized `<title>` and `<meta name="description">` per tool, matching `apps/web/build/seo.mjs`.
 * Verified against the build plugin in `tests/web/seo.test.ts` so runtime and static HTML never drift.
 */
export const PAGE_META: Readonly<Record<SeoTopicId, Readonly<Record<'en' | 'uk', PageMeta>>>> = {
  belts: {
    en: {
      title: 'Factorio Blueprint Studio — Free Factorio 2.0 & Space Age Blueprint Generator',
      description: 'Generate verified Factorio 2.0 & Space Age blueprint strings in your browser: belt factories, main bus, city blocks, trains, mining, power plants, ships and map seeds.'
    },
    uk: {
      title: 'Factorio Blueprint Studio — Безкоштовний генератор креслень Factorio та Space Age',
      description: 'Генеруйте перевірені креслення для Factorio 2.0 та Space Age у браузері: конвеєрні фабрики, main bus, city blocks, потяги, видобуток, електростанції, кораблі та карта.'
    }
  },
  mall: {
    en: {
      title: 'Factorio Mall Blueprint Generator — Belts, Inserters & Assemblers in Stock | Factorio Blueprint Studio',
      description: 'Generate a Factorio 2.0 mall blueprint: choose the buildings to keep in stock, a chest limit for each in stacks, belts and assembler, and get the materials, fill time and power.'
    },
    uk: {
      title: 'Генератор креслень мола Factorio — конвеєри, маніпулятори й автомати в запас | Factorio Blueprint Studio',
      description: 'Створіть креслення мола для Factorio 2.0: виберіть будівлі, які мають бути в запасі, обмеження скрині для кожної, стрічки й автомат — і отримайте матеріали, час заповнення та потужність.'
    }
  },
  balancer: {
    en: {
      title: 'Factorio Belt Balancer Blueprints — Any Size up to 8 to 8, with Checked Throughput | Factorio Blueprint Studio',
      description: 'Get a Factorio 2.0 belt balancer blueprint: choose the belts in and out and the belt colour, and see what it guarantees — equal outputs, even inputs, full throughput for any belts.'
    },
    uk: {
      title: 'Балансири конвеєрів Factorio — креслення до 8 на 8 з перевіреною пропускною здатністю | Factorio Blueprint Studio',
      description: 'Креслення балансира для Factorio 2.0: виберіть, скільки стрічок заходить і виходить, та колір конвеєрів — і побачите, що він гарантує: рівні виходи, рівні входи, повну пропускну здатність.'
    }
  },
  mining: {
    en: {
      title: 'Factorio Mining Blueprint Generator — Ore Outposts & Oil Pumpjacks | Factorio Blueprint Studio',
      description: 'Generate verified Factorio 2.0 & Space Age mining blueprints for iron, copper, coal, stone, uranium, tungsten, calcite and crude oil pumpjacks with belts, modules and beacons.'
    },
    uk: {
      title: 'Генератор креслень видобутку Factorio — рудні родовища та нафта | Factorio Blueprint Studio',
      description: 'Створюйте перевірені креслення видобутку Factorio та Space Age для заліза, міді, вугілля, каменю, урану, вольфраму й нафтових свердловин із бурами, конвеєрами та маяками.'
    }
  },
  power: {
    en: {
      title: 'Factorio Power Plant Blueprint Generator — Nuclear, Solar, Steam & Fusion | Factorio Blueprint Studio',
      description: 'Generate verified Factorio 2.0 & Space Age power plant blueprints for any megawatt target: steam boilers, solar arrays with accumulators, nuclear reactors and fusion plants.'
    },
    uk: {
      title: 'Генератор креслень електростанцій Factorio — АЕС, сонячні, парові й термоядерні | Factorio Blueprint Studio',
      description: 'Генеруйте перевірені креслення електростанцій Factorio та Space Age під потрібну потужність у МВт: парові котли, сонячні поля з акумуляторами, АЕС та термоядерні станції.'
    }
  },
  rail: {
    en: {
      title: 'Factorio City Blocks & Train Network Blueprint Generator | Factorio Blueprint Studio',
      description: 'Build complete Factorio railway city block blueprints with 7 junction types, stations, rail signals, trains and schedules for any production target — free in your browser.'
    },
    uk: {
      title: 'Генератор креслень City Blocks та залізниці Factorio — потяги й станції | Factorio Blueprint Studio',
      description: 'Створюйте повні залізничні city blocks для Factorio з 7 типами перехресть, станціями, світлофорами, потягами та розкладами для будь-якої цілі виробництва у браузері.'
    }
  },
  robots: {
    en: {
      title: 'Factorio Bot Factory Blueprint Generator — Logistic Robot Layouts | Factorio Blueprint Studio',
      description: 'Generate verified Factorio logistic robot factory blueprints with requester and provider chests, roboports, fleet sizing and throughput checks directly in your browser.'
    },
    uk: {
      title: 'Генератор креслень фабрик на роботах Factorio — логістична мережа | Factorio Blueprint Studio',
      description: 'Генеруйте перевірені креслення фабрик на логістичних роботах для Factorio зі скринями запиту й постачання, робопортами та розрахунком кількості роботів у браузері.'
    }
  },
  ship: {
    en: {
      title: 'Factorio Space Age Ship Blueprint Generator — Inner Planets, Aquilo & Promethium | Factorio Blueprint Studio',
      description: 'Generate flight-tested Factorio Space Age space platform and ship blueprints for Nauvis, Vulcanus, Gleba, Fulgora, Aquilo and promethium runs with turrets, fuel and schedules.'
    },
    uk: {
      title: 'Генератор креслень кораблів Factorio Space Age — Аквіло, прометій і планети | Factorio Blueprint Studio',
      description: 'Генеруйте перевірені у польоті космічні платформи та кораблі Factorio Space Age для Наувісу, Вулкануса, Глеби, Фульгори, Аквіло та прометію з турелями, паливом і розкладом.'
    }
  },
  'space-age': {
    en: {
      title: 'Factorio Space Age Factory Blueprint Generator — Vulcanus, Gleba, Fulgora & Aquilo | Factorio Blueprint Studio',
      description: 'Plan and generate Factorio Space Age factory blueprints for Nauvis, Vulcanus, Gleba spoilage chains, Fulgora scrap recycling, Aquilo and space platforms with the HiGHS LP solver.'
    },
    uk: {
      title: 'Генератор креслень фабрик Factorio Space Age — Вулканус, Глеба, Фульгора, Аквіло | Factorio Blueprint Studio',
      description: 'Плануйте й генеруйте креслення фабрик Factorio Space Age для Наувісу, Вулкануса, Глеби (з псуванням), Фульгори, Аквіло та космічних платформ із LP-оптимізатором HiGHS.'
    }
  },
  map: {
    en: {
      title: 'Factorio Map Seed Viewer & Base Planner — Preview Ore Patches Online | Factorio Blueprint Studio',
      description: 'Preview Factorio 2.0 & Space Age map seeds online for Nauvis, Vulcanus, Gleba, Fulgora and Aquilo, paste your base blueprint and plan new factory blocks beside it.'
    },
    uk: {
      title: 'Перегляд карти Factorio за сідом онлайн — планувальник бази | Factorio Blueprint Studio',
      description: 'Переглядайте карти Factorio 2.0 та Space Age за сідом онлайн для Наувісу, Вулкануса, Глеби, Фульгори й Аквіло, вставляйте свою базу та розміщуйте нові блоки поруч.'
    }
  },
  analysis: {
    en: {
      title: 'Factorio Blueprint Analyzer — What Any Blueprint Makes & Its Bottleneck | Factorio Blueprint Studio',
      description: 'Paste any Factorio 2.0 or Space Age blueprint or book and see what it makes per second, what it needs, its bottleneck, idle machines, materials and power — free in your browser.'
    },
    uk: {
      title: 'Аналіз креслень Factorio онлайн — що виробляє й де вузьке місце | Factorio Blueprint Studio',
      description: 'Вставте будь-яке креслення або книгу Factorio 2.0 чи Space Age: побачите, що воно виробляє за секунду, чого потребує, де вузьке місце, матеріали й електрику — у браузері.'
    }
  }
};

const isFactoryKind = (value: unknown): value is FactoryKindId =>
  typeof value === 'string' && factoryKindIds.includes(value as FactoryKindId);

/** Reads `<meta name="fbs-entry">` emitted by the build plugin for static entry pages. */
export function readPageEntry(doc: Pick<Document, 'querySelector'> | undefined = typeof document === 'undefined' ? undefined : document): PageEntry {
  const raw = doc?.querySelector('meta[name="fbs-entry"]')?.getAttribute('content');
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(isLocale(record.locale) && { locale: record.locale }),
      ...((record.page === 'map' || record.page === 'analysis') && { page: record.page }),
      ...(isFactoryKind(record.kind) && { kind: record.kind }),
      ...(record.game === 'space-age' && { game: 'space-age' as const })
    };
  } catch {
    return {};
  }
}

/** Updates `<title>` and `<meta name="description">` to match the active tool and language. */
export function applyPageMeta(
  topic: SeoTopicId,
  locale: Locale,
  doc: Pick<Document, 'title' | 'querySelector'> | undefined = typeof document === 'undefined' ? undefined : document
): void {
  if (!doc) return;
  const meta = PAGE_META[topic][locale === 'uk' ? 'uk' : 'en'];
  doc.title = meta.title;
  doc.querySelector('meta[name="description"]')?.setAttribute('content', meta.description);
}
