# House of Colors API

The backend for the [House of Colors website](https://github.com/festusandrew/House-of-colors-frontend): the shop, customer accounts, checkout and payments, and the staff admin. Node.js, TypeScript, Fastify and PostgreSQL.

## Run it

You need Node 22.18 or newer and pnpm. You don't need Docker or Postgres: `pnpm dev` starts its own database in `.data/` and fills it with the website's catalogue.

```bash
pnpm install
pnpm dev
```

In another terminal, make the first owner account:

```bash
pnpm staff:create
```

- API: http://localhost:4000/api
- Every endpoint, with a form to try it: http://localhost:4000/docs (not available in production)

It uses port 4000 because macOS keeps port 5000 for AirPlay. The website looks for it there, so it needs no settings on the same computer.

Settings are optional locally. To change any, copy `.env.example` to `.env`. Never commit `.env`.

| Command | What it does |
| --- | --- |
| `pnpm test` | Runs all tests against a real, temporary Postgres |
| `pnpm lint`, `pnpm typecheck` | Checks the code |
| `pnpm db:generate` | Writes a migration after you change `src/db/schema.ts` |
| `pnpm build`, `pnpm start` | Builds and runs the production version |
| `pnpm worker` | Runs background jobs in their own process |

## How it is organised

One app, split into modules that can be moved out later if one needs to grow by itself.

| Folder | What is in it |
| --- | --- |
| `src/modules/catalog` | Products, collections, search, filters, current prices |
| `src/modules/discounts` | Codes and sales. `pricing.ts` holds all the arithmetic |
| `src/modules/banners` | Adverts for the home page, shop page and the strip above every page |
| `src/modules/orders` | Quotes, checkout, stock, statuses, tracking |
| `src/modules/payments` | Flutterwave, webhooks, refunds. Switch provider by writing another `PaymentProvider` |
| `src/modules/accounts` | Customer accounts and favourites |
| `src/modules/content` | Stories, newsletter, contact form, colour requests |
| `src/modules/admin` | Everything staff use, plus the audit log |
| `src/modules/jobs` | Emails, refunds and clean-up that run in the background |
| `src/lib/permissions.ts` | What each staff role may do |

Answers look like `{ "data": …, "page": … }`. Errors look like `{ "message": "…", "code": "…", "fields": { "email": "…" } }`, and the message can be shown to people as it is.

### Rules worth knowing

- **Money is whole naira.**
- **The server sets every price.** The website sends the total the shopper saw, and the order is refused if it differs.
- **Stock can be unset.** A size with no stock number can always be bought. The starting catalogue has none set.
- **An order must be paid before it can be packed.** Unpaid online orders are cancelled after 60 minutes and their stock goes back on sale.
- **Discount and banner days are Nigerian days**, and the end date is included.
- **Abuja has its own delivery rate.** Every other state pays the nationwide one. `HOME_STATE` in `src/lib/schemas.ts` is where orders are sent from.
- **A banner linked to a discount hides itself** while that discount is paused, ended or used up.
- **A sale and a code can both apply.** The lowest sale price is used first, then the code.
- **Each purchase is emailed to the store**: when it is paid online, or when it is placed if the shopper pays by transfer. It goes to the addresses in Admin → Settings, or else to every owner.
- **Sales figures** count paid orders, without delivery fees, cancelled or refunded orders.

### Staff roles

| Role | Can use |
| --- | --- |
| Owner | Everything, including staff access and the audit log |
| Manager | Everything except staff access |
| Editor | Products, collections, photos, stories, subscriber list |
| Support | Orders (not payments or refunds), customers, messages, colour requests |

### Security

- **Staff sign in with two steps**: a password, then a code from an authenticator app. They set the app up at their first sign-in and get ten recovery codes. Until the code is given, no admin route answers.
- Someone who loses their phone uses a recovery code, or an owner resets them in Admin → Staff. For an only owner who has lost both, run `DATABASE_URL='…' pnpm staff:reset-two-step you@example.com`.
- `SECRETS_KEY` encrypts what the codes are made from. Keep it the same, and copy it if you change host. Otherwise everyone has to be reset with the command above.
- Values always reach the database separately from the SQL. `tests/injection.test.ts` sends hostile text to every documented address, and new routes are included by themselves.
- GitHub runs the tests on every change, and fails if a package in use has a serious known weakness.

## Website pages used in emails and payments

The website has these pages. Keep their addresses, because emails and Flutterwave link to them. Each page sends the part after `#token=` in the matching request.

| Page | Request |
| --- | --- |
| `/account/verify` | `POST /account/verify` (while signed in) |
| `/account/reset` | `POST /account/password/reset` |
| `/admin/set-password` | `POST /admin/password/set` |
| `/newsletter/confirm`, `/newsletter/unsubscribe` | `POST` to the same path |
| `/checkout/complete?tx_ref=…&transaction_id=…` | `POST /payments/confirm`, where shoppers return from Flutterwave |

## Put it online

1. Create a PostgreSQL 15+ database, an S3-compatible bucket for photos (such as Cloudflare R2), and an email service: SMTP, or [Resend](https://resend.com) if your host blocks SMTP.
2. Set the variables from `.env.example` in your host's settings, with `NODE_ENV=production` and `HOST=0.0.0.0`. The server refuses to start if something important is missing, and says what.
3. Set `TRUST_PROXY` to your load balancer's addresses. Without it, every visitor looks like the same person and they share one request limit.
4. Before each new version starts, run `node dist/db/migrate.js`. The first time, also run `node dist/db/seed.js` for the starting catalogue and `node dist/create-staff.js` for the first owner.
5. Start `node dist/server.js`, or build the `Dockerfile`. Use `/health` and `/ready` for health checks.
6. Put the API on the same domain as the website, such as `api.example.com` next to `www.example.com`. Browsers won't send sign-in cookies otherwise. Without your own domain, let the website pass requests on: set the same `WEBSITE_KEY` here and in the website, and follow the website's README.

### On Render and Neon

`render.yaml` sets up the backend on Render's free plan, in Frankfurt. The database is on [Neon](https://neon.com), whose free plan doesn't expire.

1. In Neon, make a project in **AWS Europe Central 1 (Frankfurt)** and copy its connection string. It starts with `postgresql://` and contains the password.
2. In Render, choose **New → Blueprint** and this repository. Enter the connection string for `DATABASE_URL` and the website's address for `SITE_URL`.
3. Copy `WEBSITE_KEY` from the service's **Environment** page into the website's settings.
4. Make the first owner from your own computer: `DATABASE_URL='…' pnpm staff:create`.

To change the connection string later, such as after resetting the password in Neon, edit `DATABASE_URL` on the **Environment** page. Changing `render.yaml` doesn't.

What the free plans leave out:

- Neon can't limit which addresses may connect, so the connection string is all that protects the data. Keep it only in Render, and reset the password in Neon if it may have leaked.
- Neon can go back 6 hours at most. Keep your own backups with `pg_dump`.
- Neon allows 1 GB, and about 400 hours a month awake. `DB_SLEEPS` lets it rest while nobody visits. Past the limit it stops until next month.
- The server sleeps after 15 minutes without visitors and takes about a minute to wake. Emails, refunds and cancelling unpaid orders wait until then.
- Photos are kept in the database (`MEDIA_IN_DATABASE`).
- SMTP is blocked, so use `BREVO_API_KEY` or `RESEND_API_KEY`. Without one, emails only go to the log (`EMAIL_TO_LOG`). Resend needs your own domain. Brevo doesn't, but then sends from an address of its own, which more often lands in spam.

Before taking real orders, use paid plans for both, set up email, and move photos to a bucket. Photos already in the database have to be uploaded again.

### Moving to another database

Set `MOVE_FROM_DATABASE_URL` to the old database and `DATABASE_URL` to a new, empty one, then start with `node dist/start.js`. It copies everything in one go, compares every table, and only then uses the new one. If anything differs, nothing is kept and the server doesn't start. The old database is never changed, but it refuses changes for the first five minutes so that nothing is left behind.

### Card payments with Flutterwave

The backend uses Flutterwave's v3 API and its hosted Checkout page, so card details never reach this server. Do these steps in test mode first, then again in live mode.

1. In the Flutterwave dashboard, open **Settings → API Keys** and copy the **secret key** into `FLUTTERWAVE_SECRET_KEY`. It starts with `FLWSECK_TEST` in test mode.
2. Make up a long random secret hash, for example with `openssl rand -hex 32`. Put it in `FLUTTERWAVE_SECRET_HASH`.
3. Open **Settings → Webhooks** and choose v3 webhooks. Enter `https://your-api/api/webhooks/flutterwave` and the same secret hash, and turn on retries.
4. On the same page, under **Webhook preferences with custom url**, turn on webhooks for refunds with the same address.
5. In **Settings → Business preference**, turn off **Disable preferred payment methods**. Otherwise shoppers see every payment method, not only the one they chose.

Good to know:

- Webhooks need a public address, so none reach your own computer. Payments are still confirmed there when the shopper comes back.
- Webhooks are only a hint. Every payment and refund is checked with Flutterwave before an order changes.
- Refunds come out of your Flutterwave balance. If it is too low, the refund goes back to staff to try again.
- Card refunds take 3 to 15 days and don't work in test mode. Try a small real one before launch.
- Flutterwave doesn't always confirm that a refund arrived. After 15 days staff are asked to check, and can mark it as finished.

### Growing

- The server keeps nothing in memory that matters, so run as many copies as you need. They share the job queue safely.
- With several copies, set `RUN_JOBS=false` on them and run `node dist/worker.js` separately.
- Total connections are `DB_POOL_MAX` times the number of copies. Add a pooler such as PgBouncer when that nears your database's limit.
- Put a CDN in front. Shop pages already allow 30 seconds of caching.
- Limits per visitor are counted by each copy. Failed sign-ins are counted in the database, across all of them.
