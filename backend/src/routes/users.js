import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { requireAuth } from '../middleware/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const usersFilePath = path.join(__dirname, '../../data/users.json');

const router = express.Router();

// Helper to read users
const getUsers = () => {
  try {
    const data = fs.readFileSync(usersFilePath, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    return [];
  }
};

// Helper to write users
const saveUsers = (users) => {
  fs.writeFileSync(usersFilePath, JSON.stringify(users, null, 2));
};

// GET all users (Admin only)
router.get('/', requireAuth, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Forbidden' });
  const users = getUsers();
  // Don't send passwords back to client
  const safeUsers = users.map(u => ({ id: u.id, username: u.username, role: u.role, displayName: u.displayName, assignedEventId: u.assignedEventId }));
  res.json({ users: safeUsers });
});

// POST new user
router.post('/', requireAuth, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Forbidden' });
  
  const { username, password, role, displayName, assignedEventId } = req.body;
  if (!username || !password || !role) {
    return res.status(400).json({ message: 'Missing required fields' });
  }

  const users = getUsers();
  if (users.find(u => u.username === username)) {
    return res.status(400).json({ message: 'Username already exists' });
  }

  const newUser = {
    id: `u${Date.now()}`,
    username,
    password, // Storing in plain text as requested for MVP
    role,
    displayName: displayName || username,
    assignedEventId: assignedEventId || null
  };

  users.push(newUser);
  saveUsers(users);
  
  res.json({ success: true, user: { id: newUser.id, username, role, displayName, assignedEventId: newUser.assignedEventId } });
});

// DELETE user
router.delete('/:id', requireAuth, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Forbidden' });
  
  let users = getUsers();
  const userId = req.params.id;
  
  // Prevent deleting the last admin
  const userToDelete = users.find(u => u.id === userId);
  if (userToDelete && userToDelete.role === 'admin') {
    const adminCount = users.filter(u => u.role === 'admin').length;
    if (adminCount <= 1) {
      return res.status(400).json({ message: 'Cannot delete the last admin account.' });
    }
  }

  users = users.filter(u => u.id !== userId);
  saveUsers(users);
  
  res.json({ success: true });
});

export default router;
