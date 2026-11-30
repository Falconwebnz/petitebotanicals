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

Open https://petitebotanicals.onrender.com

The SQLite database is created on first start at `data/still-room.sqlite` and seeded from the brand documents. Delete that file and restart to seed again. Uploaded images live in `public/uploads`.

## Shop desk

https://petitebotanicals.onrender.com/admin

Dev login, from `.env.example` only:

- Name: `admin`
- Password: `stillroom-dev`

Change `ADMIN_USER` and `ADMIN_PASSWORD` in `.env` before the first run if you want different credentials. The password is hashed in the database. Later changes to `.env` do not reset an existing desk login — delete `data/still-room.sqlite` to reseed.

From the desk you can:

- Add and edit products (name, category, NZD price, size, descriptions, notes, ingredients, how to use, precautions, image, featured, in stock, starter flag)
- Add and delete categories, and edit each category’s name, intro, hero image, homepage line, and Coming Soon flag. Save category keeps a new category off the website. Show on the website reveals it, and Coming Soon still applies then. The notes stay saved either way. A category that still has products cannot be deleted until those products are moved or removed
- Edit the homepage kicker, headline, subhead, story teaser, shop intro and hero image

## Stripe

Checkout already sends the basket to a Stripe Checkout page in NZD. The shop reads the secret key from `STRIPE_SECRET_KEY`, `PETITEBOTANICALS_KEY`, or a Render secret file named `SK` at `/etc/secrets/SK`. `STRIPE_PUBLISHABLE_KEY` is unused. Do not commit a key, and do not paste one into chat.

1. In the Stripe dashboard, stay in Test mode. Open Developers, then API keys, and copy the secret key. It starts with `sk_test_`.
2. On the Render service for this site, add `PETITEBOTANICALS_KEY` or `STRIPE_SECRET_KEY` with that value, then redeploy. Render sets `RENDER_EXTERNAL_URL`, which the shop uses for the return pages. For a local run, put the same name in `.env`.
3. On the live site, add an in-stock product to the basket, enter a mobile number, and continue to Stripe. Pay with the test card `4242 4242 4242 4242`, any future expiry, and any CVC. Do not use a real card while the key starts with `sk_test_`.
4. A finished payment returns to `/checkout/success`. Cancelling returns to `/checkout/cancel` and keeps the basket.

The success page marks the order paid. Stripe can also call `POST /stripe/webhook` for `checkout.session.completed`, so the order is still marked paid if the customer closes the tab. In Stripe, add that endpoint for `https://petitebotanicals.onrender.com/stripe/webhook`, then set `STRIPE_WEBHOOK_SECRET` to the signing secret (`whsec_...`) and redeploy. Test mode and live mode each have their own signing secret.

After a test payment and the webhook both succeed, replace `STRIPE_SECRET_KEY` with the live secret (`sk_live_`) and replace `STRIPE_WEBHOOK_SECRET` with the live endpoint’s signing secret. The checkout page then stops describing the payment as a test. A refund in the Stripe dashboard does not put stock back; adjust that product in the desk.

If `STRIPE_SECRET_KEY` is missing, the basket still works and checkout explains that a Stripe key is required. Nothing is charged.

## What is seeded

Finished perfume oils, from the final revised recipes, with selling prices from the costing summary in the same document:

- Aurielle, 10 ml, NZ$15
- Ember, 10 ml, NZ$15
- Night Solace, 10 ml, NZ$15
- Latitude 44, 10 ml, NZ$18

Aurielle keeps both the printed label (ingredients, allergens, precautions, certified organic) and the recipe notes, because they differ.

Balms and mist sprays are named in the story and target notes but have no finished formula. Room mists are not specified. Those three categories contain one clearly marked starter card each, with a placeholder price, so they can be replaced in the desk.
