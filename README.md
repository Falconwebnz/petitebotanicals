# Petite Botanicals

A small-batch shop for Petite Botanicals, Canterbury, New Zealand. The storefront follows the structure of the Glowing Beauty `home-05` template (hero, category entrances, product rail, trust points, maker’s story, footer) and is restyled in cream paper, botanical green, and gold hairlines.

The original Glowing template is left untouched. This app lives in `petite-botanicals` and copies only the Bootstrap, Slick and theme assets it needs.

## Run

Requires Node.js 18 or newer.

```powershell
cd petite-botanicals
copy .env.example .env
npm install
npm start
```

Open http://localhost:3000

The live shop is https://petitebotanicals.co.nz

The SQLite database is created on first start at `data/still-room.sqlite` and seeded from the brand documents. Delete that file and restart to seed again. Uploaded images are stored in the database.

## Hosting

GitHub remains the place the code is pushed. Hostinger deploys this repository only after its GitHub app is allowed to see `Falconwebnz/petitebotanicals`.

The Hostinger app is already installed and currently allowed to see one other repository. Add this one beside it:

1. Sign in to GitHub as Falconwebnz.
2. Open https://github.com/settings/installations
3. Next to Hostinger, click Configure.
4. Under Repository access, leave Only select repositories selected.
5. Open Select repositories, tick petitebotanicals, and save.
6. In Hostinger, refresh the repository list and choose Falconwebnz/petitebotanicals, branch `main`.

Deploy settings: Node.js 22, package manager npm, entry file `server.js`, no build command, root directory blank. Set `PUBLIC_URL` to `https://petitebotanicals.co.nz`.

The domain is registered at Porkbun. Its address record is still `216.24.57.1`, which is the old host. In Porkbun DNS, replace that A record with the address shown on the Hostinger plan details page, and add the `www` record Hostinger shows.

## Images, video and caching

Photos ship as WebP and the homepage videos as WebM, with a smaller MP4 for browsers without WebM. Link previews still use `meadow.jpg`, `balms-banner.jpg` and `mist-banner.jpg`, and schema.org uses `logo.png`. Old `.jpg` and `.png` addresses redirect to the WebP file.

- New photo: put the JPG or PNG in `public/images`, run `npm run optimize:images`, and link the `.webp` it writes.
- New video: run `npm run optimize:videos -- path/to/master.mp4` on the original export. It writes `name.webm`, `name.mp4` and `name-poster.webp` to `public/videos`.

Desk uploads are stored as WebP, at most 1600 px on the longest side. Images uploaded before this change are converted when first shown and kept in `data/media-cache`. Videos load only when a drawer comes near the screen.

Database reads are kept in memory until the next save from this app. A change made directly in Turso shows after the app restarts.

## Shop desk

https://petitebotanicals.co.nz/admin

Dev login, from `.env.example` only:

- Name: `admin`
- Password: `stillroom-dev`

Change `ADMIN_USER` and `ADMIN_PASSWORD` in `.env` before the first run if you want different credentials. The password is hashed in the database. Later changes to `.env` do not reset an existing desk login — delete `data/still-room.sqlite` to reseed.

From the desk you can:

- Add and edit products (name, category, NZD price, size, descriptions, notes, ingredients, how to use, precautions, image, featured, in stock, starter flag)
- Add and delete categories, and edit each category’s name, intro, hero image, homepage line, and Coming Soon flag. Save category keeps a new category off the website. Show on the website reveals it, and Coming Soon still applies then. The notes stay saved either way. A category that still has products cannot be deleted until those products are moved or removed
- Edit the homepage kicker, headline, subhead, story teaser, shop intro and hero image

## Stripe

Checkout already sends the basket to a Stripe Checkout page in NZD. The shop reads the secret key from `STRIPE_SECRET_KEY`, `PETITEBOTANICALS_KEY`, or `SK`. `STRIPE_PUBLISHABLE_KEY` is unused. Do not commit a key, and do not paste one into chat.

1. In the Stripe dashboard, stay in Test mode. Open Developers, then API keys, and copy the secret key. It starts with `sk_test_`.
2. For a local run, put `PETITEBOTANICALS_KEY` or `STRIPE_SECRET_KEY` in `.env`. On Hostinger, add the same name in the Node.js environment screen, and set `PUBLIC_URL` to `https://petitebotanicals.co.nz`. Restart the app after saving the environment.
3. On the live site, add an in-stock product to the basket, enter a name, an email, and a mobile number, and continue to Stripe. Pay with the test card `4242 4242 4242 4242`, any future expiry, and any CVC. Do not use a real card while the key starts with `sk_test_`.
4. A finished payment returns to `/checkout/success`. Cancelling returns to `/checkout/cancel` and keeps the basket.

The success page marks the order paid. Stripe can also call `POST /stripe/webhook` for `checkout.session.completed`, so the order is still marked paid if the customer closes the tab. In Stripe, add that endpoint for `https://petitebotanicals.co.nz/stripe/webhook`, then set `STRIPE_WEBHOOK_SECRET` to the signing secret (`whsec_...`) and restart the app. Test mode and live mode each have their own signing secret.

After a test payment and the webhook both succeed, replace `STRIPE_SECRET_KEY` with the live secret (`sk_live_`) and replace `STRIPE_WEBHOOK_SECRET` with the live endpoint’s signing secret. The checkout page then stops describing the payment as a test. A refund in the Stripe dashboard does not put stock back; adjust that product in the desk.

Checkout asks for a name, an email, and a mobile number before payment. The padlock code is the last four digits of that mobile. The basket, the price, and those details are saved on the order, including when someone leaves payment unfinished.

## Orders and correspondence

https://petitebotanicals.co.nz/admin/orders

The desk keeps every order: who bought it, how to reach them, and the items and prices at the time they paid. Customers are grouped at `/admin/customers`. An unfinished checkout can be opened again from a basket reminder.

When a payment completes:

- Stripe emails the customer its payment receipt. Checkout sends `receipt_email`, so this does not need separate mail settings.
- The studio inbox (`contact_email`, otherwise hello@petitebotanicals.co.nz) receives the customer and the basket. Reply goes to the customer. The first notice may ask the inbox to confirm the mail handoff, the same way the contact form does.
- The confirmation letter is stored on the order. With `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, and `MAIL_FROM` set, or with `RESEND_API_KEY` and `MAIL_FROM`, that letter is sent as well. Until then, open it from the order in your own email.

On an order you can correct the customer’s details, mark it making, ready to collect, or collected, copy the lockbox text, and keep every letter you send. The customer’s copy of a paid order is at `/order/` plus its receipt token. That link is unlisted.

If `STRIPE_SECRET_KEY` is missing, the basket still works and checkout explains that a Stripe key is required. Nothing is charged.

## What is seeded

Finished perfume oils, from the final revised recipes, with selling prices from the costing summary in the same document:

- Aurielle, 10 ml, NZ$15
- Ember, 10 ml, NZ$15
- Night Solace, 10 ml, NZ$15
- Latitude 44, 10 ml, NZ$18

Aurielle keeps both the printed label (ingredients, allergens, precautions, certified organic) and the recipe notes, because they differ.

Balms and mist sprays are named in the story and target notes but have no finished formula. Room mists are not specified. Those three categories contain one clearly marked starter card each, with a placeholder price, so they can be replaced in the desk.
