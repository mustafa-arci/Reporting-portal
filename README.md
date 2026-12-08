# Judibas G.O.C · Daily Report Portal

Flow: **Companies → Company → Department → Report**

- Multiple companies, each with multiple departments and employees.
- Each department has its own report form, built in the browser (templates included).
- Everyone except the Super Admin submits one daily report. Pending tasks must **@tag** the person they're pending on.
- Dashboard with "Pending on you" red alerts, a Reports page with filters, PDF/CSV downloads, light & dark theme.

## Roles

| Role | Can see | Submits daily report |
|---|---|---|
| **Super Admin** | Everything. Manages companies, departments, forms and users | No |
| **Director / Asst. Director** | Every report in every company | Yes |
| **C-D & Management** (CEO, Manager, Executives) | Every report in **their own company** | Yes |
| **HR** | Their company's reports, **except** Director, Asst. Director and C-D & Management reports | Yes |
| **Team Lead** | Their own department's reports (not leadership reports) | Yes |
| **Employee** | Only their own reports | Yes |

## Project files

| File | What it is |
|---|---|
| `public/` | The screens (HTML, CSS, JS, logo) |
| `portal.js` | The app: all API routes and permission rules |
| `db.js` | Database layer: SQLite locally, Postgres online (same queries) |
| `pdf.js`, `pdf-logo.js` | Branded PDF downloads |
| `server.js` | Runs the portal on your own PC: `npm start` |
| `netlify/functions/api.js`, `netlify.toml` | Runs the portal on Netlify |
| `scripts/copy-to-postgres.js` | One-time copy of your local data into the online database |

## Run on your PC

Needs Node.js 22.13+.

```
npm install
npm start
```

Open http://localhost:3000. With no database URL set, data is stored in `data/portal.db` (SQLite).

## Put it online on Netlify

Netlify serves the screens and runs the API as a Netlify Function. Netlify has no permanent disk,
so the data lives in a **Postgres database (Neon)**.

1. **Put the code on GitHub** (a private repository is fine). `data/` and `node_modules/` are not uploaded (see `.gitignore`).
2. **Netlify → Add new site → Import an existing project →** pick the GitHub repository.
   The settings come from `netlify.toml` (publish folder `public`, no build command). Deploy.
3. **Add the database**, either:
   - **Netlify DB** (easiest): site → *Extensions* → **Netlify DB** → create. It sets `NETLIFY_DATABASE_URL` for you.
     **Claim it with a Neon account** when Netlify asks, or it is deleted after 7 days.
   - **or Neon yourself:** create a project at neon.tech (region **AWS US East 2 / Ohio**, near Netlify's functions),
     copy the connection string, then in Netlify: *Site configuration → Environment variables →* add `DATABASE_URL`.
4. **Redeploy** (Deploys → Trigger deploy) so the function picks up the database setting. Tables are created automatically.
5. **Copy your existing data** (companies, departments, users with their passwords, reports) from this PC.
   Do this **before** anyone uses the online site. In PowerShell, in the project folder:
   ```
   $env:DATABASE_URL = "postgresql://...your connection string..."
   npm run copy-to-online
   ```
   It refuses to run if the online database already has users, so it can't overwrite anything.
   (If you'd rather start fresh, skip this: the site will ask you to create the Super Admin.)
6. Open your Netlify address (e.g. `https://judibas-reports.netlify.app`) and log in with your usual email and password.

### Or: deploy straight from this PC (no GitHub needed)

In PowerShell, in the project folder:

1. `npx -y netlify-cli@latest login` (a browser page opens; click **Authorize**)
2. `npx -y netlify-cli@latest deploy --prod --site-name judibas-reports` (creates the site and puts it online;
   pick another name if that one is taken)
3. Add the database in the Netlify website: your site → **Extensions** → **Neon** → install → **Add database**.
   It sets `NETLIFY_DATABASE_URL`. Claim it with a Neon account when asked, or it is deleted after 7 days.
4. `npx -y netlify-cli@latest deploy --prod` (deploy again so the function uses the database)
5. Copy your data:
   ```
   $env:DATABASE_URL = npx -y netlify-cli@latest env:get NETLIFY_DATABASE_URL
   npm run copy-to-online
   ```
6. Open `https://<your-site-name>.netlify.app` and log in.

To publish later changes: `npx -y netlify-cli@latest deploy --prod`.

### Settings (Netlify environment variables)

| Variable | Needed | What it does |
|---|---|---|
| `NETLIFY_DATABASE_URL` or `DATABASE_URL` | Yes | The Postgres connection string |
| `APP_TIMEZONE` | No | Time zone for "today" (default `Asia/Karachi`) |

## Data

- **Online:** in the Postgres database. Back it up from the Neon dashboard (it also keeps a restore history).
- **On your PC:** `data/portal.db`. Back up that file.

## Notes

- PDFs use a built-in font that covers English/Western letters; Urdu text would show as "?".
- @tags match people by their full name as typed from the @ list.
