import { randomInt, randomUUID } from 'node:crypto';

const roundMs = 30_000;

function startRound(start) {
  const waves = [];
  for (let at = 2000; at < roundMs; at += 1200) {
    const beat = waves.length % 5;
    const items = [0, 1].map(side => ({
      lane: randomInt(2),
      kind: beat === 2 ? 'gold' : beat === 1 + side * 2 ? 'burn' : 'corn',
    }));
    waves.push({ at, items });
  }
  return { start, waves, lanes: [null, null], points: 0, pairs: 0, phase: 'playing' };
}

// Resolve all elapsed catches before applying a new input. Only the Room clock
// can advance a wave, including when both pages have collapsed the board.
function advance(board, time) {
  const elapsed = Math.min(roundMs, Math.floor(time - board.start));
  while (board.waves[0]?.at <= elapsed) {
    const { at, items } = board.waves.shift();
    const scores = items.map(({ lane, kind }, side) =>
      board.lanes[side] !== lane ? 0 : kind === 'burn' ? -2 : 1);
    const pair = items[0].kind === 'gold' && scores.every(Boolean);
    if (pair) board.pairs++;
    board.points = Math.max(0, board.points + (pair ? 5 : scores[0] + scores[1]));
    board.last = { at, scores, pair };
  }
  if (elapsed === roundMs) {
    board.phase = 'finished';
    // The next turn must be observed before a direction can start a replay.
    board.turn = randomUUID();
  }
  board.elapsed = elapsed;
}

export function createPopcorn(now) {
  const boards = new Map();
  let revision = 0;

  function newBoard(room) {
    const board = { attempt: room.attempt, turn: randomUUID(), phase: 'idle', lanes: [null, null] };
    boards.set(room.id, board);
    // Retain results for a short wait, never for the full lifetime of a Room.
    const id = room.id;
    function expire() {
      if (boards.get(id) !== board) return;
      if (now() - board.touched >= 60_000) boards.delete(id);
      else setTimeout(expire, 60_000).unref();
    }
    setTimeout(expire, 60_000).unref();
    return board;
  }

  return function updateAndReadBoard(room, role, input) {
    if (room.repair || room.recoveryPlan || room.playbackTerminal ||
        !['queued', 'downloading', 'preparing', 'publishing'].includes(room.status)) {
      boards.delete(room.id);
      return;
    }
    const saved = boards.get(room.id);
    const board = saved?.attempt === room.attempt ? saved : newBoard(room);
    const time = now();
    board.touched = time;
    if (board.phase === 'playing') advance(board, time);
    if (input && input.attempt !== room.attempt) return;
    if (input?.lane !== undefined) {
      if (input.turn !== board.turn) return;
      if (board.phase !== 'playing') {
        // The other seat may miss the final snapshot if this seat replays immediately.
        if (board.phase === 'finished') board.previous = { points: board.points, pairs: board.pairs };
        Object.assign(board, startRound(time), { elapsed: 0, last: undefined });
      }
      board.lanes[role === 'host' ? 0 : 1] = input.lane;
      if (!board.lanes.includes(null)) board.previous = undefined;
    }
    const { turn, phase, elapsed, lanes, points, pairs, last, waves } = board;
    return { turn, phase, elapsed, lanes, points, pairs, last, roundMs, previous: board.previous,
      waves: waves?.slice(0, 3), revision: ++revision };
  };
}
