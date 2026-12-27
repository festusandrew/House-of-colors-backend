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
| `src/modules/orders` | Quotes, checkout, stock, statuses, tracking |
| `src/modules/payments` | Paystack, webhooks, refunds. Add another provider by writing one `PaymentProvider` |
| `src/modules/accounts` | Customer accounts and favourites |
| `src/modules/content` | Stories, newsletter, contact form, colour requests |
| `src/modules/admin` | Everything staff use, plus the audit log |
| `src/modules/jobs` | Emails, refunds and clean-up that run in the background |
| `src/lib/permissions.ts` | What each staff role may do |

Answers look like `{ "data": …, "page": … }`. Errors look like `{ "message": "…", "code": "…", "fields": { "email": "…" } }`, and the message can be shown to people as it is.

### Rules worth knowing

- **Money is whole naira.** Only `paystack.ts` converts to kobo.
- **The server sets every price.** The website sends the total the shopper saw, and the order is refused if it differs.
- **Stock can be unset.** A size with no stock number can always be bought. The starting catalogue has none set.
- **An order must be paid before it can be packed.** Unpaid Paystack orders are cancelled after 60 minutes and their stock goes back on sale.
- **Discount days are Lagos days**, and the end date is included.
- **A sale and a code can both apply.** The lowest sale price is used first, then the code.
- **Sales figures** count paid orders, without delivery fees, cancelled or refunded orders.

### Staff roles

| Role | Can use |
| --- | --- |
| Owner | Everything, including staff access and the audit log |
| Manager | Everything except staff access |
| Editor | Products, collections, photos, stories, subscriber list |
| Support | Orders (not payments or refunds), customers, messages, colour requests |

## Website pages used in emails and payments

The website has these pages. Keep their addresses, because emails and Paystack link to them. Each page sends the part after `#token=` in the matching request.

| Page | Request |
| --- | --- |
| `/account/verify` | `POST /account/verify` (while signed in) |
| `/account/reset` | `POST /account/password/reset` |
| `/admin/set-password` | `POST /admin/password/set` |
| `/newsletter/confirm`, `/newsletter/unsubscribe` | `POST` to the same path |
| `/checkout/complete?reference=…` | `POST /payments/confirm`, where shoppers return from Paystack |

## Put it online

1. Create a PostgreSQL 15+ database, an S3-compatible bucket for photos (such as Cloudflare R2), and an SMTP account for email.
2. Set the variables from `.env.example` in your host's settings, with `NODE_ENV=production` and `HOST=0.0.0.0`. The server refuses to start if something important is missing, and says what.
3. Set `TRUST_PROXY` to your load balancer's addresses. Without it, every visitor looks like the same person and they share one request limit.
4. Before each new version starts, run `node dist/db/migrate.js`. The first time, also run `node dist/db/seed.js` for the starting catalogue and `node dist/create-staff.js` for the first owner.
5. Start `node dist/server.js`, or build the `Dockerfile`. Use `/health` and `/ready` for health checks.
6. Put the API on the same domain as the website, such as `api.example.com` next to `www.example.com`. Browsers won't send sign-in cookies otherwise.

For Paystack, set `PAYSTACK_SECRET_KEY`, then add the webhook address `https://your-api/api/webhooks/paystack` in the Paystack dashboard. Try a full payment and refund with test keys first.

### Growing

- The server keeps nothing in memory that matters, so run as many copies as you need. They share the job queue safely.
- With several copies, set `RUN_JOBS=false` on them and run `node dist/worker.js` separately.
- Total connections are `DB_POOL_MAX` times the number of copies. Add a pooler such as PgBouncer when that nears your database's limit.
- Put a CDN in front. Shop pages already allow 30 seconds of caching.
- Limits per visitor are counted by each copy. Failed sign-ins are counted in the database, across all of them.
