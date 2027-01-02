// SEO metadata, static entry pages, `sitemap.xml` and `robots.txt` for the site.
// Each entry page ships the same Vite application bundle with route-specific `<title>`, `<meta name="description">`,
// `canonical`, reciprocal `hreflang` (`en` / `uk`), Open Graph, Twitter Card, JSON-LD `WebApplication` and `<noscript>`
// summary, plus `<meta name="fbs-entry">` so the app opens the matching tool and language without altering the UI.

export const SITE_URL = 'https://memedunth.github.io/factorio-blueprint-studio/';
export const REPO_URL = 'https://github.com/Memedunth/factorio-blueprint-studio';
export const SOCIAL_IMAGE_URL = `${SITE_URL}social-preview.jpg`;
export const SOCIAL_IMAGE_WIDTH = 1280;
export const SOCIAL_IMAGE_HEIGHT = 640;

export const ROBOTS_FILE = 'robots.txt';
export const SITEMAP_FILE = 'sitemap.xml';

/** @typedef {'en' | 'uk'} SeoLocale */
/** @typedef {'belts' | 'mall' | 'balancer' | 'mining' | 'power' | 'rail' | 'robots' | 'ship' | 'space-age' | 'map' | 'analysis'} SeoTopicId */

/**
 * @typedef {{
 *   title: string,
 *   description: string,
 *   ogTitle: string,
 *   ogDescription: string,
 *   imageAlt: string,
 *   keywords: string[],
 *   featureList: string[],
 *   breadcrumbName: string,
 *   noscriptHeading: string,
 *   noscriptSummary: string,
 *   noscriptHint: string
 * }} LocalizedMeta
 */

/**
 * @typedef {{
 *   id: SeoTopicId,
 *   slug: string,
 *   entry: { kind?: 'mall' | 'balancer' | 'mining' | 'power' | 'rail' | 'robots' | 'ship', game?: 'space-age', page?: 'map' | 'analysis' },
 *   en: LocalizedMeta,
 *   uk: LocalizedMeta
 * }} SeoTopic
 */

/** @type {readonly SeoTopic[]} */
export const SEO_TOPICS = [
  {
    id: 'belts',
    slug: '',
    entry: {},
    en: {
      title: 'Factorio Blueprint Studio — Free Factorio 2.0 & Space Age Blueprint Generator',
      description: 'Generate verified Factorio 2.0 & Space Age blueprint strings in your browser: belt factories, main bus, city blocks, trains, mining, power plants, ships and map seeds.',
      ogTitle: 'Factorio Blueprint Studio — Factorio & Space Age Blueprint Generator',
      ogDescription: 'Type a production goal and get a verified Factorio blueprint string: belt factories, main bus, city blocks, mining, power plants, robots and Space Age ships.',
      imageAlt: 'Factorio Blueprint Studio generating a verified factory layout and blueprint string in the browser',
      keywords: [
        'Factorio blueprint generator',
        'Factorio 2.0 blueprint',
        'Factorio Space Age blueprint',
        'Factorio factory planner',
        'Factorio blueprint calculator',
        'Factorio main bus blueprint',
        'Factorio city block blueprint',
        'FactorioLab to blueprint'
      ],
      featureList: [
        'Belt factories, compact layouts, main bus and workshop blueprint books',
        'Malls with one limited chest per building, and belt balancers up to 8 to 8',
        'Mining outposts and crude oil pumpjack blueprints',
        'Steam, solar, nuclear and Space Age fusion power plants',
        'Railway city blocks with 7 junction types, stations, signals and train schedules',
        'Logistic robot factories with roboport coverage and fleet sizing',
        'Flight-tested Space Age ships for Nauvis, Vulcanus, Gleba, Fulgora, Aquilo and promethium',
        'Factorio 2.0 and Space Age map seed viewer and base planner',
        'Analysis of any pasted blueprint: rates, machine load and the bottleneck',
        'FactorioLab link import, lane load analysis, bill of materials and PNG export'
      ],
      breadcrumbName: 'Blueprint Generator',
      noscriptHeading: 'Factorio Blueprint Studio',
      noscriptSummary: 'Free open-source browser generator of verified Factorio 2.0 and Space Age blueprint strings. Type any production target — such as 30 iron plates/s or science packs — to build belt factories, main bus layouts, city blocks, mining outposts, power plants, robot factories and space ships.',
      noscriptHint: 'Enable JavaScript to run the interactive blueprint generator in your browser.'
    },
    uk: {
      title: 'Factorio Blueprint Studio — Безкоштовний генератор креслень Factorio та Space Age',
      description: 'Генеруйте перевірені креслення для Factorio 2.0 та Space Age у браузері: конвеєрні фабрики, main bus, city blocks, потяги, видобуток, електростанції, кораблі та карта.',
      ogTitle: 'Factorio Blueprint Studio — Генератор креслень Factorio та Space Age',
      ogDescription: 'Введіть ціль виробництва та отримайте готове перевірене креслення Factorio: фабрики, main bus, city blocks, видобуток, АЕС, роботи та кораблі Space Age.',
      imageAlt: 'Factorio Blueprint Studio — генерація перевіреного креслення фабрики у браузері',
      keywords: [
        'генератор креслень Factorio',
        'креслення Factorio 2.0',
        'креслення Factorio Space Age',
        'калькулятор Factorio',
        'планувальник фабрики Factorio',
        'Factorio main bus креслення',
        'Factorio city blocks креслення'
      ],
      featureList: [
        'Конвеєрні фабрики, компактні схеми, main bus та книги цехів',
        'Моли з окремою обмеженою скринею для кожної будівлі та балансири стрічок до 8 на 8',
        'Креслення видобутку руди та нафтових свердловин',
        'Парові, сонячні, атомні та термоядерні електростанції Space Age',
        'Залізничні city blocks із 7 типами перехресть, станціями, світлофорами та потягами',
        'Фабрики на логістичних роботах із розрахунком флоту та робопортів',
        'Перевірені космічні кораблі Space Age для Наувісу, Вулкануса, Глеби, Фульгори, Аквіло та прометію',
        'Перегляд карти Factorio за сідом та планування бази',
        'Аналіз будь-якого креслення: швидкості, завантаження машин і вузьке місце',
        'Імпорт із FactorioLab, аналіз завантаження конвеєрів, список матеріалів та експорт PNG'
      ],
      breadcrumbName: 'Генератор креслень',
      noscriptHeading: 'Factorio Blueprint Studio',
      noscriptSummary: 'Безкоштовний браузерний генератор перевірених креслень для Factorio 2.0 та Space Age. Вкажіть ціль виробництва — наприклад, 30 залізних пластин/с або наукові пакети — щоб збудувати конвеєрні фабрики, main bus, city blocks, видобуток, електростанції, фабрики на роботах і космічні кораблі.',
      noscriptHint: 'Увімкніть JavaScript, щоб запустити інтерактивний генератор креслень у браузері.'
    }
  },
  {
    id: 'mall',
    slug: 'mall',
    entry: { kind: 'mall' },
    en: {
      title: 'Factorio Mall Blueprint Generator — Belts, Inserters & Assemblers in Stock | Factorio Blueprint Studio',
      description: 'Generate a Factorio 2.0 mall blueprint on belts or robots: choose the items to keep in stock, their order and chest limits, and what the mall makes itself. Space Age included.',
      ogTitle: 'Factorio Mall Blueprint Generator',
      ogDescription: 'Choose which buildings your Factorio base keeps in stock and get a belt-fed mall with one chest and one limit per item.',
      imageAlt: 'Factorio mall blueprint generated in Factorio Blueprint Studio',
      keywords: [
        'Factorio mall blueprint',
        'Factorio mall generator',
        'Factorio starter mall',
        'Factorio building supply blueprint',
        'Factorio chest limit mall'
      ],
      featureList: [
        'One assembling machine and one limited chest per building item',
        'Lists by game stage: start, logistics and oil, railway, robots',
        'Up to four materials per belt line, chosen for the items you ask for',
        'Calculated materials per second, order of filling, size and power'
      ],
      breadcrumbName: 'Malls',
      noscriptHeading: 'Factorio Mall Blueprint Generator',
      noscriptSummary: 'Generate a belt-fed mall for Factorio 2.0. Choose belts, inserters, machines, poles, pipes and other buildings, set a chest limit for each in stacks, and get the materials it needs, the time to fill it and the power it draws.',
      noscriptHint: 'Enable JavaScript to choose the items and export your Factorio mall blueprint.'
    },
    uk: {
      title: 'Генератор креслень мола Factorio — конвеєри, маніпулятори й автомати в запас | Factorio Blueprint Studio',
      description: 'Створіть креслення мола для Factorio 2.0 на стрічках або роботах: виберіть предмети в запас, їхній порядок, обмеження скринь і те, що мол робить сам. Є й Space Age.',
      ogTitle: 'Генератор креслень мола Factorio',
      ogDescription: 'Виберіть, які будівлі ваша база Factorio тримає в запасі, й отримайте мол на стрічках: одна скриня та одне обмеження на предмет.',
      imageAlt: 'Креслення мола Factorio у Factorio Blueprint Studio',
      keywords: [
        'мол Factorio креслення',
        'генератор мола Factorio',
        'стартовий мол Factorio',
        'обмеження скрині Factorio'
      ],
      featureList: [
        'Один автомат і одна скриня з обмеженням на кожен предмет',
        'Списки за етапом гри: початок, логістика й нафта, залізниця, роботи',
        'До чотирьох матеріалів на лінію стрічок, підібраних під ваші предмети',
        'Розрахунок матеріалів за секунду, черговості заповнення, розміру та потужності'
      ],
      breadcrumbName: 'Моли',
      noscriptHeading: 'Генератор креслень мола Factorio',
      noscriptSummary: 'Створіть мол на стрічках для Factorio 2.0. Виберіть конвеєри, маніпулятори, машини, опори ЛЕП, труби та інші будівлі, задайте обмеження скрині в стосах і дізнайтеся, які матеріали потрібні, за скільки все заповниться та яку потужність споживає мол.',
      noscriptHint: 'Увімкніть JavaScript, щоб вибрати предмети та скопіювати креслення мола.'
    }
  },
  {
    id: 'balancer',
    slug: 'balancer',
    entry: { kind: 'balancer' },
    en: {
      title: 'Factorio Belt Balancer Blueprints — Any Size up to 8 to 8, with Checked Throughput | Factorio Blueprint Studio',
      description: 'Get a Factorio 2.0 belt balancer blueprint: choose the belts in and out and the belt colour, and see what it guarantees — equal outputs, even inputs, full throughput for any belts.',
      ogTitle: 'Factorio Belt Balancer Blueprints',
      ogDescription: 'Choose belts in, belts out and the belt colour, and copy a balancer blueprint that says plainly what it guarantees.',
      imageAlt: 'Factorio belt balancer blueprint in Factorio Blueprint Studio',
      keywords: [
        'Factorio balancer blueprint',
        'Factorio belt balancer',
        'Factorio 4 to 4 balancer',
        'Factorio 8 to 8 balancer',
        'Factorio throughput unlimited balancer'
      ],
      featureList: [
        'Belt balancers up to 8 belts in and 8 belts out',
        'Yellow, red, blue and Space Age turbo belts',
        'A variant with full throughput for any belts where one exists',
        'Every set of full inputs and open outputs checked with a belt model'
      ],
      breadcrumbName: 'Belt Balancers',
      noscriptHeading: 'Factorio Belt Balancer Blueprints',
      noscriptSummary: 'Belt balancers for Factorio 2.0 and Space Age. Choose how many belts come in and go out and the belt colour, and see whether the balancer gives equal outputs, draws its inputs evenly and keeps full throughput when some belts are empty or backed up.',
      noscriptHint: 'Enable JavaScript to choose a size and copy the balancer blueprint.'
    },
    uk: {
      title: 'Балансири конвеєрів Factorio — креслення до 8 на 8 з перевіреною пропускною здатністю | Factorio Blueprint Studio',
      description: 'Креслення балансира для Factorio 2.0: виберіть, скільки стрічок заходить і виходить, та колір конвеєрів — і побачите, що він гарантує: рівні виходи, рівні входи, повну пропускну здатність.',
      ogTitle: 'Балансири конвеєрів Factorio',
      ogDescription: 'Виберіть кількість стрічок на вході й виході та колір конвеєрів і скопіюйте балансир, який прямо каже, що він гарантує.',
      imageAlt: 'Креслення балансира конвеєрів Factorio у Factorio Blueprint Studio',
      keywords: [
        'балансир Factorio',
        'балансир конвеєрів Factorio',
        'балансир 4 на 4 Factorio',
        'балансир 8 на 8 Factorio'
      ],
      featureList: [
        'Балансири до 8 стрічок на вході й 8 на виході',
        'Жовті, червоні, сині конвеєри та турбоконвеєри Space Age',
        'Варіант із повною пропускною здатністю для будь-яких стрічок, де він є',
        'Кожен набір повних входів і відкритих виходів перевірено моделлю стрічок'
      ],
      breadcrumbName: 'Балансири',
      noscriptHeading: 'Балансири конвеєрів Factorio',
      noscriptSummary: 'Балансири стрічок для Factorio 2.0 та Space Age. Виберіть, скільки стрічок заходить і виходить, і колір конвеєрів — і дізнайтеся, чи дає балансир рівні виходи, чи рівномірно бере з входів і чи зберігає повну пропускну здатність, коли частина стрічок порожня або забита.',
      noscriptHint: 'Увімкніть JavaScript, щоб вибрати розмір і скопіювати креслення балансира.'
    }
  },
  {
    id: 'mining',
    slug: 'mining',
    entry: { kind: 'mining' },
    en: {
      title: 'Factorio Mining Blueprint Generator — Ore Outposts & Oil Pumpjacks | Factorio Blueprint Studio',
      description: 'Generate verified Factorio 2.0 & Space Age mining blueprints for iron, copper, coal, stone, uranium, tungsten, calcite and crude oil pumpjacks with belts, modules and beacons.',
      ogTitle: 'Factorio Mining Blueprint Generator — Ore & Oil Outposts',
      ogDescription: 'Build verified Factorio mining drill arrays and oil pumpjack blueprints sized to your throughput or ore patch.',
      imageAlt: 'Factorio mining outpost blueprint generated in Factorio Blueprint Studio',
      keywords: [
        'Factorio mining blueprint generator',
        'Factorio ore outpost blueprint',
        'Factorio mining drill layout',
        'Factorio pumpjack blueprint',
        'Factorio big mining drill Space Age'
      ],
      featureList: [
        'Ore field blueprints for iron, copper, coal, stone, uranium and Space Age ores',
        'Crude oil, sulfuric acid and lithium brine pumpjack layouts',
        'Electric, burner and Space Age big mining drills with modules and beacons',
        'Automatic belt balancing, power poles and throughput verification'
      ],
      breadcrumbName: 'Mining Blueprints',
      noscriptHeading: 'Factorio Mining Blueprint Generator',
      noscriptSummary: 'Generate verified mining drill and pumpjack blueprints for Factorio 2.0 and Space Age. Configure ore type, output rate or patch size, belt tier, drills, modules and beacons directly in your browser.',
      noscriptHint: 'Enable JavaScript to configure and export your Factorio mining blueprint.'
    },
    uk: {
      title: 'Генератор креслень видобутку Factorio — рудні родовища та нафта | Factorio Blueprint Studio',
      description: 'Створюйте перевірені креслення видобутку Factorio та Space Age для заліза, міді, вугілля, каменю, урану, вольфраму й нафтових свердловин із бурами, конвеєрами та маяками.',
      ogTitle: 'Генератор креслень видобутку Factorio — руда та нафта',
      ogDescription: 'Будуйте перевірені креслення бурових полів і нафтових вишок Factorio під потрібну швидкість або розмір родовища.',
      imageAlt: 'Креслення видобутку руди Factorio у Factorio Blueprint Studio',
      keywords: [
        'Factorio видобуток руди креслення',
        'генератор бурів Factorio',
        'Factorio нафтові вишки креслення',
        'великий бур Space Age креслення'
      ],
      featureList: [
        'Креслення бурових полів для заліза, міді, вугілля, каменю, урану та руд Space Age',
        'Схеми нафтових свердловин і видобутку рідин',
        'Електричні, твердопаливні та великі бури Space Age із модулями й маяками',
        'Автоматична перевірка конвеєрів, електроопор і продуктивності'
      ],
      breadcrumbName: 'Видобуток',
      noscriptHeading: 'Генератор креслень видобутку Factorio',
      noscriptSummary: 'Створюйте перевірені креслення бурів та нафтових вишок для Factorio 2.0 і Space Age. Налаштовуйте ресурс, обсяг видобутку або розмір поля, тип конвеєрів, модулі та маяки у браузері.',
      noscriptHint: 'Увімкніть JavaScript, щоб налаштувати та скопіювати креслення видобутку.'
    }
  },
  {
    id: 'power',
    slug: 'power',
    entry: { kind: 'power' },
    en: {
      title: 'Factorio Power Plant Blueprint Generator — Nuclear, Solar, Steam & Fusion | Factorio Blueprint Studio',
      description: 'Generate verified Factorio 2.0 & Space Age power plant blueprints for any megawatt target: steam boilers, solar arrays with accumulators, nuclear reactors and fusion plants.',
      ogTitle: 'Factorio Power Plant Blueprint Generator — Nuclear, Solar & Fusion',
      ogDescription: 'Enter a megawatt target and generate a verified Factorio steam, solar, nuclear or Space Age fusion power plant blueprint.',
      imageAlt: 'Factorio power plant blueprint generated in Factorio Blueprint Studio',
      keywords: [
        'Factorio nuclear power blueprint',
        'Factorio power plant generator',
        'Factorio solar panel accumulator blueprint',
        'Factorio fusion power blueprint Space Age',
        'Factorio steam engine blueprint'
      ],
      featureList: [
        'Steam boiler and turbine layouts for early and mid-game power',
        'Ratio-balanced solar panel and accumulator arrays',
        'Neighbour-bonus nuclear reactor power plants with heat exchangers and turbines',
        'Space Age fusion reactor and generator power plants'
      ],
      breadcrumbName: 'Power Plants',
      noscriptHeading: 'Factorio Power Plant Blueprint Generator',
      noscriptSummary: 'Generate verified Factorio 2.0 and Space Age power plant blueprints for any megawatt target: steam boilers, solar arrays, nuclear reactor setups and fusion power plants.',
      noscriptHint: 'Enable JavaScript to configure and export your Factorio power plant blueprint.'
    },
    uk: {
      title: 'Генератор креслень електростанцій Factorio — АЕС, сонячні, парові й термоядерні | Factorio Blueprint Studio',
      description: 'Генеруйте перевірені креслення електростанцій Factorio та Space Age під потрібну потужність у МВт: парові котли, сонячні поля з акумуляторами, АЕС та термоядерні станції.',
      ogTitle: 'Генератор електростанцій Factorio — АЕС, сонячні та термоядерні',
      ogDescription: 'Вкажіть потрібну потужність у МВт і отримайте перевірене креслення парової, сонячної, атомної чи термоядерної електростанції Factorio.',
      imageAlt: 'Креслення електростанції Factorio у Factorio Blueprint Studio',
      keywords: [
        'Factorio атомна електростанція креслення',
        'Factorio сонячна електростанція креслення',
        'Factorio парова електростанція',
        'термоядерна електростанція Factorio Space Age'
      ],
      featureList: [
        'Парові електростанції для старту та середини гри',
        'Збалансовані сонячні поля з акумуляторами та підстанціями',
        'Атомні електростанції з урахуванням бонусу сусідства реакторів',
        'Термоядерні електростанції для Factorio Space Age'
      ],
      breadcrumbName: 'Електростанції',
      noscriptHeading: 'Генератор креслень електростанцій Factorio',
      noscriptSummary: 'Генеруйте перевірені креслення електростанцій Factorio 2.0 та Space Age під будь-яку потужність у МВт: парові котли, сонячні поля, атомні реактори та термоядерні станції.',
      noscriptHint: 'Увімкніть JavaScript, щоб налаштувати та скопіювати креслення електростанції.'
    }
  },
  {
    id: 'rail',
    slug: 'rail',
    entry: { kind: 'rail' },
    en: {
      title: 'Factorio City Blocks & Train Network Blueprint Generator | Factorio Blueprint Studio',
      description: 'Build complete Factorio railway city block blueprints with 7 junction types, stations, rail signals, trains and schedules for any production target — free in your browser.',
      ogTitle: 'Factorio City Blocks & Railway Blueprint Generator',
      ogDescription: 'Generate complete Factorio train city block books with stations, junctions, signals and train schedules.',
      imageAlt: 'Factorio railway city block network generated in Factorio Blueprint Studio',
      keywords: [
        'Factorio city block blueprint generator',
        'Factorio train network blueprint',
        'Factorio rail junction blueprint',
        'Factorio train station blueprint',
        'Factorio railway megabase planner'
      ],
      featureList: [
        'Full city block railway networks generated for your production targets',
        '7 railway junction types and 6 city block styles',
        'Automatic train stations, rail signals, chain signals, trains and schedules',
        'Blueprint book export ready to paste into Factorio 2.0 and Space Age'
      ],
      breadcrumbName: 'City Blocks & Rail',
      noscriptHeading: 'Factorio City Blocks & Train Network Blueprint Generator',
      noscriptSummary: 'Generate complete Factorio railway city block blueprints with stations, signals, 7 junction styles, trains and schedules tailored to your production goal.',
      noscriptHint: 'Enable JavaScript to design and export your Factorio railway city blocks.'
    },
    uk: {
      title: 'Генератор креслень City Blocks та залізниці Factorio — потяги й станції | Factorio Blueprint Studio',
      description: 'Створюйте повні залізничні city blocks для Factorio з 7 типами перехресть, станціями, світлофорами, потягами та розкладами для будь-якої цілі виробництва у браузері.',
      ogTitle: 'Генератор City Blocks та залізниці Factorio',
      ogDescription: 'Створюйте повні книги креслень залізничних city blocks Factorio зі станціями, перехрестями, світлофорами та розкладами потягів.',
      imageAlt: 'Залізничні city blocks Factorio у Factorio Blueprint Studio',
      keywords: [
        'Factorio city blocks креслення',
        'залізниця Factorio креслення',
        'перехрестя потягів Factorio',
        'станції та світлофори Factorio'
      ],
      featureList: [
        'Повні залізничні мережі city blocks під вашу ціль виробництва',
        '7 типів перехресть і 6 стилів city blocks',
        'Автоматичні станції, світлофори, потяги та розклади',
        'Готова книга креслень для Factorio 2.0 та Space Age'
      ],
      breadcrumbName: 'Залізниця та City Blocks',
      noscriptHeading: 'Генератор креслень City Blocks та залізниці Factorio',
      noscriptSummary: 'Створюйте повні залізничні city blocks для Factorio зі станціями, світлофорами, 7 типами перехресть, потягами та розкладами під вашу ціль виробництва.',
      noscriptHint: 'Увімкніть JavaScript, щоб налаштувати та скопіювати креслення залізничної мережі.'
    }
  },
  {
    id: 'robots',
    slug: 'robots',
    entry: { kind: 'robots' },
    en: {
      title: 'Factorio Bot Factory Blueprint Generator — Logistic Robot Layouts | Factorio Blueprint Studio',
      description: 'Generate verified Factorio logistic robot factory blueprints with requester and provider chests, roboports, fleet sizing and throughput checks directly in your browser.',
      ogTitle: 'Factorio Logistic Robot Factory Blueprint Generator',
      ogDescription: 'Build compact Factorio bot-based factory blueprints with automatic requester chests, roboports and robot fleet sizing.',
      imageAlt: 'Factorio logistic robot factory blueprint generated in Factorio Blueprint Studio',
      keywords: [
        'Factorio bot factory blueprint',
        'Factorio logistic robot mall generator',
        'Factorio roboport blueprint',
        'Factorio requester chest layout'
      ],
      featureList: [
        'Compact logistic robot factory layouts for any item target',
        'Automatic requester chest filters and provider chest placement',
        'Roboport logistic coverage and charger capacity checks',
        'Calculated logistic robot fleet count for steady-state throughput'
      ],
      breadcrumbName: 'Robot Factories',
      noscriptHeading: 'Factorio Bot Factory Blueprint Generator',
      noscriptSummary: 'Generate verified Factorio logistic robot factory blueprints with requester chests, provider chests, roboports and calculated robot fleet counts.',
      noscriptHint: 'Enable JavaScript to configure and export your Factorio bot factory blueprint.'
    },
    uk: {
      title: 'Генератор креслень фабрик на роботах Factorio — логістична мережа | Factorio Blueprint Studio',
      description: 'Генеруйте перевірені креслення фабрик на логістичних роботах для Factorio зі скринями запиту й постачання, робопортами та розрахунком кількості роботів у браузері.',
      ogTitle: 'Генератор фабрик на роботах Factorio',
      ogDescription: 'Будуйте компактні фабрики на логістичних роботах Factorio з автоматичними скринями запиту, робопортами та розрахунком флоту.',
      imageAlt: 'Креслення фабрики на роботах Factorio у Factorio Blueprint Studio',
      keywords: [
        'Factorio фабрика на роботах креслення',
        'логістичні роботи Factorio',
        'робопорти Factorio креслення',
        'скрині запиту Factorio'
      ],
      featureList: [
        'Компактні фабрики на логістичних роботах для будь-яких предметів',
        'Автоматичні фільтри скринь запиту та розміщення скринь постачання',
        'Перевірка покриття логістичної мережі та зарядки робопортів',
        'Точний розрахунок необхідної кількості логістичних роботів'
      ],
      breadcrumbName: 'Фабрики на роботах',
      noscriptHeading: 'Генератор креслень фабрик на роботах Factorio',
      noscriptSummary: 'Генеруйте перевірені креслення фабрик на логістичних роботах для Factorio зі скринями запиту, робопортами та розрахунком необхідного флоту роботів.',
      noscriptHint: 'Увімкніть JavaScript, щоб налаштувати та скопіювати креслення фабрики на роботах.'
    }
  },
  {
    id: 'ship',
    slug: 'ship',
    entry: { kind: 'ship' },
    en: {
      title: 'Factorio Space Age Ship Blueprint Generator — Inner Planets, Aquilo & Promethium | Factorio Blueprint Studio',
      description: 'Generate flight-tested Factorio Space Age space platform and ship blueprints for Nauvis, Vulcanus, Gleba, Fulgora, Aquilo and promethium runs with turrets, fuel and schedules.',
      ogTitle: 'Factorio Space Age Ship & Space Platform Blueprint Generator',
      ogDescription: 'Create flight-tested Space Age space ships for inner planets, Aquilo and promethium science with thrusters, turrets, asteroid processing and power.',
      imageAlt: 'Factorio Space Age ship blueprint generated in Factorio Blueprint Studio',
      keywords: [
        'Factorio Space Age ship blueprint',
        'Factorio space platform generator',
        'Factorio Aquilo ship blueprint',
        'Factorio promethium ship blueprint',
        'Factorio Vulcanus Gleba Fulgora ship'
      ],
      featureList: [
        'Flight-tested ships for Nauvis, Vulcanus, Gleba, Fulgora, Aquilo and promethium runs',
        'Complete asteroid collectors, crushers, fuel and oxidizer chemistry',
        'Gun, rocket and railgun turret defense tailored to destination hazards',
        'Solar, nuclear or fusion onboard power and ready-to-use route schedules'
      ],
      breadcrumbName: 'Space Age Ships',
      noscriptHeading: 'Factorio Space Age Ship Blueprint Generator',
      noscriptSummary: 'Generate flight-tested Factorio Space Age space platform and ship blueprints for inner planets, Aquilo and promethium runs, complete with thrusters, turrets, asteroid processing, power and schedules.',
      noscriptHint: 'Enable JavaScript to customize and export your Factorio Space Age ship blueprint.'
    },
    uk: {
      title: 'Генератор креслень кораблів Factorio Space Age — Аквіло, прометій і планети | Factorio Blueprint Studio',
      description: 'Генеруйте перевірені у польоті космічні платформи та кораблі Factorio Space Age для Наувісу, Вулкануса, Глеби, Фульгори, Аквіло та прометію з турелями, паливом і розкладом.',
      ogTitle: 'Генератор кораблів Factorio Space Age — космічні платформи',
      ogDescription: 'Створюйте перевірені у польоті космічні кораблі Space Age для внутрішніх планет, Аквіло та прометію з двигунами, турелями й живленням.',
      imageAlt: 'Креслення космічного корабля Factorio Space Age у Factorio Blueprint Studio',
      keywords: [
        'Factorio Space Age корабель креслення',
        'космічна платформа Factorio',
        'корабель на Аквіло Factorio',
        'корабель для прометію Factorio'
      ],
      featureList: [
        'Перевірені у польоті кораблі для Наувісу, Вулкануса, Глеби, Фульгори, Аквіло та прометію',
        'Збір і дроблення астероїдів, виробництво палива та окислювача',
        'Оборона турелями під небезпеку обраного маршруту',
        'Сонячне, атомне або термоядерне живлення та готовий розклад польоту'
      ],
      breadcrumbName: 'Кораблі Space Age',
      noscriptHeading: 'Генератор креслень кораблів Factorio Space Age',
      noscriptSummary: 'Генеруйте перевірені у польоті космічні платформи та кораблі Factorio Space Age для внутрішніх планет, Аквіло та прометію з турелями, паливом, живленням і розкладом.',
      noscriptHint: 'Увімкніть JavaScript, щоб налаштувати та скопіювати креслення космічного корабля.'
    }
  },
  {
    id: 'space-age',
    slug: 'space-age',
    entry: { game: 'space-age' },
    en: {
      title: 'Factorio Space Age Factory Blueprint Generator — Vulcanus, Gleba, Fulgora & Aquilo | Factorio Blueprint Studio',
      description: 'Plan and generate Factorio Space Age factory blueprints for Nauvis, Vulcanus, Gleba spoilage chains, Fulgora scrap recycling, Aquilo and space platforms with the HiGHS LP solver.',
      ogTitle: 'Factorio Space Age Blueprint Generator — All Planets',
      ogDescription: 'Generate verified Space Age factory blueprints for Vulcanus foundries, Gleba biochambers, Fulgora electromagnetic plants, Aquilo and space platforms.',
      imageAlt: 'Factorio Space Age factory blueprint generated in Factorio Blueprint Studio',
      keywords: [
        'Factorio Space Age blueprint generator',
        'Factorio Gleba blueprint',
        'Factorio Vulcanus foundry blueprint',
        'Factorio Fulgora scrap recycling blueprint',
        'Factorio Aquilo blueprint',
        'Factorio Space Age science pack blueprint'
      ],
      featureList: [
        'HiGHS linear programming solver for cyclic Space Age recipes and byproducts',
        'Dedicated support for Nauvis, Vulcanus, Gleba, Fulgora, Aquilo and space platforms',
        'Gleba spoilage freshness analysis and catalyst/nutrient handling',
        'Space Age machines: Foundry, Electromagnetic plant, Biochamber and Cryogenic plant'
      ],
      breadcrumbName: 'Space Age Factories',
      noscriptHeading: 'Factorio Space Age Factory Blueprint Generator',
      noscriptSummary: 'Plan and generate verified Factorio Space Age factory blueprints for Nauvis, Vulcanus, Gleba, Fulgora, Aquilo and space platforms using the in-browser HiGHS linear solver.',
      noscriptHint: 'Enable JavaScript to generate Space Age factory blueprints in your browser.'
    },
    uk: {
      title: 'Генератор креслень фабрик Factorio Space Age — Вулканус, Глеба, Фульгора, Аквіло | Factorio Blueprint Studio',
      description: 'Плануйте й генеруйте креслення фабрик Factorio Space Age для Наувісу, Вулкануса, Глеби (з псуванням), Фульгори, Аквіло та космічних платформ із LP-оптимізатором HiGHS.',
      ogTitle: 'Генератор фабрик Factorio Space Age — усі планети',
      ogDescription: 'Генеруйте перевірені креслення Space Age для ливарень Вулкануса, біокамер Глеби, електромагнітних заводів Фульгори, Аквіло та космічних платформ.',
      imageAlt: 'Креслення фабрики Factorio Space Age у Factorio Blueprint Studio',
      keywords: [
        'Factorio Space Age фабрика креслення',
        'Factorio Глеба креслення',
        'Factorio Вулканус ливарня креслення',
        'Factorio Фульгора переробка брухту',
        'Factorio Аквіло креслення'
      ],
      featureList: [
        'LP-оптимізатор HiGHS для циклічних рецептів і побічних продуктів Space Age',
        'Підтримка Наувісу, Вулкануса, Глеби, Фульгори, Аквіло та космічних платформ',
        'Аналіз свіжості та псування продуктів на Глебі',
        'Машини Space Age: ливарня, електромагнітний завод, біокамера та кріогенний завод'
      ],
      breadcrumbName: 'Фабрики Space Age',
      noscriptHeading: 'Генератор креслень фабрик Factorio Space Age',
      noscriptSummary: 'Плануйте й генеруйте перевірені креслення фабрик Factorio Space Age для Наувісу, Вулкануса, Глеби, Фульгори, Аквіло та космічних платформ у браузері.',
      noscriptHint: 'Увімкніть JavaScript, щоб генерувати креслення фабрик Space Age.'
    }
  },
  {
    id: 'map',
    slug: 'map',
    entry: { page: 'map' },
    en: {
      title: 'Factorio Map Seed Viewer & Base Planner — Preview Ore Patches Online | Factorio Blueprint Studio',
      description: 'Preview Factorio 2.0 & Space Age map seeds online for Nauvis, Vulcanus, Gleba, Fulgora and Aquilo, paste your base blueprint and plan new factory blocks beside it.',
      ogTitle: 'Factorio Map Seed Viewer & Base Planner Online',
      ogDescription: 'Enter any Factorio map seed to preview terrain and ore patches, locate your pasted base and place new factory blueprints around it.',
      imageAlt: 'Factorio map seed preview and base layout planner in Factorio Blueprint Studio',
      keywords: [
        'Factorio map seed viewer',
        'Factorio seed preview online',
        'Factorio map generator preview',
        'Factorio Space Age map seed',
        'Factorio base planner'
      ],
      featureList: [
        'Preview Factorio 2.0 and 2.1 map seeds directly in the browser',
        'Terrain and resource deposits for Nauvis, Vulcanus, Gleba, Fulgora and Aquilo',
        'Paste an existing base blueprint to inspect inputs and place new blocks beside it',
        'Drills on the real shape of an ore patch and pumpjacks on the real wells of your seed',
        'Collision checks for water, cliffs, occupied tiles and offshore pumps'
      ],
      breadcrumbName: 'Map Seed Viewer',
      noscriptHeading: 'Factorio Map Seed Viewer & Base Planner',
      noscriptSummary: 'Preview Factorio 2.0 and Space Age map seeds online for Nauvis, Vulcanus, Gleba, Fulgora and Aquilo, paste your existing base blueprint and plan new factory blocks around terrain and resource patches.',
      noscriptHint: 'Enable JavaScript to preview Factorio map seeds in your browser.'
    },
    uk: {
      title: 'Перегляд карти Factorio за сідом онлайн — планувальник бази | Factorio Blueprint Studio',
      description: 'Переглядайте карти Factorio 2.0 та Space Age за сідом онлайн для Наувісу, Вулкануса, Глеби, Фульгори й Аквіло, вставляйте свою базу та розміщуйте нові блоки поруч.',
      ogTitle: 'Перегляд карти Factorio за сідом онлайн',
      ogDescription: 'Введіть будь-який сід карти Factorio, щоб побачити рельєф і родовища ресурсів, знайти свою базу та спланувати нові цехи поруч.',
      imageAlt: 'Перегляд карти Factorio за сідом у Factorio Blueprint Studio',
      keywords: [
        'карта Factorio за сідом онлайн',
        'перегляд сіду Factorio',
        'генератор карти Factorio',
        'планувальник бази Factorio'
      ],
      featureList: [
        'Перегляд карт Factorio 2.0 та 2.1 за сідом безпосередньо у браузері',
        'Рельєф і родовища для Наувісу, Вулкануса, Глеби, Фульгори та Аквіло',
        'Вставка креслення наявної бази для планування нових блоків поруч',
        'Бури за справжньою формою покладу та качалки на справжніх свердловинах вашого сіда',
        'Перевірка перетинів із водою, скелями, будівлями та помпами'
      ],
      breadcrumbName: 'Карта за сідом',
      noscriptHeading: 'Перегляд карти Factorio за сідом онлайн',
      noscriptSummary: 'Переглядайте карти Factorio 2.0 та Space Age за сідом онлайн для Наувісу, Вулкануса, Глеби, Фульгори й Аквіло, вставляйте свою базу та плануйте розміщення нових блоків.',
      noscriptHint: 'Увімкніть JavaScript, щоб переглядати карти Factorio у браузері.'
    }
  },
  {
    id: 'analysis',
    slug: 'analysis',
    entry: { page: 'analysis' },
    en: {
      title: 'Factorio Blueprint Analyzer — What Any Blueprint Makes & Its Bottleneck | Factorio Blueprint Studio',
      description: 'Paste any Factorio 2.0 or Space Age blueprint or book and see what it makes per second, what it needs, its bottleneck, idle machines, materials and power — free in your browser.',
      ogTitle: 'Factorio Blueprint Analyzer — Rates, Bottleneck & Materials',
      ogDescription: 'Paste a Factorio blueprint made by anybody: output per second, inputs, machine load, the bottleneck, bill of materials and power.',
      imageAlt: 'Analysis of a pasted Factorio blueprint in Factorio Blueprint Studio',
      keywords: [
        'Factorio blueprint analyzer',
        'Factorio blueprint viewer',
        'Factorio blueprint calculator',
        'Factorio bottleneck finder',
        'Factorio blueprint string decoder'
      ],
      featureList: [
        'Output and input rates of any pasted Factorio 2.0 or Space Age blueprint or book',
        'Machine load by recipe, with the machines that lack materials and the bottleneck',
        'Drawing of the blueprint with a tooltip for every belt and machine',
        'Upgrade in place: better belts, inserters and machines on the same tiles, with the calculated rate before and after',
        'Test run of the blueprint item by item, without the game',
        'Bill of materials, raw cost, size and electricity'
      ],
      breadcrumbName: 'Blueprint Analysis',
      noscriptHeading: 'Factorio Blueprint Analyzer',
      noscriptSummary: 'Paste any Factorio 2.0 or Space Age blueprint string or book to see its drawing, what it makes per second, what it needs, which machines lack materials, the bottleneck, the bill of materials and the electricity it takes. The rates are calculated, not measured in the game.',
      noscriptHint: 'Enable JavaScript to analyse Factorio blueprints in your browser.'
    },
    uk: {
      title: 'Аналіз креслень Factorio онлайн — що виробляє й де вузьке місце | Factorio Blueprint Studio',
      description: 'Вставте будь-яке креслення або книгу Factorio 2.0 чи Space Age: побачите, що воно виробляє за секунду, чого потребує, де вузьке місце, матеріали й електрику — у браузері.',
      ogTitle: 'Аналіз креслень Factorio — швидкості, вузьке місце й матеріали',
      ogDescription: 'Вставте чиєсь креслення Factorio: вихід за секунду, входи, завантаження машин, вузьке місце, список матеріалів і електрика.',
      imageAlt: 'Аналіз вставленого креслення Factorio у Factorio Blueprint Studio',
      keywords: [
        'аналіз креслення Factorio',
        'перегляд креслень Factorio онлайн',
        'калькулятор креслень Factorio',
        'розшифрувати рядок креслення Factorio'
      ],
      featureList: [
        'Вихід і входи будь-якого креслення чи книги Factorio 2.0 та Space Age',
        'Завантаження машин за рецептами, машини, яким бракує матеріалів, і вузьке місце',
        'Малюнок креслення з підказкою для кожної стрічки й машини',
        'Покращення на місці: кращі стрічки, маніпулятори й машини на тих самих тайлах, із розрахунком до і після',
        'Пробний запуск креслення предмет за предметом, без гри',
        'Список матеріалів, сировина на будівництво, розмір і електрика'
      ],
      breadcrumbName: 'Аналіз креслення',
      noscriptHeading: 'Аналіз креслень Factorio онлайн',
      noscriptSummary: 'Вставте рядок креслення або книги Factorio 2.0 чи Space Age, щоб побачити малюнок, що воно виробляє за секунду, чого потребує, яким машинам бракує матеріалів, вузьке місце, список матеріалів і потрібну електрику. Швидкості пораховано, а не виміряно в грі.',
      noscriptHint: 'Увімкніть JavaScript, щоб аналізувати креслення Factorio у браузері.'
    }
  }
];

const escapeHtml = (value) => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

const escapeXml = escapeHtml;

/** Canonical URL for a topic and language, always ending with `/`. */
export function pageUrl(topic, locale) {
  const parts = [];
  if (locale !== 'en') parts.push(locale);
  if (topic.slug) parts.push(topic.slug);
  return parts.length ? `${SITE_URL}${parts.join('/')}/` : SITE_URL;
}

/** Output file path inside `dist/` for a topic and language. */
export function pageFileName(topic, locale) {
  const parts = [];
  if (locale !== 'en') parts.push(locale);
  if (topic.slug) parts.push(topic.slug);
  return parts.length ? `${parts.join('/')}/index.html` : 'index.html';
}

/** Entry payload embedded in `<meta name="fbs-entry">` so the app opens the matching route cleanly. */
export function entryPayload(topic, locale) {
  /** @type {Record<string, string>} */
  const payload = { ...topic.entry };
  // Root English `/` preserves browser-language auto-detection for visitors; explicit subpages open in their declared locale until the visitor chooses another.
  if (locale !== 'en' || topic.slug !== '') payload.locale = locale;
  return payload;
}

/** JSON-LD structured data (`WebApplication` + `BreadcrumbList` for subpages). */
export function buildJsonLd(topic, locale) {
  const meta = topic[locale];
  const url = pageUrl(topic, locale);
  const home = SEO_TOPICS[0];
  const app = {
    '@type': 'WebApplication',
    '@id': `${url}#app`,
    name: topic.slug === '' ? 'Factorio Blueprint Studio' : `${meta.breadcrumbName} — Factorio Blueprint Studio`,
    alternateName: 'FBS',
    url,
    description: meta.description,
    applicationCategory: 'UtilitiesApplication',
    applicationSubCategory: 'Factorio Blueprint Generator',
    operatingSystem: 'Any',
    browserRequirements: 'Requires JavaScript and WebAssembly',
    inLanguage: locale === 'en' ? ['en', 'uk'] : ['uk', 'en'],
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    image: SOCIAL_IMAGE_URL,
    license: `${REPO_URL}/blob/main/LICENSE`,
    codeRepository: REPO_URL,
    keywords: meta.keywords.join(', '),
    featureList: meta.featureList
  };
  if (!topic.slug) {
    return { '@context': 'https://schema.org', ...app };
  }
  const breadcrumb = {
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: home[locale].breadcrumbName, item: pageUrl(home, locale) },
      { '@type': 'ListItem', position: 2, name: meta.breadcrumbName, item: url }
    ]
  };
  return { '@context': 'https://schema.org', '@graph': [app, breadcrumb] };
}

/** Renders the SEO tags inside `<head>` for one topic + locale. */
export function renderSeoHead(topic, locale) {
  const meta = topic[locale];
  const url = pageUrl(topic, locale);
  const enUrl = pageUrl(topic, 'en');
  const ukUrl = pageUrl(topic, 'uk');
  const ogLocale = locale === 'uk' ? 'uk_UA' : 'en_US';
  const altLocale = locale === 'uk' ? 'en_US' : 'uk_UA';
  const payload = entryPayload(topic, locale);
  const jsonLd = JSON.stringify(buildJsonLd(topic, locale)).replaceAll('<', '\\u003c');
  const lines = [
    `    <title>${escapeHtml(meta.title)}</title>`,
    `    <meta name="description" content="${escapeHtml(meta.description)}" />`,
    `    <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />`,
    `    <meta name="application-name" content="Factorio Blueprint Studio" />`,
    `    <link rel="canonical" href="${escapeHtml(url)}" />`,
    `    <link rel="alternate" hreflang="en" href="${escapeHtml(enUrl)}" />`,
    `    <link rel="alternate" hreflang="uk" href="${escapeHtml(ukUrl)}" />`,
    `    <link rel="alternate" hreflang="x-default" href="${escapeHtml(enUrl)}" />`,
    `    <meta property="og:site_name" content="Factorio Blueprint Studio" />`,
    `    <meta property="og:type" content="website" />`,
    `    <meta property="og:locale" content="${ogLocale}" />`,
    `    <meta property="og:locale:alternate" content="${altLocale}" />`,
    `    <meta property="og:title" content="${escapeHtml(meta.ogTitle)}" />`,
    `    <meta property="og:description" content="${escapeHtml(meta.ogDescription)}" />`,
    `    <meta property="og:url" content="${escapeHtml(url)}" />`,
    `    <meta property="og:image" content="${escapeHtml(SOCIAL_IMAGE_URL)}" />`,
    `    <meta property="og:image:type" content="image/jpeg" />`,
    `    <meta property="og:image:width" content="${SOCIAL_IMAGE_WIDTH}" />`,
    `    <meta property="og:image:height" content="${SOCIAL_IMAGE_HEIGHT}" />`,
    `    <meta property="og:image:alt" content="${escapeHtml(meta.imageAlt)}" />`,
    `    <meta name="twitter:card" content="summary_large_image" />`,
    `    <meta name="twitter:title" content="${escapeHtml(meta.ogTitle)}" />`,
    `    <meta name="twitter:description" content="${escapeHtml(meta.ogDescription)}" />`,
    `    <meta name="twitter:image" content="${escapeHtml(SOCIAL_IMAGE_URL)}" />`,
    `    <meta name="twitter:image:alt" content="${escapeHtml(meta.imageAlt)}" />`,
    ...(Object.keys(payload).length
      ? [`    <meta name="fbs-entry" content="${escapeHtml(JSON.stringify(payload))}" />`] : []),
    `    <script type="application/ld+json">${jsonLd}</script>`
  ];
  return lines.join('\n');
}

/** Renders the `<noscript>` summary shown only when JavaScript is disabled. */
export function renderNoscript(topic, locale) {
  const meta = topic[locale];
  const otherLocale = locale === 'en' ? 'uk' : 'en';
  const switchLabel = otherLocale === 'uk' ? 'Українська версія' : 'English version';
  const links = SEO_TOPICS.map((item) => `<li><a href="${escapeHtml(pageUrl(item, locale))}">${escapeHtml(item[locale].breadcrumbName)}</a></li>`).join('');
  return [
    '    <noscript>',
    '      <main>',
    `        <h1>${escapeHtml(meta.noscriptHeading)}</h1>`,
    `        <p>${escapeHtml(meta.noscriptSummary)}</p>`,
    `        <ul>${meta.featureList.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`,
    `        <nav aria-label="Tools"><ul>${links}<li><a href="${escapeHtml(pageUrl(topic, otherLocale))}" hreflang="${otherLocale}">${switchLabel}</a></li></ul></nav>`,
    `        <p>${escapeHtml(meta.noscriptHint)}</p>`,
    '      </main>',
    '    </noscript>'
  ].join('\n');
}

const headBlock = /<!-- seo:head:start -->[\s\S]*?<!-- seo:head:end -->/;
const noscriptBlock = /<!-- seo:noscript:start -->[\s\S]*?<!-- seo:noscript:end -->/;
const htmlLangAttr = /<html\s+lang="[^"]*"/;

/** Transforms a built `index.html` into the HTML for a specific topic and locale. */
export function renderEntryHtml(templateHtml, topic, locale) {
  if (!headBlock.test(templateHtml) || !noscriptBlock.test(templateHtml)) {
    throw new Error('index.html is missing SEO placeholder comments (seo:head / seo:noscript)');
  }
  return templateHtml
    .replace(htmlLangAttr, `<html lang="${locale}"`)
    .replace(headBlock, `<!-- seo:head:start -->\n${renderSeoHead(topic, locale)}\n    <!-- seo:head:end -->`)
    .replace(noscriptBlock, `<!-- seo:noscript:start -->\n${renderNoscript(topic, locale)}\n    <!-- seo:noscript:end -->`);
}

/** `robots.txt` allowing full indexing and pointing crawlers to the sitemap. */
export function buildRobotsTxt() {
  return `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}${SITEMAP_FILE}\n`;
}

/** `sitemap.xml` listing all canonical EN and UK entry URLs with reciprocal `hreflang` links. */
export function buildSitemapXml() {
  /** @type {SeoLocale[]} */
  const locales = ['en', 'uk'];
  const entries = [];
  for (const topic of SEO_TOPICS) {
    const enUrl = pageUrl(topic, 'en');
    const ukUrl = pageUrl(topic, 'uk');
    for (const locale of locales) {
      entries.push([
        '  <url>',
        `    <loc>${escapeXml(pageUrl(topic, locale))}</loc>`,
        `    <xhtml:link rel="alternate" hreflang="en" href="${escapeXml(enUrl)}" />`,
        `    <xhtml:link rel="alternate" hreflang="uk" href="${escapeXml(ukUrl)}" />`,
        `    <xhtml:link rel="alternate" hreflang="x-default" href="${escapeXml(enUrl)}" />`,
        '  </url>'
      ].join('\n'));
    }
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...entries,
    '</urlset>',
    ''
  ].join('\n');
}

/** @returns {import('vite').Plugin} */
export function seoFiles() {
  return {
    name: 'fbs-seo-files',
    enforce: 'post',
    transformIndexHtml(html) {
      return renderEntryHtml(html, SEO_TOPICS[0], 'en');
    },
    configureServer(server) {
      const base = server.config.base;
      server.middlewares.use(`${base}${ROBOTS_FILE}`, (_request, response) => {
        response.setHeader('Content-Type', 'text/plain; charset=utf-8');
        response.end(buildRobotsTxt());
      });
      server.middlewares.use(`${base}${SITEMAP_FILE}`, (_request, response) => {
        response.setHeader('Content-Type', 'application/xml; charset=utf-8');
        response.end(buildSitemapXml());
      });
    },
    generateBundle(_options, bundle) {
      const rootAsset = bundle['index.html'];
      if (!rootAsset || rootAsset.type !== 'asset') {
        throw new Error('fbs-seo-files: built index.html was not found in the Rollup bundle');
      }
      const template = String(rootAsset.source);
      /** @type {SeoLocale[]} */
      const locales = ['en', 'uk'];
      for (const topic of SEO_TOPICS) {
        for (const locale of locales) {
          const fileName = pageFileName(topic, locale);
          if (fileName === 'index.html') continue;
          this.emitFile({ type: 'asset', fileName, source: renderEntryHtml(template, topic, locale) });
        }
      }
      this.emitFile({ type: 'asset', fileName: ROBOTS_FILE, source: buildRobotsTxt() });
      this.emitFile({ type: 'asset', fileName: SITEMAP_FILE, source: buildSitemapXml() });
    }
  };
}
