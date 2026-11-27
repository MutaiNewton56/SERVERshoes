# Asili Kicks API

Express 5 + PostgreSQL API. The existing environment-configured administrator login remains the single top-level admin; customer and employee identities are database-backed.

## Setup and safe upgrade

1. Use Node 20 or newer and copy `.env.example` to `.env`. Fill in `DATABASE_URL`, `JWT_SECRET` (at least 32 random bytes), `ADMIN_EMAIL`, and a bcrypt hash in `ADMIN_PASSWORD_HASH`. Never commit `.env` or share the admin or Supabase service key.
2. Make sure the existing base schema has been installed once from `src/database/schema.sql` (it contains `products`, `orders`, `order_items`, and `messages`).
3. Apply additive versioned migrations:

   ```bash
   npm run migrate
   ```

   Migrations are recorded in `schema_migrations`, protected by a PostgreSQL advisory lock, and run transactionally. Migration 001 adds accounts, event history, audit records, queue storage, and nullable order links. Migration 002 adds the marketplace (see below). Neither rewrites or removes existing tables or orders.
4. Start the API with `npm run dev` or `npm start`.
5. In a second server terminal, start the durable background queue worker:

   ```bash
   npm run worker
   ```

   Run multiple worker processes to increase queue throughput. The worker uses `FOR UPDATE SKIP LOCKED`, retries failed jobs with backoff, and recovers abandoned work. Customer shoe views are queued for persistence, and unpaid M-Pesa orders are released on schedule. Order inventory and order creation remain transactional and synchronous.

## Marketplace

**How stock works.** Every pair belongs to a seller, per size, in `seller_stock`. Asili Kicks itself is the single "house" seller (`sellers.is_house`). At checkout, for each shoe and size the API locks the stock rows and takes pairs from Asili first, then from approved sellers with the lowest seller price, then the longest-listed. One bag line can be split across several sellers; each part is a separate `order_items` row with its `seller_id` and `seller_price`. Buyers always pay `products.price`; `seller_price` is what Asili owes the seller per pair (sellers cannot set it above the Asili price). `products.stock` is a cached total kept up to date by a database trigger.

**Order flow for seller pairs.** `awaiting_seller` → seller marks `ready_for_pickup` in the portal → Asili marks `collected` in Admin → Orders. Orders cannot be marked shipped or delivered until every seller pair is collected. Sellers never see buyer contact details. Cancelling an order returns every pair to the seller it came from (once). Delivered pay-on-delivery orders are marked paid. Delivered seller pairs become payout due; Admin → Sellers → Record payout marks them paid.

**Payments.** `POST /api/orders` takes `deliveryZoneId` and `paymentMethod` (`mpesa` or `cod`) and returns an `accessToken`. The buyer's browser uses it (header `X-Order-Token`) to call `POST /api/orders/:id/pay/mpesa` `{ phone }` and to poll `GET /api/orders/:id`. Safaricom posts results to `/api/payments/mpesa/callback/<MPESA_CALLBACK_SECRET>`; the API also queries Daraja directly while a buyer is waiting, so payments are confirmed even if a callback is delayed. Amounts lower than the order total are rejected. Unpaid M-Pesa orders are cancelled by the worker after `MPESA_UNPAID_ORDER_MINUTES`. A cancelled order that is later paid is flagged on the dashboard for a refund.

**Going live with M-Pesa.** Test in the Daraja sandbox first. For production you need a Paybill or Till with M-Pesa Express (Lipa Na M-Pesa Online) enabled, a production Daraja app and passkey, and a public HTTPS API address for `MPESA_CALLBACK_BASE_URL`.

### Marketplace API

- `GET /api/products` — live shoes in stock, with `category`, `brand`, `gender`, available `sizes` and `size_stock` (pairs per size across Asili and approved sellers).
- `GET /api/catalog` — shoe categories and genders. `GET /api/checkout-options` — active delivery zones and payment methods.
- `GET /api/orders/:id`, `POST /api/orders/:id/pay/mpesa`, `POST /api/orders/:id/payment-method` — buyer order status and payment (needs `X-Order-Token` or the buyer's customer session).
- Sellers: `POST /api/sellers/apply`, `POST /api/sellers/login`; then with the seller token `GET/PATCH /api/seller/me`, `GET /api/seller/catalog`, `PUT /api/seller/stock` `{ productId, sellerPrice, sizes: { "41": 3 } }`, `GET/POST /api/seller/products`, `POST /api/seller/upload-image`, `GET /api/seller/orders`, `PATCH /api/seller/order-items/:id`, `GET /api/seller/earnings`. Sellers change their password with `POST /api/auth/change-password`.
- Admin: `GET /api/admin/sellers`, `PATCH /api/admin/sellers/:id` (approve/suspend/reject), `GET /api/admin/sellers/:id/stock`, `POST /api/admin/sellers/:id/payouts`, `PATCH /api/admin/order-items/:id/fulfilment`, `PATCH /api/admin/products/:id/review`, `GET/POST/PUT /api/admin/delivery-zones`. Products now take `brand`, `category`, `gender`, `story` (up to 3000 characters), `occasions` (any of `sports`, `official`, `casual`, `party`, `outdoor`, `school`; defaults from the category when empty) and `houseStock` (Asili pairs per size) instead of `stock`.

New staff permissions: `sellers.manage` and `settings.manage` (delivery zones). Existing staff keep their current permissions; grant these in Admin → Staff.

## Account API

- `POST /api/auth/register` — `{ name, email, password, phone? }`; password minimum 12 characters.
- `POST /api/auth/login` — customer sign-in.
- `POST /api/auth/staff/login` — staff or manager sign-in.
- `GET /api/auth/me` — current account.
- `POST /api/auth/change-password` — `{ currentPassword, newPassword }`; changing a password revokes existing sessions.
- `GET/PATCH /api/customers/me` — customer profile.
- `GET /api/customers/me/orders` — own order history only.
- `GET/POST /api/customers/me/views` — own product-view history; POST returns `202` after queuing.
- `GET /api/admin/staff`, `POST /api/admin/staff`, `PATCH /api/admin/staff/:id`, `POST /api/admin/staff/:id/reset-password` — staff management.
- `GET /api/admin/customers` and `/api/admin/customers/:id` — customer purchase and view records, subject to `customers.read`.
- `GET /api/admin/queue` — queue status.

Staff access uses permissions such as `products.manage`, `orders.manage`, `messages.read`, `customers.read`, and `staff.manage`. The API checks these permissions on every staff request. Managers can manage staff in their department but cannot grant permissions they do not have or assign manager roles. The API reserves at most two manager seats. The administrator remains configured through the existing admin environment credentials.

## Load and security controls

- Request bodies are limited to 32 KB; server request/headers timeouts are set; the PostgreSQL pool is capped and queries have timeouts.
- Per-IP API, sign-in, order, and contact rate limits protect the process. These local counters are process-scoped; production should also apply a shared rate limit at the reverse proxy/load balancer when running multiple API instances.
- Orders support the `Idempotency-Key` header to make safe retries return the original order rather than decrement stock twice.
- CORS only allows the local Vite origin and configured client origins. HTTPS should terminate at the production proxy; set `TRUST_PROXY=true` only behind a trusted proxy.
- Database SSL certificate verification is on by default. For Supabase, download the project's root CA certificate from Dashboard → Database → SSL Configuration, save it locally (for example `server/certs/prod-ca-2021.crt`), and set `DATABASE_SSL=true` plus `DATABASE_SSL_CA=./certs/prod-ca-2021.crt`. Keep the certificate file out of source control if your organization treats it as deployment configuration. Use `DATABASE_SSL=false` only for local PostgreSQL.
- API sessions are signed JWTs, short-lived, issuer/audience checked, and compared against the account's token version and active state on each request. Password hashes use bcrypt. Temporary staff passwords are returned once and require a change at first sign-in.

## Notes

Existing guest orders remain intact and have a null `customer_id`; they are not automatically attributed to accounts based only on a typed email address. A customer gets account-linked order history for orders placed while signed in. Existing admin product/order APIs remain under `/api/admin`.
