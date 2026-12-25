# Library rota

Volunteers tick the times they could help; the coordinator presses **Fill the rota**,
adjusts if needed, and publishes. No accounts or emails, only names.

## Put it online

    cd library-rota
    npx wrangler login
    npx wrangler deploy

Open the address it prints **straight away** and set the library name, a volunteer
code and a coordinator password (whoever gets there first does the setup).

## Each month

1. Coordinator: check the opening times (Mon 10–1, Wed and Thu 10–1 and 1–5, Sat and Sun 10–1,
   two people each, already loaded) and mark any closed days.
2. Send volunteers the link and volunteer code.
3. Volunteers tap when they can help, choose their maximum, and save.
4. Coordinator: Fill the rota, check the gaps, Publish.

## Good to know

- Anyone with the volunteer code can pick any name, so it relies on trust.
- **Keep apart** (Volunteers tab): pairs who shouldn't be on the same day. Only the
  coordinator sees it. Adding someone by hand still works, but is flagged.
- The fill never uses a time someone didn't offer, gives at most one session a day,
  stays within each person's maximum and shares shifts out evenly.
- A forgotten coordinator password can't be reset from the app.

## Develop

    npm test
    npm run dev
