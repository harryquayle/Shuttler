# Library rota

Volunteers tap their name and book sessions, up to 3 months ahead. Everyone sees
bookings straight away. **Admin: tap the version number 5 times.**

There are no passwords. Anyone with the web address can book under any name, and
anyone who knows about the 5 taps can use admin, including the "can't work with" list.

## Put it online (Cloudflare Pages)

1. Make a zip of what is *inside* `site/`.
2. Cloudflare dashboard: create a D1 database, then a Pages project by drag and drop with the zip.
3. Project Settings → Bindings → add the D1 database with variable name `DB`.
4. Upload the zip again (Create new deployment) so the database connects.

## Test

    npm test
