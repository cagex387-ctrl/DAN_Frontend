import 'dotenv/config';
import express from 'express';
import cors from 'cors';

import authRouter from './routes/auth.js';
import eventsRouter from './routes/events.js';
import ticketsRouter from './routes/tickets.js';
import checkinRouter from './routes/checkin.js';
import usersRouter from './routes/users.js';

const app = express();
const PORT = process.env.PORT || 3001;

// ─── CORS ──────────────────────────────────────────────────────────────────
app.use(cors({
  origin: '*',
  credentials: true
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── Health Check ──────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ status: 'ok', ts: new Date().toISOString() }));

// ─── Routes ────────────────────────────────────────────────────────────────
app.use('/api/auth',    authRouter);
app.use('/api/events',  eventsRouter);
app.use('/api/events',  ticketsRouter);   // /api/events/:eventId/tickets/*
app.use('/api/checkin', checkinRouter);
app.use('/api/users',   usersRouter);

// ─── Global Error Handler ──────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

app.listen(PORT, () => console.log(`DAN Backend running on port ${PORT}`));
