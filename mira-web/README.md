# Mira public website

Use Node 24 and run `npm ci` in this directory. Run `npm run dev` for local previews.
For production checks run `npm run typecheck`, `npm run build`, `npx playwright install chromium --only-shell`, then `npm test`. The tests start the built site on localhost port 3265.
Use `npm start` to preview the build manually.

## Vercel

Select `mira-web` as the project root and the Next.js preset with default build and output settings.
Set `PUBLIC_SITE_ORIGIN` in Production to the public HTTPS origin without a path.
Keep it unset for previews to omit canonical links. Rebuild after changing the setting and use the same environment for local builds and tests.
The Railway service owns the API and OAuth callback.

## Content

Edit the files in `content/` to update page sections, descriptions, contact
details and legal update dates (YYYY-MM-DD). Demo requests use an email link.
The legal website links point home and display the configured origin when available.
The copyright year uses UTC and reflects the build year when JavaScript is disabled.

Before Google verification, check anonymous
HTTPS responses, navigation, canonical links and crawler access on all three public URLs.
