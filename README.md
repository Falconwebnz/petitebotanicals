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

## Shop desk

https://petitebotanicals.co.nz/admin

Dev login, from `.env.example` only:

- Name: `admin`
- Password: `stillroom-dev`

Change `ADMIN_USER` and `ADMIN_PASSWORD` in `.env` before the first run if you want different credentials. The password is hashed in the database. Later changes to `.env` do not reset an existing desk login — delete `data/still-room.sqlite` to reseed.

From the desk you can:

- Add and edit products (name, category, NZD price, size, SKU, descriptions, notes, ingredients, how to use, precautions, image, featured, in stock, starter flag)
- Sync products from Zoho Inventory, once Zoho is connected. Until then the desk says Zoho is not set up, and the shop is unchanged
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

## Zoho Books and Zoho Inventory

Products and quantities can come in from Zoho Inventory. A paid Stripe order can go out as one sales invoice. That invoice is created in Zoho Inventory. When Books and Inventory are the same organisation, Zoho copies the invoice, the customer, and the payment into Zoho Books, and the invoice reduces the stock on hand. The shop does not call Zoho Books separately, and it does not send the same order twice.

Leave the Zoho values blank and checkout, the product list, and emails stay as they are. Nothing calls Zoho on a page view. Sync runs only when you press **Sync products from Zoho** on the desk (`/admin` or `/admin/products`).

On the product, the SKU must match the SKU in Zoho Inventory. A match updates that product’s quantity and selling price. It does not replace the photo, the story, or the category, and it does not delete products that Zoho did not return. A Zoho item with a new SKU is added to the desk and stays off the website until you launch it. The selling price in Zoho is the price that sync uses. The purchase price is ignored. A price of 0 in Zoho does not wipe a shop price.

Stock on the shop is Zoho’s available quantity when Zoho sends it, otherwise stock on hand. A paid shop order that has not reached Zoho yet is still counted, so a sync does not put that quantity back on the shelf.

Set these names in Hostinger (hPanel, the Node.js app, Environment variables), then restart the app. Do not put the values in GitHub.

| Name | What it is |
| --- | --- |
| `ZOHO_DC` | Data centre. Leave as `com.au` for a New Zealand account on zoho.com.au. Use `com` only if Zoho’s address bar shows zoho.com. |
| `ZOHO_CLIENT_ID` | Self Client id from the Zoho API console |
| `ZOHO_CLIENT_SECRET` | Self Client secret |
| `ZOHO_REFRESH_TOKEN` | The refresh token from the one-time code exchange |
| `ZOHO_ORGANIZATION_ID` | The organisation id, the same one in Books and Inventory |

### What to do in Zoho

Do this once, signed in as the Zoho user who owns the Petite Botanicals organisation. A New Zealand account usually lives on **zoho.com.au**. Look at the address bar. If you see `zoho.com.au`, the data centre is Australia and `ZOHO_DC` stays `com.au`. If you see `zoho.com` and not `.com.au`, set `ZOHO_DC` to `com` and use the .com links below instead of the .com.au links.

1. Open Zoho Books and Zoho Inventory. They must be the **same organisation**, with the same organisation id. In Inventory, use the organisation name menu, then Manage Organizations, and read the organisation id. In Books, confirm that id matches. If Inventory is a different organisation, join the Books organisation into Inventory (Inventory asks you to join an existing Books organisation). Two different organisation ids cannot be linked, and this shop will only talk to the id you save.
2. In Inventory, turn on inventory tracking for each item you sell. Give every item a SKU. On the shop desk, edit the matching product and type that same SKU. The selling price in Zoho is what the shop will use after a sync. Set the organisation currency to NZD.
3. Open the Zoho API console for your data centre: [https://api-console.zoho.com.au/](https://api-console.zoho.com.au/) (or [https://api-console.zoho.com/](https://api-console.zoho.com/) if your address bar is zoho.com). Choose **Self Client**, then Create. Copy the Client ID and Client Secret into Hostinger as `ZOHO_CLIENT_ID` and `ZOHO_CLIENT_SECRET`. Do not email them or put them in GitHub.
4. In that Self Client, open Generate Code. Paste this scope list exactly, as one line:

   `ZohoInventory.items.READ,ZohoInventory.contacts.READ,ZohoInventory.contacts.CREATE,ZohoInventory.invoices.READ,ZohoInventory.invoices.CREATE,ZohoInventory.customerpayments.CREATE`

   Set the code to expire in a few minutes, add a short description such as “Petite Botanicals shop”, and create the code. If Zoho asks which app, choose Zoho Inventory, then the Petite Botanicals organisation. Copy the code. It expires quickly.
5. Exchange that code for a refresh token before it expires. On a Mac, open Terminal. On Windows, open Command Prompt (use `curl.exe`, not the PowerShell alias). Replace the three placeholders with the client id, client secret, and the code Zoho just showed. Use `accounts.zoho.com` instead of `accounts.zoho.com.au` only if your data centre is `com`.

   `curl -X POST "https://accounts.zoho.com.au/oauth/v2/token" -d "grant_type=authorization_code" -d "client_id=CLIENT_ID" -d "client_secret=CLIENT_SECRET" -d "code=CODE"`

   The reply contains `refresh_token`. Copy only that value into Hostinger as `ZOHO_REFRESH_TOKEN`. Do not send it in chat. The access token in the same reply expires within an hour. The shop asks Zoho for a new one by itself. You do not save the access token.
6. In Hostinger, open the Node.js app for this site, then Environment variables. Add `ZOHO_ORGANIZATION_ID` as well (the id from step 1), and `ZOHO_DC` (`com.au` or `com`). Save, and restart the Node app.
7. Sign in to the shop desk. It should say Zoho is connected, without showing the secret. Press **Sync products from Zoho**. Matched SKUs update quantity. New Zoho items appear in the desk and stay off the website until you launch them. After a real payment, the order page says it is in Zoho as that invoice number (PB-0001 and so on). If a send fails, the order stays paid on the shop. Use **Send this paid order to Zoho** on that order. It will not create a second invoice once the first one is saved.

Marking the invoice as sent is what updates accounting stock on hand in Inventory. Physical stock in Zoho still follows shipments if you record those. This shop reads available stock when Zoho sends it, otherwise stock on hand. It does not email the Zoho invoice to the customer. Stripe still sends the payment receipt.

## What is seeded

Finished perfume oils, from the final revised recipes, with selling prices from the costing summary in the same document:

- Aurielle, 10 ml, NZ$15
- Ember, 10 ml, NZ$15
- Night Solace, 10 ml, NZ$15
- Latitude 44, 10 ml, NZ$18

Aurielle keeps both the printed label (ingredients, allergens, precautions, certified organic) and the recipe notes, because they differ.

Balms and mist sprays are named in the story and target notes but have no finished formula. Room mists are not specified. Those three categories contain one clearly marked starter card each, with a placeholder price, so they can be replaced in the desk.
