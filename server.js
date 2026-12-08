// Run the portal on your own PC or server:  npm start
// - With no DATABASE_URL it uses the local SQLite file data/portal.db (as before).
// - With DATABASE_URL (or NETLIFY_DATABASE_URL) set, it uses that Postgres database (same one as Netlify).
const { createApp } = require('./portal');
const { openDb } = require('./db');

const PORT = process.env.PORT || 3000;
openDb()
  .then((db) => {
    createApp().listen(PORT, () => console.log(`Report portal running at http://localhost:${PORT} (database: ${db.dialect})`));
  })
  .catch((e) => { console.error('Could not open the database:', e.message); process.exit(1); });
