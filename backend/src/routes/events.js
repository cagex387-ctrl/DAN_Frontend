import express from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';

const router = express.Router();

// GET /api/events
router.get('/', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('events')
    .select('*, tickets(count)')
    .order('date', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  return res.json({ events: data });
});

// POST /api/events
router.post('/', requireAuth, async (req, res) => {
  const { name, date, venue, capacity } = req.body;
  if (!name) return res.status(400).json({ error: 'Event name is required' });

  const { data, error } = await supabase
    .from('events')
    .insert([{ name, date, venue, capacity: capacity || null, created_by: req.user.id }])
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  return res.status(201).json({ event: data });
});

// GET /api/events/:id
router.get('/:id', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('events')
    .select('*, tickets(*)')
    .eq('id', req.params.id)
    .single();

  if (error) return res.status(404).json({ error: 'Event not found' });
  return res.json({ event: data });
});

// PATCH /api/events/:id
router.patch('/:id', requireAuth, async (req, res) => {
  const { name, date, venue, capacity } = req.body;
  const { data, error } = await supabase
    .from('events')
    .update({ name, date, venue, capacity })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  return res.json({ event: data });
});

// DELETE /api/events/:id
router.delete('/:id', requireAuth, async (req, res) => {
  const { error } = await supabase.from('events').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ success: true });
});

export default router;
