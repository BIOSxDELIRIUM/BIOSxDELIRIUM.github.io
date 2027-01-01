/**
 * Интерактивный практикум Го: 5 коротких ходов прямо на доске.
 * Все позиции проверены под китайский подсчёт и правила захвата.
 */

import { formatLiberties, formatPoints } from '../i18n/ru-copy.js';

const EMPTY = 0;
const BLACK = 1;
const WHITE = 2;

function isTarget(lesson, x, y) {
  return lesson.targetPoints.some((pt) => pt.x === x && pt.y === y);
}

/**
 * Создаёт чистую позицию урока без записи стартовых камней в историю и без влияния на Ко.
 * Поддерживает GoGame из `src/engine/go-rules.js`.
 */
export function createLessonGame(lesson, GoGameClass) {
  const komi = lesson.id === 'territory' ? 0.5 : 6.5;
  const game = new GoGameClass({ size: lesson.size, komi, handicap: 0 });
  game.board.fill(EMPTY);

  for (const stone of lesson.initialStones) {
    const idx = stone.y * lesson.size + stone.x;
    game.board[idx] = stone.color;
  }

  game.turn = lesson.playerColor;
  game.koPoint = null;
  game.lastMove = null;
  game.history = [];
  game.consecutivePasses = 0;
  game.phase = 'playing';
  game.captures = { [BLACK]: 0, [WHITE]: 0 };
  if (game.deadStones && typeof game.deadStones.clear === 'function') {
    game.deadStones.clear();
  }

  // Если движок хранит Zobrist-хэш позиции, аккуратно пересчитываем его под стартовую расстановку.
  if (typeof game._computeHash === 'function') {
    const hash = game._computeHash();
    if ('_hash' in game) game._hash = hash;
    if (game._positionHashes && typeof game._positionHashes.clear === 'function') {
      game._positionHashes.clear();
      game._positionHashes.add(hash);
    }
    if (game.positionHashes && typeof game.positionHashes.clear === 'function') {
      game.positionHashes.clear();
      game.positionHashes.add(hash);
    }
  } else if (typeof game.recomputeHash === 'function') {
    game.recomputeHash();
  }

  return game;
}

export const DOJO_LESSONS = [
  {
    id: 'liberties',
    stepNumber: 1,
    totalSteps: 5,
    size: 5,
    title: 'Дыхания камня',
    prompt: 'Поставь чёрный камень на пересечение линий в центре. У него появятся дыхания.',
    hintText: 'Нажми на подсвеченную точку в середине доски.',
    initialStones: [],
    playerColor: BLACK,
    targetPoints: [{ x: 2, y: 2 }],
    highlightLiberties: true,
    highlightTerritory: false,
    successTitle: 'Четыре дыхания',
    successText: 'Свободные соседи по вертикали и горизонтали дают дыхания, дамэ. Диагонали не считаются.',
    validate(game, moveX, moveY) {
      const group = game.getGroup(moveX, moveY);
      const libs = group ? group.liberties.length : 0;
      if (libs === 4) {
        return {
          solved: true,
          feedbackRu: `У камня ${formatLiberties(libs)}: сверху, снизу, слева и справа.`,
        };
      }
      if (libs <= 2) {
        return {
          solved: false,
          feedbackRu: `В углу у камня только ${formatLiberties(libs)}.`,
          nudgeRu: `В углу у камня только ${formatLiberties(libs)}. Поставь ближе к центру, там их 4.`,
        };
      }
      if (libs === 3) {
        return {
          solved: false,
          feedbackRu: `У края у камня ${formatLiberties(libs)}.`,
          nudgeRu: `У края у камня ${formatLiberties(libs)}. Поставь ближе к центру, там их 4.`,
        };
      }
      return {
        solved: false,
        feedbackRu: `У камня ${formatLiberties(libs)}.`,
        nudgeRu: `У камня ${formatLiberties(libs)}. Поставь ближе к центру, там их 4.`,
      };
    },
  },
  {
    id: 'capture',
    stepNumber: 2,
    totalSteps: 5,
    size: 5,
    title: 'Захват',
    prompt: 'Белый камень остался с одним дыханием, в атари. Закрой последнюю свободную точку.',
    hintText: 'Нажми на янтарную точку прямо под белым камнем.',
    initialStones: [
      { x: 2, y: 2, color: WHITE },
      { x: 1, y: 2, color: BLACK },
      { x: 3, y: 2, color: BLACK },
      { x: 2, y: 1, color: BLACK },
    ],
    playerColor: BLACK,
    targetPoints: [{ x: 2, y: 3 }],
    highlightLiberties: true,
    highlightTerritory: false,
    successTitle: 'Камень взят',
    successText: 'Когда у камня или группы не остаётся дыханий, их снимают с доски в чашу.',
    validate(game, moveX, moveY, playResult) {
      const capturedCount = playResult && Array.isArray(playResult.captured)
        ? playResult.captured.length
        : 0;
      if (isTarget(this, moveX, moveY) && capturedCount > 0) {
        return {
          solved: true,
          feedbackRu: 'Белый камень снят с доски и уходит к тебе в чашу.',
        };
      }
      return {
        solved: false,
        feedbackRu: 'Белый камень ещё дышит.',
        nudgeRu: 'Белый камень ещё дышит. Закрой янтарную точку прямо под ним.',
      };
    },
  },
  {
    id: 'save-group',
    stepNumber: 3,
    totalSteps: 5,
    size: 5,
    title: 'Спаси своих',
    prompt: 'Верхний чёрный камень в атари. Соедини его с нижним, чтобы спасти от захвата.',
    hintText: 'Поставь камень между двумя чёрными по центру.',
    initialStones: [
      { x: 1, y: 2, color: WHITE },
      { x: 2, y: 1, color: WHITE },
      { x: 3, y: 2, color: WHITE },
      { x: 2, y: 2, color: BLACK },
      { x: 2, y: 4, color: BLACK },
    ],
    playerColor: BLACK,
    targetPoints: [{ x: 2, y: 3 }],
    highlightLiberties: true,
    highlightTerritory: false,
    successTitle: 'Общее дыхание',
    successText: 'Соседние камни одного цвета дышат вместе. Снимать такую группу можно только целиком.',
    validate(game, moveX, moveY) {
      const group = game.getGroup(2, 2);
      const libs = group ? group.liberties.length : 0;
      if (isTarget(this, moveX, moveY) && libs >= 3) {
        return {
          solved: true,
          feedbackRu: `Камни соединились: вместо одного дыхания стало ${formatLiberties(libs)}.`,
        };
      }
      return {
        solved: false,
        feedbackRu: 'Верхний камень всё ещё в атари.',
        nudgeRu: 'Верхний камень всё ещё в атари. Поставь свой прямо между двумя чёрными.',
      };
    },
  },
  {
    id: 'two-eyes',
    stepNumber: 4,
    totalSteps: 5,
    size: 7,
    title: 'Два глаза',
    prompt: 'Белые окружили чёрную стену. Раздели пустую полосу внутри на две отдельные точки.',
    hintText: 'Поставь камень в середину из трёх пустых точек у верхнего края.',
    initialStones: [
      { x: 1, y: 0, color: BLACK },
      { x: 5, y: 0, color: BLACK },
      { x: 1, y: 1, color: BLACK },
      { x: 2, y: 1, color: BLACK },
      { x: 3, y: 1, color: BLACK },
      { x: 4, y: 1, color: BLACK },
      { x: 5, y: 1, color: BLACK },
      { x: 0, y: 0, color: WHITE },
      { x: 0, y: 1, color: WHITE },
      { x: 0, y: 2, color: WHITE },
      { x: 1, y: 2, color: WHITE },
      { x: 2, y: 2, color: WHITE },
      { x: 3, y: 2, color: WHITE },
      { x: 4, y: 2, color: WHITE },
      { x: 5, y: 2, color: WHITE },
      { x: 6, y: 2, color: WHITE },
      { x: 6, y: 1, color: WHITE },
      { x: 6, y: 0, color: WHITE },
    ],
    playerColor: BLACK,
    targetPoints: [{ x: 3, y: 0 }],
    highlightLiberties: true,
    highlightTerritory: false,
    successTitle: 'Вечная жизнь',
    successText: 'Белым нельзя сходить в один глаз из-за самоубийства, а оба сразу не занять.',
    validate(game, moveX, moveY) {
      if (isTarget(this, moveX, moveY)) {
        return {
          solved: true,
          feedbackRu: 'Два отдельных глаза готовы. Эту группу уже не снять.',
        };
      }
      if ((moveX === 2 || moveX === 4) && moveY === 0) {
        return {
          solved: false,
          feedbackRu: 'Так внутри остаётся одно общее пространство.',
          nudgeRu: 'Сбоку остаётся одно пространство, белые вклинятся. Ставь в середину просвета.',
        };
      }
      return {
        solved: false,
        feedbackRu: 'Внутри стены остался один большой просвет.',
        nudgeRu: 'Внутри стены один просвет. Займи среднюю из трёх пустых точек сверху.',
      };
    },
  },
  {
    id: 'territory',
    stepNumber: 5,
    totalSteps: 5,
    size: 7,
    title: 'Территория',
    prompt: 'В чёрной ограде одна брешь. Закрой её, чтобы закрепить за собой весь угол.',
    hintText: 'Поставь камень в пустой разрыв нижней стены ограды.',
    initialStones: [
      { x: 4, y: 0, color: BLACK },
      { x: 4, y: 1, color: BLACK },
      { x: 4, y: 2, color: BLACK },
      { x: 4, y: 3, color: BLACK },
      { x: 4, y: 4, color: BLACK },
      { x: 3, y: 4, color: BLACK },
      { x: 1, y: 4, color: BLACK },
      { x: 0, y: 4, color: BLACK },
      { x: 5, y: 0, color: WHITE },
      { x: 5, y: 1, color: WHITE },
      { x: 5, y: 2, color: WHITE },
      { x: 5, y: 3, color: WHITE },
      { x: 5, y: 4, color: WHITE },
      { x: 5, y: 5, color: WHITE },
      { x: 4, y: 5, color: WHITE },
      { x: 3, y: 5, color: WHITE },
      { x: 2, y: 5, color: WHITE },
      { x: 1, y: 5, color: WHITE },
      { x: 0, y: 5, color: WHITE },
    ],
    playerColor: BLACK,
    targetPoints: [{ x: 2, y: 4 }],
    highlightLiberties: false,
    highlightTerritory: true,
    successTitle: 'Угол закрыт',
    successText: 'Цель Го — окружить больше пространства. В конце считают камни и пустые точки внутри стен.',
    validate(game, moveX, moveY) {
      if (isTarget(this, moveX, moveY)) {
        const result = game.score();
        const territory = result && result.black ? result.black.territory : 16;
        return {
          solved: true,
          feedbackRu: `Стена замкнута: внутри ${formatPoints(territory)} чёрной территории.`,
        };
      }
      return {
        solved: false,
        feedbackRu: 'Угол всё ещё открыт к белым.',
        nudgeRu: 'Угол всё ещё открыт к белым. Закрой разрыв в нижней чёрной стене.',
      };
    },
  },
];
