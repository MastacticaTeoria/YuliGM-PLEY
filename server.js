const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { Chess } = require('chess.js');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('./models/User');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, '/')));

const JWT_SECRET = 'yuli_gm_predator_elite_secret_key_2026';
const MONGO_URI = 'mongodb+srv://yulieskirodriguez_db_user:uT8NKeMeb2rxv5q9@cluster0.jrefbz6.mongodb.net/?appName=Cluster0';

// CONEXIÓN A BASE DE DATOS
mongoose.connect(MONGO_URI)
    .then(() => console.log('CONEXIÓN ELITE A MONGODB ESTABLECIDA'))
    .catch(err => console.error('ERROR DE CONEXIÓN A DB:', err));

// --- API DE AUTENTICACIÓN ---

app.post('/api/register', async (req, res) => {
    try {
        const { username, password } = req.body;
        const hashed = await bcrypt.hash(password, 10);
        const user = new User({ username, password: hashed });
        await user.save();
        const token = jwt.sign({ id: user._id }, JWT_SECRET);
        res.json({ token, user: { username: user.username, elo: user.elo, wins: user.wins, losses: user.losses, _id: user._id } });
    } catch (e) {
        res.status(400).json({ msg: 'Usuario ya existe o error en registro' });
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const user = await User.findOne({ username });
        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(400).json({ msg: 'Credenciales inválidas' });
        }
        const token = jwt.sign({ id: user._id }, JWT_SECRET);
        res.json({ token, user: { username: user.username, elo: user.elo, wins: user.wins, losses: user.losses, _id: user._id } });
    } catch (e) {
        res.status(500).json({ msg: 'Error en el servidor' });
    }
});

app.get('/api/me', async (req, res) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) return res.status(401).json({ msg: 'No token' });
        const decoded = jwt.verify(token, JWT_SECRET);
        const user = await User.findById(decoded.id).select('-password');
        res.json({ user });
    } catch (e) {
        res.status(401).json({ msg: 'Token inválido' });
    }
});

app.get('/api/leaderboard', async (req, res) => {
    try {
        const topUsers = await User.find().sort({ elo: -1 }).limit(10).select('username elo wins losses');
        res.json(topUsers);
    } catch (e) {
        res.status(500).json({ msg: 'Error al obtener ranking' });
    }
});

// --- LÓGICA DE JUEGO Y ELO ---

const rooms = new Map();
const socketToUser = new Map(); // Mapeo de socket.id a userId de la DB

function calculateElo(ratingA, ratingB, actualScore) {
    const K = 32;
    const expectedScore = 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
    return Math.round(ratingA + K * (actualScore - expectedScore));
}

io.on('connection', (socket) => {
    console.log('GUERRERO CONECTADO:', socket.id);

    socket.on('identify', (data) => {
        if (data.userId) socketToUser.set(socket.id, data.userId);
    });

    socket.on('createRoom', () => {
        const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
        rooms.set(roomId, {
            players: { [socket.id]: 'w' },
            userIds: { [socket.id]: socketToUser.get(socket.id) || null },
            game: new Chess()
        });
        socket.join(roomId);
        socket.emit('roomCreated', { roomId, color: 'w' });
    });

    socket.on('joinRoom', (roomId) => {
        const room = rooms.get(roomId);
        if (room && Object.keys(room.players).length === 1) {
            room.players[socket.id] = 'b';
            room.userIds[socket.id] = socketToUser.get(socket.id) || null;
            socket.join(roomId);
            socket.emit('roomJoined', { roomId, color: 'b' });
            io.to(roomId).emit('gameStart');
        } else {
            socket.emit('errorMsg', 'SALA LLENA O INEXISTENTE');
        }
    });

    socket.on('move', async (data) => {
        const room = rooms.get(data.roomId);
        if (!room) return;
        
        const move = room.game.move(data.move);
        if (move) {
            socket.to(data.roomId).emit('opponentMove', data.move);
            
            // VERIFICAR FIN DE PARTIDA PARA CALCULAR ELO
            if (room.game.game_over()) {
                await handleGameOver(data.roomId, room);
            }
        }
    });

    async function handleGameOver(roomId, room) {
        let result = null; // 1: blancas gana, 0: negras gana, 0.5: tablas
        if (room.game.in_draw()) result = 0.5;
        else if (room.game.in_checkmate()) result = room.game.turn() === 'b' ? 1 : 0;

        if (result !== null) {
            const playerIds = Object.keys(room.players);
            const whiteSocket = playerIds.find(id => room.players[id] === 'w');
            const blackSocket = playerIds.find(id => room.players[id] === 'b');
            
            const whiteUserId = room.userIds[whiteSocket];
            const blackUserId = room.userIds[blackSocket];

            if (whiteUserId && blackUserId) {
                const whiteUser = await User.findById(whiteUserId);
                const blackUser = await User.findById(blackUserId);

                if (whiteUser && blackUser) {
                    const oldWhiteElo = whiteUser.elo;
                    const oldBlackElo = blackUser.elo;

                    whiteUser.elo = calculateElo(oldWhiteElo, oldBlackElo, result);
                    blackUser.elo = calculateElo(oldBlackElo, oldWhiteElo, 1 - result);

                    if (result === 1) { whiteUser.wins++; blackUser.losses++; }
                    else if (result === 0) { blackUser.wins++; whiteUser.losses++; }

                    await whiteUser.save();
                    await blackUser.save();

                    io.to(roomId).emit('eloUpdate', {
                        white: { username: whiteUser.username, newElo: whiteUser.elo, diff: whiteUser.elo - oldWhiteElo },
                        black: { username: blackUser.username, newElo: blackUser.elo, diff: blackUser.elo - oldBlackElo }
                    });
                }
            }
        }
        rooms.delete(roomId);
    }

    socket.on('disconnect', () => {
        socketToUser.delete(socket.id);
        console.log('GUERRERO DESCONECTADO:', socket.id);
    });
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, () => {
    console.log(`PREDATOR ENGINE ONLINE EN PUERTO ${PORT}`);
});
