/**
 * Естественные русские тексты для «Гобан — Го для двоих».
 * Без канцелярита, штампов и лишнего пафоса.
 */

export function pluralRu(value, one, few, many) {
  const abs = Math.abs(Math.trunc(value));
  const mod100 = abs % 100;
  const mod10 = abs % 10;
  if (mod100 >= 11 && mod100 <= 14) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function formatStones(count) {
  const n = Number.isFinite(count) ? Math.trunc(count) : 0;
  return `${n} ${pluralRu(n, 'камень', 'камня', 'камней')}`;
}

export function formatLiberties(count) {
  const n = Number.isFinite(count) ? Math.trunc(count) : 0;
  return `${n} ${pluralRu(n, 'дыхание', 'дыхания', 'дыханий')}`;
}

export function formatPoints(count) {
  const n = Number.isFinite(count) ? count : 0;
  const isFraction = !Number.isInteger(n);
  const formatted = isFraction ? String(n).replace('.', ',') : String(n);
  if (isFraction) {
    return `${formatted} очка`;
  }
  return `${formatted} ${pluralRu(n, 'очко', 'очка', 'очков')}`;
}

export const EMOTES = [
  { id: 'nice', label: 'Красивый ход' },
  { id: 'oops', label: 'Ой!' },
  { id: 'plan', label: 'Хитрый план' },
  { id: 'think', label: 'Думаю…' },
  { id: 'turn', label: 'Твой ход' },
];

export const RULES_CARDS = [
  {
    id: 'liberties',
    title: 'Дыхания',
    text: 'Камни ставят на пересечения линий. Свободные соседние точки по вертикали и горизонтали дают им дыхания. Соседние камни одного цвета дышат вместе.',
  },
  {
    id: 'capture-ko',
    title: 'Захват и Ко',
    text: 'Если закрыть последнее дыхание камня или группы, их снимают с доски. После взятия одного камня нельзя сразу вернуть прежний вид доски: сначала нужен ход в другое место.',
  },
  {
    id: 'two-eyes',
    title: 'Два глаза',
    text: 'Группа с двумя отдельными пустыми точками внутри неуязвима. Ставить в одну точку сопернику нельзя по правилу самоубийства, а занять обе за один ход невозможно.',
  },
  {
    id: 'scoring',
    title: 'Подсчёт очков',
    text: 'Цель партии — окружить больше пространства. После двух пасов подряд считаются все живые камни на доске и пустые пересечения внутри своих стен, а белые получают коми за второй ход.',
  },
];

export const RU_COPY = {
  app: {
    title: 'Гобан',
    subtitle: 'Го для двоих',
    continueMatch: 'Продолжить партию',
    continueHint: 'Незавершённая партия сохранена на этом телефоне.',
  },
  colors: {
    black: 'Чёрные',
    white: 'Белые',
    blackShort: 'Ч',
    whiteShort: 'Б',
    yourTurn: 'Твой ход',
    partnerTurn: 'Ход партнёра',
    senseiTurn: 'Думает Сэнсэй',
    pass: 'Пас',
  },
  modes: {
    twoPhones: 'Вдвоём на двух телефонах',
    dojo: 'Научиться за минуту',
    sensei: 'Партия с Сэнсэем',
    sameScreen: 'На одном экране',
    twoPhonesHint: 'По QR-коду или по ссылке из мессенджера',
    dojoHint: 'Пять коротких ходов прямо на доске',
    senseiHint: 'Спокойный соперник и подсказки по ходу игры',
    sameScreenHint: 'Один телефон между вами на столе',
  },
  sizes: {
    9: {
      value: 9,
      label: '9×9 · Вечерняя (10 мин)',
      short: '9×9',
      duration: '10 мин',
      desc: 'Быстрая партия для знакомства и тёплого вечера.',
    },
    13: {
      value: 13,
      label: '13×13 · Глубокая (25 мин)',
      short: '13×13',
      duration: '25 мин',
      desc: 'Больше места для углов, границ и неспешного счёта.',
    },
    19: {
      value: 19,
      label: '19×19 · Полная (361 пункт)',
      short: '19×19',
      duration: '45–90 мин',
      desc: 'Классическая доска со всеми формами Го.',
    },
  },
  aiLevels: {
    gentle: {
      id: 'gentle',
      label: 'Спокойный',
      desc: 'Играет мягко и иногда упускает мелочи.',
    },
    balanced: {
      id: 'balanced',
      label: 'Ровный',
      desc: 'Следит за дыханиями и отвечает по делу.',
    },
    strong: {
      id: 'strong',
      label: 'Внимательный',
      desc: 'Глубже считает варианты и строит территорию.',
    },
  },
  room: {
    sheetTitle: 'Играть вдвоём',
    createTab: 'Создать комнату',
    joinTab: 'Войти по коду',
    createButton: 'Создать комнату',
    joinButton: 'Войти',
    waitingTitle: 'Ждём партнёра',
    waitingHint: 'Наведи камеру второго телефона на код или отправь ссылку.',
    scanQr: 'Отсканируй QR-код камерой',
    shareLink: 'Поделиться ссылкой',
    copyLink: 'Скопировать ссылку',
    copied: 'Ссылка скопирована',
    copyCode: 'Скопировать код',
    codeCopied: 'Код скопирован',
    codeLabel: 'Код комнаты',
    codePlaceholder: 'Например, KAYA-4829-7K3M',
    invalidCode: 'Проверь код: обычно он выглядит как KAYA-4829-7K3M.',
    connecting: 'Подключаемся…',
    waiting: 'Ждём партнёра',
    connected: 'Вдвоём на связи',
    reconnecting: 'Восстанавливаем связь…',
    offline: 'Нет связи',
    peerJoined: 'Партнёр за доской. Можно начинать.',
    peerLeft: 'Партнёр ненадолго вышел. Партия ждёт.',
    localLanNote: 'Ходы идут через интернет и зашифрованы: посторонний их не прочтёт.',
    shareText: 'Сыграем в Го? Открой ссылку и заходи за доску.',
    hostColorLabel: 'Твой цвет',
    colorBlackFirst: 'Чёрные (первый ход)',
    colorWhiteSecond: 'Белые (коми)',
    cancel: 'Закрыть',
  },
  illegal: {
    occupied: 'Здесь уже стоит камень. Выбери свободное пересечение.',
    out_of_bounds: 'Край доски. Ставь камень на одно из пересечений.',
    ko: 'Правило Ко: нельзя сразу вернуть прежний вид доски. Сначала сходи в другое место.',
    superko: 'Этот ход повторил бы позицию из партии. Выбери другое место.',
    suicide: 'У камня здесь не останется дыханий, и он никого не захватит.',
    not_playing: 'Сейчас нельзя ставить камни: партия на паузе или идёт подсчёт.',
    not_your_turn: 'Сейчас ход партнёра.',
  },
  whispers: {
    ready: 'Твой ход. Поставь камень на пересечение линий.',
    moveBlack: 'Ход чёрных.',
    moveWhite: 'Ход белых.',
    capture: (count) => `Снято: ${formatStones(count)}.`,
    captureBy: (colorName, count) => `${colorName} забрали ${formatStones(count)}.`,
    atari: 'Атари. У группы осталось одно дыхание.',
    atariSelf: 'Осторожно: у твоей группы осталось одно дыхание.',
    atariEnemy: 'Атари. Ещё один ход сюда снимет камни соперника.',
    pass: (colorName) => `${colorName} сказали «пас».`,
    passSelf: 'Пас. Если партнёр тоже пропустит ход, перейдём к подсчёту.',
    passPartner: 'Партнёр сказал пас. Можно доиграть или тоже пропустить ход.',
    doublePass: 'Оба игрока пропустили ход. Переходим к подсчёту очков.',
    confirmPrompt: 'Поставить камень сюда?',
    thinkingHints: 'Сэнсэй смотрит на доску…',
    noHints: 'Полезных ходов почти не осталось. Можно пасовать.',
    senseiPass: 'Позиция уже закрыта. Сейчас разумно сказать пас.',
    undoDone: 'Ход отменён.',
    replayMode: (moveNum, total) => `Повтор: ход ${moveNum} из ${total}`,
  },
  undo: {
    button: 'Отмена',
    request: 'Попросить отменить ход',
    requestSent: 'Просьба отправлена. Ждём ответа партнёра.',
    partnerRequests: 'Партнёр просит отменить ход',
    accept: 'Отменить',
    decline: 'Продолжить',
    accepted: 'Партнёр согласился отменить ход.',
    declined: 'Партия продолжается без отмены.',
    nothingToUndo: 'Пока нечего отменять.',
  },
  passConfirm: {
    title: 'Пропустить ход?',
    text: 'Если оба игрока спасуют подряд, перейдём к подсчёту очков.',
    confirm: 'Пас',
    cancel: 'Ещё подумаю',
  },
  scoring: {
    title: 'Подсчёт очков',
    explanation: 'Считаем камни на доске и окружённые пустые пересечения. Белые получают коми за второй ход.',
    tapDeadPrompt: 'Нажми на группы, которые уже не спасти, чтобы снять их перед подсчётом.',
    deadMarkedNote: 'Сэнсэй предварительно отметил обречённые камни. Их можно поправить вручную.',
    agree: 'Согласиться со счётом',
    waitingPartner: 'Ждём, когда партнёр подтвердит счёт…',
    resume: 'Вернуться к игре',
    winnerTitle: (winnerName) => `Победили ${winnerName.toLowerCase()}`,
    marginLine: (margin) => `Перевес ${formatPoints(margin)}`,
    blackLabel: 'Чёрные',
    whiteLabel: 'Белые',
    stonesLabel: 'Камни',
    territoryLabel: 'Территория',
    komiLabel: 'Коми',
    totalLabel: 'Итого',
    replayButton: 'Пересмотреть партию',
    playAgainButton: 'Сыграть ещё',
    menuButton: 'В меню',
    exitReplay: 'Закрыть повтор',
  },
  dock: {
    hint: 'Подсказка',
    lenses: 'Линзы',
    undo: 'Отмена',
    pass: 'Пас',
    more: 'Ещё',
    confirm: 'Поставить',
    cancelMove: 'Убрать',
    rules: 'Правила',
    menu: 'Меню',
  },
  lenses: {
    title: 'Линзы и вид',
    showLiberties: 'Дыхание камней',
    showAtari: 'Предупреждение Атари',
    showTerritory: 'Карта территории',
    showCoords: 'Координаты',
    confirmMove: 'Подтверждение хода',
    sound: 'Звук дерева и камня',
    themeLabel: 'Доска',
    themeLight: 'Светлая доска · Кипарис',
    themeDark: 'Вечерняя доска · Кая',
    independentNote: 'Эти настройки видны только на твоём телефоне.',
  },
  moreMenu: {
    title: 'Партия',
    reactions: 'Знаки партнёру',
    replay: 'Пересмотреть партию',
    rules: 'Короткие правила',
    dojo: 'Уроки Го',
    newGame: 'Новая партия',
    leaveRoom: 'Выйти из комнаты',
  },
  dojo: {
    badge: (step, total) => `Урок ${step} из ${total}`,
    hintButton: 'Подсказка',
    nextButton: 'Дальше',
    resetButton: 'Сначала',
    playButton: 'Начать партию',
    doneTitle: 'Правила освоены',
    doneText: 'Все пять шагов пройдены. Можно сразу сыграть вечернюю партию на 9×9.',
    skip: 'Выйти',
  },
  emotes: EMOTES,
  rulesCards: RULES_CARDS,
};
