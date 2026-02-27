const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const os = require('os');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 20000 });

app.use(express.static(path.join(__dirname, 'public')));

// ======================== CONSTANTS ========================
const SUITS = ['hearts', 'diamonds', 'clubs', 'spades'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const PEEK_TIME = 5000;
const POWER_PEEK_TIME = 3000;
const STICK_WINDOW = 2000;
const RECONNECT_TIMEOUT = 30000;

// ======================== UTILITIES ========================
function createDeck() {
  const deck = [];
  let id = 0;
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ id: id++, rank, suit });
    }
  }
  deck.push({ id: id++, rank: 'JOKER', suit: 'red' });
  deck.push({ id: id++, rank: 'JOKER', suit: 'black' });
  return deck;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function cardPoints(card) {
  if (!card) return 0;
  switch (card.rank) {
    case 'JOKER': return 0;
    case 'A': return 1;
    case 'J': case 'Q': return 10;
    case 'K': return (card.suit === 'hearts' || card.suit === 'diamonds') ? -1 : 10;
    default: return parseInt(card.rank);
  }
}

function getCardPower(card) {
  if (!card) return null;
  if (card.rank === '7' || card.rank === '8') return 'peekOwn';
  if (card.rank === '9' || card.rank === '10') return 'peekOther';
  if (card.rank === 'J' || card.rank === 'Q') return 'blindSwitch';
  if (card.rank === 'K' && (card.suit === 'spades' || card.suit === 'clubs')) return 'kingPower';
  return null;
}

function genCode() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += c[Math.floor(Math.random() * c.length)];
  return code;
}

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

// ======================== ROOM STATE ========================
const rooms = new Map();
const playerRoomMap = new Map(); // socketId -> roomCode

function createRoom(hostId, hostName) {
  let code;
  do { code = genCode(); } while (rooms.has(code));

  const room = {
    code,
    hostId,
    players: [{ id: hostId, name: hostName, cards: [], knowledge: new Map(), connected: true }],
    deck: [],
    discardPile: [],
    currentTurn: 0,
    phase: 'waiting',
    cambioCalledBy: null,
    playersHadFinalTurn: new Set(),
    drawnCard: null,
    drawnBy: null,
    powerState: null,
    stickTimeout: null,
    stickDiscarder: null,
    stickResolved: false,
    peekTimeout: null,
    roundScores: [],
    round: 0,
    disconnectTimers: new Map(),
  };

  rooms.set(code, room);
  return room;
}

function getRoom(code) {
  return rooms.get(code?.toUpperCase());
}

function getPlayerRoom(socketId) {
  const code = playerRoomMap.get(socketId);
  return code ? rooms.get(code) : null;
}

function getPlayerInRoom(room, socketId) {
  return room.players.find(p => p.id === socketId);
}

function getPlayerIndex(room, socketId) {
  return room.players.findIndex(p => p.id === socketId);
}

function removePlayerFromRoom(room, socketId) {
  room.players = room.players.filter(p => p.id !== socketId);
  playerRoomMap.delete(socketId);
  if (room.players.length === 0) {
    clearAllTimers(room);
    rooms.delete(room.code);
  } else if (room.hostId === socketId) {
    room.hostId = room.players[0].id;
  }
}

function clearAllTimers(room) {
  if (room.stickTimeout) clearTimeout(room.stickTimeout);
  if (room.peekTimeout) clearTimeout(room.peekTimeout);
  room.stickTimeout = null;
  room.peekTimeout = null;
  for (const t of room.disconnectTimers.values()) clearTimeout(t);
  room.disconnectTimers.clear();
}

// ======================== GAME LOGIC ========================
function dealCards(room) {
  room.deck = shuffle(createDeck());
  room.discardPile = [];
  room.cambioCalledBy = null;
  room.playersHadFinalTurn = new Set();
  room.drawnCard = null;
  room.drawnBy = null;
  room.powerState = null;
  room.stickResolved = false;

  for (const player of room.players) {
    player.cards = [];
    player.knowledge = new Map();
    for (let i = 0; i < 4; i++) {
      player.cards.push(room.deck.pop());
    }
  }

  // Flip top card of deck to start discard pile
  room.discardPile.push(room.deck.pop());
}

function reshuffleDeck(room) {
  if (room.discardPile.length <= 1) return;
  const top = room.discardPile.pop();
  room.deck = shuffle(room.discardPile);
  room.discardPile = [top];
}

function startPeekPhase(room) {
  room.phase = 'peeking';
  room.round++;

  // Send each player their bottom 2 cards (indices 2 and 3)
  for (const player of room.players) {
    const peekCards = [
      { index: 2, card: { rank: player.cards[2].rank, suit: player.cards[2].suit } },
      { index: 3, card: { rank: player.cards[3].rank, suit: player.cards[3].suit } },
    ];
    player.knowledge.set(2, { rank: player.cards[2].rank, suit: player.cards[2].suit });
    player.knowledge.set(3, { rank: player.cards[3].rank, suit: player.cards[3].suit });
    io.to(player.id).emit('peekPhase', peekCards);
  }

  broadcastState(room);

  setTimeout(() => {
    if (room.phase !== 'peeking') return;
    room.phase = 'playing';
    room.currentTurn = 0;
    // Clear initial peek knowledge so cards go face-down after memorization
    for (const player of room.players) {
      player.knowledge.delete(2);
      player.knowledge.delete(3);
    }
    io.to(room.code).emit('peekEnd');
    broadcastState(room);
  }, PEEK_TIME);
}

function drawCard(room, playerId) {
  if (room.deck.length === 0) reshuffleDeck(room);
  if (room.deck.length === 0) return null;
  const card = room.deck.pop();
  room.drawnCard = card;
  room.drawnBy = playerId;
  room.phase = 'drawn';
  return card;
}

function discardDrawnCard(room) {
  const card = room.drawnCard;
  room.discardPile.push(card);
  const power = getCardPower(card);
  room.drawnCard = null;
  room.drawnBy = null;
  return power;
}

function swapWithCard(room, playerId, cardIndex) {
  const player = getPlayerInRoom(room, playerId);
  if (!player || cardIndex < 0 || cardIndex >= player.cards.length || !player.cards[cardIndex]) return null;

  const oldCard = player.cards[cardIndex];
  player.cards[cardIndex] = room.drawnCard;
  player.knowledge.set(cardIndex, { rank: room.drawnCard.rank, suit: room.drawnCard.suit });
  room.discardPile.push(oldCard);
  room.drawnCard = null;
  room.drawnBy = null;
  room.phase = 'sticking';
  return oldCard;
}

function enterStickingWindow(room, discarderId) {
  room.phase = 'sticking';
  room.stickDiscarder = discarderId;
  room.stickResolved = false;

  broadcastState(room);
  io.to(room.code).emit('action', {
    type: 'stickingWindow',
    card: room.discardPile[room.discardPile.length - 1],
  });

  room.stickTimeout = setTimeout(() => {
    if (room.phase === 'sticking' && !room.stickResolved) {
      finishSticking(room);
    }
  }, STICK_WINDOW);
}

function handleStick(room, stickerId, cardIndex) {
  if (room.stickResolved) return { success: false, error: 'already_resolved' };

  const sticker = getPlayerInRoom(room, stickerId);
  if (!sticker) return { success: false, error: 'not_found' };
  if (stickerId === room.stickDiscarder) return { success: false, error: 'own_discard' };
  if (cardIndex < 0 || cardIndex >= sticker.cards.length || !sticker.cards[cardIndex]) {
    return { success: false, error: 'invalid_card' };
  }

  room.stickResolved = true;
  if (room.stickTimeout) {
    clearTimeout(room.stickTimeout);
    room.stickTimeout = null;
  }

  const discardTop = room.discardPile[room.discardPile.length - 1];
  const stickCard = sticker.cards[cardIndex];

  if (stickCard.rank === discardTop.rank) {
    // Correct stick - remove card
    sticker.cards[cardIndex] = null;
    sticker.knowledge.delete(cardIndex);
    room.discardPile.push(stickCard);

    io.to(room.code).emit('action', {
      type: 'stickResult',
      success: true,
      stickerId,
      stickerName: sticker.name,
      cardIndex,
      card: { rank: stickCard.rank, suit: stickCard.suit },
    });

    setTimeout(() => finishSticking(room), 800);
    return { success: true };
  } else {
    // Wrong stick - penalty card
    if (room.deck.length === 0) reshuffleDeck(room);
    if (room.deck.length > 0) {
      const penalty = room.deck.pop();
      sticker.cards.push(penalty);
      // Player does NOT know penalty card
    }

    io.to(room.code).emit('action', {
      type: 'stickResult',
      success: false,
      stickerId,
      stickerName: sticker.name,
      cardIndex,
    });

    setTimeout(() => finishSticking(room), 800);
    return { success: false };
  }
}

function finishSticking(room) {
  if (room.stickTimeout) {
    clearTimeout(room.stickTimeout);
    room.stickTimeout = null;
  }
  nextTurn(room);
}

function nextTurn(room) {
  // Check if cambio round should end
  if (room.cambioCalledBy !== null) {
    room.playersHadFinalTurn.add(room.players[room.currentTurn].id);
    const allDone = room.players.every(p =>
      p.id === room.cambioCalledBy || room.playersHadFinalTurn.has(p.id)
    );
    if (allDone) {
      endGame(room);
      return;
    }
  }

  // Advance turn
  room.currentTurn = (room.currentTurn + 1) % room.players.length;

  // Skip cambio caller
  if (room.cambioCalledBy !== null && room.players[room.currentTurn].id === room.cambioCalledBy) {
    room.currentTurn = (room.currentTurn + 1) % room.players.length;
  }

  // Skip players with no cards
  let attempts = 0;
  while (attempts < room.players.length) {
    const p = room.players[room.currentTurn];
    if (p.cards.some(c => c !== null) || room.cambioCalledBy === null) break;
    // Player has no cards and can only call cambio
    if (room.cambioCalledBy !== null) {
      room.playersHadFinalTurn.add(p.id);
      room.currentTurn = (room.currentTurn + 1) % room.players.length;
      if (room.players[room.currentTurn].id === room.cambioCalledBy) {
        room.currentTurn = (room.currentTurn + 1) % room.players.length;
      }
    }
    attempts++;
  }

  // Check again if all done
  if (room.cambioCalledBy !== null) {
    const allDone = room.players.every(p =>
      p.id === room.cambioCalledBy || room.playersHadFinalTurn.has(p.id)
    );
    if (allDone) {
      endGame(room);
      return;
    }
  }

  room.drawnCard = null;
  room.drawnBy = null;
  room.powerState = null;
  room.phase = 'playing';
  broadcastState(room);
}

function endGame(room) {
  room.phase = 'gameOver';
  clearAllTimers(room);

  const scores = room.players.map(p => {
    const activeCards = p.cards.filter(c => c !== null);
    const total = activeCards.reduce((sum, c) => sum + cardPoints(c), 0);
    return {
      id: p.id,
      name: p.name,
      cards: activeCards.map(c => ({ rank: c.rank, suit: c.suit })),
      total,
      calledCambio: p.id === room.cambioCalledBy,
    };
  });

  // Determine winner: lowest score. Cambio caller loses ties.
  scores.sort((a, b) => {
    if (a.total !== b.total) return a.total - b.total;
    if (a.calledCambio && !b.calledCambio) return 1;
    if (!a.calledCambio && b.calledCambio) return -1;
    return 0;
  });

  const winner = scores[0];

  // Store round scores
  room.roundScores.push(scores.map(s => ({ name: s.name, total: s.total })));

  io.to(room.code).emit('gameOver', { scores, winner, roundScores: room.roundScores });
  broadcastState(room);
}

function handlePower(room, playerId, power, data) {
  const player = getPlayerInRoom(room, playerId);
  if (!player) return;

  switch (power) {
    case 'peekOwn': {
      const idx = data.cardIndex;
      if (idx < 0 || idx >= player.cards.length || !player.cards[idx]) return;
      const card = player.cards[idx];
      player.knowledge.set(idx, { rank: card.rank, suit: card.suit });

      room.powerState = { type: 'peekOwn', playerId, cardIndex: idx, resolved: false };
      io.to(playerId).emit('action', {
        type: 'powerPeek',
        cardIndex: idx,
        card: { rank: card.rank, suit: card.suit },
        duration: POWER_PEEK_TIME,
      });
      io.to(room.code).emit('action', {
        type: 'powerUsed',
        power: 'peekOwn',
        playerName: player.name,
      });

      room.peekTimeout = setTimeout(() => {
        room.powerState = null;
        room.peekTimeout = null;
        enterStickingWindow(room, playerId);
      }, POWER_PEEK_TIME);
      break;
    }

    case 'peekOther': {
      const targetPlayer = getPlayerInRoom(room, data.targetPlayerId);
      if (!targetPlayer || data.targetPlayerId === playerId) return;
      const idx = data.cardIndex;
      if (idx < 0 || idx >= targetPlayer.cards.length || !targetPlayer.cards[idx]) return;
      const card = targetPlayer.cards[idx];

      room.powerState = { type: 'peekOther', playerId, targetPlayerId: data.targetPlayerId, cardIndex: idx, resolved: false };
      io.to(playerId).emit('action', {
        type: 'powerPeek',
        targetPlayerId: data.targetPlayerId,
        cardIndex: idx,
        card: { rank: card.rank, suit: card.suit },
        duration: POWER_PEEK_TIME,
      });
      io.to(room.code).emit('action', {
        type: 'powerUsed',
        power: 'peekOther',
        playerName: player.name,
      });

      room.peekTimeout = setTimeout(() => {
        room.powerState = null;
        room.peekTimeout = null;
        enterStickingWindow(room, playerId);
      }, POWER_PEEK_TIME);
      break;
    }

    case 'blindSwitch': {
      const p1 = getPlayerInRoom(room, data.player1Id);
      const p2 = getPlayerInRoom(room, data.player2Id);
      if (!p1 || !p2) return;
      const i1 = data.card1Index;
      const i2 = data.card2Index;
      if (i1 < 0 || i1 >= p1.cards.length || !p1.cards[i1]) return;
      if (i2 < 0 || i2 >= p2.cards.length || !p2.cards[i2]) return;
      if (data.player1Id === data.player2Id && i1 === i2) return;

      // Swap cards
      const temp = p1.cards[i1];
      p1.cards[i1] = p2.cards[i2];
      p2.cards[i2] = temp;

      // Invalidate knowledge
      p1.knowledge.delete(i1);
      p2.knowledge.delete(i2);

      io.to(room.code).emit('action', {
        type: 'blindSwitch',
        player1Id: data.player1Id,
        player1Name: p1.name,
        card1Index: i1,
        player2Id: data.player2Id,
        player2Name: p2.name,
        card2Index: i2,
        playerName: player.name,
      });

      room.powerState = null;
      setTimeout(() => enterStickingWindow(room, playerId), 500);
      break;
    }

    case 'kingPower': {
      const targetPlayer = getPlayerInRoom(room, data.targetPlayerId);
      if (!targetPlayer) return;
      const idx = data.cardIndex;
      if (idx < 0 || idx >= targetPlayer.cards.length || !targetPlayer.cards[idx]) return;
      const card = targetPlayer.cards[idx];

      room.powerState = {
        type: 'kingPower',
        playerId,
        targetPlayerId: data.targetPlayerId,
        cardIndex: idx,
        peekedCard: { rank: card.rank, suit: card.suit },
        awaitingDecision: true,
      };
      room.phase = 'kingDecision';

      io.to(playerId).emit('action', {
        type: 'kingPeek',
        targetPlayerId: data.targetPlayerId,
        cardIndex: idx,
        card: { rank: card.rank, suit: card.suit },
      });
      io.to(room.code).emit('action', {
        type: 'powerUsed',
        power: 'kingPower',
        playerName: player.name,
      });
      broadcastState(room);
      break;
    }
  }
}

function handleKingSwap(room, playerId, myCardIndex) {
  if (!room.powerState || room.powerState.type !== 'kingPower' || room.powerState.playerId !== playerId) return;

  const player = getPlayerInRoom(room, playerId);
  const target = getPlayerInRoom(room, room.powerState.targetPlayerId);
  if (!player || !target) return;

  const ti = room.powerState.cardIndex;
  if (myCardIndex < 0 || myCardIndex >= player.cards.length || !player.cards[myCardIndex]) return;
  if (!target.cards[ti]) return;

  // Swap
  const temp = player.cards[myCardIndex];
  player.cards[myCardIndex] = target.cards[ti];
  target.cards[ti] = temp;

  // Update knowledge
  player.knowledge.set(myCardIndex, room.powerState.peekedCard);
  target.knowledge.delete(ti);

  io.to(room.code).emit('action', {
    type: 'kingSwap',
    playerId,
    playerName: player.name,
    myCardIndex,
    targetPlayerId: room.powerState.targetPlayerId,
    targetCardIndex: ti,
  });

  room.powerState = null;
  room.phase = 'sticking';
  setTimeout(() => enterStickingWindow(room, playerId), 500);
}

function handleKingPass(room, playerId) {
  if (!room.powerState || room.powerState.type !== 'kingPower' || room.powerState.playerId !== playerId) return;

  // If the peeked card was the player's own, update their knowledge
  if (room.powerState.targetPlayerId === playerId) {
    const player = getPlayerInRoom(room, playerId);
    if (player) {
      player.knowledge.set(room.powerState.cardIndex, room.powerState.peekedCard);
    }
  }

  room.powerState = null;
  enterStickingWindow(room, playerId);
}

// ======================== STATE BROADCAST ========================
function buildPlayerState(room, forPlayerId) {
  const myIdx = getPlayerIndex(room, forPlayerId);
  const me = room.players[myIdx];

  return {
    phase: room.phase,
    roomCode: room.code,
    currentTurn: room.currentTurn,
    myIndex: myIdx,
    hostId: room.hostId,
    round: room.round,
    cambioCalledBy: room.cambioCalledBy
      ? room.players.find(p => p.id === room.cambioCalledBy)?.name || null
      : null,
    cambioCallerId: room.cambioCalledBy,
    players: room.players.map((p, i) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      cardCount: p.cards.filter(c => c !== null).length,
      cards: p.cards.map((card, ci) => {
        if (card === null) return { index: ci, empty: true };
        if (i === myIdx) {
          // Own cards: show if known
          const known = me.knowledge.has(ci);
          return {
            index: ci,
            empty: false,
            known,
            card: known ? { rank: card.rank, suit: card.suit } : null,
          };
        }
        // Other players' cards: always hidden
        return { index: ci, empty: false, known: false, card: null };
      }),
    })),
    deckCount: room.deck.length,
    discardTop: room.discardPile.length > 0
      ? { rank: room.discardPile[room.discardPile.length - 1].rank, suit: room.discardPile[room.discardPile.length - 1].suit }
      : null,
    drawnCard: room.drawnBy === forPlayerId && room.drawnCard
      ? { rank: room.drawnCard.rank, suit: room.drawnCard.suit }
      : null,
    hasDrawn: room.drawnBy === forPlayerId && room.drawnCard !== null,
    powerState: room.powerState
      ? (room.powerState.playerId === forPlayerId
          ? { ...room.powerState, peekedCard: room.powerState.peekedCard || undefined }
          : { type: room.powerState.type, playerId: room.powerState.playerId })
      : null,
    sticking: room.phase === 'sticking',
    stickDiscarder: room.stickDiscarder,
  };
}

function broadcastState(room) {
  for (const player of room.players) {
    if (player.connected) {
      io.to(player.id).emit('gameState', buildPlayerState(room, player.id));
    }
  }
}

// ======================== SOCKET HANDLERS ========================
io.on('connection', (socket) => {
  console.log(`Player connected: ${socket.id}`);

  socket.on('createRoom', (name, cb) => {
    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return cb({ error: 'Invalid name' });
    }
    const room = createRoom(socket.id, name.trim().substring(0, 20));
    playerRoomMap.set(socket.id, room.code);
    socket.join(room.code);
    cb({ code: room.code });
    broadcastState(room);
  });

  socket.on('joinRoom', (code, name, cb) => {
    if (!code || !name || typeof name !== 'string' || name.trim().length === 0) {
      return cb({ error: 'Invalid input' });
    }
    const room = getRoom(code);
    if (!room) return cb({ error: 'Room not found' });
    if (room.phase !== 'waiting') return cb({ error: 'Game already in progress' });
    if (room.players.length >= 6) return cb({ error: 'Room is full (max 6)' });
    if (room.players.some(p => p.name === name.trim())) return cb({ error: 'Name already taken' });

    room.players.push({ id: socket.id, name: name.trim().substring(0, 20), cards: [], knowledge: new Map(), connected: true });
    playerRoomMap.set(socket.id, room.code);
    socket.join(room.code);
    cb({ success: true });
    broadcastState(room);
  });

  socket.on('startGame', () => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.hostId !== socket.id) return;
    if (room.phase !== 'waiting' && room.phase !== 'gameOver') return;
    if (room.players.length < 2) return;

    dealCards(room);
    startPeekPhase(room);
  });

  socket.on('drawCard', () => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'playing') return;
    if (room.players[room.currentTurn].id !== socket.id) return;

    const card = drawCard(room, socket.id);
    if (!card) return;

    socket.emit('drawnCard', { rank: card.rank, suit: card.suit });
    io.to(room.code).emit('action', {
      type: 'playerDrew',
      playerName: room.players[room.currentTurn].name,
    });
    broadcastState(room);
  });

  socket.on('discardDrawn', () => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'drawn' || room.drawnBy !== socket.id) return;

    const power = discardDrawnCard(room);

    io.to(room.code).emit('action', {
      type: 'cardDiscarded',
      card: { rank: room.discardPile[room.discardPile.length - 1].rank, suit: room.discardPile[room.discardPile.length - 1].suit },
      playerName: getPlayerInRoom(room, socket.id)?.name,
    });

    if (power) {
      room.phase = 'power';
      room.powerState = { type: power, playerId: socket.id, resolved: false };
      broadcastState(room);
    } else {
      enterStickingWindow(room, socket.id);
    }
  });

  socket.on('swapCard', (cardIndex) => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'drawn' || room.drawnBy !== socket.id) return;

    const oldCard = swapWithCard(room, socket.id, cardIndex);
    if (!oldCard) return;

    io.to(room.code).emit('action', {
      type: 'cardSwapped',
      playerName: getPlayerInRoom(room, socket.id)?.name,
      cardIndex,
      discardCard: { rank: oldCard.rank, suit: oldCard.suit },
    });

    enterStickingWindow(room, socket.id);
  });

  socket.on('usePower', (data) => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'power') return;
    if (!room.powerState || room.powerState.playerId !== socket.id) return;

    handlePower(room, socket.id, room.powerState.type, data);
  });

  socket.on('kingSwap', (myCardIndex) => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'kingDecision') return;
    handleKingSwap(room, socket.id, myCardIndex);
  });

  socket.on('kingPass', () => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'kingDecision') return;
    handleKingPass(room, socket.id);
  });

  socket.on('stickCard', (cardIndex) => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'sticking') return;
    handleStick(room, socket.id, cardIndex);
  });

  socket.on('callCambio', () => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'playing') return;
    if (room.players[room.currentTurn].id !== socket.id) return;
    if (room.cambioCalledBy !== null) return;

    room.cambioCalledBy = socket.id;
    const player = getPlayerInRoom(room, socket.id);

    io.to(room.code).emit('action', {
      type: 'cambioCalled',
      playerId: socket.id,
      playerName: player.name,
    });

    // Cambio caller skips their turn - move to next
    nextTurn(room);
  });

  socket.on('playAgain', () => {
    const room = getPlayerRoom(socket.id);
    if (!room || room.phase !== 'gameOver') return;
    if (room.hostId !== socket.id) return;

    // Reset for new round
    room.phase = 'waiting';
    for (const p of room.players) {
      p.cards = [];
      p.knowledge = new Map();
    }
    room.drawnCard = null;
    room.drawnBy = null;
    room.powerState = null;
    room.cambioCalledBy = null;
    room.playersHadFinalTurn = new Set();

    dealCards(room);
    startPeekPhase(room);
  });

  // Handle reconnection
  socket.on('rejoin', (code, name, cb) => {
    const room = getRoom(code);
    if (!room) return cb({ error: 'Room not found' });

    const player = room.players.find(p => p.name === name && !p.connected);
    if (!player) return cb({ error: 'Cannot rejoin' });

    // Clear disconnect timer
    if (room.disconnectTimers.has(player.id)) {
      clearTimeout(room.disconnectTimers.get(player.id));
      room.disconnectTimers.delete(player.id);
    }

    const oldId = player.id;
    player.id = socket.id;
    player.connected = true;

    if (room.hostId === oldId) room.hostId = socket.id;
    if (room.drawnBy === oldId) room.drawnBy = socket.id;
    if (room.cambioCalledBy === oldId) room.cambioCalledBy = socket.id;
    if (room.stickDiscarder === oldId) room.stickDiscarder = socket.id;
    if (room.powerState?.playerId === oldId) room.powerState.playerId = socket.id;
    if (room.powerState?.targetPlayerId === oldId) room.powerState.targetPlayerId = socket.id;
    if (room.playersHadFinalTurn.has(oldId)) {
      room.playersHadFinalTurn.delete(oldId);
      room.playersHadFinalTurn.add(socket.id);
    }

    playerRoomMap.delete(oldId);
    playerRoomMap.set(socket.id, room.code);
    socket.join(room.code);

    cb({ success: true, phase: room.phase });

    if (room.drawnBy === socket.id && room.drawnCard) {
      socket.emit('drawnCard', { rank: room.drawnCard.rank, suit: room.drawnCard.suit });
    }

    broadcastState(room);
  });

  socket.on('disconnect', () => {
    console.log(`Player disconnected: ${socket.id}`);
    const room = getPlayerRoom(socket.id);
    if (!room) return;

    const player = getPlayerInRoom(room, socket.id);
    if (!player) return;

    if (room.phase === 'waiting') {
      removePlayerFromRoom(room, socket.id);
      if (room.players.length > 0) broadcastState(room);
      return;
    }

    // In-game disconnect
    player.connected = false;
    io.to(room.code).emit('action', {
      type: 'playerDisconnected',
      playerName: player.name,
    });
    broadcastState(room);

    // Set forfeit timer
    const timer = setTimeout(() => {
      room.disconnectTimers.delete(socket.id);
      // Forfeit: give max penalty score
      player.cards = player.cards.map(() => ({ rank: 'K', suit: 'spades', id: -1 })); // All black kings = 40 pts
      io.to(room.code).emit('action', {
        type: 'playerForfeited',
        playerName: player.name,
      });

      // If it was their turn, skip
      if (room.players[room.currentTurn]?.id === socket.id) {
        // Clear any pending power/peek timers
        if (room.peekTimeout) { clearTimeout(room.peekTimeout); room.peekTimeout = null; }
        if (room.stickTimeout) { clearTimeout(room.stickTimeout); room.stickTimeout = null; }
        room.powerState = null;
        if (room.drawnCard && room.drawnBy === socket.id) {
          room.discardPile.push(room.drawnCard);
          room.drawnCard = null;
          room.drawnBy = null;
        }
        nextTurn(room);
      }
    }, RECONNECT_TIMEOUT);

    room.disconnectTimers.set(socket.id, timer);
  });
});

// ======================== SERVER STARTUP ========================
const PORT = process.env.PORT || 3000;
const localIP = getLocalIP();

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n===========================================');
  console.log('       CAMBIO GAME SERVER RUNNING');
  console.log('===========================================');
  console.log(`  Local:   http://localhost:${PORT}`);
  console.log(`  Network: http://${localIP}:${PORT}`);
  console.log('-------------------------------------------');
  console.log('  Share the Network URL with other players');
  console.log('  on the same WiFi to join the game!');
  console.log('===========================================\n');
});
