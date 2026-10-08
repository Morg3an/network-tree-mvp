# Network Tree — Production Frontend

The official frontend web application for **Network Tree**, a decentralized trust, standing score, and dual sign-off economic ledger.

## Architecture

- **Framework**: TanStack Start / React 19 / Vite
- **Styling**: Tailwind CSS v4 & Lucide Icons
- **State Management**: TanStack Query (React Query)
- **Data Layer & Auth**: Supabase (@supabase/supabase-js) with PKCE flow & Row Level Security (RLS)

## Getting Started

### 1. Environment Configuration

Copy the example environment configuration into `frontend/.env`:

```bash
cp frontend/.env.example frontend/.env
```

Ensure `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` point to either your local Docker instance (`http://127.0.0.1:54321`) or your remote Supabase project.

### 2. Install Dependencies & Run

```bash
# Using bun
bun install
bun run dev

# Or using npm
npm install
npm run dev
```

The application will start on `http://localhost:8080`.

## Testing Dual Sign-Off with Seeded Admins

Two pre-configured admin testing accounts are seeded in the local database:

1. **Admin 1 (Approver 1)**:
   - Email: `admin1@networktree.io`
   - Password: `Password123!`
2. **Admin 2 (Approver 2)**:
   - Email: `admin2@networktree.io`
   - Password: `Password123!`

You can sign in directly using the **Password** tab at `/auth`. Once signed in, navigate to `/value-events` or open a `/confirm-event?event_id=<uuid>` link to execute and verify the dual approval workflow.
