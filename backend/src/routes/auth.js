import express from 'express';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const usersFilePath = path.join(__dirname, '../../data/users.json');

const router = express.Router();

const getUsers = () => {
  try {
    const data = fs.readFileSync(usersFilePath, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    console.error("Error reading users file", error);
    return [];
  }
};

// POST /api/auth/login
router.post('/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  const USERS = getUsers();
  const user = USERS.find(
    (u) => u.username.toLowerCase() === username.toLowerCase() && u.password === password
  );
  if (!user) return res.status(401).json({ error: 'Invalid credentials' });

  const token = jwt.sign(
    { id: user.id, username: user.username, role: user.role, displayName: user.displayName, assignedEventId: user.assignedEventId },
    process.env.JWT_SECRET || 'dan-app-dev-secret',
    { expiresIn: '12h' }
  );

  return res.json({ token, user: { id: user.id, username: user.username, role: user.role, displayName: user.displayName, assignedEventId: user.assignedEventId } });
});

// GET /api/auth/me
router.get('/me', (req, res) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
  try {
    const decoded = jwt.verify(header.split(' ')[1], process.env.JWT_SECRET || 'dan-app-dev-secret');
    return res.json({ user: decoded });
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
});

export default router;
