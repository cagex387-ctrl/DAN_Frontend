# Supabase Configuration for DAN App

To complete the setup, you need a Supabase project.

## 1. Create a new Supabase Project
Go to [database.new](https://database.new) and create a new project.
Once created, get your **Project URL** and **API Keys** (Anon and Service Role) from `Project Settings -> API`.

## 2. Run the SQL Schema
Go to the **SQL Editor** in your Supabase dashboard and run the following script:

```sql
-- 1. Create Events Table
CREATE TABLE public.events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  date TIMESTAMPTZ,
  venue TEXT,
  capacity INT,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- 2. Create Tickets Table
CREATE TABLE public.tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  ticket_code TEXT NOT NULL,
  attendee_name TEXT,
  ticket_type TEXT DEFAULT 'General',
  checked_in BOOLEAN DEFAULT false,
  checked_in_at TIMESTAMPTZ,
  checked_in_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(event_id, ticket_code)
);

-- 3. Enable Realtime for the tickets table (CRITICAL for Dashboard)
ALTER PUBLICATION supabase_realtime ADD TABLE tickets;

-- 4. Set up Row Level Security (RLS)
-- Since we are managing auth in our custom Node.js Express backend, 
-- we will use the SERVICE_ROLE key in the backend (which bypasses RLS).
-- However, the frontend needs to read from the tickets table via Realtime using the ANON key.
-- We must allow public read access for the dashboard to receive updates.

ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;

-- Allow public read access (for realtime dashboard subscription)
CREATE POLICY "Enable read access for all users" ON public.tickets FOR SELECT USING (true);
CREATE POLICY "Enable read access for all users" ON public.events FOR SELECT USING (true);
```

## 3. Configure Environment Variables
Copy `.env.example` to `.env` in both `frontend` and `backend` directories and fill in the values:

**Backend `.env`:**
```
SUPABASE_URL=your_project_url
SUPABASE_SERVICE_ROLE_KEY=your_service_role_key
JWT_SECRET=your_custom_jwt_secret
```

**Frontend `.env`:**
```
VITE_SUPABASE_URL=your_project_url
VITE_SUPABASE_ANON_KEY=your_anon_key
VITE_API_URL=http://localhost:3001
```

## 4. Run the Apps
```bash
# Terminal 1 - Backend
cd backend
npm run dev

# Terminal 2 - Frontend
cd frontend
npm run dev
```
